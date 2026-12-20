// Stazione FM-1: tiene la pagina e i firmware nel telefono, così funziona anche senza internet.
// Prima la rete (firmware sempre aggiornati), poi la copia salvata.
const CACHE = "stazione-fm1-v108";
self.addEventListener("install", (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(["./", "index.html", "stazione.js", "fm1ota.js", "fm1pkg.js", "fm1ports.js", "fm1backup.js", "firmware/elenco.json", "controllo/"]))); self.skipWaiting(); });
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  e.respondWith(fetch(e.request, e.request.mode === "navigate" ? { cache: "no-cache" } : {}).then((r) => { const c = r.clone(); caches.open(CACHE).then((k) => k.put(e.request, c)); return r; })
    .catch(() => caches.match(e.request, { ignoreSearch: true })));
});
