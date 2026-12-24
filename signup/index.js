import { handleInviteAdmin, validSignupEmail } from './invite-admin.js';
import { handleRecovery } from './recovery.js';
import { brandedAccountUrl, brandedLoginEnabled, handleSignin } from './signin.js';
import { reserveActivation } from './activation-relay.js';
import { destination } from './destination.js';
import { hex, readForm, sha256 } from './request.js';
import { handleSetup } from './setup.js';
import { handleStudentConfirm, handleStudentSetup, startStudentSignup, studentRequested } from './student.js';
import { handleTeacherReset } from './teacher-reset.js';
import { isTeacherSignup, teacherSignin, teacherSignupEnabled, teacherSignupFields, validTeacherSignupFields } from './teacher-signup.js';
import { AddressUnavailable, assertRauthyAddressAvailable, createRauthyAccount, ensureAlias } from './provision.js';
import { escapeHtml, page, rashioSignupAlternative, signupPage, style, verificationPage, verifyScript } from './views.js';

const reserved = new Set('abuse account accounts admin administrator auth billing contact help hostmaster info lefthanddev lhd-signup-service login mail no-reply noreply postmaster root security signup support webmaster www'.split(' '));
const namePattern = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;
const lifetime = 30 * 60 * 1000;
const leaseDuration = 90 * 1000;
const generic = 'We couldn’t finish that request. Try again in a moment.';
const signupPaused = (status = 200, source = '', env = {}) => page('Public signup is paused',
  '<p>Already have a LeftHandDev account? You can still sign in.</p>' + rashioSignupAlternative(source, env), status, true);
const inviteRequired = () => page('Invitation required',
  '<p>Use the email address that received your LeftHandDev invitation.</p><p><a href="/signup">Back to signup</a></p>', 403, true);
const verificationInbox = (message, teacher, look = '') => page('Check your inbox', `<p>${message}</p>` +
  (teacher ? '<p>If you don’t see the verification email, check your Junk or Spam folder for a message from auth@lefthanddev.com.</p>' : ''), 200, false, { look });
const inviteInbox = (teacher, look) => verificationInbox('If this email address has an invitation, you’ll receive a verification email.', teacher, look);

function signupMode(env) {
  const mode = env.LHD_PUBLIC_SIGNUP;
  return mode === '1' || mode === 'invite' ? mode : '0';
}

// In public mode (LHD_PUBLIC_SIGNUP=1) anyone may sign up with an email address they already own.
// A @lefthanddev.com address is different: it creates a real forwarding address on our mail
// server, so it stays by invitation unless LHD_OPEN_BRANDED_SIGNUP=1 is set deliberately.
const brandedNeedsInvite = env => signupMode(env) === '1' && env.LHD_OPEN_BRANDED_SIGNUP !== '1';

// Open signup also needs a Cloudflare Turnstile check, so a script can't make us email strangers or
// fill the accounts list. It is skipped only when LHD_TURNSTILE_OPTIONAL=1 (tests); production never sets it.
const turnstileRequired = env => signupMode(env) === '1' && env.LHD_TURNSTILE_OPTIONAL !== '1';
const SIGNUP_FORM_LIMIT = 8192; // a Turnstile token alone can be about 2 KB

async function turnstilePassed(env, request, fields) {
  const token = fields.get('cf-turnstile-response') ?? '';
  if (!token || token.length > 4096) return false;
  try {
    const answer = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token, remoteip: request.headers.get('CF-Connecting-IP') ?? '' }),
      signal: AbortSignal.timeout(5000),
    });
    return answer.ok && (await answer.json()).success === true;
  } catch {
    return false; // fail closed: if Cloudflare can't be reached, nobody signs up
  }
}

async function invited(env, email) {
  if ((env.LHD_SIGNUP_INVITED_EMAILS ?? '').split(',').some(address => address.trim().toLowerCase() === email)) return true;
  return Boolean(await env.SIGNUPS.prepare('SELECT 1 FROM signup_invites WHERE email = ? AND expires_at > ?')
    .bind(email, Date.now()).first());
}
const unavailable = () => page('Address unavailable', '<p>Choose another LeftHandDev address or sign in to an existing account.</p><p><a href="/signup">Back to signup</a></p>', 409);

function signupOptions(env, fields) {
  if (env.FIRST_PARTY_SIGNUP !== '1' ||
      (env.FIRST_PARTY_CANARY_EMAIL && fields.get('pilot') !== '1')) return null;
  const target = destination(fields.get('source'), fields.get('return'));
  const teacher = target.source === 'myopenstem' && target.path === '/requestteacher.php' && teacherSignupEnabled(env);
  return { ...target, pilot: Boolean(env.FIRST_PARTY_CANARY_EMAIL), SIGNUP_LOOPBACK: env.SIGNUP_LOOPBACK, inviteOnly: signupMode(env) === 'invite', brandedByInvitation: brandedNeedsInvite(env), turnstileSiteKey: turnstileRequired(env) ? (env.TURNSTILE_SITE_KEY ?? '') : '', ...studentOptions(env, fields), teacher, kind: !teacher && fields.get('kind') === 'branded' ? 'branded' : 'personal' };
}

// Student sign-up mode (LHD_STUDENT_SIGNUP): the form carries the flag only when every condition holds.
function studentOptions(env, fields) {
  const student = studentRequested(env, fields, fields.get('kind') === 'branded' ? 'branded' : 'personal');
  return { student, setupOrigin: student ? env.SETUP_ORIGIN : undefined };
}

const addressOf = signup => signup.kind === 'personal' ? signup.recovery_email : signup.name + '@lefthanddev.com';

async function sendVerification(env, request, fields) {
  const options = signupOptions(env, fields);
  const kind = options?.kind ?? 'branded';
  const look = options?.source === 'bookshelf' ? 'bookshelf' : '';
  const name = (fields.get('name') ?? '').trim().toLowerCase();
  const enteredEmail = (fields.get('email') ?? '').trim().toLowerCase();
  const teacher = options?.teacher ? teacherSignupFields(fields) : null;
  // Forms opened before the school email field was added used email for both purposes.
  const personalEmail = teacher && fields.has('work_email') ? enteredEmail : '';
  const email = teacher ? (personalEmail || teacher.work_email) : enteredEmail;
  if (teacher) options.teacherValues = { ...teacher, personalEmail };
  const oneEmail = Boolean(options && env.LHD_ONE_EMAIL_SIGNUP === '1' &&
    (!env.LHD_ONE_EMAIL_CANARY_EMAILS || env.LHD_ONE_EMAIL_CANARY_EMAILS.split(',').includes(email)));
  if (options?.pilot && email !== env.FIRST_PARTY_CANARY_EMAIL) {
    return signupPage('Use the email address reserved for this pilot.', options);
  }
  // Accounts are for people 13 and older (privacy policy, "Students and children"); younger students
  // use class codes through their teacher.
  if (fields.get('age13') !== '1') {
    return signupPage('Confirm that you are 13 or older to create a LeftHandDev account.', options);
  }
  if (kind === 'branded' && (name.length < 3 || name.length > 30 || !namePattern.test(name) || reserved.has(name))) {
    return signupPage('Enter an available name with 3–30 letters, digits, periods or hyphens.', options);
  }
  if (teacher && !validSignupEmail(teacher.work_email)) {
    return signupPage('Enter your school email address.', options);
  }
  if (!validSignupEmail(email)) {
    return signupPage(teacher ? 'Enter a valid personal email address for sign-in.' : 'Enter an email address you already own outside lefthanddev.com.', options);
  }
  if (teacher && !validTeacherSignupFields(teacher)) {
    return signupPage('Enter your name and school or college. If you include a staff directory link, use an HTTPS address.', options);
  }
  if (signupMode(env) === 'invite' && !(await invited(env, email))) {
    return inviteInbox(teacher, look);
  }
  if (kind === 'branded' && brandedNeedsInvite(env) && !(await invited(env, email))) {
    return signupPage('A @lefthanddev.com address is by invitation. Sign up with an email you already own instead.', options);
  }
  if (turnstileRequired(env)) {
    // Before the rate limits and before any mail: a bot must not be able to use up a victim's per-address limit.
    if (!env.TURNSTILE_SECRET) return page('Signup temporarily unavailable', `<p>${generic}</p>`, 503);
    if (!(await turnstilePassed(env, request, fields))) {
      return signupPage('Please complete the check below and send the form again.', options);
    }
  }
  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
  const emailDigest = await sha256(email);
  const [visitor, recipient] = await Promise.all([
    env.SIGNUP_LIMIT.limit({ key: ip }),
    env.RECOVERY_LIMIT.limit({ key: emailDigest }),
  ]);
  if (!visitor.success || !recipient.success) {
    return page('Too many requests', '<p>Wait a minute and <a href="/signup">try again</a>.</p>', 429);
  }
  if (options?.student) return await startStudentSignup(env, fields, email);

  const code = hex(crypto.getRandomValues(new Uint8Array(32)));
  const id = crypto.randomUUID();
  const now = Date.now();
  await env.SIGNUPS.prepare('DELETE FROM signups WHERE verified_at IS NULL AND expires_at < ?').bind(now).run();
  if (teacher) {
    await env.SIGNUPS.prepare('UPDATE signups SET teacher_request = NULL WHERE teacher_request IS NOT NULL AND expires_at < ?')
      .bind(now).run();
  }
  const extraColumns = (options ? ', kind, source, return_path' : '') + (oneEmail ? ', one_email' : '') + (teacher ? ', teacher_request' : '');
  const extraParams = (options ? ', ?, ?, ?' : '') + (oneEmail ? ', 1' : '') + (teacher ? ', ?' : '');
  const details = options ? [kind, options.source, options.path] : [];
  if (teacher) details.push(JSON.stringify(teacher));
  const signupName = kind === 'personal' ? email : name;
  const inserted = await env.SIGNUPS.prepare(`INSERT INTO signups
    (id, token_hash, name, recovery_email, expires_at${extraColumns})
    SELECT ?, ?, ?, ?, ?${extraParams} WHERE (SELECT count(*) FROM signups
      WHERE recovery_email = ? AND verified_at IS NULL) < 3`)
    .bind(id, await sha256(code), signupName, email, now + lifetime, ...details, email).run();
  if (!inserted.meta.changes) {
    if (signupMode(env) === 'invite') return inviteInbox(teacher, look);
    return verificationInbox('Use the verification email already sent to this address.', teacher, look);
  }

  try {
    await env.EMAIL.send({
      from: { email: oneEmail ? 'auth@lefthanddev.com' : 'contact@lefthanddev.com', name: 'LeftHandDev' },
      to: email,
      subject: 'Verify your LeftHandDev account',
      text: `Confirm your request for ${kind === 'personal' ? email : name + '@lefthanddev.com'}:\n\n${env.SITE_ORIGIN}/signup/verify#${code}\n\nThis link expires in 30 minutes. Verification code: ${code}\n\nIf you didn’t request an account, you can ignore this email.`,
    });
  } catch {
    await env.SIGNUPS.prepare('DELETE FROM signups WHERE id = ? AND verified_at IS NULL').bind(id).run();
    return page('Email delivery failed', '<p>We couldn’t send the verification email. <a href="/signup">Try again</a>.</p>', 502);
  }
  return signupMode(env) === 'invite' ? inviteInbox(teacher, look)
    : verificationInbox('Open the verification email to continue creating your account.', teacher, look);
}

function finish(env, signup, code) {
  if (signup.one_email === 1) {
    if (signup.completed_at && !isTeacherSignup(signup)) return page('Account setup complete', '<p>Sign in to your LeftHandDev account.</p>');
    return new Response(null, {
      status: 303,
      headers: { Location: env.SETUP_ORIGIN + '/signup/setup#verified.' + code, 'Cache-Control': 'no-store' },
    });
  }
  return page('Set up your new login', `<p>Your account address is <strong>${escapeHtml(addressOf(signup))}</strong>.</p>
<p>Check your recovery inbox for the LeftHandDev setup email. Open it and choose a password or passkey for your account.</p>`);
}

function verificationView(env, error = '', status = 200) {
  const response = verificationPage(error, status);
  if (env.SETUP_ORIGIN) {
    const setup = new URL(env.SETUP_ORIGIN);
    if (setup.protocol === 'https:' && setup.origin === env.SETUP_ORIGIN) {
      const csp = response.headers.get('Content-Security-Policy');
      response.headers.set('Content-Security-Policy',
        csp.replace("form-action 'self'", "form-action 'self' " + setup.origin));
    }
  }
  return response;
}

async function confirm(env, fields) {
  const code = (fields.get('code') ?? '').trim();
  if (!/^[a-f0-9]{64}$/.test(code)) return verificationView(env, 'Enter the code from your email.', 400);
  const hash = await sha256(code);
  const now = Date.now();
  const lookup = env.SIGNUPS.prepare('SELECT * FROM signups WHERE token_hash = ? AND expires_at >= ?').bind(hash, now);
  const existing = await lookup.first();
  if (signupMode(env) === '0' && !existing?.rauthy_id) return signupPaused(403);
  const inviteOnly = signupMode(env) === 'invite';
  if (inviteOnly && !existing?.rauthy_id && (!existing || !(await invited(env, existing.recovery_email)))) return inviteRequired();
  if (existing?.kind === 'branded' && !existing.rauthy_id && brandedNeedsInvite(env) &&
      !(await invited(env, existing.recovery_email))) return inviteRequired();
  if (!existing) {
    return page('Verification link expired', '<p><a href="/signup">Start signup again</a> to get a new link.</p>', 410);
  }
  if (existing.rauthy_id) return finish(env, existing, code);

  const lease = crypto.randomUUID();
  const result = await env.SIGNUPS.prepare(`UPDATE OR IGNORE signups SET
    verified_at = coalesce(verified_at, ?), expires_at = max(expires_at, ?), lease = ?, lease_until = ?
    WHERE id = ? AND rauthy_id IS NULL AND (lease_until IS NULL OR lease_until < ?)
    AND (? = 0 OR NOT EXISTS (SELECT 1 FROM signups AS previous
      WHERE previous.recovery_email = ? AND previous.id <> ? AND previous.rauthy_id IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM signups AS pending
        WHERE pending.recovery_email = ? AND pending.id <> ? AND pending.lease_until >= ?))`)
    .bind(now, now + 24 * 60 * 60 * 1000, lease, now + leaseDuration, existing.id, now,
      Number(inviteOnly), existing.recovery_email, existing.id, existing.recovery_email, existing.id, now).run();
  if (!result.meta.changes) {
    const current = await lookup.first();
    if (current?.rauthy_id) return finish(env, current, code);
    if (current?.lease_until >= now) return verificationView(env, 'Account setup is in progress. Try again in a moment.', 409);
    return unavailable();
  }

  let stage = 'Rauthy address check';
  try {
    const address = addressOf(existing);
    await assertRauthyAddressAvailable(env, address);
    if (existing.kind !== 'personal' && !existing.alias_id) {
      stage = 'forwarding address';
      const aliasId = await ensureAlias(env, existing);
      await env.SIGNUPS.prepare('UPDATE signups SET alias_id = ? WHERE id = ? AND lease = ?')
        .bind(aliasId, existing.id, lease).run();
    }
    if (existing.one_email === 1) {
      stage = 'activation reservation';
      await reserveActivation(env, existing, address);
    }
    stage = 'Rauthy account creation';
    const accountId = await createRauthyAccount(env, address);
    await env.SIGNUPS.prepare('UPDATE signups SET rauthy_id = ? WHERE id = ? AND lease = ?')
      .bind(accountId, existing.id, lease).run();
    return finish(env, existing, code);
  } catch (error) {
    if (error instanceof AddressUnavailable && !existing.alias_id) {
      await env.SIGNUPS.prepare('DELETE FROM signups WHERE id = ? AND lease = ? AND alias_id IS NULL')
        .bind(existing.id, lease).run();
      if (isTeacherSignup(existing)) {
        return page('You already have a LeftHandDev account',
          `<p><a href="${teacherSignin}">Sign in to request teacher access</a></p>`);
      }
      return unavailable();
    }
    const reason = error instanceof Error &&
      /^(Rauthy ((lookup|account creation) failed: \d+|service key missing)|Stalwart (request failed: \d+|rejected x:\w+\/\w+|did not create the forwarding address)|LeftHandDev mail domain is missing)$/.test(error.message)
      ? error.message : error?.name;
    console.error('Signup provisioning needs attention', existing.id, stage, reason);
    return verificationView(env, generic, 503);
  } finally {
    await env.SIGNUPS.prepare('UPDATE signups SET lease = NULL, lease_until = NULL WHERE id = ? AND lease = ?')
      .bind(existing.id, lease).run();
  }
}

const accountPaths = {
  '/signup/sign-in': '/auth/v1/account',
};

function accountRedirect(env, path) {
  const url = env.SETUP_ORIGIN || env.RAUTHY_URL;
  const authOrigin = URL.canParse(url) ? new URL(url) : null;
  if (authOrigin?.protocol !== 'https:') return page('Account service unavailable', '<p>Try again in a moment.</p>', 503);
  return new Response(null, {
    status: 302,
    headers: { Location: authOrigin.origin + path, 'Cache-Control': 'no-store' },
  });
}

export default {
  async fetch(request, env) {
    const { pathname, origin, searchParams } = new URL(request.url);
    const admin = await handleInviteAdmin(request, env, new URL(request.url));
    if (admin) return admin;
    const signin = await handleSignin(request, env, new URL(request.url));
    if (signin) return signin;
    const proxyPrefix = '/signup/_activation';
    const activationProxy = env.FIRST_PARTY_SIGNUP === '1' && origin === env.SITE_ORIGIN &&
      pathname.startsWith(proxyPrefix + '/');
    if (env.FIRST_PARTY_SIGNUP === '1' && (origin === env.SETUP_ORIGIN || activationProxy)) {
      const path = activationProxy ? pathname.slice(proxyPrefix.length) : pathname;
      if (path === '/signup/style.css') return style();
      const setupRequest = activationProxy
        ? new Request(env.SETUP_ORIGIN + path + new URL(request.url).search, request)
        : request;
      const student = await handleStudentSetup(setupRequest, env);
      if (student) return student;
      const setup = await handleSetup(setupRequest, env);
      if (setup) return setup;
      if (activationProxy) {
        const recovery = await handleRecovery(setupRequest, env, new URL(setupRequest.url));
        if (recovery) return recovery;
      }
    }
    const recovery = await handleRecovery(request, env, new URL(request.url));
    if (recovery) return recovery;
    const confirmation = await handleStudentConfirm(request, env, new URL(request.url));
    if (confirmation) return confirmation;
    const teacherReset = await handleTeacherReset(request, env, new URL(request.url));
    if (teacherReset) return teacherReset;
    if (request.method === 'GET') {
      if (Object.hasOwn(accountPaths, pathname) && (origin === env.SITE_ORIGIN || origin === env.SETUP_ORIGIN)) {
        if (brandedLoginEnabled(env)) return new Response(null, { status: 302, headers: { Location: brandedAccountUrl(env), 'Cache-Control': 'no-store' } });
        return accountRedirect(env, accountPaths[pathname]);
      }
      if (pathname === '/signup/' || pathname === '/signup') {
        return signupMode(env) === '0'
          ? signupPaused(200, searchParams.get('source'), env)
          : signupPage('', signupOptions(env, searchParams));
      }
      if (pathname === '/signup/style.css') return style();
      if (pathname === '/signup/verify.js') return verifyScript();
      if (pathname === '/signup/verify') return verificationView(env);
    }
    if (request.method === 'POST' && ['/signup', '/signup/verify'].includes(pathname)) {
      if (origin !== env.SITE_ORIGIN || request.headers.get('Origin') !== origin) {
        return new Response('This form must be submitted from LeftHandDev.', { status: 403 });
      }
      if (pathname === '/signup' && signupMode(env) === '0') return signupPaused(403);
      try {
        const fields = await readForm(request, pathname === '/signup' ? SIGNUP_FORM_LIMIT : undefined);
        if (!fields) return new Response('Invalid form submission.', { status: 400 });
        if (pathname === '/signup') return await sendVerification(env, request, fields);
        return await confirm(env, fields);
      } catch {
        return page('Signup temporarily unavailable', `<p>${generic}</p>`, 503);
      }
    }
    return new Response('Not found', { status: 404 });
  },
};
