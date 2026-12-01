// SPDX-License-Identifier: MPL-2.0
// Stazione FM-1: scegli un firmware, la pagina salva le scene di quello che c'è, carica il nuovo e rimette le sue scene.
// Usa i moduli di fm1-base (Charles Vestal e altri, MPL-2.0): fm1ota.js (caricamento), fm1pkg.js (pacchetti),
// fm1ports.js (porte), fm1backup.js (backup e ripristino, tolto da web/backup/index.html).
import { Updater } from "./fm1ota.js";
import { productOf, logicalImage } from "./fm1pkg.js";
import { makePB } from "./fm1backup.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const IS_OTA = (id) => /^ota-/i.test(id.model);

// una coppia di porte MIDI con la coda dei SysEx (come in fm1-base)
class Link {
  constructor(input, output) {
    this.input = input; this.output = output; this.q = []; this.waiter = null;
    input.onmidimessage = (ev) => {
      if (ev.data[0] !== 0xF0) return;
      this.q.push(Array.from(ev.data));
      if (this.waiter) { const w = this.waiter; this.waiter = null; w(); }
    };
  }
  get lost() { return this.input.state === "disconnected" || this.output.state === "disconnected"; }
  send(bytes) { try { this.output.send(bytes); return true; } catch (_) { return false; } }
  drain() { this.q.length = 0; }
  async read(ms) {
    if (!this.q.length) {
      let tm;
      await Promise.race([new Promise((r) => { this.waiter = r; }), new Promise((r) => { tm = setTimeout(r, Math.max(ms, 0)); })]);
      clearTimeout(tm);
      this.waiter = null;
    }
    return this.q.shift() || null;
  }
  close() { this.input.onmidimessage = null; }
}

// ---- le scene salvate nel telefono (IndexedDB), una per famiglia: l'ultima vince ----
const DB = "stazione-fm1", STORE = "scene";
function db() {
  return new Promise((ok, ko) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => ok(r.result);
    r.onerror = () => ko(r.error);
  });
}
async function sceneSave(key, rec) {
  const d = await db();
  return new Promise((ok, ko) => { const t = d.transaction(STORE, "readwrite"); t.objectStore(STORE).put(rec, key); t.oncomplete = ok; t.onerror = () => ko(t.error); });
}
async function sceneGet(key) {
  const d = await db();
  return new Promise((ok, ko) => { const r = d.transaction(STORE).objectStore(STORE).get(key); r.onsuccess = () => ok(r.result || null); r.onerror = () => ko(r.error); });
}

// ---- stato e messaggi ----
let LIST = null, access = null, busy = false;
function say(html, kind = "") { const s = $("stato"); s.innerHTML = html; s.dataset.kind = kind; }
function bar(v) { const b = $("barra"); b.hidden = v == null; if (v != null) b.value = v; }
function log(t) { const l = $("diario"); l.textContent += t + "\n"; l.scrollTop = l.scrollHeight; }
function setBusy(on) { busy = on; document.querySelectorAll("button[data-fw], #leggi").forEach((b) => { b.disabled = on; }); }

async function midi() {
  if (!navigator.requestMIDIAccess) throw new Error("Questo browser non ha il MIDI per le pagine web. Apri la pagina in Chrome (su Android) o in Chrome o Edge sul computer.");
  if (!access) {
    try { access = await navigator.requestMIDIAccess({ sysex: true }); if (!access.onstatechange) watchPlug(access); }
    catch (_) { throw new Error("Il MIDI con SysEx non è stato permesso. Permettilo nelle impostazioni del sito (il lucchetto nella barra dell'indirizzo) e riprova."); }
  }
  return access;
}
const famOf = (identity) => {
  for (const [k, f] of Object.entries(LIST.famiglie)) if (identity && identity.startsWith(f.id)) return { key: k, ...f };
  return null;
};
const fwOf = (identity) => LIST.firmware.find((f) => f.product === identity) || null;
const pbOf = (fam) => makePB({ name: fam.nome, id: fam.id, magic: fam.magic, version: fam.version, ext: fam.ext });

// che cosa gira ora sull'FM-1 -> l'identità ("FM-1_48035100"), o null
async function chi(up) {
  const dev = await up.findAny((id) => !IS_OTA(id));
  if (!dev) return null;
  dev.link.close();
  return dev.id.text;
}

function dateText(ms) { return new Date(ms).toLocaleString("it-IT", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }); }

async function showNow(identity) {
  const fw = fwOf(identity), fam = famOf(identity);
  $("ora").textContent = identity ? (fw ? `${fw.nome} ${fw.versione}` : fam ? `${fam.nome} (${identity})` : identity) : "nessun FM-1 trovato";
  document.querySelectorAll(".fw").forEach((c) => c.classList.toggle("attuale", !!fw && c.dataset.product === fw.product));
}

// ---- le scene: copia dal FM-1 ----
async function backupNow(acc, fam) {
  const pb = pbOf(fam);
  say(`Copio le scene di ${esc(fam.nome)} nel telefono&hellip;`);
  bar(0); $("barra").removeAttribute("value");
  const dev = await pb.find(acc, (i, o) => new Link(i, o));
  try {
    const { image, flags } = await pb.backup(dev.link, (n) => { $("dettaglio").textContent = `${n.toLocaleString("it-IT")} byte ricevuti`; });
    await sceneSave(fam.key, { image, when: Date.now(), from: dev.id, playing: !!(flags & 1) });
    log(`scene di ${fam.nome}: ${image.length} byte (${pb.summary(pb.parse(image).objs)})`);
    return image;
  } finally { dev.link.close(); bar(null); $("dettaglio").textContent = ""; }
}

// ---- le scene: rimesse sul FM-1 (lo chiede sullo schermo: SEL sì, HOME no) ----
async function restoreNow(acc, fam, rec) {
  const pb = pbOf(fam);
  say(`Rimetto le scene di ${esc(fam.nome)} salvate il ${esc(dateText(rec.when))}. <b>Sull'FM-1 premi SEL</b> quando chiede RESTORE FROM USB.`);
  const dev = await pb.find(acc, (i, o) => new Link(i, o));
  try {
    bar(0);
    const rc = await pb.restore(dev.link, rec.image, (k, pct) => { if (k === "progress") bar(pct); if (k === "ask") say("<b>Premi SEL sull'FM-1</b> per rimettere le scene (HOME per lasciarle come sono)."); });
    if (rc === 0) { log(`scene di ${fam.nome} rimesse`); return true; }
    if (rc === pb.DECLINED) { log("ripristino rifiutato sull'FM-1 (HOME)"); return false; }
    if (rc === pb.PLAYING) throw new Error(`${fam.nome} sta suonando: fermalo e premi «Rimetti le scene».`);
    throw new Error(`L'FM-1 non ha rimesso le scene (${pb.ERRORS[rc] || "codice " + rc}). Le scene salvate restano nel telefono.`);
  } finally { dev.link.close(); bar(null); }
}

// ---- cambiare firmware ----
async function cambia(target) {
  if (busy) return;
  setBusy(true); $("diario").textContent = "";
  let identity = null;
  try {
    const acc = await midi();
    const up = new Updater(acc, log);
    say("Cerco l'FM-1&hellip; Collegalo con un cavo USB per dati.");
    identity = await chi(up);
    const ota = identity ? null : await up.find((id) => IS_OTA(id));
    const famNow = famOf(identity), famNew = { key: target.famiglia, ...LIST.famiglie[target.famiglia] };
    if (!identity && !ota) throw new Error("Non trovo l'FM-1. Usa un cavo USB per dati (non solo di ricarica), accendilo e chiudi le altre app che usano il suo MIDI.");
    await showNow(identity);

    // 1. le scene di quello che c'è
    if (famNow) await backupNow(acc, famNow);
    else if (identity) log(`firmware attuale ${identity}: non è in elenco, le sue scene non vengono copiate`);

    // 2. il firmware nuovo
    say(`Scarico ${esc(target.nome)} ${esc(target.versione)}&hellip;`);
    const r = await fetch("firmware/" + target.file, { cache: "no-cache" });
    if (!r.ok) throw new Error(`Il file di ${target.nome} non si è scaricato (${r.status}). Ricarica la pagina.`);
    const bytes = new Uint8Array(await r.arrayBuffer()), product = productOf(bytes), img = logicalImage(bytes);
    say(`Carico ${esc(target.nome)} ${esc(target.versione)}. Non staccare il cavo.`);
    bar(0);
    const step = (k, a, b, pct) => {
      if (k === "write" && pct != null) { bar(Math.min(99, pct)); $("dettaglio").textContent = `scrittura ${Math.floor(pct)}%`; }
      else if (k === "verify") $("dettaglio").textContent = "controllo del pacchetto";
      else if (k === "loader") $("dettaglio").textContent = "l'FM-1 passa al caricatore";
      else if (k === "reboot") $("dettaglio").textContent = "riavvio";
      if (k !== "write") log(`${k} ${a ?? ""}`);
    };
    if (ota) { ota.link.close(); if (!(await up.resume(img, step, product))) throw new Error("Il caricamento si è fermato. Premi di nuovo il firmware: riprende da dove era."); }
    else await up.install(img, product, step);
    bar(null); $("dettaglio").textContent = "";
    identity = product;
    await showNow(identity);
    log(`installato ${product}`);

    // 3. le scene del firmware nuovo (stessa famiglia: sono già lì)
    if (famNow && famNow.key === famNew.key) {
      say(`Fatto: l'FM-1 ora ha <b>${esc(target.nome)} ${esc(target.versione)}</b>. Le scene sono rimaste dove erano (stessa famiglia).`, "ok");
    } else {
      const rec = await sceneGet(famNew.key);
      if (rec) {
        await new Promise((ok) => setTimeout(ok, 3000));
        const done = await restoreNow(acc, famNew, rec);
        say(done ? `Fatto: <b>${esc(target.nome)} ${esc(target.versione)}</b> con le sue scene del ${esc(dateText(rec.when))}.`
                 : `Fatto: <b>${esc(target.nome)} ${esc(target.versione)}</b> è caricato. Le scene non le ho rimesse: sono ancora nel telefono.`, "ok");
      } else {
        say(`Fatto: l'FM-1 ora ha <b>${esc(target.nome)} ${esc(target.versione)}</b>. Non avevo scene salvate per lui: parte con le sue di fabbrica.`, "ok");
      }
    }
  } catch (e) {
    bar(null); $("dettaglio").textContent = "";
    say(esc(e && e.message || e), "err");
    log(String(e && e.stack || e));
  } finally {
    setBusy(false);
    await listScene();
  }
}

// ---- le scene nel telefono ----
async function listScene() {
  const box = $("scene"); box.innerHTML = "";
  for (const [k, f] of Object.entries(LIST.famiglie)) {
    let rec = null;
    try { rec = await sceneGet(k); } catch (_) {}
    const row = document.createElement("div"); row.className = "riga";
    const t = document.createElement("div");
    t.innerHTML = `<b>${esc(f.nome)}</b><span>${rec ? `salvate il ${esc(dateText(rec.when))}, ${rec.image.length.toLocaleString("it-IT")} byte` : "nessuna copia ancora"}</span>`;
    row.append(t);
    if (rec) {
      const dl = document.createElement("button"); dl.className = "piccolo"; dl.textContent = "Scarica la copia";
      dl.onclick = () => {
        const a = document.createElement("a"), d = new Date(rec.when), p = (v) => String(v).padStart(2, "0");
        a.href = URL.createObjectURL(new Blob([rec.image], { type: "application/octet-stream" }));
        a.download = `scene-${k}-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.${f.ext}`;
        document.body.append(a); a.click(); a.remove();
      };
      const rs = document.createElement("button"); rs.className = "piccolo"; rs.textContent = "Rimetti le scene"; rs.dataset.fw = "";
      rs.onclick = async () => {
        if (busy) return; setBusy(true);
        try { const acc = await midi(); if (await restoreNow(acc, { key: k, ...f }, rec)) say(`Scene di ${esc(f.nome)} rimesse.`, "ok"); else say("Scene lasciate come erano."); }
        catch (e) { say(esc(e.message), "err"); } finally { setBusy(false); }
      };
      const box2 = document.createElement("div"); box2.className = "azioni"; box2.append(dl, rs); row.append(box2);
    }
    box.append(row);
  }
}

async function start() {
  try {
    LIST = await (await fetch("firmware/elenco.json", { cache: "no-cache" })).json();
  } catch (e) { say("L'elenco dei firmware non si è caricato. Ricarica la pagina.", "err"); return; }
  const grid = $("lista");
  for (const f of LIST.firmware) {
    try { const b = new Uint8Array(await (await fetch("firmware/" + f.file)).arrayBuffer()); f.product = productOf(b); f.size = b.length; } catch (_) { f.product = ""; }
    const c = document.createElement("article"); c.className = "fw"; c.dataset.product = f.product;
    c.innerHTML = `<h3>${esc(f.nome)} <small>${esc(f.versione)}</small></h3><p>${esc(f.cosa)}</p>` +
      `<p class="meta">${esc(LIST.famiglie[f.famiglia].nome)} · scene ${esc(LIST.famiglie[f.famiglia].ext)} · <span class="tag">in uso</span></p>`;
    const b = document.createElement("button"); b.textContent = `Carica ${f.nome}`; b.dataset.fw = f.file;
    b.onclick = () => cambia(f);
    c.append(b); grid.append(c);
  }
  $("leggi").onclick = async () => {
    if (busy) return; setBusy(true);
    try { const acc = await midi(); say("Cerco l'FM-1&hellip;"); const id = await chi(new Updater(acc, log)); await showNow(id); say(id ? "Trovato." : "Non trovo l'FM-1: cavo USB per dati, FM-1 acceso.", id ? "ok" : "err"); }
    catch (e) { say(esc(e.message), "err"); } finally { setBusy(false); }
  };
  await listScene();
  if (!navigator.requestMIDIAccess) { say("Questo browser non ha il MIDI per le pagine web: apri la pagina in Chrome.", "err"); return; }
  // il permesso già dato: la pagina si collega da sola e legge l'FM-1 appena lo attacchi
  try {
    const st = await navigator.permissions.query({ name: "midi", sysex: true });
    if (st.state === "granted") watchPlug(await midi());
  } catch (_) {}
}

// appena compare una porta MIDI nuova (l'FM-1 attaccato), legge che firmware c'è
let plugTimer = null;
function watchPlug(acc) {
  const read = async () => {
    if (busy) return;
    setBusy(true);
    try { const id = await chi(new Updater(acc, log)); await showNow(id); if (id) say("FM-1 collegato. Scegli il firmware.", "ok"); }
    catch (_) {} finally { setBusy(false); }
  };
  acc.onstatechange = (ev) => {
    if (ev.port.type !== "input" || ev.port.state !== "connected" || busy) return;
    clearTimeout(plugTimer); plugTimer = setTimeout(read, 800);
  };
  read();
}
start();
