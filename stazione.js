// SPDX-License-Identifier: MPL-2.0
// Stazione FM-1: scegli un firmware, la pagina salva le scene di quello che c'è, carica il nuovo e rimette le sue scene.
// Usa i moduli di fm1-base (Charles Vestal e altri, MPL-2.0): fm1ota.js (caricamento), fm1pkg.js (pacchetti),
// fm1ports.js (porte), fm1backup.js (backup e ripristino, tolto da web/backup/index.html).
import { Updater } from "./fm1ota.js";
import { productOf, logicalImage, checkUfw, sha256hex, stockChecksum } from "./fm1pkg.js";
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
function setBusy(on) {
  busy = on;
  document.querySelectorAll("button[data-fw], #leggi, #copia").forEach((b) => { b.disabled = on; });
  if ($("stockgo")) $("stockgo").disabled = on || !stock;
}

async function midi() {
  if (!navigator.requestMIDIAccess) throw new Error("Questo browser non ha il MIDI per le pagine web. Apri la pagina in Chrome (su Android) o in Chrome o Edge sul computer.");
  if (!access) {
    try { access = await navigator.requestMIDIAccess({ sysex: true }); if (!access.onstatechange) watchPlug(access); }
    catch (_) { throw new Error("Il MIDI con SysEx non è stato permesso. Permettilo nelle impostazioni del sito (il lucchetto nella barra dell'indirizzo) e riprova."); }
  }
  return access;
}
/* (23/12) due famiglie possono avere lo stesso numero (ZAVOD 0.1 e ZAVOD di oggi, POLLAIO 1.x e quello di oggi): si guarda
 * la versione («formato»). Prima vinceva sempre la vecchia, e la copia delle scene di ZAVOD falliva. */
const famOf = (identity) => {
  const c = Object.entries(LIST.famiglie).filter(([, f]) => identity && identity.startsWith(f.id)).map(([k, f]) => ({ key: k, ...f }));
  if (c.length < 2) return c[0] || null;
  const dentro = c.find((f) => { const v = verOf(identity, f); return f.formato && v && vnum(v) >= vnum(vparse(f.formato[0])) && vnum(v) <= vnum(vparse(f.formato[1])); });
  return dentro || c.find((f) => !f.formato) || c[0];
};
const IS_STOCK = (p) => /^FM-1_0\d\d$/.test(p || "") && p !== "FM-1_099";
// i nomi dei firmware che non sono in elenco (quelli che conosciamo)
// la versione nell'identità: FM-1_48 + XXYYZZ -> [X, Y, Z] (una build di prova, FM-1_4800: null)
function verOf(identity, fam) {
  const d = identity.slice(fam.id.length);
  return /^\d{6}$/.test(d) ? [0, 2, 4].map((i) => parseInt(d.slice(i, i + 2), 10)) : null;
}
const vnum = (v) => v[0] * 10000 + v[1] * 100 + v[2];
const vparse = (t) => t.split(".").map((x) => parseInt(x, 10));
// quale firmware dell'elenco è, anche se la sua versione non c'è più: dalla serie (LUMEN, già SCINTILLA, 3.50 .. , noctis prima)
function serieOf(identity) {
  const fam = famOf(identity);
  if (!fam) return null;
  const v = verOf(identity, fam);
  if (!v) return null;
  const inS = (s) => vnum(v) >= vnum(vparse(s[0])) && vnum(v) <= vnum(vparse(s[1]));
  const fw = LIST.firmware.find((f) => (f.famiglia === fam.key && f.serie && inS(f.serie)) ||
    (f.vecchie || []).some((o) => o.famiglia === fam.key && inS(o.serie)));   /* (LUMEN: le SCINTILLA 3.5x sotto noctis) */
  return fw ? { fw, ver: v.join(".") } : null;
}
function nameOf(identity) {
  if (!identity) return "nessun FM-1 trovato";
  const fw = fwOf(identity);
  if (fw) return `${fw.nome} ${fw.versione}`;
  const se = serieOf(identity);
  if (se) return `${se.fw.nome} ${se.ver}` + (vnum(vparse(se.ver)) < vnum(vparse(se.fw.versione)) ? ` (qui c'è la ${se.fw.versione})` : "");
  if (IS_STOCK(identity)) return `firmware originale M-VAVE (V${parseInt(identity.slice(5), 10)})`;
  if (/^ota-/i.test(identity)) return "modalità aggiornamento (un caricamento interrotto)";
  const fam = famOf(identity);
  if (fam) return `${fam.nome} (${identity})`;
  return `un altro firmware (${identity})`;
}
const fwOf = (identity) => LIST.firmware.find((f) => f.product === identity) || null;
const pbOf = (fam) => makePB({ name: fam.nome, id: fam.ids || fam.id, magic: fam.magic, version: fam.version, ext: fam.ext });

// che cosa gira ora sull'FM-1 -> l'identità ("FM-1_48035100"), o null
async function chi(up) {
  const dev = await up.findAny((id) => !IS_OTA(id));
  if (!dev) return null;
  dev.link.close();
  return dev.id.text;
}

function dateText(ms) { return new Date(ms).toLocaleString("it-IT", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }); }

async function showNow(identity) {
  const se = identity ? serieOf(identity) : null, fw = fwOf(identity) || (se && se.fw);
  $("ora").textContent = nameOf(identity);
  $("ora").dataset.found = identity ? "1" : "";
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
    await sceneSave(fam.scene || fam.key, { image, when: Date.now(), from: dev.id, playing: !!(flags & 1) });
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

// ---- il firmware originale M-VAVE, scelto dal telefono (non si può mettere online: è di M-VAVE) ----
let stock = null;
async function pickStock(file) {
  stock = null; $("stockgo").disabled = true;
  if (!file) return;
  try {
    const raw = new Uint8Array(await file.arrayBuffer());
    const product = productOf(raw);
    if (!IS_STOCK(product)) { say("Questo file non è il firmware originale M-VAVE. Scarica FM-1.fwsc dal link qui sopra.", "err"); return; }
    try { checkUfw(logicalImage(raw)); } catch (_) { say("Il file è rovinato: scaricalo di nuovo.", "err"); return; }
    const hex = await sha256hex(raw);
    let known = false;
    try { known = stockChecksum(product, raw.length, hex); } catch (_) { say("Il file dice di essere di M-VAVE ma è stato cambiato: non lo carico.", "err"); return; }
    stock = { nome: "originale M-VAVE", versione: "V" + parseInt(product.slice(5), 10), raw, product, sha256: hex };
    $("stockgo").disabled = busy;
    say(`Pronto: firmware originale M-VAVE ${esc(stock.versione)}${known ? ", controllato" : " (versione che non conosco: l'FM-1 lo controlla da sé)"}. Premi «Rimetti l'originale».`, "ok");
  } catch (e) { say(esc(e.message), "err"); }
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
    const famNow = famOf(identity), famNew = target.famiglia ? { key: target.famiglia, ...LIST.famiglie[target.famiglia] } : null;
    if (!identity && !ota) throw new Error("Non trovo l'FM-1. Usa un cavo USB per dati (non solo di ricarica), accendilo e chiudi le altre app che usano il suo MIDI.");
    await showNow(identity);

    // 1. le scene di quello che c'è
    if (famNow) {
      const vNow = verOf(identity, famNow);
      /* (10/12) le versioni con le scene in un formato che la famiglia non legge più (BABA prima della 0.9.1, FARFY-SON
       * prima della 0.9.4 e le 1.x): niente copia, quelle scene non tornerebbero comunque */
      const fmt = famNow.formato;
      const fuori = fmt && (!vNow || vnum(vNow) < vnum(vparse(fmt[0])) || vnum(vNow) > vnum(vparse(fmt[1])));
      if (fuori) {
        log(`${famNow.nome} ${vNow ? vNow.join(".") : "di prova"}: scene in un formato vecchio, non le copio e aggiorno`);
      } else {
        try { await backupNow(acc, famNow); }
        catch (e) {
          if (famNow.key === "babaoriley2" && e && e.code === "stopped") log("backup BABA O'RILEY non risposto: procedo comunque con il caricamento");
          /* (20/12) una copia delle scene che non riesce non deve bloccare il cambio di firmware (succedeva tornando a
           * versioni vecchie): si dice perché e si chiede se andare avanti senza copia */
          else {
            const perche = e && e.message ? e.message : String(e);
            log(`copia delle scene di ${famNow.nome} non riuscita: ${perche}`);
            let avanti = false;
            try { avanti = window.confirm(`Non riesco a copiare le scene di ${famNow.nome} che c'è adesso sull'FM-1.\n\n(${perche})\n\nCarico lo stesso ${target.nome} ${target.versione}? Le scene di ${famNow.nome} che non hai già copiato si possono perdere.`); } catch (_) { avanti = false; }
            if (!avanti) throw new Error(`Fermato: le scene di ${famNow.nome} non si sono copiate e non ho caricato niente.`);
            log("vado avanti senza copia, come chiesto");
          }
        }
      }
    }
    else if (identity) log(`firmware attuale ${identity}: non è in elenco, le sue scene non vengono copiate`);

    // 2. il firmware nuovo
    let bytes = target.raw;
    if (!bytes) {
      say(`Scarico ${esc(target.nome)} ${esc(target.versione)}&hellip;`);
      const r = await fetch("firmware/" + target.file, { cache: "no-cache" });
      if (!r.ok) throw new Error(`Il file di ${target.nome} non si è scaricato (${r.status}). Ricarica la pagina.`);
      bytes = new Uint8Array(await r.arrayBuffer());
    }
    const product = productOf(bytes), img = logicalImage(bytes);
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
    else await up.install(img, product, step, target.sha256);
    bar(null); $("dettaglio").textContent = "";
    identity = product;
    log(`installato ${product}`);
    // 2b. i suoni che stanno fuori dal firmware (POLLAIO: i versi dei polli), se il caricatore non li ha già scritti
    if (target.risorse) {
      say(`Scrivo ${esc(target.risorse_cosa || "i suoni")} di ${esc(target.nome)}. Non staccare il cavo.`);
      const r = await fetch("firmware/" + target.risorse, { cache: "no-cache" });
      if (!r.ok) throw new Error(`Il file dei suoni di ${target.nome} non si è scaricato (${r.status}). Ricarica la pagina e riprova.`);
      const region = new Uint8Array(await r.arrayBuffer());
      bar(0);
      const code = await up.installRes(region, product, (pct) => { bar(Math.min(99, pct)); $("dettaglio").textContent = `suoni ${Math.floor(pct)}%`; });
      bar(null); $("dettaglio").textContent = "";
      if (code) throw new Error(`${target.nome} è caricato, ma i suoni non si sono scritti (codice ${code}). Premi di nuovo ${target.nome}: riprova.`);
      log(`suoni scritti`);
    }
    await showNow(identity);

    // 3. le scene del firmware nuovo (stessa famiglia: sono già lì)
    if (!famNew) {
      say(`Fatto: l'FM-1 ora ha il <b>firmware originale M-VAVE</b>. Le scene di prima sono nel telefono, qui sotto.`, "ok");
    } else if (famNow && famNow.key === famNew.key) {
      say(`Fatto: l'FM-1 ora ha <b>${esc(target.nome)} ${esc(target.versione)}</b>. Le scene sono rimaste dove erano (stessa famiglia).`, "ok");
    } else {
      const rec = await sceneGet(famNew.scene || famNew.key);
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
    if (target.raw && e && e.code === "mismatch") { say("Fatto: l'FM-1 è ripartito con il firmware originale M-VAVE.", "ok"); identity = null; }
    else say(esc(e && e.message || e), "err");
    log(String(e && e.stack || e));
  } finally {
    setBusy(false);
    await listScene();
  }
}

// ---- le scene nel telefono ----
async function backupButton() {
  if (busy) return; setBusy(true);
  try {
    const acc = await midi(); say("Cerco l'FM-1&hellip;");
    const id = await chi(new Updater(acc, log)); await showNow(id);
    const fam = famOf(id);
    if (!id) throw new Error("Non trovo l'FM-1: cavo USB per dati, FM-1 acceso.");
    if (!fam) throw new Error(`Sull'FM-1 c'è ${nameOf(id)}: le sue scene questa pagina non le sa copiare.`);
    await backupNow(acc, fam);
    say(`Scene di ${esc(fam.nome)} copiate nel telefono.`, "ok");
  } catch (e) { say(esc(e.message), "err"); } finally { setBusy(false); await listScene(); }
}
async function restoreFile(file) {
  if (!file || busy) return;
  const raw = new Uint8Array(await file.arrayBuffer());
  const ext = (file.name.split(".").pop() || "").toLowerCase();
  const poss = Object.entries(LIST.famiglie).filter(([, f]) => f.ext === ext);   /* (23/12) più famiglie con la stessa estensione: quella che sa leggere il file */
  const legge = ([k, f]) => { try { const p = pbOf({ key: k, ...f }); p.parse(p.split(raw).image); return true; } catch (_) { return false; } };
  const ent = poss.find(legge) || poss[poss.length - 1];
  if (!ent) { say(`Non so di che firmware sia «${esc(file.name)}». Scegli un file .${esc(Object.values(LIST.famiglie).map((f) => f.ext).join(" o ."))}.`, "err"); return; }
  const [k, f] = ent, pb = pbOf({ key: k, ...f });
  let image;
  try { image = pb.split(raw).image; pb.parse(image); } catch (e) { say(`«${esc(file.name)}» è rovinato: ${esc(e.message)}`, "err"); return; }
  setBusy(true);
  try {
    const acc = await midi();
    if (await restoreNow(acc, { key: k, ...f }, { image, when: file.lastModified || Date.now() })) say(`Scene di «${esc(file.name)}» rimesse.`, "ok"); else say("Scene lasciate come erano.");
  } catch (e) { say(esc(e.message), "err"); } finally { setBusy(false); }
}

async function listScene() {
  const box = $("scene"); box.innerHTML = "";
  for (const [k, f] of Object.entries(LIST.famiglie)) {
    if (f.scene && f.scene !== k) continue;   /* (LUMEN tiene le sue scene con quelle di noctis) */
    let rec = null;
    try { rec = await sceneGet(k); } catch (_) {}
    const row = document.createElement("div"); row.className = "riga";
    const t = document.createElement("div");
    t.innerHTML = `<b>${esc(f.nome_scene || f.nome)}</b><span>${rec ? `salvate il ${esc(dateText(rec.when))}, ${rec.image.length.toLocaleString("it-IT")} byte` : "nessuna copia ancora"}</span>`;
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
  LIST.firmware.sort((a, b) => (a.ordine ?? 50) - (b.ordine ?? 50));   /* (LUMEN sempre in cima: «ordine» in elenco.json) */
  const grid = $("lista");
  for (const f of LIST.firmware) {
    /* (23/12) l'identità si sa già (famiglia + versione): prima, per scriverla, si scaricavano tutti i firmware uno dopo
     * l'altro (15 MB) e l'elenco compariva solo alla fine */
    f.product = LIST.famiglie[f.famiglia].id + vparse(f.versione).map((n) => String(n).padStart(2, "0")).join("");
    const c = document.createElement("article"); c.className = "fw"; c.dataset.product = f.product;
    c.innerHTML = (f.logo ? `<img class="logo" src="firmware/${esc(f.logo)}" alt="La schermata d'avvio di ${esc(f.nome)}" width="240" height="240">` : "") +
      `<div class="testo"><h3>${esc(f.nome)} <small>${esc(f.versione)}</small></h3><p>${esc(f.cosa)}</p>` +
      `<p class="meta">${esc(LIST.famiglie[f.famiglia].nome)} · scene ${esc(LIST.famiglie[f.famiglia].ext)} · ` +
      (f.vecchio ? `<span class="tag vecchio">stabile di prima</span>` : `<span class="tag">ultima versione</span>`) + `</p></div>`;
    const b = document.createElement("button"); b.textContent = `Carica ${f.nome}`; b.dataset.fw = f.file;
    b.onclick = () => cambia(f);
    c.querySelector(".testo").append(b);
    if (f.guida) {                        /* la guida PDF, sempre quella della versione in elenco */
      const g = document.createElement("a"); g.className = "guida"; g.href = f.guida; g.target = "_blank"; g.rel = "noopener";
      g.textContent = `Guida PDF di ${f.nome} ${f.versione}`;
      c.querySelector(".testo").append(g);
    }
    if (f.vecchio) { $("vecchi").append(c); $("vecchibox").hidden = false; }   /* (i vecchi firmware in fondo, chiusi) */
    else grid.append(c);
  }
  $("copia").onclick = backupButton;
  $("dafile").onchange = (e) => { restoreFile(e.target.files && e.target.files[0]); e.target.value = ""; };
  $("stockfile").onchange = (e) => pickStock(e.target.files && e.target.files[0]);
  $("stockgo").onclick = () => { if (stock) cambia(stock); };
  $("leggi").onclick = async () => {
    if (busy) return; setBusy(true);
    try { const acc = await midi(); say("Cerco l'FM-1&hellip;"); const id = await chi(new Updater(acc, log)); await showNow(id); say(id ? "Trovato." : "Non trovo l'FM-1: cavo USB per dati, FM-1 acceso.", id ? "ok" : "err"); }
    catch (e) { say(esc(e.message), "err"); } finally { setBusy(false); }
  };
  await listScene();
  scorta();
  if (!navigator.requestMIDIAccess) { say("Questo browser non ha il MIDI per le pagine web: apri la pagina in Chrome.", "err"); return; }
  // il permesso già dato: la pagina si collega da sola e legge l'FM-1 appena lo attacchi
  try {
    const st = await navigator.permissions.query({ name: "midi", sysex: true });
    if (st.state === "granted") watchPlug(await midi());
  } catch (_) {}
}

// i firmware nel telefono, per usarli anche senza internet: con calma, dopo, e solo quelli che non ci sono già
async function scorta() {
  if (!("caches" in window)) return;
  try {
    await navigator.serviceWorker?.ready;
    for (const f of LIST.firmware) for (const file of [f.file, f.risorse]) {
      if (!file || await caches.match("firmware/" + file)) continue;
      await fetch("firmware/" + file).then((r) => r.arrayBuffer());
    }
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
