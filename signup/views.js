import { teacherSignin } from './teacher-signup.js';
import { bookshelfAccount, bookshelfCss, bookshelfHeader } from './bookshelf-look.js';

const css = `
@font-face{font-family:Bricolage;src:url(/fonts/bricolage-latin.woff2) format("woff2");font-weight:200 800;font-display:swap}
:root{color-scheme:light dark;--paper:#f4f4f1;--card:#fbfbf9;--ink:#1c1f24;--accent:#4e2a84;--soft:#414852;--grid:#4a86cc14}
@media(prefers-color-scheme:dark){:root{--paper:#1b1e23;--card:#272b32;--ink:#e8eaee;--accent:#b48ef0;--soft:#c3c8d0;--grid:#78aae612}}
*{box-sizing:border-box}
body{margin:0;background:linear-gradient(var(--grid) 1px,transparent 1px),linear-gradient(90deg,var(--grid) 1px,transparent 1px),var(--paper);background-size:24px 24px;color:var(--ink);font:1.05rem/1.55 Bricolage,system-ui,sans-serif}
header,main{max-width:38rem;margin:auto;padding-inline:1rem}
header{display:flex;flex-wrap:wrap;justify-content:space-between;gap:.5rem 1rem;padding-top:2rem;font-weight:650}
header nav{display:flex;flex-wrap:wrap;gap:.5rem 1rem}
main{margin-block:clamp(2rem,9vw,5rem)}
section{background:var(--card);padding:clamp(1.25rem,5vw,2.75rem);border-inline-start:5px solid var(--accent);box-shadow:0 14px 38px -24px #17142599}
h1{line-height:1.05;margin:0 0 1rem;font-size:clamp(2rem,6vw,3.05rem);text-wrap:balance}
p,form{margin:0 0 1.25rem}
p:last-child,form:last-child{margin-bottom:0}
a{color:var(--accent);text-underline-offset:4px}
label{display:block;font-weight:700;margin-block:1.15rem .35rem}
input{color:var(--ink);background:var(--paper);border:1px solid var(--soft);border-radius:3px;padding:.6rem .65rem;width:100%;min-width:0;font:inherit}
label.check{display:flex;align-items:flex-start;gap:.55rem;font-weight:400}
input[type=checkbox]{width:1.15rem;height:1.15rem;flex:none;margin:.2rem 0 0;accent-color:var(--accent)}
.address{display:flex;gap:.45rem;align-items:center}
.address span,small{color:var(--soft)}
small{display:block;margin-top:.35rem}
button{margin-top:1.25rem;background:var(--ink);color:var(--paper);border:0;border-radius:3px;padding:.65rem 1rem;font:inherit;font-weight:700;box-shadow:3px 3px 0 var(--accent);cursor:pointer}
:focus-visible{outline:3px solid var(--accent);outline-offset:3px}
h2{font-size:1.35rem;line-height:1.15;margin:2.25rem 0 .75rem;padding-top:1.25rem;border-top:1px solid var(--grid)}
ul{margin:0 0 1rem;padding:0;list-style:none}
li{display:flex;align-items:center;justify-content:space-between;gap:1rem;padding-block:.5rem;border-bottom:1px solid var(--grid)}
button.quiet{margin:0;background:none;color:var(--accent);box-shadow:none;padding:.35rem .5rem;text-decoration:underline;text-underline-offset:4px}
button.provider{display:flex;align-items:center;justify-content:center;gap:.65rem;width:100%;margin:0;background:var(--paper);color:var(--ink);border:1px solid var(--soft);box-shadow:none}
button.provider:disabled{opacity:.6;cursor:default}
button.provider svg{flex:none}
ul.apps li{align-items:baseline}
ul.apps li a{font-weight:700}
ul.apps li span{color:var(--soft);font-size:.9rem;text-align:right}
.sh{color:var(--accent)}
#signin-ui.checking{visibility:hidden;animation:lhd-reveal 0s 2.5s forwards}
@keyframes lhd-reveal{to{visibility:visible}}
[data-state=error]{color:#a4262c}
@media(prefers-color-scheme:dark){[data-state=error]{color:#ff8a80}}
`;

// look: 'bookshelf' for a visitor who came from bookSHelf (bookshelf-look.js). Every other visitor gets the same bytes as before.
export function page(title, body, status = 200, accountLinks = false, { turnstile = false, look = '' } = {}) {
  const dressed = look === 'bookshelf';
  return new Response(`<!doctype html>
<html lang="en"${dressed ? ' class="bookshelf"' : ''}><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} | Left Hand Dev</title><link rel="icon" href="/favicon.svg"><link rel="stylesheet" href="/signup/style.css">
${dressed ? bookshelfHeader(accountLinks) : `<header><a href="/">Left Hand Dev</a>${typeof accountLinks === 'string'
  ? accountLinks
  : accountLinks
  ? '<nav aria-label="Account"><a href="/signup/sign-in">Sign in</a><a href="/signup/forgot">Forgot password?</a></nav>'
  : '<a href="https://login.lefthanddev.com/auth/v1/account">Sign in</a>'}</header>`}
<main><section><h1>${title}</h1>${body}</section></main></html>`, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; style-src 'self'; script-src 'self'" + (turnstile ? ' https://challenges.cloudflare.com' : '') +
        "; font-src 'self'; img-src 'self'; form-action 'self'" + (turnstile ? '; frame-src https://challenges.cloudflare.com' : '') + "; base-uri 'none'; frame-ancestors 'none'",
      'Cache-Control': 'no-store',
      // Native form POSTs need the same-origin Origin header. Keep referrers on this site.
      'Referrer-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex',
    },
  });
}

export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]
  ));
}

// The first "SH" of a product name in the accent colour, as on the home page.
export function brandName(name) {
  const at = name.indexOf('SH');
  if (at < 0) return escapeHtml(name);
  return escapeHtml(name.slice(0, at)) + '<span class="sh">SH</span>' + escapeHtml(name.slice(at + 2));
}

export function rashioSignupAlternative(source, env = {}) {
  if (source !== 'rashio') return '';
  const origin = env.SIGNUP_LOOPBACK === '1' ? 'http://localhost:8789' : 'https://rashio.app';
  return `<p><a href="${origin}/register.html">Create a rāSHio account with a regular email and password instead</a></p>`;
}

export function signupPage(error = '', options = null) {
  if (options) {
    const { source, path, kind, pilot, teacher, teacherValues = {} } = options;
    const alternate = kind === 'personal' ? 'branded' : 'personal';
    const alternateUrl = '/signup/?' + new URLSearchParams({ source, return: path, kind: alternate, ...(pilot ? { pilot: '1' } : {}) });
    const look = source === 'bookshelf' ? 'bookshelf' : '';
    const response = page(teacher ? 'Request teacher access' : look ? 'Create an account' : 'Create a LeftHandDev account', `
${teacher ? '<p>Enter your school details to request teacher access to MyOpenSTEM.</p>' : look ? bookshelfAccount : '<p>Use one account across LeftHandDev apps.</p>'}
${options.inviteOnly ? '<p>Signup is by invitation. Enter the email address your invitation was sent to.</p>' : ''}
${teacher || options.student || (kind === 'personal' && options.brandedByInvitation) ? '' : `<p><a href="${escapeHtml(alternateUrl)}">${kind === 'personal' ? 'Choose a @lefthanddev.com address' : 'Sign up with an email you already own'}</a></p>`}
${error ? `<p role="alert">${escapeHtml(error)}</p>` : ''}
<form method="post" action="/signup">
<input type="hidden" name="source" value="${escapeHtml(source)}">
<input type="hidden" name="return" value="${escapeHtml(path)}">
<input type="hidden" name="kind" value="${kind}">
${options.student ? '<input type="hidden" name="student" value="1">' : ''}
${pilot ? '<input type="hidden" name="pilot" value="1">' : ''}
${kind === 'branded' ? `<label for="name">Choose your address</label>
<div class="address"><input id="name" name="name" autocomplete="username" spellcheck="false" autocapitalize="none" required minlength="3" maxlength="30" aria-describedby="address-domain"><span id="address-domain">@lefthanddev.com</span></div>` : ''}
${teacher ? `<label for="name">Full name</label>
<input id="name" name="name" autocomplete="name" maxlength="101" required value="${escapeHtml(teacherValues.name ?? '')}">
<label for="school">School or college</label>
<input id="school" name="school" autocomplete="organization" maxlength="200" required value="${escapeHtml(teacherValues.school ?? '')}">
<label for="work-email">School email</label>
<input id="work-email" name="work_email" type="email" autocomplete="section-school work email" required maxlength="254" value="${escapeHtml(teacherValues.work_email ?? '')}">
<label for="email">Personal email for sign-in (optional)</label>
<input id="email" name="email" type="email" autocomplete="section-signin home email" maxlength="254" aria-describedby="teacher-email-note" value="${escapeHtml(teacherValues.personalEmail ?? '')}">
<small id="teacher-email-note">Use a personal address if your school filters verification emails. Leave this blank to verify and sign in with your school email.</small>` : `
<label for="email">${kind === 'personal' ? 'Email address' : 'Recovery email'}</label>
<input id="email" name="email" type="email" autocomplete="email" required maxlength="254"${options.student ? ' aria-describedby="email-note"' : ''}>`}
${teacher ? `<label for="directory">Staff directory link (optional)</label>
<input id="directory" name="directory" type="url" maxlength="500" value="${escapeHtml(teacherValues.directory ?? '')}">` : ''}
${options.student ? '<small id="email-note">Use a personal email address, not your school one. School email does not accept messages from us, so a school address could not receive the message that confirms your account or helps you recover it. An account that is never confirmed is removed after about two weeks.</small>' : ''}
<label class="check" for="age13"><input id="age13" name="age13" type="checkbox" value="1" required><span>I&#8217;m 13 or older.${teacher ? '' : ' Younger students join through their teacher with a class code.'}</span></label>
${options.turnstileSiteKey ? `<div class="cf-turnstile" data-sitekey="${escapeHtml(options.turnstileSiteKey)}" data-theme="auto"></div>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>` : ''}
${options.student && look ? '<small>You’ll choose your password on the next screen. Later we email you a link to confirm this address by choosing a new password; you can sign in before then.</small>' : options.student ? '<small>You’ll choose your password on the next screen. We’ll email this address a link to confirm it later by choosing a new password; you can sign in before then. Accounts that are never confirmed are removed after 14 days.</small>' : ''}
<button>${options.student ? 'Create account' : 'Send verification email'}</button></form>
${teacher ? `<p><a href="${teacherSignin}">Sign in if you already have a LeftHandDev account</a></p>` : ''}
${rashioSignupAlternative(source, options)}`, error ? 400 : 200, true, { turnstile: Boolean(options.turnstileSiteKey), look });
    // After the form, the browser goes straight to the set-password page on the login host.
    if (options.student && options.setupOrigin) {
      response.headers.set('Content-Security-Policy',
        response.headers.get('Content-Security-Policy').replace("form-action 'self'", "form-action 'self' " + options.setupOrigin));
    }
    return response;
  }
  return page('Create a LeftHandDev account', `
<p>Use one account to sign in to LeftHandDev apps. Your new address forwards setup and recovery email to an inbox you already use.</p>
<p><a href="https://login.lefthanddev.com/auth/v1/users/register">Sign up with an email you already own</a>.</p>
${error ? `<p role="alert">${error}</p>` : ''}
<form method="post" action="/signup">
<label for="name">Choose your address</label>
<div class="address"><input id="name" name="name" autocomplete="username" spellcheck="false" autocapitalize="none" required minlength="3" maxlength="30" aria-describedby="address-domain"><span id="address-domain">@lefthanddev.com</span></div>
<label for="email">Recovery email</label>
<input id="email" name="email" type="email" autocomplete="email" required maxlength="254">
<small>Use an inbox you can open now.</small>
<label class="check" for="age13"><input id="age13" name="age13" type="checkbox" value="1" required><span>I&#8217;m 13 or older. Younger students join through their teacher with a class code.</span></label>
<button>Send verification email</button></form>`, error ? 400 : 200, true);
}

export const verificationPage = (error = '', status = 200) => page('Verify your email', `
<p>Confirm that you want to create the LeftHandDev account you requested.</p>
${error ? `<p role="alert">${error}</p>` : ''}
<form action="/signup/verify" method="post">
<label for="code">Verification code</label>
<input id="code" name="code" required minlength="64" maxlength="64" pattern="[a-f0-9]{64}" spellcheck="false" autocapitalize="none" autocomplete="off">
<button>Confirm and create account</button></form>
<script src="/signup/verify.js" defer></script>`, status);

export const style = () => new Response(css + bookshelfCss, { headers: { 'Content-Type': 'text/css; charset=utf-8' } });
export const verifyScript = () => new Response(`
const code = location.hash.slice(1);
if (/^[a-f0-9]{64}$/.test(code)) {
  document.getElementById('code').value = code;
  history.replaceState(null, '', location.pathname);
}
`, { headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'X-Content-Type-Options': 'nosniff' } });
