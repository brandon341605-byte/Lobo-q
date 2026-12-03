/* LOBO-Q service worker · funcionamiento sin conexión */
const VER = "loboq-v1.0.0";
const SHELL = ["./", "./index.html", "./app.js", "./kb.js", "./manifest.webmanifest", "./icon-192.png", "./icon-512.png", "./apple-touch-icon.png", "./lib/pdf.min.js", "./lib/pdf.worker.min.js", "./lib/jszip.min.js"];
self.addEventListener("install", e => { e.waitUntil(caches.open(VER).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener("activate", e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith("loboq-") && k !== VER).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener("fetch", e => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET") return;
  const lib = /cdnjs\.cloudflare\.com|cdn\.jsdelivr\.net|esm\.run|tessdata|unpkg\.com/.test(u.host + u.pathname);
  if (u.origin === location.origin || lib) {
    e.respondWith(caches.match(e.request).then(hit => hit || fetch(e.request).then(res => {
      if (res.ok && (u.origin === location.origin || lib)) { const cp = res.clone(); caches.open(VER).then(c => c.put(e.request, cp)); }
      return res;
    }).catch(() => hit)));
  }
});
