// Demo controls: theme toggle, identity states, and a sign-out handler that cancels the switcher's event.
(function () {
  var root = document.documentElement;
  var sw = document.getElementById('switcher');
  var log = document.getElementById('log');
  var theme = document.getElementById('theme');

  function showTheme() {
    var dark = root.getAttribute('data-theme') === 'dark';
    theme.setAttribute('aria-pressed', String(dark));
  }
  theme.addEventListener('click', function () {
    var next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    root.setAttribute('data-theme', next);
    try { localStorage.setItem('lhd-theme', next); } catch (e) {}
    showTheme();
  });
  showTheme();

  var states = {
    full: { 'data-name': 'Ada Lovelace', 'data-email': 'ada@example.com' },
    email: { 'data-email': 'ada@example.com' },
    anon: { 'data-signed-in': '' },
    out: {}
  };
  function setWho(which) {
    ['data-name', 'data-email', 'data-signed-in'].forEach(function (n) { sw.removeAttribute(n); });
    var s = states[which] || {};
    Object.keys(s).forEach(function (n) { sw.setAttribute(n, s[n]); });
    log.textContent = '';
  }
  document.querySelectorAll('input[name=who]').forEach(function (r) {
    r.addEventListener('change', function () { if (r.checked) setWho(r.value); });
  });

  // An app with a POST/CSRF sign-out handles the event itself and cancels it.
  sw.addEventListener('lhd-switcher:signout', function (e) {
    e.preventDefault();
    document.querySelector('input[value=out]').checked = true;
    setWho('out');
    log.textContent = 'The app received the sign-out event and signed out (demo).';
  });
})();
