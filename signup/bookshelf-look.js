// The look of bookSHelf (https://oerbookshelf.app) for the sign-in and sign-up pages of a visitor who came from there, so a student
// does not think the browser took them to another site. Looks only: the forms, their scripts and what happens to an account are the
// same for every app. Nobody else sees it: page() writes class="bookshelf" on <html> only when it is told to, and every rule below starts there.
//
// The login host passes only a fixed list of files on to this Worker, so there are no new addresses: the rules travel in
// /signup/style.css and the mark is drawn in the page.

const bookshelfOrigin = 'https://oerbookshelf.app';

// The exact origin, never a name that looks like it. hw.oerbookshelf.app is MyOpenSTEM, another app.
export function cameFromBookshelf(redirectUri) {
  return URL.canParse(redirectUri ?? '') && new URL(redirectUri).origin === bookshelfOrigin;
}

// The way back to the right look on a page that has no other sign of where the visitor came from.
export const bookshelfLook = searchParams => searchParams.get('for') === 'bookshelf' ? 'bookshelf' : '';

export const bookshelfAccount = '<p class="who">LeftHandDev makes bookSHelf and looks after your account.</p>';

const mark = '<svg viewBox="0 0 64 64" width="30" height="30" aria-hidden="true" focusable="false"><g transform="matrix(.1321978 0 0 .13111688 -33.561975 -29.495803) matrix(.96462141 0 0 .97986867 13.928463 9.436953)"><ellipse fill="#fff" cx="499.7" cy="469" rx="250.9" ry="249.1"/><path fill="#4e6e8e" stroke="#4e6e8e" stroke-width="4.4" d="m 491.2,667.1 c -3.1,-1.4 -25.7,-10.5 -50.3,-20.3 -24.6,-9.8 -54.8,-21.9 -67.1,-26.9 -26.6,-10.7 -33,-13.2 -48.3,-19 l -11.6,-4.3 -0.4,-27 c -0.5,-32.9 -0.2,-48.2 0.9,-49.3 0.7,-0.7 13.9,4.2 41.1,15.2 l 7.2,2.9 0.5,13.1 c 0.5,13.2 2.8,18.7 7.8,18.7 1.2,0 5.2,1.3 8.9,3 3.7,1.6 11.4,4.8 17.2,7 5.7,2.2 18.3,7.2 27.9,11.2 9.6,4 18.1,6.6 18.8,5.9 0.7,-0.7 1.1,-12.1 0.9,-25.4 l -0.4,-24.1 -53.5,-21.1 -53.5,-21.1 -11.6,-14.8 -11.6,-14.8 0.4,-65.7 0.4,-65.7 13.6,5.5 c 7.5,3 15.7,6.4 18.4,7.6 7.4,3.3 35.2,14.3 50.3,19.9 7.5,2.8 14.3,5.6 15.2,6.2 0.9,0.6 4.5,2 8,3.1 3.5,1.1 10.9,4 16.5,6.5 5.6,2.5 10.7,4.5 11.5,4.5 4.3,0 41.5,16.9 45.8,20.8 l 3.4,3.2 6.1,-4 c 3.4,-2.2 10.8,-5.9 16.5,-8.2 5.7,-2.3 13.4,-5.5 17,-7.1 3.6,-1.6 8.5,-3.4 10.8,-3.9 l 4.2,-1 v 46.9 46.9 l 5.2,-0.8 c 4.6,-0.7 32.7,-11.6 39.9,-15.5 1.5,-0.8 3.5,-1.5 4.3,-1.5 0.9,0 5.4,-1.7 10,-3.8 4.6,-2.1 11.8,-5.2 16,-7 l 7.6,-3.3 V 411.8 363.8 l 10.8,-4.2 c 5.9,-2.3 12.9,-5.2 15.6,-6.3 9.7,-4.1 22,-8.7 23.4,-8.7 0.8,0 1.4,56.1 1.4,126.3 0,69.4 -0.2,126.3 -0.4,126.3 -0.9,0 -17.2,6.3 -32.3,12.4 -8.7,3.6 -16.5,6.5 -17.2,6.5 -0.7,0 -1.3,-22.7 -1.3,-50.4 0,-30.7 -0.6,-50.8 -1.5,-51.4 -1.3,-0.8 -40.6,13.5 -57.6,20.9 -3.1,1.4 -9.5,4 -14.4,5.8 l -8.8,3.4 -0.8,52.5 -0.8,52.5 -25.6,10.2 c -14.1,5.6 -26.3,10.1 -27.2,10.1 -0.9,-0 -4.1,-1.1 -7.2,-2.5 z m 6.4,-151.9 v -20.3 l -22,-8.3 c -12.1,-4.6 -23.9,-9.1 -26.3,-10 -4.2,-1.6 -4.3,-2.1 -4.8,-15.7 l -0.5,-14 -22.4,-8.8 c -12.3,-4.8 -24.7,-9.8 -27.5,-11 -13.4,-5.7 -26.7,-10.1 -28.7,-9.3 -1.8,0.7 -2.1,5.5 -1.8,24.1 0.5,27.4 -4,22.5 35.6,37.7 24.6,9.4 45.8,17.7 54.3,21.4 1.8,0.7 6.4,2.4 10.3,3.8 7.9,2.7 8.3,3.1 21.4,19.3 5.1,6.3 9.9,11.4 10.7,11.4 0.9,0 1.5,-8.4 1.5,-20.3 z m 14.5,-123.7 c 14.9,-19 45.3,-44.6 70.5,-59.3 24.6,-14.4 74.2,-34.9 78.3,-32.4 1.3,0.7 0.6,9.3 -2.3,27.7 -1.5,9.7 -2,10.7 -5.9,11.6 -2.3,0.5 -10,2.6 -17,4.7 -41.7,12.2 -80.2,28 -117.1,48.1 l -11.7,6.4 z m -29.8,3.7 c -1.9,-1.8 -17.1,-9.9 -32.9,-17.7 -18.8,-9.2 -52.7,-22.3 -76.4,-29.7 -30.6,-9.5 -28.7,-8.5 -28.7,-15.9 0,-3.5 -0.9,-11.3 -1.9,-17.3 -1.1,-6.1 -1.5,-11.5 -1,-12 1.8,-1.8 28.5,7.4 48,16.6 26.4,12.5 60.7,36.6 77.9,54.8 10.7,11.3 19.7,22.6 18,22.6 -0.8,0 -2.2,-0.6 -3,-1.4 z"/></g></svg>';

export const bookshelfHeader = links => `<header><a class="brand" href="${bookshelfOrigin}/">${mark}<span>bookSHelf</span></a>${typeof links === 'string' ? links : links
  ? `<nav aria-label="Account"><a href="${bookshelfOrigin}/auth/login">Sign in</a></nav>` : ''}</header>`;

// The mark of a passkey: a person and a key.
export const passkeyMark = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false" fill="currentColor"><circle cx="9.5" cy="7" r="4"/><path d="M2 19.5C2 15.6 5 13 9.5 13c1.3 0 2.5.2 3.5.6a5 5 0 0 0 1.5 4.9v1z"/><path d="M18 11a3.5 3.5 0 0 0-1.4 6.7v3.8l1.6 1.5 2.3-2.3-1.3-1.3 1.3-1.3-1.1-1.1A3.5 3.5 0 0 0 18 11zm0 2a1.1 1.1 0 1 1 0 2.2 1.1 1.1 0 0 1 0-2.2z"/></svg>';

// Added to the end of /signin/app.js for this look only: the password can be read before it is sent. The button is made here because
// it does nothing without a script, and because the sign-in script takes the form's first button for its own.
export const revealScript = `
{
  const field = document.querySelector('#password');
  const show = Object.assign(document.createElement('button'), {type: 'button', className: 'reveal', textContent: 'Show'});
  const set = open => {
    field.type = open ? 'text' : 'password';
    show.textContent = open ? 'Hide' : 'Show';
    show.setAttribute('aria-label', open ? 'Hide password' : 'Show password');
  };
  set(false);
  show.addEventListener('click', () => { set(field.type === 'password'); field.focus(); });
  field.form.addEventListener('submit', () => set(false));
  field.after(show);
}
`;

export const bookshelfCss = `
.bookshelf{--paper:#f5f4ed;--card:#fffefa;--ink:#141413;--accent:#3d5a80;--soft:#5f5e58;--rule:#d1cfc5;--line:#8b8778;--on:#faf9f5;--grid:#d1cfc5}
@media(prefers-color-scheme:dark){.bookshelf{--paper:#1a1a18;--card:#23221f;--ink:#ece7d9;--accent:#89a9c8;--soft:#c4bfb1;--rule:#45433c;--line:#8a8678;--on:#15191e;--grid:#45433c}}
.bookshelf body{background:var(--paper);font:400 18px/1.45 Charter,"Bitstream Charter",Georgia,serif}
.bookshelf header{box-sizing:border-box;flex-wrap:nowrap;align-items:center;max-width:none;min-height:57px;margin:0;padding:0 20px;border-bottom:1px solid var(--rule);font-weight:600}
.bookshelf header a{display:inline-flex;align-items:center;min-height:44px;text-decoration:none}
.bookshelf header a:hover{text-decoration:underline}
.bookshelf .brand{gap:9px;color:var(--ink);font-size:21px}
.bookshelf main{max-width:482px;margin-block:clamp(1.25rem,7vh,3.5rem) 3rem}
.bookshelf section{padding:32px 40px;border:1px solid var(--rule);border-radius:6px;box-shadow:none}
.bookshelf h1{margin-bottom:.5rem;font-size:34px;font-weight:600;line-height:1.15;text-align:center}
.bookshelf .who{color:var(--soft);text-align:center;text-wrap:balance}
.bookshelf label{margin-block:1rem .3rem;font-weight:600}
.bookshelf label.check{font-weight:400}
.bookshelf label.check input{width:22px;height:22px}
.bookshelf input:not([type=checkbox]){min-height:50px;border-color:var(--line);border-radius:4px;background:var(--card)}
.bookshelf small{font-size:16px;line-height:1.4}
.bookshelf button{display:block;width:100%;min-height:50px;border-radius:4px;background:var(--accent);color:var(--on);box-shadow:none;font-weight:600}
.bookshelf button:disabled{opacity:.7}
.bookshelf button.provider,.bookshelf button.plain{display:flex;align-items:center;justify-content:center;gap:.65rem;margin:0;border:1px solid var(--line);background:var(--card);color:var(--ink)}
.bookshelf button.quiet{background:none;color:var(--accent)}
.bookshelf .secret{position:relative}
.bookshelf .secret input{padding-right:5rem}
.bookshelf button.reveal{position:absolute;inset:3px 3px 3px auto;width:auto;min-width:64px;min-height:44px;margin:0;padding:0 14px;background:none;color:var(--accent);font-weight:600;text-decoration:underline;text-underline-offset:3px}
.bookshelf .other{display:grid;gap:10px;margin:1rem 0 0}
.bookshelf .other .or{display:flex;align-items:center;gap:14px;color:var(--soft)}
.bookshelf .or::before,.bookshelf .or::after{content:'';flex:1;border-top:1px solid var(--rule)}
.bookshelf .other p{margin:0}
.bookshelf .forgot{margin:.4rem 0 0;text-align:center}
.bookshelf .forgot a,.bookshelf .new a{display:inline-block;padding-block:10px}
.bookshelf .new{margin:.75rem 0 0;color:var(--soft);text-align:center}
.bookshelf form>small+label.check{margin-top:1.1rem}
.bookshelf label.check+small{margin-top:1rem}
.bookshelf #signin-status:empty{display:none}
.bookshelf #signin-status{margin:1rem 0 0;text-align:center}
.bookshelf [role=alert]{padding:.6rem .8rem;border:1px solid var(--line);border-radius:4px;font-weight:600}
.bookshelf :focus-visible{outline-offset:2px}
@media(max-width:520px){.bookshelf header{padding-inline:12px}.bookshelf section{padding:24px 20px}.bookshelf h1{font-size:28px}}
`;
