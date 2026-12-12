// Teacher-started student password reset. Off unless LHD_STUDENT_SIGNUP=1 AND LHD_TEACHER_RESET=1 AND a signing key exists.
//
// A teacher in bookSHelf asks for a one-time code for a student. bookSHelf checks that the teacher owns the class, then calls
// /signup/teacher-reset/start here with a signed request. This Worker (not bookSHelf) decides whether the account may be reset:
// only a row this Worker made for a student, whose Rauthy user has no roles and no groups, is enabled, and still has the address
// it was made with. The reset mail Rauthy then writes is swallowed by the activation relay (the address is reserved first), so
// nothing is mailed to anyone and a wrong address no longer matters. The student types the code on /signup/reset and chooses a
// password; the reset token, its cookie and csrf value never leave this server.
//
// The code is a bearer password for one hour, so: only its hash is stored, there are per-visitor and per-day limits on wrong
// codes, a newer code replaces an older one, and every request is recorded (teacher, student, time) in teacher_resets.
import { activationToken, releaseActivation, reserveActivation } from './activation-relay.js';
import { continuation } from './destination.js';
import { rauthy } from './provision.js';
import { readForm, sha256 } from './request.js';
import { firstPartyPage, passwordPage, resetContext, resetRequest, rewriteUser, studentEnabled, withRetries } from './student.js';
import { page } from './views.js';

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRTWXY3469'; // no 0/O/1/I/L/2/5/S/U/V/Z lookalikes (the same set bookSHelf uses)
const CODE_LENGTH = 10;
const LIFETIME = 60 * 60 * 1000;
const SIGNATURE_WINDOW = 60 * 1000;
const PER_STUDENT_PER_DAY = 3;
const PER_TEACHER_PER_HOUR = 30;
const MISSES_PER_DAY = 3000;
const startPath = '/signup/teacher-reset/start';
const challengePath = '/signup/teacher-reset/challenge';
const resetPath = '/signup/reset';
const encoder = new TextEncoder();

export const teacherResetEnabled = env => studentEnabled(env) && env.LHD_TEACHER_RESET === '1' &&
  typeof env.TEACHER_RESET_KEY === 'string' && env.TEACHER_RESET_KEY.length >= 32;

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
});

// ---- codes -----------------------------------------------------------------------------------------------

export function newCode(random = crypto.getRandomValues.bind(crypto)) {
  const limit = 256 - (256 % CODE_ALPHABET.length); // no modulo bias
  let code = '';
  while (code.length < CODE_LENGTH) {
    for (const byte of random(new Uint8Array(16))) {
      if (byte < limit && code.length < CODE_LENGTH) code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
    }
  }
  return code;
}

export const formatCode = code => code.slice(0, 5) + '-' + code.slice(5);

export function normaliseCode(raw) {
  const code = String(raw ?? '').toUpperCase().replace(/[\s-]/g, '');
  return code.length === CODE_LENGTH && [...code].every(character => CODE_ALPHABET.includes(character)) ? code : null;
}

const codeHash = code => sha256('lhd-teacher-reset:' + code);

// ---- signed calls from bookSHelf --------------------------------------------------------------------------

async function signatureValid(request, env, path, raw) {
  const time = request.headers.get('X-LHD-Time') ?? '';
  const signature = request.headers.get('X-LHD-Signature') ?? '';
  if (!/^\d{13}$/.test(time) || !/^[a-f0-9]{64}$/.test(signature)) return false;
  if (Math.abs(Date.now() - Number(time)) > SIGNATURE_WINDOW) return false;
  const key = await crypto.subtle.importKey('raw', encoder.encode(env.TEACHER_RESET_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const bytes = Uint8Array.from(signature.match(/../g), pair => parseInt(pair, 16));
  return crypto.subtle.verify('HMAC', key, bytes, encoder.encode(time + '.' + path + '.' + raw));
}

async function signedBody(request, env, path) {
  const raw = await request.text();
  if (raw.length > 2048) return null;
  return await signatureValid(request, env, path, raw) ? raw : null;
}

async function challenge(request, env) {
  if (await signedBody(request, env, challengePath) === null) return json({ error: 'refused' }, 401);
  const upstream = await fetch(env.RAUTHY_URL + '/pow', { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000) });
  if (!upstream.ok) return json({ error: 'unavailable' }, 503);
  return new Response(await upstream.text(), { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
}

// The fence. Everything here is decided from this Worker's own rows and Rauthy's own record, never from what bookSHelf says.
async function eligibleStudent(env, rauthyId) {
  const signup = await env.SIGNUPS.prepare(
    'SELECT id, recovery_email FROM signups WHERE rauthy_id = ? AND student = 1 AND completed_at IS NOT NULL',
  ).bind(rauthyId).first();
  if (!signup) return null;
  const response = await rauthy(env, '/users/' + encodeURIComponent(rauthyId), 'GET');
  if (!response.ok) return null;
  const user = await response.json();
  if (user.id !== rauthyId || user.email !== signup.recovery_email || user.enabled !== true) return null;
  if ((Array.isArray(user.roles) && user.roles.length) || (Array.isArray(user.groups) && user.groups.length)) return null;
  return signup;
}

async function start(request, env) {
  const raw = await signedBody(request, env, startPath);
  if (raw === null) return json({ error: 'refused' }, 401);
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return json({ error: 'invalid' }, 400);
  }
  const student = body?.student;
  const teacher = body?.teacher;
  const pow = body?.pow;
  if (typeof student !== 'string' || !/^[A-Za-z0-9]{8,64}$/.test(student) ||
      typeof teacher !== 'string' || !/^[\w.@:-]{1,80}$/.test(teacher) ||
      typeof pow !== 'string' || pow.length > 512 || !/^1:\d{2}:/.test(pow)) return json({ error: 'invalid' }, 400);

  const signup = await eligibleStudent(env, student);
  if (!signup) return json({ error: 'not eligible' }, 404);

  const now = Date.now();
  const [perStudent, perTeacher] = await Promise.all([
    env.SIGNUPS.prepare('SELECT count(*) AS n FROM teacher_resets WHERE rauthy_id = ? AND created_at > ?').bind(student, now - 24 * 3600 * 1000).first(),
    env.SIGNUPS.prepare('SELECT count(*) AS n FROM teacher_resets WHERE teacher = ? AND created_at > ?').bind(teacher, now - 3600 * 1000).first(),
  ]);
  if (perStudent.n >= PER_STUDENT_PER_DAY || perTeacher.n >= PER_TEACHER_PER_HOUR) return json({ error: 'limit' }, 429);

  // The address is held by the sign-up receipt (24 hours) or an earlier reset; the relay keeps one row per address.
  const earlier = await env.SIGNUPS.prepare('SELECT id FROM teacher_resets WHERE rauthy_id = ? AND created_at > ?')
    .bind(student, now - 25 * 3600 * 1000).all();
  await Promise.all([signup.id, ...earlier.results.map(row => row.id)].map(id => releaseActivation(env, id)));

  const id = crypto.randomUUID();
  const code = newCode();
  try {
    await reserveActivation(env, { id }, signup.recovery_email); // from now on the relay swallows Rauthy's reset mail for this address
  } catch {
    return json({ error: 'unavailable' }, 503);
  }
  await env.SIGNUPS.prepare(
    'INSERT INTO teacher_resets (id, code_hash, rauthy_id, teacher, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).bind(id, await codeHash(code), student, teacher, now, now + LIFETIME).run();

  const failed = async status => {
    await env.SIGNUPS.prepare('UPDATE teacher_resets SET used_at = ? WHERE id = ? AND used_at IS NULL').bind(Date.now(), id).run().catch(() => {});
    await releaseActivation(env, id);
    return json({ error: status >= 500 ? 'unavailable' : 'proof' }, status >= 500 ? 503 : 400);
  };
  let upstream;
  try {
    upstream = await fetch(env.RAUTHY_URL + '/users/request_reset', {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: signup.recovery_email, pow }),
    });
  } catch {
    return failed(503);
  }
  if (!upstream.ok) return failed(upstream.status);

  // Only the newest code works.
  await env.SIGNUPS.prepare('UPDATE teacher_resets SET used_at = ? WHERE rauthy_id = ? AND id != ? AND used_at IS NULL').bind(now, student, id).run();
  return json({ code: formatCode(code), expires_at: now + LIFETIME });
}

// ---- the student's page -----------------------------------------------------------------------------------

const wrongCode = (status = 400) => page('That code did not work',
  `<p>That code did not work. Check it and try again, or ask your teacher for a new one. A code works once and only for one hour.</p>
<p><a href="${resetPath}">Enter a code</a></p>`, status);

const unavailable = (status = 503) => page('Reset is not ready',
  '<p>The reset is not ready yet. Wait a moment and try again, or ask your teacher for a new code.</p>', status);

const codePage = () => page('Reset your password', `
<p>Enter the code your teacher gave you. It works once and only for one hour.</p>
<form method="post" action="${resetPath}">
<input type="hidden" name="action" value="code">
<label for="code">Reset code</label>
<input id="code" name="code" required minlength="10" maxlength="16" autocomplete="off" autocapitalize="characters" spellcheck="false">
<button>Continue</button></form>`);

async function noteMiss(env) {
  const day = Math.floor(Date.now() / 86400000);
  await env.SIGNUPS.prepare('INSERT INTO teacher_reset_misses (day, n) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET n = n + 1').bind(day).run().catch(() => {});
}

async function missesToday(env) {
  const row = await env.SIGNUPS.prepare('SELECT n FROM teacher_reset_misses WHERE day = ?').bind(Math.floor(Date.now() / 86400000)).first().catch(() => null);
  return row?.n ?? 0;
}

async function findCode(env, code) {
  return env.SIGNUPS.prepare(`SELECT r.id, r.rauthy_id, r.used_at, r.repair_at, s.recovery_email, s.confirmed_at, s.source, s.return_path
    FROM teacher_resets r JOIN signups s ON s.rauthy_id = r.rauthy_id AND s.student = 1
    WHERE r.code_hash = ? AND r.expires_at >= ? AND (r.used_at IS NULL OR r.repair_at IS NOT NULL)`)
    .bind(await codeHash(code), Date.now()).first();
}

// A previous run saved the password (or was cut short) with the account switched off. Switch it back on, exactly as it was.
async function repair(env, row) {
  await withRetries(() => rewriteUser(env, row.rauthy_id, { verified: row.confirmed_at != null, enabled: true, clearExpiry: false, expectEmail: row.recovery_email }));
  await env.SIGNUPS.prepare('UPDATE teacher_resets SET repair_at = NULL WHERE id = ?').bind(row.id).run();
}

async function endSessions(env, rauthyId) {
  try {
    await rauthy(env, '/sessions/' + encodeURIComponent(rauthyId), 'DELETE');
  } catch {
    // best effort: the new password still works and the old sessions are short-lived
  }
}

async function resetPost(request, env) {
  const fields = await readForm(request, 4096);
  const action = fields?.get('action');
  if (!fields || (action !== 'code' && action !== 'teacher-password')) return wrongCode();
  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
  if (!(await env.SIGNUP_LIMIT.limit({ key: 'teacher-reset:' + ip })).success) {
    return page('Too many tries', '<p>Wait a minute and try again.</p>', 429);
  }
  if (await missesToday(env) >= MISSES_PER_DAY) {
    return page('Too many wrong codes today', '<p>Too many wrong codes were typed today. Ask your teacher to try again tomorrow.</p>', 429);
  }
  const code = normaliseCode(fields.get('code'));
  const row = code ? await findCode(env, code) : null;
  if (!row) {
    await noteMiss(env);
    return wrongCode();
  }
  const back = continuation(env, row);
  const returnOrigin = new URL(back.url).origin;
  try {
    if (row.repair_at) {
      await repair(env, row);
      if (row.used_at) return new Response(null, { status: 303, headers: { Location: back.url, 'Cache-Control': 'no-store' } });
    }
    const context = await resetContext(env, { id: row.id, rauthy_id: row.rauthy_id });
    if (!context) return unavailable();
    if (action === 'code') return passwordPage(code, context.policy, returnOrigin, '', 'teacher-password', resetPath);

    const password = fields.get('password');
    if (typeof password !== 'string' || !password || password.length > 256 || password !== fields.get('confirm')) {
      return passwordPage(code, context.policy, returnOrigin, 'Enter matching passwords to continue.', 'teacher-password', resetPath);
    }
    // Rauthy marks the email verified when a reset finishes. For an account that never proved its address, switch it off first
    // and put it back unverified afterwards, so no sign-in can ever carry a token that says "verified" (the same rule as sign-up).
    const proven = row.confirmed_at != null;
    const settings = { expectEmail: row.recovery_email, clearExpiry: false };
    if (!proven) {
      await withRetries(() => rewriteUser(env, row.rauthy_id, { ...settings, verified: false, enabled: false }));
      await env.SIGNUPS.prepare('UPDATE teacher_resets SET repair_at = ? WHERE id = ? AND used_at IS NULL').bind(Date.now(), row.id).run();
    }
    const result = await resetRequest(env, '/users/' + encodeURIComponent(row.rauthy_id) + '/reset', 'PUT',
      { magic_link_id: context.token, password }, { Cookie: context.cookie, 'x-pwd-csrf-token': context.csrf });
    if (!result.ok) {
      if (!proven) await repair(env, row).catch(() => {}); // on failure it stays marked and the next visit finishes it
      if (result.status === 400 || result.status === 406) {
        return passwordPage(code, context.policy, returnOrigin, 'Choose a password that meets the account password requirements.', 'teacher-password', resetPath);
      }
      return result.status >= 500 ? unavailable() : wrongCode(410);
    }
    await env.SIGNUPS.prepare('UPDATE teacher_resets SET used_at = ? WHERE id = ?').bind(Date.now(), row.id).run();
    if (!proven) await repair(env, row);
    await releaseActivation(env, row.id);
    await endSessions(env, row.rauthy_id);
    return new Response(null, { status: 303, headers: { Location: back.url, 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('Teacher reset needs attention', row.id, error?.message ?? error?.name);
    return firstPartyPage('Reset is not finished', `<p>Your new password may be saved. Try signing in. If that fails, <a href="${resetPath}">enter the code again</a> or ask your teacher for a new one.</p>`, 503);
  }
}

// Called from the main handler. Returns null for anything that is not ours.
export async function handleTeacherReset(request, env, url) {
  if (!teacherResetEnabled(env) || url.origin !== env.SITE_ORIGIN) return null;
  if (url.pathname === startPath || url.pathname === challengePath) {
    if (request.method !== 'POST') return null;
    try {
      return await (url.pathname === startPath ? start(request, env) : challenge(request, env));
    } catch (error) {
      console.error('Teacher reset request failed', error?.name);
      return json({ error: 'unavailable' }, 503);
    }
  }
  if (url.pathname !== resetPath) return null;
  if (request.method === 'GET') return codePage();
  if (request.method !== 'POST') return null;
  if (request.headers.get('Origin') !== url.origin) return new Response('This form must be submitted from LeftHandDev.', { status: 403 });
  try {
    return await resetPost(request, env);
  } catch {
    return unavailable();
  }
}
