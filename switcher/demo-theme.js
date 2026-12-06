// Same theme rule as the home page: saved choice, else the system setting. ?theme=dark|light wins (screenshots).
(function () {
  var t = null;
  try { t = new URLSearchParams(location.search).get('theme'); } catch (e) {}
  if (t !== 'light' && t !== 'dark') { try { t = localStorage.getItem('lhd-theme'); } catch (e) {} }
  if (t !== 'light' && t !== 'dark') t = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', t);
})();
