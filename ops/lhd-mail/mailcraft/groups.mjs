// Group mailboxes: discovery for the page, and the per-group JMAP proxy (see lib.mjs for the rules).
// Everything here acts with the person's OWN bearer token; there is no admin credential in this process.
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import {
  GROUP_PREFIX, groupAccountIds, groupApiProblem, groupSession, parseGroupPath, upstreamUrl,
} from './lib.mjs';

const TOKEN = /^[A-Za-z0-9._~+/=-]{16,8192}$/;
const SESSION_TTL = 60_000;      // how long a token's real session (and so its group list) is trusted
const API_LIMIT = 10 * 1024 * 1024;
const UPLOAD_LIMIT = 50 * 1024 * 1024;

// sessionForToken(hash) -> { key, groups: [{ id, email }], canSend(email) } for a bearer this server issued to a
// live, signed-in MailCraft session, or null. Nothing reaches the mail server for any other bearer.
export function tokenHash(token) {
  return createHash('sha256').update(token).digest('hex');
}

export function createGroupMail({ jmap, siteOrigin, sessionForToken = () => null, tokenRejected = () => {}, fetchImpl = fetch, now = Date.now, log = () => {},
  apiLimit = API_LIMIT, uploadLimit = UPLOAD_LIMIT, maxInFlight = 6 }) {
  const inFlight = new Map();                          // MailCraft session key -> requests under way
  const jmapBase = new URL('./', jmap).href;           // e.g. https://smtp.example/jmap/
  const sessions = new Map();                          // sha256(token) -> { expires, session }

  async function realSession(token) {
    const key = tokenHash(token);
    const hit = sessions.get(key);
    if (hit && hit.expires > now()) return hit.session;
    const response = await fetchImpl(jmap, {
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
      redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw Object.assign(new Error('session'), { reason: 'session-refused', status: response.status });
    const session = await response.json();
    sessions.set(key, { expires: now() + SESSION_TTL, session });
    if (sessions.size > 2000) for (const [k, v] of sessions) if (v.expires <= now()) sessions.delete(k);
    return session;
  }

  async function jmapCall(token, using, calls) {
    const response = await fetchImpl(jmapBase, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ using, methodCalls: calls }),
    });
    if (!response.ok) throw Object.assign(new Error('call'), { reason: 'call-refused', status: response.status });
    return (await response.json()).methodResponses ?? [];
  }

  // The person's groups, for the page: [{ id, email }]. Never throws; no groups on any trouble.
  async function discover(token) {
    try {
      const session = await realSession(token);
      const ids = groupAccountIds(session);
      if (!ids.length) return [];
      const own = session.primaryAccounts?.['urn:ietf:params:jmap:mail'];
      const principalIds = ids.map(id => session.accounts[id]?.accountCapabilities?.['urn:ietf:params:jmap:principals:owner']?.principalId ?? id);
      const responses = await jmapCall(token, ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:principals'],
        [['Principal/get', { accountId: own, ids: principalIds, properties: ['id', 'email', 'name', 'type'] }, 'p']]);
      const list = responses[0]?.[0] === 'Principal/get' ? responses[0][1].list ?? [] : [];
      const groups = [];
      ids.forEach((id, i) => {
        const principal = list.find(p => p.id === principalIds[i]);
        const email = typeof principal?.email === 'string' && /^[^\s@<>"]+@[^\s@<>"]+$/.test(principal.email) ? principal.email.toLowerCase() : null;
        if (email) groups.push({ id, email });
      });
      return groups;
    } catch (error) {
      log('group discovery failed', error.reason ?? error.name);
      return [];
    }
  }

  function bearer(req) {
    const value = req.headers.authorization ?? '';
    const token = value.startsWith('Bearer ') ? value.slice(7) : '';
    return TOKEN.test(token) ? token : null;
  }

  function refuse(res, status, word) {
    log('group proxy refused', word);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ type: 'urn:ietf:params:jmap:error:forbidden', status, detail: word }));
  }

  async function readBody(req, max) {
    if (Number(req.headers['content-length']) > max) throw Object.assign(new Error('too-large'), { reason: 'request-too-large' });
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > max) throw Object.assign(new Error('too-large'), { reason: 'request-too-large' });
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  async function readJson(req, max) {
    return JSON.parse((await readBody(req, max)).toString('utf8'));
  }

  // Handles /jmap-group/... ; returns false when the path is not ours.
  async function handle(req, res, url) {
    if (!url.pathname.startsWith(GROUP_PREFIX)) return false;
    res.setHeader('Cache-Control', 'no-store');
    const route = parseGroupPath(url.pathname);
    if (!route) return refuse(res, 404, 'path-not-allowed'), true;
    const token = bearer(req);
    if (!token) return refuse(res, 401, 'no-bearer'), true;
    const owner = sessionForToken(tokenHash(token));
    if (!owner) return refuse(res, 401, 'token-not-issued-here'), true;
    const group = owner.groups.find(g => g.id === route.id);
    if (!group) return refuse(res, 404, 'not-a-group-of-this-session'), true;
    const busy = inFlight.get(owner.key) ?? 0;
    if (busy >= maxInFlight) return refuse(res, 429, 'too-many-at-once'), true;
    inFlight.set(owner.key, busy + 1);
    // An upstream call ends when the browser goes away, so a closed request frees its slot at once.
    const closed = new AbortController();
    res.on('close', () => closed.abort());
    try {
      const answered = await forward(req, res, url, route, token, group, owner.canSend(group.email), closed.signal);
      return answered;
    } catch {
      // Upstream unreachable, a redirect (never followed), a timeout: answer, never hang.
      if (!res.headersSent) return refuse(res, 502, 'upstream-failed'), true;
      res.destroy();
      return true;
    } finally {
      const left = (inFlight.get(owner.key) ?? 1) - 1;
      if (left > 0) inFlight.set(owner.key, left); else inFlight.delete(owner.key);
    }
  }

  async function forward(req, res, url, route, token, group, allowSubmission, closedSignal) {
    const signal = ms => AbortSignal.any([closedSignal, AbortSignal.timeout(ms)]);
    // The mail server refused the bearer: remember it, so it never reaches the mail server again.
    const rejected = status => { if (status === 401) tokenRejected(tokenHash(token)); };
    let session;
    try { session = await realSession(token); } catch (error) { rejected(error.status); return refuse(res, error.status === 401 ? 401 : 502, error.reason ?? 'session-failed'), true; }
    if (!groupAccountIds(session).includes(route.id)) return refuse(res, 404, 'not-a-group-of-this-token'), true;
    const proxyBase = `${siteOrigin}${GROUP_PREFIX}${route.id}/`;

    if (route.kind === 'session') {
      if (req.method !== 'GET') return refuse(res, 405, 'method'), true;
      const rewritten = groupSession(session, route.id, jmapBase, proxyBase, { allowSubmission });
      if (!rewritten) return refuse(res, 502, 'session-not-usable'), true;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(rewritten));
      return true;
    }

    const target = upstreamUrl(jmapBase, route.upstream);
    if (!target) return refuse(res, 404, 'target-not-allowed'), true;

    if (route.kind === 'api') {
      if (req.method !== 'POST') return refuse(res, 405, 'method'), true;
      let request;
      try { request = await readJson(req, apiLimit); } catch (error) { return refuse(res, 400, error.reason ?? 'bad-json'), true; }
      const problem = groupApiProblem(request, route.id, { groupEmail: group.email, allowSubmission });
      if (problem) return refuse(res, 403, problem), true;
      const upstream = await fetchImpl(target, {
        method: 'POST', redirect: 'error', signal: signal(30000),
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(request),
      });
      rejected(upstream.status);
      res.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('content-type') ?? 'application/json' });
      res.end(Buffer.from(await upstream.arrayBuffer()));
      return true;
    }

    if (route.kind === 'download') {
      if (req.method !== 'GET') return refuse(res, 405, 'method'), true;
      const accept = url.searchParams.get('accept');
      if ([...url.searchParams.keys()].some(k => k !== 'accept') || (accept && !/^[\w.+-]+\/[\w.+-]+$/.test(accept))) {
        return refuse(res, 400, 'query-not-allowed'), true;
      }
      if (accept) target.searchParams.set('accept', accept);
      const upstream = await fetchImpl(target, {
        redirect: 'error', signal: signal(120000), headers: { Authorization: 'Bearer ' + token },
      });
      const headers = {};
      for (const name of ['content-type', 'content-length', 'content-disposition']) {
        const value = upstream.headers.get(name);
        if (value) headers[name] = value;
      }
      rejected(upstream.status);
      res.writeHead(upstream.status, headers);
      if (upstream.body) await pipeline(upstream.body, res); else res.end();
      return true;
    }

    // upload
    if (req.method !== 'POST') return refuse(res, 405, 'method'), true;
    const type = req.headers['content-type'];
    let body;
    try { body = await readBody(req, uploadLimit); } catch { return refuse(res, 413, 'upload-too-large'), true; }
    const upstream = await fetchImpl(target, {
      method: 'POST', redirect: 'error', signal: signal(120000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': typeof type === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type : 'application/octet-stream' },
      body,
    });
    rejected(upstream.status);
    res.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('content-type') ?? 'application/json' });
    res.end(Buffer.from(await upstream.arrayBuffer()));
    return true;
  }

  return { discover, handle, realSession };
}
