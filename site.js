// Shared script for the front-door pages: the light/dark toggle (same storage key as the home page)
// and the footer year. The theme itself is applied by a tiny inline script in each page's <head>.
(() => {
  const root = document.documentElement;
  const toggle = document.getElementById('theme-toggle');
  const year = document.getElementById('year');
  if (year) year.textContent = new Date().getFullYear();
  if (!toggle) return;
  const paint = () => {
    const dark = root.dataset.theme === 'dark';
    toggle.querySelector('.tt-label').textContent = dark ? 'Light' : 'Dark';
    toggle.setAttribute('aria-label', dark ? 'Switch to light mode' : 'Switch to dark mode');
  };
  paint();
  toggle.addEventListener('click', () => {
    const next = root.dataset.theme === 'dark' ? 'light' : 'dark';
    root.dataset.theme = next;
    try { localStorage.setItem('lhd-theme', next); } catch (e) {}
    paint();
  });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', event => {
    let saved = null;
    try { saved = localStorage.getItem('lhd-theme'); } catch (e) {}
    if (!saved) { root.dataset.theme = event.matches ? 'dark' : 'light'; paint(); }
  });
})();
