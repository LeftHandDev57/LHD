// Download progress for the ~43 MB MailCraft program, kept in Cache Storage so repeat visits start in seconds.
// Installed before Trunk's module script runs; the module awaits lhdWasmSource() instead of fetching the file itself.
window.lhdWasmSource = (url, rawSize) => {
  const bar = document.querySelector('#lhd-progress');
  const label = document.querySelector('#lhd-progress-label');
  const note = document.querySelector('#lhd-progress-note');
  const set = (text, percent) => {
    if (text) label.textContent = text;
    if (typeof percent === 'number') { bar.hidden = false; bar.value = percent; }
  };
  const address = new URL(url, location.href).href;
  let storage = null;
  try { storage = window.caches ? caches.open('lhd-mailcraft') : null; } catch { storage = null; }
  return Promise.resolve(storage).catch(() => null).then(cache => Promise.resolve(cache?.match(address)).catch(() => null).then(hit => {
    if (hit) { set('Starting mail…'); return hit; }
    set('Downloading mail', 0);
    if (note) note.hidden = false;
    return fetch(address).then(response => {
      if (!response.ok || !response.body) throw new Error('download ' + response.status);
      const reader = response.body.getReader();
      let received = 0;
      let last = -1;
      const stream = new ReadableStream({
        pull: controller => reader.read().then(({ done, value }) => {
          if (done) { set('Starting mail…', 100); controller.close(); return; }
          received += value.byteLength;
          const percent = Math.min(99, Math.floor(received * 100 / rawSize));
          if (percent !== last) { last = percent; set(null, percent); }
          controller.enqueue(value);
        }),
        cancel: reason => reader.cancel(reason),
      });
      const result = new Response(stream, { headers: { 'Content-Type': 'application/wasm' } });
      if (cache) {
        cache.put(address, result.clone())
          .then(() => cache.keys())
          .then(keys => Promise.all(keys.filter(key => key.url !== address).map(key => cache.delete(key))))
          .catch(() => {});
      }
      return result;
    });
  })).catch(() => url);
};
