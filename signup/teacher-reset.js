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
import { hex, readForm } from './request.js';
import { MismatchedAccount, firstPartyPage, passwordPage, resetContext, resetRequest, rewriteUser, studentEnabled, withRetries } from './student.js';
import { page } from './views.js';

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRTWXY3469'; // no 0/O/1/I/L/2/5/S/U/V/Z lookalikes (the same set bookSHelf uses)
const CODE_LENGTH = 10;
// Rauthy's own reset link (the token the relay keeps for this code) must outlive the code, so Rauthy's magic_link_pwd_reset is set to 70 minutes
// (its default is 30) and the relay keeps a reset token for 70 minutes. Never raise this above 60 without raising both first.
const LIFETIME = 60 * 60 * 1000;
const SIGNATURE_WINDOW = 60 * 1000;
const PER_STUDENT_PER_DAY = 3;
const PER_TEACHER_PER_HOUR = 30;
const MISSES_ALERT = 1000; // wrong codes in a day across everyone: logged once, never a block (a block would let one visitor lock out everyone)
const REPAIR_WINDOW = 5 * 60 * 1000; // a code may finish a repair of its own only this long after the account was switched off
const REPAIR_CLEANUP = 24 * 3600 * 1000; // a new code finishes an interrupted repair that is at most this old (older ones are only logged)
const RETENTION = 400 * 24 * 3600 * 1000; // the audit trail (teacher, student, time) is kept this long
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

// HMAC under the signing key, not a bare hash: the code is a 45-bit secret, so a copy of this table alone must not be enough to find it.
async function codeHash(env, code) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(env.TEACHER_RESET_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode('lhd-teacher-reset-code:' + code))));
}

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
async function eligibleStudent(env, rauthyId, allowDisabled = false) {
  const signup = await env.SIGNUPS.prepare(
    'SELECT id, recovery_email FROM signups WHERE rauthy_id = ? AND student = 1 AND completed_at IS NOT NULL',
  ).bind(rauthyId).first();
  if (!signup) return null;
  const response = await rauthy(env, '/users/' + encodeURIComponent(rauthyId), 'GET');
  if (!response.ok) return null;
  const user = await response.json();
  if (user.id !== rauthyId || user.email !== signup.recovery_email) return null;
  if (user.enabled !== true && !allowDisabled) return null; // disabled is only expected while an earlier attempt of ours is being repaired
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

  await finishPendingRepairs(env, student).catch(error => console.error('Teacher reset repair failed', error?.message ?? error?.name));
  const signup = await eligibleStudent(env, student);
  if (!signup) return json({ error: 'not eligible' }, 404);

  const now = Date.now();
  // Housekeeping, best effort: the audit trail is kept for RETENTION, wrong-code counters for 30 days.
  await env.SIGNUPS.prepare('DELETE FROM teacher_resets WHERE created_at < ?').bind(now - RETENTION).run().catch(() => {});
  await env.SIGNUPS.prepare('DELETE FROM teacher_reset_misses WHERE day < ?').bind(Math.floor(now / 86400000) - 30).run().catch(() => {});

  const id = crypto.randomUUID();
  const code = newCode();
  // One statement checks both limits and claims the row, so two requests at the same moment cannot both get in under the limit.
  const claimed = await env.SIGNUPS.prepare(`INSERT INTO teacher_resets (id, code_hash, rauthy_id, teacher, created_at, expires_at)
    SELECT ?, ?, ?, ?, ?, ?
    WHERE (SELECT count(*) FROM teacher_resets WHERE rauthy_id = ? AND created_at > ?) < ?
      AND (SELECT count(*) FROM teacher_resets WHERE teacher = ? AND created_at > ?) < ?`)
    .bind(id, await codeHash(env, code), student, teacher, now, now + LIFETIME,
      student, now - 24 * 3600 * 1000, PER_STUDENT_PER_DAY, teacher, now - 3600 * 1000, PER_TEACHER_PER_HOUR).run();
  if (!claimed.meta.changes) return json({ error: 'limit' }, 429);

  // A request that produced no code leaves nothing behind (and does not count against the limits): the row and the reservation go.
  const abandon = async status => {
    await env.SIGNUPS.prepare('DELETE FROM teacher_resets WHERE id = ? AND used_at IS NULL').bind(id).run().catch(() => {});
    await releaseActivation(env, id);
    return json({ error: status >= 500 ? 'unavailable' : 'proof' }, status >= 500 ? 503 : 400);
  };
  try {
    // From now on the relay swallows Rauthy's reset mail for this address. A sign-up receipt or an earlier code that already holds a
    // token does not get in the way, and an earlier code is never touched until this one exists.
    await reserveActivation(env, { id }, signup.recovery_email, 'reset');
  } catch {
    return abandon(503);
  }
  let upstream;
  try {
    upstream = await fetch(env.RAUTHY_URL + '/users/request_reset', {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: signup.recovery_email, pow }),
    });
  } catch {
    return abandon(503);
  }
  if (!upstream.ok) return abandon(upstream.status);

  // Only the newest code works: spend the older ones and free their relay receipts.
  const older = await env.SIGNUPS.prepare('SELECT id FROM teacher_resets WHERE rauthy_id = ? AND id != ? AND used_at IS NULL').bind(student, id).all();
  await env.SIGNUPS.prepare('UPDATE teacher_resets SET used_at = ? WHERE rauthy_id = ? AND id != ? AND used_at IS NULL').bind(now, student, id).run();
  await Promise.all(older.results.map(row => releaseActivation(env, row.id)));
  // The old password must stop working the moment a code exists, so end the student's Rauthy sessions now (bookSHelf ends its own).
  await endSessions(env, student);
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

// Counts wrong codes per day across everyone. It only raises an alarm in the log: blocking on it would let one visitor lock everybody out.
async function noteMiss(env) {
  const day = Math.floor(Date.now() / 86400000);
  const row = await env.SIGNUPS.prepare('INSERT INTO teacher_reset_misses (day, n) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET n = n + 1 RETURNING n')
    .bind(day).first().catch(() => null);
  if (row?.n === MISSES_ALERT) console.warn('Teacher reset: ' + MISSES_ALERT + ' wrong codes typed today, which looks like guessing');
}

async function findCode(env, code) {
  return env.SIGNUPS.prepare(`SELECT r.id, r.rauthy_id, r.used_at, r.repair_at, s.recovery_email, s.confirmed_at, s.source, s.return_path
    FROM teacher_resets r JOIN signups s ON s.rauthy_id = r.rauthy_id AND s.student = 1
    WHERE r.code_hash = ? AND r.expires_at >= ? AND (r.used_at IS NULL OR r.repair_at IS NOT NULL)`)
    .bind(await codeHash(env, code), Date.now()).first();
}

// A previous run saved the password (or was cut short) with the account switched off. Switch it back on, exactly as it was.
async function repair(env, row) {
  await withRetries(() => rewriteUser(env, row.rauthy_id, { verified: row.confirmed_at != null, enabled: true, clearExpiry: false, expectEmail: row.recovery_email }));
  await env.SIGNUPS.prepare('UPDATE teacher_resets SET repair_at = NULL WHERE id = ?').bind(row.id).run();
}

// An attempt that was cut off after switching the account off leaves repair_at set. Without this, the student would stay locked out for good
// once the code expired, because a disabled account cannot be given a new code. Runs when a teacher asks for a new code: it switches the
// account back on (only if it still passes the same fence), clears the mark and logs it. A mark older than REPAIR_CLEANUP is logged only,
// since an administrator may have switched the account off on purpose since then.
async function finishPendingRepairs(env, rauthyId) {
  const stuck = await env.SIGNUPS.prepare('SELECT r.id, r.repair_at, s.confirmed_at, s.recovery_email FROM teacher_resets r JOIN signups s ON s.rauthy_id = r.rauthy_id AND s.student = 1 WHERE r.rauthy_id = ? AND r.repair_at IS NOT NULL').bind(rauthyId).all();
  for (const row of stuck.results) {
    if (Date.now() - row.repair_at > REPAIR_CLEANUP) {
      console.warn('Teacher reset: an interrupted repair is too old to finish by itself', row.id);
      continue;
    }
    if (!await eligibleStudent(env, rauthyId, true)) continue;
    await repair(env, { id: row.id, rauthy_id: rauthyId, confirmed_at: row.confirmed_at, recovery_email: row.recovery_email });
    console.warn('Teacher reset: finished an interrupted repair', row.id);
  }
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
  const code = normaliseCode(fields.get('code'));
  const row = code ? await findCode(env, code) : null;
  if (!row) {
    await noteMiss(env);
    return wrongCode();
  }
  const back = continuation(env, row);
  const returnOrigin = new URL(back.url).origin;
  try {
    // Checked again at every step: the account may have been disabled, given a role or a group, or had its address changed since the
    // code was made. Disabled is only accepted while an earlier attempt of ours is waiting to be repaired.
    if (!await eligibleStudent(env, row.rauthy_id, row.repair_at != null && Date.now() - row.repair_at < REPAIR_WINDOW)) return wrongCode();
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
      // The mark goes in BEFORE the account is switched off: if the write reaches Rauthy but we then see an error, the account is off and
      // the mark is already there, so a later code (or finishPendingRepairs) switches it back on instead of leaving it locked.
      // It is only written when none is set (a double submit must not take over another request's mark) and only OUR mark is ever dropped.
      const ours = Date.now();
      const marked = await env.SIGNUPS.prepare('UPDATE teacher_resets SET repair_at = ? WHERE id = ? AND used_at IS NULL AND repair_at IS NULL').bind(ours, row.id).run();
      if (!marked.meta.changes) return unavailable(); // another request of the same code is in the middle of this step
      const dropMark = () => env.SIGNUPS.prepare('UPDATE teacher_resets SET repair_at = NULL WHERE id = ? AND repair_at = ?').bind(row.id, ours).run()
        .catch(error => console.error('Teacher reset: could not drop a repair mark', row.id, error?.message ?? error?.name));
      // Attempts insist the account is still enabled (an administrator may have switched it off since the check) until a write has actually
      // been SENT. After that a retry may be looking at the account we have just switched off ourselves, so it accepts it.
      let sent = false;
      try {
        await withRetries(() => rewriteUser(env, row.rauthy_id, { ...settings, verified: false, enabled: false, requireEnabled: !sent, onWrite: () => { sent = true; } }));
      } catch (error) {
        // Refused because someone else switched it off: that is not ours to repair, so drop the mark.
        if (error instanceof MismatchedAccount) await dropMark();
        throw error;
      }
    }
    const result = await resetRequest(env, '/users/' + encodeURIComponent(row.rauthy_id) + '/reset', 'PUT',
      { magic_link_id: context.token, password }, { Cookie: context.cookie, 'x-pwd-csrf-token': context.csrf });
    if (!result.ok) {
      if (!proven) await repair(env, row).catch(error => console.error('Teacher reset: could not switch the account back on', row.id, error?.message ?? error?.name)); // it stays marked and the next code finishes it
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
