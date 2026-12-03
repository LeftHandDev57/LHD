import { hex, readForm } from './request.js';
import { page } from './views.js';

const path = '/signup/admin';
const accountPath = '/signup/sign-in';
const cookieName = '__Host-lhd-invite-admin';
const signupEmailPattern = /^[a-z0-9_!#$%&'*+/=?^`{|}~-]+(?:\.[a-z0-9_!#$%&'*+/=?^`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
export function validSignupEmail(email) {
  return email.length <= 254 && email.split('@')[0].length <= 64 &&
    signupEmailPattern.test(email) && !email.endsWith('@lefthanddev.com');
}

const encoder = new TextEncoder();
const random = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const base64 = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const unbase64 = value => Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
const adminPage = (title, body, status = 200) => page(title, body, status, true);
const denied = () => adminPage('Invite access denied', '<p>Sign in with the LeftHandDev account authorized to send invitations.</p>', 403);

async function key(env) {
  return crypto.subtle.importKey('raw', encoder.encode(env.LHD_INVITE_SESSION_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

async function seal(env, data) {
  const payload = base64(encoder.encode(JSON.stringify(data)));
  const mac = await crypto.subtle.sign('HMAC', await key(env), encoder.encode(payload));
  return payload + '.' + base64(new Uint8Array(mac));
}

async function session(request, env) {
  const cookie = request.headers.get('Cookie')?.match(/(?:^|;\s*)__Host-lhd-invite-admin=([\w-]+)\.([\w-]+)(?:;|$)/);
  if (!cookie) return null;
  try {
    const [,payload,mac] = cookie;
    if (!await crypto.subtle.verify('HMAC', await key(env), unbase64(mac), encoder.encode(payload))) return null;
    const data = JSON.parse(new TextDecoder().decode(unbase64(payload)));
    return data.exp > Date.now() ? data : null;
  } catch {
    return null;
  }
}

function redirect(url, value, seconds) {
  return new Response(null, {
    status: 303,
    headers: {
      Location: url,
      'Cache-Control': 'no-store',
      'Set-Cookie': `${cookieName}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${seconds}`,
    },
  });
}

async function sendInvite(env, email) {
  const now = Date.now();
  const result = await env.SIGNUPS.prepare(`INSERT INTO signup_invites (email, expires_at, sent_at)
    VALUES (?, ?, ?) ON CONFLICT(email) DO UPDATE SET expires_at = excluded.expires_at,
    sent_at = excluded.sent_at WHERE signup_invites.sent_at < ?`)
    .bind(email, now + 7 * 86400000, now, now - 60000).run();
  if (!result.meta.changes) return adminPage('Invitation already sent', '<p>Wait a minute before resending.</p><p><a href="/signup/admin">Back to invitations</a></p>', 429);
  try {
    await env.EMAIL.send({
      from: { email: 'auth@lefthanddev.com', name: 'LeftHandDev' },
      to: email,
      subject: 'Your LeftHandDev invitation',
      text: `You’re invited to create a LeftHandDev account. Open ${env.SITE_ORIGIN}/signup and use the email address that received this invitation. The invitation expires in seven days.`,
    });
  } catch {
    await env.SIGNUPS.prepare('DELETE FROM signup_invites WHERE email = ? AND sent_at = ?').bind(email, now).run();
    throw new Error('Invite email delivery failed');
  }
  return adminPage('Invitation sent', '<p><a href="/signup/admin">Send another invitation</a></p>');
}

export async function handleInviteAdmin(request, env, url) {
  if (url.origin !== env.SITE_ORIGIN) return null;
  const fromHome = request.method === 'GET' && url.pathname === accountPath && url.searchParams.get('from') === 'home';
  const status = url.pathname === path + '/status';
  if (!fromHome && !status && ![path, path + '/login', path + '/callback'].includes(url.pathname)) return null;
  const configured = env.LHD_INVITE_ADMIN_SUB && env.LHD_INVITE_OIDC_CLIENT && env.LHD_INVITE_SESSION_KEY?.length >= 32;
  if (status) {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { Allow: 'GET' } });
    const current = configured ? await session(request, env) : null;
    const expiresAt = current && current.sub === env.LHD_INVITE_ADMIN_SUB ? current.exp : null;
    return Response.json({ expiresAt }, { headers: { 'Cache-Control': 'private, no-store' } });
  }
  if (!configured) {
    if (fromHome) return null;
    return new Response('Not found', { status: 404 });
  }
  let stage = 'session';
  try {
    const current = await session(request, env);
    const callback = env.SITE_ORIGIN + path + '/callback';
    if (fromHome || (request.method === 'GET' && url.pathname === path + '/login')) {
      const verifier = random();
      const state = random();
      const challenge = base64(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(verifier))));
      const query = new URLSearchParams({
        client_id: env.LHD_INVITE_OIDC_CLIENT, response_type: 'code', scope: 'openid',
        redirect_uri: callback, state, code_challenge: challenge, code_challenge_method: 'S256',
      });
      const issuer = env.SETUP_ORIGIN ? env.SETUP_ORIGIN + '/auth/v1' : env.RAUTHY_URL;
      return redirect(issuer + '/oidc/authorize?' + query, await seal(env, { state, verifier, fromHome, exp: Date.now() + 600000 }), 600);
    }
    if (request.method === 'GET' && url.pathname === path + '/callback') {
      const code = url.searchParams.get('code');
      if (!current?.state || current.state !== url.searchParams.get('state') || !code) return denied();
      stage = 'token exchange';
      const token = await fetch(env.RAUTHY_URL + '/oidc/token', {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000),
        body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: env.LHD_INVITE_OIDC_CLIENT, redirect_uri: callback, code_verifier: current.verifier }),
      });
      if (!token.ok) return denied();
      const { access_token: accessToken } = await token.json();
      if (!accessToken) return denied();
      stage = 'user info';
      const info = await fetch(env.RAUTHY_URL + '/oidc/userinfo', {
        headers: { Authorization: 'Bearer ' + accessToken }, redirect: 'manual', signal: AbortSignal.timeout(8000),
      });
      if (!info.ok) return denied();
      if ((await info.json()).sub !== env.LHD_INVITE_ADMIN_SUB) {
        return current.fromHome ? redirect(accountPath, '', 0) : denied();
      }
      return redirect(current.fromHome ? '/' : path, await seal(env, { sub: env.LHD_INVITE_ADMIN_SUB, exp: Date.now() + 1800000 }), 1800);
    }
    if (url.pathname !== path) return denied();
    const authorized = current?.sub === env.LHD_INVITE_ADMIN_SUB;
    if (request.method === 'GET') return authorized ? adminPage('Send a signup invitation', `
<form method="post" action="${path}">
<label for="invite-email">Invitee email address</label>
<input id="invite-email" name="email" type="email" required maxlength="254">
<button>Send invitation</button></form>
<form method="post" action="${path}"><button name="signout" value="1">Sign out</button></form>`)
      : adminPage('LeftHandDev invitations', '<p><a href="/signup/admin/login">Sign in to manage invitations</a></p>');
    if (request.method !== 'POST' || !authorized || request.headers.get('Origin') !== env.SITE_ORIGIN) return denied();
    const form = await readForm(request);
    if (form?.get('signout') === '1') return redirect(path, '', 0);
    const email = form?.get('email')?.trim().toLowerCase() ?? '';
    if (!validSignupEmail(email)) return adminPage('Enter a valid email', '<p><a href="/signup/admin">Try again</a></p>', 400);
    const limit = await env.SIGNUP_LIMIT.limit({ key: 'invite-admin:' + current.sub });
    if (!limit.success) return adminPage('Too many invitations', '<p>Wait a minute and try again.</p>', 429);
    return await sendInvite(env, email);
  } catch (error) {
    console.error('Invite console error', stage, error?.name);
    return adminPage('Invitations temporarily unavailable', '<p><a href="/signup/admin">Try again</a></p>', 503);
  }
}
