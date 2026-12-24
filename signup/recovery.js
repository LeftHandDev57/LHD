import { bookshelfLook } from './bookshelf-look.js';
import { readForm, sha256 } from './request.js';
import { page } from './views.js';

const path = '/signup/forgot';
const generic = 'If an account uses that email address, you’ll receive a password reset link.';
const emailPattern = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

export const recoveryEnabled = env => env.FIRST_PARTY_SIGNUP === '1' && env.LHD_PASSWORD_RECOVERY === '1';

const script = `
const form = document.querySelector('#recovery');
const status = document.querySelector('#recovery-status');
const button = form.querySelector('button');
const hash = new TextEncoder();
const post = (path, body) => fetch(path, {method: 'POST', body});

async function solve(challenge) {
  const difficulty = Number(challenge.split(':')[1]);
  if (!/^1:\\d{2}:\\d+:/.test(challenge) || difficulty < 10 || difficulty > 22) throw new Error();
  const until = Date.now() + 25000;
  const bytes = Math.floor(difficulty / 8);
  const bits = difficulty % 8;
  for (let counter = 0; Date.now() < until; counter += 64) {
    const batch = Array.from({length: 64}, (_, i) => challenge + (counter + i));
    const digests = await Promise.all(batch.map(value => crypto.subtle.digest('SHA-256', hash.encode(value))));
    const match = digests.findIndex(digest => {
      const data = new Uint8Array(digest);
      return data.slice(0, bytes).every(byte => byte === 0) && (bits === 0 || data[bytes] >> (8 - bits) === 0);
    });
    if (match >= 0) return batch[match];
  }
  throw new Error();
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  button.disabled = true;
  status.textContent = 'Requesting a reset link…';
  try {
    const challenge = await post('/signup/forgot/challenge');
    if (!challenge.ok) throw new Error();
    const pow = await solve(await challenge.text());
    const payload = new URLSearchParams({email: form.elements.email.value, pow});
    const result = await post('/signup/forgot', payload);
    if (!result.ok) throw new Error();
    status.textContent = await result.text();
    form.hidden = true;
  } catch {
    status.textContent = 'The request could not be completed. Wait a moment and try again.';
    button.disabled = false;
  }
});
`;

const response = (body, status = 200, type = 'text/plain; charset=utf-8') =>
  new Response(body, { status, headers: { 'Cache-Control': 'no-store', 'Content-Type': type, 'X-Content-Type-Options': 'nosniff' } });

export async function handleRecovery(request, env, url) {
  if (![env.SITE_ORIGIN, env.SETUP_ORIGIN].includes(url.origin) ||
      ![path, path + '.js', path + '/challenge'].includes(url.pathname)) return null;
  if (!recoveryEnabled(env)) return page('Password recovery is temporarily unavailable', '', 503);
  if (request.method === 'GET' && url.pathname === path) {
    const view = page('Forgot password?', `
<p>Enter the email you use to sign in to LeftHandDev.</p>
<form id="recovery" method="post" action="${path}">
<label for="email">Email address</label>
<input id="email" name="email" type="email" autocomplete="email" maxlength="254" required>
<button>Send reset link</button></form>
<p id="recovery-status" role="status"></p>
<noscript>Enable JavaScript to request a password reset link.</noscript>
<script src="/signup/forgot.js" defer></script>`, 200, true, { look: bookshelfLook(url.searchParams) });
    const csp = view.headers.get('Content-Security-Policy');
    view.headers.set('Content-Security-Policy', csp + "; connect-src 'self'");
    return view;
  }
  if (request.method === 'GET' && url.pathname === path + '.js') {
    return response(script, 200, 'text/javascript; charset=utf-8');
  }
  if (request.method !== 'POST' || request.headers.get('Origin') !== url.origin) return response('Use the LeftHandDev recovery page.', 403);
  const challenge = url.pathname === path + '/challenge';
  if (!challenge && url.pathname !== path) return response('Not found', 404);
  try {
    const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
    const visitor = await env.SIGNUP_LIMIT.limit({ key: (challenge ? 'forgot-proof:' : 'forgot-request:') + ip });
    if (!visitor.success) return response('Try again in a minute.', 429);
    let payload;
    if (!challenge) {
      const form = await readForm(request);
      if (!form) return response('Invalid request.', 400);
      const email = form.get('email')?.trim().toLowerCase() ?? '';
      const pow = form.get('pow') ?? '';
      if (email.length > 254 || !emailPattern.test(email) || pow.length > 512 || !/^1:\d{2}:/.test(pow)) return response('Invalid request.', 400);
      const key = await sha256(email);
      const recipient = await env.RECOVERY_LIMIT.limit({ key: 'forgot:' + key });
      if (!recipient.success) return response(generic);
      payload = { email, pow };
    }
    const upstream = await fetch(env.RAUTHY_URL + (challenge ? '/pow' : '/users/request_reset'), {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000),
      ...(payload ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) } : {}),
    });
    if (challenge) return upstream.ok ? response(await upstream.text()) : response('Recovery is temporarily unavailable.', 503);
    if (upstream.status >= 500) return response('Recovery is temporarily unavailable.', 503);
    // Rauthy sends only to eligible accounts. Keep the response identical for all recipients.
    return response(generic);
  } catch {
    return response('Recovery is temporarily unavailable.', 503);
  }
}
