// Stazione FM-1: tiene la pagina e i firmware nel telefono, così funziona anche senza internet.
// Prima la rete (firmware sempre aggiornati), poi la copia salvata.
// (23/12/2026) Le copie delle versioni prima si buttano (restavano tutte, e senza internet usciva la più VECCHIA); i
// firmware (*.fwsc, -res.bin: il nome ha la versione) passano nella copia nuova senza riscaricarli. Gli errori non si salvano.
const CACHE = "stazione-fm1-v122";
const BASE = ["./", "index.html", "stazione.js", "fm1ota.js", "fm1pkg.js", "fm1ports.js", "fm1backup.js", "firmware/elenco.json", "controllo/"];
self.addEventListener("install", (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(BASE.map((u) => new Request(u, { cache: "no-cache" }))))); self.skipWaiting(); });
self.addEventListener("activate", (e) => e.waitUntil((async () => {
  const nuova = await caches.open(CACHE);
  let vivi = null;                                       // i firmware ancora nell'elenco
  try { const L = await (await nuova.match("firmware/elenco.json")).json(); vivi = new Set(L.firmware.flatMap((f) => [f.file, f.risorse])); } catch (_) {}
  for (const k of (await caches.keys()).filter((k) => k.startsWith("stazione-fm1-") && k !== CACHE).reverse()) {
    const c = await caches.open(k);
    for (const r of await c.keys()) {
      const nome = new URL(r.url).pathname.split("/").pop();
      if (/\.fwsc$|-res\.bin$/.test(nome) && (!vivi || vivi.has(nome)) && !(await nuova.match(r))) await nuova.put(r, await c.match(r));
    }
    await caches.delete(k);
  }
  await self.clients.claim();
})()));
self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  e.respondWith(fetch(e.request, e.request.mode === "navigate" ? { cache: "no-cache" } : {})
    .then((r) => { if (r.ok && r.status === 200) { const c = r.clone(); e.waitUntil(caches.open(CACHE).then((k) => k.put(e.request, c)).catch(() => {})); } return r; })
    .catch(async () => (await (await caches.open(CACHE)).match(e.request, { ignoreSearch: true })) || Response.error()));
});
