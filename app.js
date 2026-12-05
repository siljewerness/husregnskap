'use strict';
/* =====================================================================
   Husregnskap – privat regnskap i nettleseren
   Data lagres i IndexedDB (nettleseren) og eventuelt i en tilkoblet
   JSON-datafil (f.eks. i OneDrive). Ingen data sendes noe sted.
   ===================================================================== */

/* ---------- Hjelpefunksjoner ---------- */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const r2 = v => Math.round((v + Number.EPSILON) * 100) / 100;
const NF2 = new Intl.NumberFormat('nb-NO', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const NF0 = new Intl.NumberFormat('nb-NO', { maximumFractionDigits: 0 });
const kr = v => NF2.format(r2(v || 0) || 0);
const kr0 = v => NF0.format(Math.round(v || 0) || 0);
const kr0z = v => Math.abs(v || 0) < 0.5 ? '' : NF0.format(Math.round(v));
const fmtIn = v => v ? NF2.format(v) : '';
const pad = n => String(n).padStart(2, '0');
const isoOf = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => isoOf(new Date());
const fdate = s => s ? `${s.slice(8, 10)}.${s.slice(5, 7)}.${s.slice(0, 4)}` : '';
const zeros = n => new Array(n).fill(0);
const addInto = (a, b) => { if (b) for (let i = 0; i < a.length; i++) a[i] += b[i] || 0; return a; };
const nz = a => a && a.some(v => Math.abs(v) >= 0.005);
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'mai', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'des'];
const MONTHS_L = ['januar', 'februar', 'mars', 'april', 'mai', 'juni', 'juli', 'august', 'september', 'oktober', 'november', 'desember'];
const TYPE_N = { E: 'Utgift', I: 'Inntekt', T: 'Overføring' };
const KIND_N = { E: 'Kostnader', I: 'Inntekter' };
const PERSON_COLORS = ['#2f5fd0', '#c4563f', '#3f8f5f', '#9b59b6', '#d4a017', '#16a2b8', '#e67e22', '#7f8c8d'];

function parseAmount(s) {
  if (typeof s === 'number') return s;
  s = String(s ?? '').replace(/[\s  ]/g, '').replace(/kr/gi, '');
  if (!s) return 0;
  s = s.replace(/,/g, '.');
  if (!/^[-+*/().\d]+$/.test(s)) return NaN;
  try { const v = Function('"use strict";return (' + s + ')')(); return isFinite(v) ? r2(v) : NaN; } catch { return NaN; }
}

const ACC_TYPES = {
  bank: { n: 'Bankkonto', g: 'A' },
  spar: { n: 'Sparekonto', g: 'A' },
  invest: { n: 'Investering / fond', g: 'A' },
  kontant: { n: 'Kontanter / gavekort', g: 'A' },
  mellom: { n: 'Mellomkonto', g: 'A' },
  fordring: { n: 'Mellomværende (personer/firma)', g: 'A' },
  kreditt: { n: 'Kredittkort', g: 'L' },
  lan: { n: 'Lån', g: 'L' },
};
const GROUP_N = { A: 'Eiendeler', L: 'Gjeld' };

function inferAccType(name) {
  const n = name.toLowerCase();
  if (/mellomkonto/.test(n)) return 'mellom';
  if (/mastercard|visa|kreditt/.test(n)) return 'kreditt';
  if (/^kontant|gavekort/.test(n)) return 'kontant';
  if (/lån/.test(n)) return 'lan';
  if (/spar|bsu/.test(n)) return 'spar';
  if (/fond|aksje|orkla|kron|krypto/.test(n)) return 'invest';
  if (/konto|dnb|bank/.test(n)) return 'bank';
  return 'fordring';
}

/* ---------- Lagring ---------- */
const idb = (() => {
  let p;
  const open = () => p ||= new Promise((res, rej) => {
    const r = indexedDB.open('husregnskap', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  const get = async k => { const d = await open(); return new Promise((res, rej) => { const q = d.transaction('kv').objectStore('kv').get(k); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); };
  const set = async (k, v) => { const d = await open(); return new Promise((res, rej) => { const t = d.transaction('kv', 'readwrite'); t.objectStore('kv').put(v, k); t.oncomplete = () => res(); t.onerror = () => rej(t.error); }); };
  const del = async k => { const d = await open(); return new Promise((res, rej) => { const t = d.transaction('kv', 'readwrite'); t.objectStore('kv').delete(k); t.oncomplete = () => res(); t.onerror = () => rej(t.error); }); };
  return { get, set, del };
})();

let db = null;
let fileHandle = null, filePerm = false, lastSave = null, lastFileSave = null, saveErr = null, saveTimer = null;
const FS_OK = 'showSaveFilePicker' in window;

function emptyDb() {
  return { app: 'husregnskap', version: 1, created: Date.now(), modified: Date.now(), accounts: [], categories: [], persons: [], tx: [], budget: {}, seq: { id: 0, no: 0 }, settings: {} };
}
// unike id-er også når flere enheter lager føringer samtidig (synkronisering)
function nid(p) { db.seq.id = (db.seq.id || 0) + 1; return p + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

function commit(msg, rerender = true) {
  db.modified = Date.now();
  invalidate();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(persist, 250);
  if (rerender) render();
  if (msg) toast(msg);
}
async function persist() {
  try { await idb.set('db', db); lastSave = new Date(); saveErr = null; }
  catch (e) { saveErr = 'Kunne ikke lagre i nettleseren: ' + e.message; }
  if (fileHandle && filePerm) await writeFile();
  if (OD.signedIn()) OD.schedule();
  renderStatus();
}
async function writeFile() {
  try {
    const w = await fileHandle.createWritable();
    await w.write(JSON.stringify(db));
    await w.close();
    lastFileSave = new Date();
  } catch (e) { filePerm = false; saveErr = 'Kunne ikke skrive til datafilen: ' + e.message; }
}
async function syncFromFile(silent) {
  try {
    const f = await fileHandle.getFile();
    const txt = await f.text();
    if (!txt.trim()) { await writeFile(); return; }
    const data = JSON.parse(txt);
    if (data.app !== 'husregnskap') throw new Error('Filen er ikke en Husregnskap-datafil');
    if ((data.modified || 0) > (db.modified || 0)) {
      db = migrate(data); invalidate(); await idb.set('db', db); render();
      if (!silent) toast('Lastet nyere data fra datafilen');
    } else if ((data.modified || 0) < (db.modified || 0)) {
      await writeFile();
    }
    lastFileSave = new Date();
  } catch (e) { saveErr = 'Feil ved lesing av datafil: ' + e.message; }
  renderStatus();
}
function migrate(d) {
  d.budget ||= {}; d.settings ||= {}; d.seq ||= { id: 0, no: 0 }; d.persons ||= [];
  return d;
}

/* ---------- Indekser / oppslag ---------- */
let IX = {};
let searchCache = new WeakMap();
function invalidate() { IX = {}; searchCache = new WeakMap(); }
function ix() {
  if (IX.acc) return IX;
  const coll = new Intl.Collator('nb');
  IX.acc = new Map(db.accounts.map(a => [a.id, a]));
  IX.cat = new Map(db.categories.map(c => [c.id, c]));
  IX.per = new Map(db.persons.map(p => [p.id, p]));
  IX.kids = new Map();
  IX.parents = { E: [], I: [] };
  const sorted = [...db.categories].sort((a, b) => coll.compare(a.name, b.name));
  for (const c of sorted) {
    if (c.parent) { if (!IX.kids.has(c.parent)) IX.kids.set(c.parent, []); IX.kids.get(c.parent).push(c); }
    else IX.parents[c.kind].push(c);
  }
  IX.catByLabel = { E: new Map(), I: new Map() };
  for (const c of db.categories) IX.catByLabel[c.kind].set(catLabel(c).toLowerCase(), c.id);
  let minY = new Date().getFullYear(), maxY = minY;
  for (const t of db.tx) { const y = +t.date.slice(0, 4); if (y < minY) minY = y; if (y > maxY) maxY = y; }
  IX.years = []; for (let y = minY; y <= maxY; y++) IX.years.push(y);
  return IX;
}
function sortedTx() {
  const X = ix();
  if (!X.sorted) X.sorted = [...db.tx].sort((a, b) => b.date.localeCompare(a.date) || b.no - a.no);
  return X.sorted;
}
const acc = id => ix().acc.get(id);
const cat = id => ix().cat.get(id);
const accName = id => acc(id)?.name ?? '(ukjent konto)';
function catLabel(c) {
  if (typeof c === 'string') c = cat(c);
  if (!c) return '(ukjent kategori)';
  if (c.parent) { const p = ix().cat.get(c.parent); return (p ? p.name : '?') + ' › ' + c.name; }
  return c.name;
}
const topCat = id => { const c = cat(id); return c && c.parent ? c.parent : id; };
function catDescendants(id) { const s = new Set([id]); for (const k of ix().kids.get(id) || []) s.add(k.id); return s; }
function catList(kind, includeArchived = false, keep = '') {
  const X = ix(), out = [];
  for (const p of X.parents[kind]) {
    if (p.archived && !includeArchived && p.id !== keep) continue;
    out.push({ c: p, depth: 0 });
    for (const k of X.kids.get(p.id) || []) if (!k.archived || includeArchived || k.id === keep) out.push({ c: k, depth: 1 });
  }
  return out;
}
function accountsOrdered(includeArchived = true) {
  return [...db.accounts].filter(a => includeArchived || !a.archived).sort((a, b) => (a.order ?? 999) - (b.order ?? 999));
}

/* ---------- Beregninger ---------- */
function txDelta(t, accId) {
  if (t.type === 'E') return t.acc === accId ? -t.amount : 0;
  if (t.type === 'I') return t.acc === accId ? t.amount : 0;
  if (t.acc === accId) return -t.amount;
  if (t.to === accId) return t.amount;
  return 0;
}
function balances(upto) {
  const b = new Map(db.accounts.map(a => [a.id, a.opening || 0]));
  for (const t of db.tx) {
    if (upto && t.date > upto) continue;
    if (t.type === 'E') b.set(t.acc, (b.get(t.acc) || 0) - t.amount);
    else if (t.type === 'I') b.set(t.acc, (b.get(t.acc) || 0) + t.amount);
    else { b.set(t.acc, (b.get(t.acc) || 0) - t.amount); b.set(t.to, (b.get(t.to) || 0) + t.amount); }
  }
  return b;
}
function allocSum(a) { if (!a || !a.w) return 0; let s = 0; for (const k in a.w) s += +a.w[k] || 0; return s; }
function hasAlloc(l) { return allocSum(l.alloc) > 0; }
/** Fordeling av en linje på personer: [[personId | '_', beløp], ...] */
function lineShares(l, splitUn) {
  const s = allocSum(l.alloc);
  if (s > 0) return Object.entries(l.alloc.w).filter(([, v]) => +v).map(([k, v]) => [k, l.amt * v / s]);
  if (splitUn && db.persons.length) return db.persons.map(p => [p.id, l.amt / db.persons.length]);
  return [['_', l.amt]];
}
function personShare(l, pid, splitUn) { let v = 0; for (const [p, a] of lineShares(l, splitUn)) if (p === pid) v += a; return v; }
function catMatrix(kind, ncols, colOf, person, splitUn) {
  const m = new Map();
  for (const t of db.tx) {
    if (t.type !== kind) continue;
    const ci = colOf(t); if (ci < 0) continue;
    for (const l of t.lines) {
      const v = person ? personShare(l, person, splitUn) : l.amt;
      if (!v) continue;
      let a = m.get(l.cat); if (!a) m.set(l.cat, a = zeros(ncols));
      a[ci] += v;
    }
  }
  return m;
}
function matrixRows(kind, m, ncols, showSub) {
  const X = ix(), rows = [], total = zeros(ncols);
  for (const p of X.parents[kind]) {
    const own = m.get(p.id);
    const kidVals = (X.kids.get(p.id) || []).map(k => [k, m.get(k.id)]).filter(([, v]) => nz(v));
    if (!nz(own) && !kidVals.length) continue;
    const tot = addInto(zeros(ncols), own);
    for (const [, v] of kidVals) addInto(tot, v);
    rows.push({ c: p, vals: tot, parent: true, hasKids: kidVals.length > 0 });
    if (showSub && kidVals.length) {
      if (nz(own)) rows.push({ c: p, vals: own, sub: true, own: true });
      for (const [k, v] of kidVals) rows.push({ c: k, vals: v, sub: true });
    }
    addInto(total, tot);
  }
  return { rows, total };
}

/* ---------- Import fra 1Money ---------- */
function parseCSV(text) {
  const rows = []; let row = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; }
      else f += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(f); rows.push(row); row = []; f = '';
    } else f += c;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  return rows;
}
function import1Money(text) {
  text = text.replace(/^﻿/, '');
  const rows = parseCSV(text);
  if (!rows.length || rows[0][0] !== 'DATO') throw new Error('Gjenkjenner ikke filen som en 1Money-eksport (mangler DATO-kolonne).');
  const nd = emptyDb(); const prev = db; db = nd;
  try {
    const txRows = [], balRows = [];
    let i = 1;
    for (; i < rows.length; i++) {
      const r = rows[i];
      if (r[0] === 'NAVN') { i++; break; }
      if (r.length < 5 || !r[0]) continue;
      txRows.push(r);
    }
    for (; i < rows.length; i++) { const r = rows[i]; if (r.length >= 2 && r[0]) balRows.push(r); }

    const accBy = new Map();
    const getAcc = name => {
      name = name.trim();
      if (!accBy.has(name)) {
        const a = { id: nid('a'), name, type: inferAccType(name), opening: 0, archived: false, order: accBy.size };
        nd.accounts.push(a); accBy.set(name, a);
      }
      return accBy.get(name);
    };
    const balance = new Map();
    for (const [name, amt] of balRows) { getAcc(name); balance.set(name.trim(), parseFloat(amt) || 0); }

    const catBy = new Map();
    const getCatRaw = (kind, name, parent) => {
      const key = kind + '|' + (parent ? parent.id : '') + '|' + name;
      if (!catBy.has(key)) {
        const c = { id: nid('c'), name, kind, parent: parent ? parent.id : null, archived: false, alloc: null };
        nd.categories.push(c); catBy.set(key, c);
      }
      return catBy.get(key);
    };
    const getCat = (kind, label) => {
      label = label.trim();
      const m = label.match(/^(.+?) \((.+)\)$/);
      const p = getCatRaw(kind, m ? m[1] : label, null);
      return m ? getCatRaw(kind, m[2], p) : p;
    };

    // personer: behold dem som finnes fra før, ellers navn fra lokale startdata (publiseres ikke)
    const pnames = prev?.persons?.length ? prev.persons.map(p => p.name) : (window.START_PERSONS || []);
    pnames.forEach((name, i) => nd.persons.push({ id: nid('p'), name, color: PERSON_COLORS[[1, 0][i] ?? i % PERSON_COLORS.length] }));

    const list = [];
    for (let k = txRows.length - 1; k >= 0; k--) {      // filen er nyeste først
      const r = txRows[k];
      const [dd, mm, yy] = r[0].split('.');
      const date = `${yy}-${mm}-${dd}`;
      const amount = r2(parseFloat(r[4]) || 0);
      const text = (r[9] || '').trim();
      const tag = (r[8] || '').trim();
      const fullText = tag ? (text ? text + ' #' + tag : '#' + tag) : text;
      const a = getAcc(r[2]);
      if (r[1] === 'Overfør') list.push({ date, type: 'T', acc: a.id, to: getAcc(r[3]).id, amount, text: fullText, lines: [] });
      else {
        const kind = r[1] === 'Inntekt' ? 'I' : 'E';
        const c = getCat(kind, r[3]);
        list.push({ date, type: kind, acc: a.id, to: '', amount, text: fullText, lines: [{ cat: c.id, amt: amount, alloc: null }] });
      }
    }
    list.sort((x, y) => x.date.localeCompare(y.date));
    for (const t of list) { t.id = nid('t'); t.no = ++nd.seq.no; t.rec = false; t.rec2 = false; }
    nd.tx = list;

    // Inngående saldo = sluttsaldo fra 1Money minus alle bevegelser
    invalidate();
    const net = balances();
    for (const a of nd.accounts) {
      if (balance.has(a.name)) a.opening = r2(balance.get(a.name) - (net.get(a.id) || 0));
      else a.archived = true;          // finnes ikke lenger i 1Money
    }
    // Standardfordeling for kategorier som tydelig tilhører én person
    for (const c of nd.categories) {
      for (const p of nd.persons) {
        const re = new RegExp('(^|[^\\wæøå])' + p.name + '($|[^\\wæøå])', 'i');
        if (re.test(c.name)) c.alloc = { m: 'p', w: { [p.id]: 100 } };
      }
    }
    // Arv standardfordeling fra overordnet kategori (f.eks. «Lån <navn>»)
    const byId = new Map(nd.categories.map(c => [c.id, c]));
    for (const c of nd.categories) if (!c.alloc && c.parent && byId.get(c.parent).alloc) c.alloc = structuredClone(byId.get(c.parent).alloc);
    for (const t of nd.tx) for (const l of t.lines) { const c = byId.get(l.cat); if (c.alloc) l.alloc = structuredClone(c.alloc); }
    nd.modified = Date.now();
    return nd;
  } finally { db = prev; invalidate(); }
}

/* ---------- UI-tilstand ---------- */
const thisMonth = () => { const d = new Date(), y = d.getFullYear(), m = d.getMonth() + 1; return { from: `${y}-${pad(m)}-01`, to: `${y}-${pad(m)}-${pad(new Date(y, m, 0).getDate())}` }; };
const blankFilter = () => ({ q: '', ...thisMonth(), acc: [], cat: [], type: [], person: [] });
const arr = v => Array.isArray(v) ? v : v ? [v] : [];
const ui = {
  view: 'oversikt', f: blankFilter(), limit: 300,
  rep: { tab: 'resultat', year: new Date().getFullYear(), mode: 'm', person: '', splitUn: false, sub: true, asof: today() },
  bud: { year: new Date().getFullYear(), mode: 'f', upto: new Date().getMonth() + 1 },
  accId: null, ledgerYear: String(new Date().getFullYear()), bankBal: '',
  setup: 'kategorier', showArchived: false,
  drill: () => ({}),
};
try { const v = localStorage.getItem('hr-view'); if (v) ui.view = v; } catch { }

function setPath(path, val) {
  const parts = path.split('.'); let o = ui;
  for (let i = 0; i < parts.length - 1; i++) o = o[parts[i]];
  o[parts.at(-1)] = val;
}

/* ---------- Rendering ---------- */
function render() {
  $$('#sidebar nav a').forEach(a => a.classList.toggle('active', a.dataset.v === ui.view));
  const views = { oversikt: vOversikt, foringer: vForinger, kontoer: vKontoer, rapporter: vRapporter, budsjett: vBudsjett, oppsett: vOppsett };
  const y = window.scrollY;
  $('#main').innerHTML = (views[ui.view] || vOversikt)();
  afterRender.splice(0).forEach(f => f());
  if (render.keepScroll) window.scrollTo(0, y);
  render.keepScroll = false;
  renderStatus();
}
const afterRender = [];
function rerenderKeep() { render.keepScroll = true; render(); }

function renderStatus() {
  const el = $('#status'); if (!el || !db) return;
  let h = '';
  if (saveErr) h += `<div class="warn err">${esc(saveErr)}</div>`;
  h += `<div>${db.tx.length.toLocaleString('nb-NO')} føringer</div>`;
  if (lastSave) h += `<div>Lagret i nettleseren ${lastSave.toLocaleTimeString('nb-NO', { hour: '2-digit', minute: '2-digit' })}</div>`;
  const hm = d => d.toLocaleTimeString('nb-NO', { hour: '2-digit', minute: '2-digit' });
  if (OD.enabled) {
    const s = OD.state;
    if (!OD.signedIn()) h += `<div class="warn err">Ikke koblet til OneDrive. <a class="btn link" data-act="odLogin">Logg inn</a></div>`;
    else if (s.needLogin) h += `<div class="warn err">OneDrive: innloggingen har utløpt. <a class="btn link" data-act="odLogin">Logg inn</a></div>`;
    else if (s.status === 'sync') h += `<div>OneDrive: synkroniserer…</div>`;
    else if (s.status === 'err') h += `<div class="warn err">${esc(s.msg)} <a class="btn link" data-act="odSync">Prøv igjen</a></div>`;
    else h += `<div>OneDrive ✓ ${s.last ? hm(s.last) : ''}${OD.dirty ? ' (venter)' : ''}</div>`;
  } else if (fileHandle) {
    if (filePerm) h += `<div>Datafil: ${esc(fileHandle.name)} ✓${lastFileSave ? ' ' + hm(lastFileSave) : ''}</div>`;
    else h += `<div class="warn">Datafilen trenger tilgang.<br><button class="btn sm" data-act="fileGrant">Gi tilgang</button></div>`;
  } else if (FS_OK) h += `<div class="warn">Ingen datafil koblet til. <a class="btn link" data-act="goData">Koble til</a></div>`;
  el.innerHTML = h;
}

function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 2600);
}
let modalKind = null;
function openModal(html, kind) { $('#modal').innerHTML = html; $('#modal-bg').hidden = false; modalKind = kind; }
function closeModal() { $('#modal-bg').hidden = true; $('#modal').innerHTML = ''; modalKind = null; draft = null; catDraft = null; }

function yearOptions(sel, extra = '') {
  return extra + [...ix().years].reverse().map(y => `<option value="${y}" ${String(y) === String(sel) ? 'selected' : ''}>${y}</option>`).join('');
}
function accOptions(sel, blank = false, includeArchived = false) {
  let h = blank ? `<option value="">${blank === true ? 'Velg konto…' : blank}</option>` : '';
  const groups = {};
  for (const a of accountsOrdered(true)) {
    if (a.archived && !includeArchived && a.id !== sel) continue;
    (groups[a.type] ||= []).push(a);
  }
  for (const k of Object.keys(ACC_TYPES)) if (groups[k]) h += `<optgroup label="${ACC_TYPES[k].n}">` + groups[k].map(a => `<option value="${a.id}" ${a.id === sel ? 'selected' : ''}>${esc(a.name)}${a.archived ? ' (arkivert)' : ''}</option>`).join('') + '</optgroup>';
  return h;
}
function catOptions(sel, blank = 'Alle kategorier') {
  let h = `<option value="">${blank}</option>`;
  for (const kind of ['E', 'I']) {
    h += `<optgroup label="${KIND_N[kind]}">`;
    for (const { c, depth } of catList(kind, true, sel)) h += `<option value="${c.id}" ${c.id === sel ? 'selected' : ''}>${depth ? '    ' : ''}${esc(c.name)}${c.archived ? ' (arkivert)' : ''}</option>`;
    h += '</optgroup>';
  }
  return h;
}
function personOptions(sel, blank = 'Alle personer', withUn = true) {
  return `<option value="">${blank}</option>` + db.persons.map(p => `<option value="${p.id}" ${p.id === sel ? 'selected' : ''}>${esc(p.name)}</option>`).join('') + (withUn ? `<option value="_" ${sel === '_' ? 'selected' : ''}>Felles / ufordelt</option>` : '');
}
function allocChips(lines) {
  const tot = new Map(); let sum = 0;
  for (const l of lines) for (const [p, a] of lineShares(l)) { tot.set(p, (tot.get(p) || 0) + a); sum += a; }
  if (tot.size === 1 && tot.has('_')) return '';
  return [...tot].map(([p, a]) => {
    const per = ix().per.get(p);
    const pct = sum ? Math.round(a / sum * 100) : 0;
    return `<span class="chip">${per ? `<span class="dot" style="background:${per.color}"></span>${esc(per.name)}` : 'Felles'}${tot.size > 1 ? ' ' + pct + ' %' : ''}</span>`;
  }).join('');
}

/* ---------- Oversikt ---------- */
function vOversikt() {
  const now = new Date(), y = now.getFullYear(), m = now.getMonth();
  const keys = []; for (let i = 11; i >= 0; i--) { const d = new Date(y, m - i, 1); keys.push(`${d.getFullYear()}-${pad(d.getMonth() + 1)}`); }
  const idx = new Map(keys.map((k, i) => [k, i]));
  const inc = zeros(12), exp = zeros(12), curCat = new Map(), prevCat = new Map();
  for (const t of db.tx) {
    const i = idx.get(t.date.slice(0, 7)); if (i === undefined) continue;
    if (t.type === 'I') inc[i] += t.amount;
    else if (t.type === 'E') {
      exp[i] += t.amount;
      for (const l of t.lines) { const p = topCat(l.cat); const mp = i === 11 ? curCat : prevCat; mp.set(p, (mp.get(p) || 0) + l.amt); }
    }
  }
  const bal = balances();
  let assets = 0, debt = 0;
  for (const a of db.accounts) { const b = bal.get(a.id) || 0; if (ACC_TYPES[a.type]?.g === 'L') debt += b; else assets += b; }
  const res = inc[11] - exp[11];
  const top = [...curCat].sort((a, b) => b[1] - a[1]).slice(0, 10);
  const maxTop = Math.max(1, ...top.map(x => x[1]));
  const recent = sortedTx().slice(0, 10);

  return `<h1>Oversikt – ${MONTHS_L[m]} ${y}</h1>
  <div class="grid g4">
    <div class="card kpi"><div class="lbl">Inntekter denne måneden</div><div class="val pos">${kr0(inc[11])}</div></div>
    <div class="card kpi"><div class="lbl">Kostnader denne måneden</div><div class="val neg">${kr0(exp[11])}</div></div>
    <div class="card kpi"><div class="lbl">Resultat denne måneden</div><div class="val ${res >= 0 ? 'pos' : 'neg'}">${kr0(res)}</div></div>
    <div class="card kpi"><div class="lbl">Netto formue (eiendeler ${kr0(assets)}, gjeld ${kr0(debt)})</div><div class="val">${kr0(assets + debt)}</div></div>
  </div>
  <div class="grid g2" style="margin-top:14px">
    <div class="card"><h2>Inntekter og kostnader siste 12 måneder</h2>${barChart(keys, inc, exp)}</div>
    <div class="card"><h2>Største kostnader denne måneden</h2>
      ${top.length ? `<table class="t compact"><thead><tr><th>Kategori</th><th class="num">Denne mnd</th><th class="num">Snitt 11 mnd</th><th></th></tr></thead><tbody>` +
      top.map(([c, v]) => { const avg = (prevCat.get(c) || 0) / 11; return `<tr class="click" data-act="drillOv" data-cat="${c}"><td>${esc(catLabel(c))}</td><td class="num">${kr0(v)}</td><td class="num muted">${kr0(avg)}</td><td style="width:30%"><div class="bar ${v > avg * 1.15 && avg > 0 ? 'over' : ''}"><div style="width:${v / maxTop * 100}%"></div></div></td></tr>`; }).join('') + '</tbody></table>'
      : '<p class="muted">Ingen kostnader ført denne måneden ennå.</p>'}
    </div>
  </div>
  <div class="grid g2" style="margin-top:14px">
    <div class="card"><h2>Kontoer</h2><ul class="list-plain">${accountsOrdered(false).filter(a => Math.abs(bal.get(a.id) || 0) >= 0.005).map(a => `<li><a class="btn link" data-act="openLedger" data-id="${a.id}">${esc(a.name)}</a><span class="num ${(bal.get(a.id) || 0) < 0 ? 'neg' : ''}">${kr(bal.get(a.id))}</span></li>`).join('')}</ul></div>
    <div class="card"><h2>Siste føringer</h2>${txTable(recent, { compact: true })}</div>
  </div>`;
}
function barChart(keys, inc, exp) {
  const W = 720, H = 230, pl = 54, pb = 24, pt = 10;
  const max = Math.max(1, ...inc, ...exp);
  const step = niceStep(max / 4);
  const top = Math.ceil(max / step) * step;
  const gw = (W - pl) / keys.length, bw = Math.min(18, gw / 2 - 3);
  const yv = v => pt + (H - pb - pt) * (1 - Math.max(0, v) / top);
  let s = `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Inntekter og kostnader per måned">`;
  for (let v = 0; v <= top + 0.5; v += step) s += `<line x1="${pl}" x2="${W}" y1="${yv(v)}" y2="${yv(v)}" stroke="var(--line)"/><text x="${pl - 6}" y="${yv(v) + 4}" text-anchor="end">${kr0(v)}</text>`;
  keys.forEach((k, i) => {
    const x = pl + i * gw + gw / 2;
    s += `<rect x="${x - bw - 1}" y="${yv(inc[i])}" width="${bw}" height="${yv(0) - yv(inc[i])}" fill="var(--c-inc)" rx="2"><title>${MONTHS[+k.slice(5) - 1]} ${k.slice(0, 4)} – inntekter ${kr(inc[i])}</title></rect>`;
    s += `<rect x="${x + 1}" y="${yv(exp[i])}" width="${bw}" height="${yv(0) - yv(exp[i])}" fill="var(--c-exp)" rx="2"><title>${MONTHS[+k.slice(5) - 1]} ${k.slice(0, 4)} – kostnader ${kr(exp[i])}</title></rect>`;
    s += `<text x="${x}" y="${H - 6}" text-anchor="middle">${MONTHS[+k.slice(5) - 1]}</text>`;
  });
  s += `</svg><div class="row small muted"><span><span class="dot" style="background:var(--c-inc)"></span>Inntekter</span><span><span class="dot" style="background:var(--c-exp)"></span>Kostnader</span></div>`;
  return s;
}
function niceStep(v) { const p = Math.pow(10, Math.floor(Math.log10(v || 1))); const n = v / p; return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p; }

/* ---------- Føringer ---------- */
function filterTx(f) {
  let catSet = null;
  if (f.cat.length) { catSet = new Set(); for (const v of f.cat) for (const id of v.startsWith('x:') ? [v.slice(2)] : catDescendants(v)) catSet.add(id); }
  const types = f.type.length ? new Set(f.type) : null;
  const accs = f.acc.length ? new Set(f.acc) : null;
  const pers = f.person.filter(p => p !== '_'), wantUn = f.person.includes('_');
  const q = f.q.trim().toLowerCase();
  const qNum = /^-?[\d\s.,]+$/.test(q) ? Math.abs(parseAmount(q)) : NaN;
  return sortedTx().filter(t => {
    if (f.from && t.date < f.from) return false;
    if (f.to && t.date > f.to) return false;
    if (types && !types.has(t.type)) return false;
    if (accs && !accs.has(t.acc) && !accs.has(t.to)) return false;
    if (catSet && !t.lines.some(l => catSet.has(l.cat))) return false;
    if (f.person.length) {
      if (t.type === 'T') return false;
      if (!t.lines.some(l => (wantUn && !hasAlloc(l)) || pers.some(p => personShare(l, p) !== 0))) return false;
    }
    if (q) {
      if (!isNaN(qNum) && (r2(Math.abs(t.amount)) === qNum || t.lines.some(l => r2(Math.abs(l.amt)) === qNum))) return true;
      let s = searchCache.get(t);
      if (s === undefined) {
        s = [t.text, accName(t.acc), t.to ? accName(t.to) : '', ...t.lines.map(l => catLabel(l.cat)), String(t.no)].join(' ').toLowerCase();
        searchCache.set(t, s);
      }
      if (!s.includes(q)) return false;
    }
    return true;
  });
}
function txAmountCell(t, accId) {
  let v;
  if (accId) v = txDelta(t, accId);
  else v = t.type === 'E' ? -t.amount : t.amount;
  const cls = t.type === 'T' && !accId ? '' : v < 0 ? 'neg' : 'pos';
  return `<td class="num c-amt ${cls}">${kr(v)}</td>`;
}
function txCatCell(t) {
  if (t.type === 'T') return `<span class="muted">→ ${esc(accName(t.to))}</span>`;
  if (t.lines.length === 1) return esc(catLabel(t.lines[0].cat));
  return `<span title="${esc(t.lines.map(l => catLabel(l.cat) + ': ' + kr(l.amt)).join('\n'))}">Splittet (${t.lines.length} linjer)</span>`;
}
function txTable(list, opt = {}) {
  if (!list.length) return '<p class="muted">Ingen føringer.</p>';
  return `<table class="t txt ${opt.compact ? 'compact' : ''}"><thead><tr>${opt.compact ? '' : '<th class="num">Bilag</th>'}<th>Dato</th>${opt.compact ? '' : '<th>Type</th>'}<th>Konto</th><th>Kategori</th><th>Tekst</th>${opt.compact ? '' : '<th>Fordeling</th>'}<th class="num">Beløp</th></tr></thead><tbody>` +
    list.map(t => `<tr class="click" data-act="editTx" data-id="${t.id}">${opt.compact ? '' : `<td class="num muted c-no">${t.no}</td>`}<td class="c-date">${fdate(t.date)}</td>${opt.compact ? '' : `<td class="c-type tag-${t.type}">${TYPE_N[t.type]}</td>`}<td class="c-acc">${esc(accName(t.acc))}</td><td class="c-cat">${txCatCell(t)}</td><td class="c-text">${esc(t.text)}</td>${opt.compact ? '' : `<td class="c-alloc">${allocChips(t.lines)}</td>`}${txAmountCell(t)}</tr>`).join('') +
    '</tbody></table>';
}
/* Flervalg-nedtrekk: items = [{v, n, depth, grp}] */
function msItems(key) {
  if (key === 'type') return ['E', 'I', 'T'].map(k => ({ v: k, n: TYPE_N[k] }));
  if (key === 'person') return [...db.persons.map(p => ({ v: p.id, n: p.name, dot: p.color })), { v: '_', n: 'Felles / ufordelt' }];
  const u = periodUsage();
  if (key === 'acc') {
    const out = [];
    for (const k of Object.keys(ACC_TYPES)) {
      const g = accountsOrdered(true).filter(a => a.type === k && (!a.archived || u.acc.has(a.id) || ui.f.acc.includes(a.id)));
      if (g.length) { out.push({ grp: ACC_TYPES[k].n }); for (const a of g) out.push({ v: a.id, n: a.name + (a.archived ? ' (arkivert)' : '') }); }
    }
    return out;
  }
  const out = [];
  for (const v of ui.f.cat) if (v.startsWith('x:')) out.push({ v, n: catLabel(v.slice(2)) + ' (kun direkte)' });
  for (const kind of ['E', 'I']) {
    out.push({ grp: KIND_N[kind] });
    for (const { c, depth } of catList(kind, true)) {
      // arkiverte kategorier vises bare hvis de (eller en underkategori) er brukt i perioden, eller er valgt
      if (c.archived && !ui.f.cat.includes(c.id) && !u.cat.has(c.id) && !(ix().kids.get(c.id) || []).some(k => u.cat.has(k.id) || ui.f.cat.includes(k.id))) continue;
      const kids = !depth && (ix().kids.get(c.id) || []).length;
      out.push({ v: c.id, n: c.name + (c.archived ? ' (arkivert)' : ''), depth, hint: kids ? 'inkl. underkategorier' : '', full: catLabel(c) });
    }
  }
  return out;
}
/* Kontoer og kategorier brukt i valgt periode (uavhengig av øvrige filtre) */
function periodUsage() {
  const key = ui.f.from + '|' + ui.f.to;
  if (IX.usage?.key === key) return IX.usage;
  const acc = new Set(), cat = new Set();
  for (const t of db.tx) {
    if ((ui.f.from && t.date < ui.f.from) || (ui.f.to && t.date > ui.f.to)) continue;
    acc.add(t.acc); if (t.to) acc.add(t.to);
    for (const l of t.lines) cat.add(l.cat);
  }
  ix(); return IX.usage = { key, acc, cat };
}
function msSummary(key, allLabel) {
  const sel = ui.f[key];
  if (!sel.length) return allLabel;
  if (sel.length === 1) { const it = msItems(key).find(x => x.v === sel[0]); return it ? (it.full || it.n) : '1 valgt'; }
  return `${sel.length} valgt`;
}
function msHTML(key, label, allLabel, wide) {
  const sel = new Set(ui.f[key]), items = msItems(key), many = items.length > 10;
  return `<div class="f">${label}<details class="ms" data-mskey="${key}"><summary class="${sel.size ? 'has' : ''}" data-all="${esc(allLabel)}">${esc(msSummary(key, allLabel))}</summary>
    <div class="ms-panel ${wide ? 'wide' : ''}">
      <div class="ms-top">${many ? `<input class="ms-search" placeholder="Søk…" autocomplete="off">` : ''}<button class="btn sm link" data-act="msClear" data-k="${key}">Fjern valg</button><button class="btn sm primary only-m" data-act="msDone">Ferdig</button></div>
      <div class="ms-list">${items.map(it => it.grp ? `<div class="ms-grp">${esc(it.grp)}</div>`
        : `<label class="ms-it ${it.depth ? 'sub' : ''}" data-s="${esc((it.full || it.n).toLowerCase())}"><input type="checkbox" data-ms="${key}" value="${it.v}" ${sel.has(it.v) ? 'checked' : ''}>${it.dot ? `<span class="dot" style="background:${it.dot}"></span>` : ''}<span>${esc(it.n)}</span>${it.hint ? `<span class="muted small">${it.hint}</span>` : ''}</label>`).join('')}</div>
    </div></details></div>`;
}
function msRefresh(key) {
  const s = $(`details.ms[data-mskey="${key}"] > summary`);
  if (s) { s.textContent = msSummary(key, s.dataset.all); s.classList.toggle('has', ui.f[key].length > 0); }
  $$(`input[data-ms="${key}"]`).forEach(cb => cb.checked = ui.f[key].includes(cb.value));
  refreshForinger();
}
function refreshForinger() {
  const r = $('#fres'); if (!r) return rerenderKeep();
  r.innerHTML = foringerResults();
  const active = filterActive();
  const b = $('#fclear'); if (b) b.hidden = !active;
}
const filterActive = () => { const b = blankFilter(); return Object.entries(ui.f).some(([k, v]) => Array.isArray(v) ? v.length : v !== b[k]); };

function vForinger() {
  const f = ui.f;
  const y = new Date().getFullYear(), m = new Date().getMonth() + 1;
  const pm = m === 1 ? [y - 1, 12] : [y, m - 1];
  const quick = [
    ['Denne mnd', `${y}-${pad(m)}-01`, `${y}-${pad(m)}-${lastDay(y, m)}`],
    ['Forrige mnd', `${pm[0]}-${pad(pm[1])}-01`, `${pm[0]}-${pad(pm[1])}-${lastDay(pm[0], pm[1])}`],
    ['I år', `${y}-01-01`, `${y}-12-31`],
    ['I fjor', `${y - 1}-01-01`, `${y - 1}-12-31`],
    ['Alt', '', ''],
  ];
  const nSel = f.type.length + f.acc.length + f.cat.length + f.person.length;
  return `<div class="row"><h1>Føringer</h1><span class="spacer"></span><button class="btn hide-m" data-act="exportFiltered">Eksporter utvalg til Excel (CSV)</button><button class="btn primary hide-m" data-act="newTx">+ Ny føring</button></div>
  <div class="filters txf ${ui.showFilters ? 'show' : ''}">
    <div class="f fsearch" style="flex:1;min-width:200px"><span class="hide-m">Søk (tekst, kategori, konto, beløp, bilagsnr.)</span><div class="row" style="flex-wrap:nowrap"><input data-f="q" value="${esc(f.q)}" placeholder="Søk i tekst, kategori, beløp…" id="q" style="flex:1;min-width:0"><button class="btn only-m ${nSel ? 'primary' : ''}" data-act="toggleFilters">${ui.showFilters ? 'Skjul filter' : 'Filter' + (nSel ? ` (${nSel})` : '')}</button></div></div>
    <label class="f">Fra dato<input type="date" data-f="from" value="${f.from}"></label>
    <label class="f">Til dato<input type="date" data-f="to" value="${f.to}"></label>
    ${msHTML('type', 'Type', 'Alle')}
    ${msHTML('acc', 'Konto', 'Alle kontoer')}
    ${msHTML('cat', 'Kategori', 'Alle kategorier', true)}
    ${msHTML('person', 'Person', 'Alle personer')}
    <button class="btn" id="fclear" data-act="clearFilter" ${filterActive() ? '' : 'hidden'}>Nullstill</button>
  </div>
  <div class="row small">${quick.map(([n, a, b]) => `<button class="btn sm ${f.from === a && f.to === b ? 'primary' : ''}" data-act="quickPeriod" data-a="${a}" data-b="${b}">${n}</button>`).join('')}${periodPickHTML()}</div>
  <div id="fres">${foringerResults()}</div>`;
}
/* År/måned-velger: viser valgt år og måned når perioden er en hel måned eller et helt år */
function periodOf(f) {
  const m = /^(\d{4})-(\d\d)-01$/.exec(f.from), e = /^(\d{4})-(\d\d)-(\d\d)$/.exec(f.to);
  if (!m || !e || m[1] !== e[1]) return { y: '', m: '' };
  if (m[2] === '01' && f.to.endsWith('-12-31')) return { y: m[1], m: '' };
  if (m[2] === e[2] && +e[3] === lastDay(+m[1], +m[2])) return { y: m[1], m: String(+m[2]) };
  return { y: '', m: '' };
}
function periodPickHTML() {
  const p = periodOf(ui.f);
  return `<span class="periodpick ${p.y ? 'on' : ''}"><select data-per="y" title="År"><option value="">År…</option>${[...ix().years].reverse().map(y => `<option value="${y}" ${String(y) === p.y ? 'selected' : ''}>${y}</option>`).join('')}</select>
    <select data-per="m" title="Måned"><option value="">${p.y ? 'Hele året' : 'Måned…'}</option>${MONTHS_L.map((n, i) => `<option value="${i + 1}" ${String(i + 1) === p.m ? 'selected' : ''}>${n[0].toUpperCase() + n.slice(1)}</option>`).join('')}</select></span>`;
}
function setPeriod(y, m) {
  if (m) { ui.f.from = `${y}-${pad(m)}-01`; ui.f.to = `${y}-${pad(m)}-${pad(lastDay(y, m))}`; }
  else { ui.f.from = `${y}-01-01`; ui.f.to = `${y}-12-31`; }
  ui.limit = 300; rerenderKeep();
}
function foringerResults() {
  const f = ui.f, list = filterTx(f);
  const pers = f.person.filter(p => p !== '_');
  let inc = 0, exp = 0, nT = 0;
  const pShare = new Map(pers.map(p => [p, 0]));
  for (const t of list) {
    if (t.type === 'I') inc += t.amount; else if (t.type === 'E') exp += t.amount; else nT++;
    for (const p of pers) for (const l of t.lines) pShare.set(p, pShare.get(p) + (t.type === 'E' ? -1 : 1) * personShare(l, p));
  }
  return `<div class="sumbar"><span>${list.length.toLocaleString('nb-NO')} føringer</span><span>Inntekter: <b class="pos">${kr(inc)}</b></span><span>Utgifter: <b class="neg">${kr(exp)}</b></span><span>Netto: <b>${kr(inc - exp)}</b></span>${nT ? `<span>${nT} overføringer</span>` : ''}${[...pShare].map(([p, v]) => `<span>Netto andel ${esc(ix().per.get(p)?.name)}: <b>${kr(v)}</b></span>`).join('')}</div>
  <div class="tablewrap">${txTable(list.slice(0, ui.limit))}</div>
  ${list.length > ui.limit ? `<p class="row"><span class="muted">Viser ${ui.limit} av ${list.length.toLocaleString('nb-NO')}</span><button class="btn sm" data-act="more">Vis flere</button></p>` : ''}`;
}
const lastDay = (y, m) => new Date(y, m, 0).getDate();

/* ---------- Kontoer ---------- */
function vKontoer() {
  if (ui.accId && acc(ui.accId)) return vLedger(acc(ui.accId));
  const bal = balances(), td = today();
  const balToday = balances(td);
  const recBal = new Map(db.accounts.map(a => [a.id, a.opening || 0]));
  for (const t of db.tx) {
    if (t.rec) recBal.set(t.acc, recBal.get(t.acc) + (t.type === 'I' ? t.amount : -t.amount));
    if (t.type === 'T' && t.rec2) recBal.set(t.to, recBal.get(t.to) + t.amount);
  }
  let h = `<div class="row"><h1>Kontoer</h1><span class="spacer"></span><label class="row small"><input type="checkbox" data-ui="showArchived" ${ui.showArchived ? 'checked' : ''}> Vis arkiverte</label><button class="btn" data-act="editAcc">+ Ny konto</button></div>
  <div class="tablewrap free"><table class="t"><thead><tr><th>Konto</th><th>Type</th><th class="num">Saldo i dag</th><th class="num">Saldo inkl. fremtidige</th><th class="num">Avstemt saldo</th></tr></thead><tbody>`;
  let tot = { A: 0, L: 0 };
  for (const g of ['A', 'L']) {
    const list = accountsOrdered(true).filter(a => ACC_TYPES[a.type].g === g && (ui.showArchived || !a.archived));
    if (!list.length) continue;
    h += `<tr class="sec"><td colspan="5">${GROUP_N[g]}</td></tr>`;
    for (const a of list) {
      const b = balToday.get(a.id) || 0; tot[g] += b;
      h += `<tr class="click" data-act="openLedger" data-id="${a.id}"><td>${esc(a.name)}${a.archived ? ' <span class="chip">arkivert</span>' : ''}</td><td class="muted">${ACC_TYPES[a.type].n}</td><td class="num ${b < 0 ? 'neg' : ''}">${kr(b)}</td><td class="num muted">${Math.abs((bal.get(a.id) || 0) - b) > 0.004 ? kr(bal.get(a.id)) : ''}</td><td class="num muted">${kr(recBal.get(a.id))}</td></tr>`;
    }
    h += `<tr class="sum"><td colspan="2">Sum ${GROUP_N[g].toLowerCase()}</td><td class="num">${kr(tot[g])}</td><td></td><td></td></tr>`;
  }
  h += `<tr class="sum"><td colspan="2">Netto formue</td><td class="num">${kr(tot.A + tot.L)}</td><td></td><td></td></tr></tbody></table></div>`;
  return h;
}
function vLedger(a) {
  const year = ui.ledgerYear;
  const txs = db.tx.filter(t => t.acc === a.id || t.to === a.id).sort((x, y) => x.date.localeCompare(y.date) || x.no - y.no);
  let bal = a.opening || 0, open = null, rows = [], recBal = a.opening || 0, sumIn = 0, sumOut = 0;
  for (const t of txs) {
    const d = txDelta(t, a.id);
    const side = t.acc === a.id ? 'rec' : 'rec2';
    if (t[side]) recBal += d;
    if (year && t.date < year + '-01-01') { bal += d; continue; }
    if (year && t.date > year + '-12-31') continue;
    if (open === null) open = bal;
    bal += d; if (d >= 0) sumIn += d; else sumOut -= d;
    rows.push({ t, d, bal, side });
  }
  if (open === null) open = bal;
  const bankBal = parseAmount(ui.bankBal);
  const ledgerRows = rows.map(({ t, d, bal, side }) => `<tr><td class="num muted">${t.no}</td><td>${fdate(t.date)}</td><td class="click" data-act="editTx" data-id="${t.id}">${esc(t.text) || '<span class="muted">–</span>'}</td><td>${t.type === 'T' ? `<span class="muted">${t.acc === a.id ? '→ ' + esc(accName(t.to)) : '← ' + esc(accName(t.acc))}</span>` : txCatCell(t)}</td><td class="num pos">${d > 0 ? kr(d) : ''}</td><td class="num neg">${d < 0 ? kr(-d) : ''}</td><td class="num">${kr(bal)}</td><td style="text-align:center"><input type="checkbox" data-act="rec" data-id="${t.id}" data-side="${side}" ${t[side] ? 'checked' : ''}></td></tr>`).join('');
  afterRender.push(() => { const w = $('#ledgerwrap'); if (w) w.scrollTop = w.scrollHeight; });
  return `<div class="row"><button class="btn" data-act="closeLedger">← Alle kontoer</button><h1 style="margin:0">${esc(a.name)}</h1><span class="muted">${ACC_TYPES[a.type].n}</span><span class="spacer"></span><button class="btn" data-act="editAcc" data-id="${a.id}">Rediger konto</button><button class="btn primary" data-act="newTx" data-acc="${a.id}">+ Ny føring</button></div>
  <div class="filters" style="margin-top:12px">
    <label class="f">Periode<select data-ui="ledgerYear">${yearOptions(year, `<option value="" ${year === '' ? 'selected' : ''}>Alle år</option>`)}</select></label>
    <div class="card row" style="padding:8px 12px">
      <span>Avstemt saldo: <b>${kr(recBal)}</b></span>
      <label class="f">Saldo ifølge bank<input data-ui="bankBal" value="${esc(ui.bankBal)}" style="width:130px"></label>
      ${ui.bankBal && !isNaN(bankBal) ? `<span>Differanse: <b class="${Math.abs(bankBal - recBal) < 0.005 ? 'pos' : 'neg'}">${kr(bankBal - recBal)}</b></span>` : ''}
      <label class="f">Merk alt t.o.m. dato som avstemt<span class="row"><input type="date" id="recUpto" value="${today()}"><button class="btn sm" data-act="recUpto" data-id="${a.id}">Merk</button></span></label>
    </div>
  </div>
  <div class="tablewrap" id="ledgerwrap"><table class="t compact"><thead><tr><th class="num">Bilag</th><th>Dato</th><th>Tekst</th><th>Kategori / motkonto</th><th class="num">Inn</th><th class="num">Ut</th><th class="num">Saldo</th><th>Avstemt</th></tr></thead><tbody>
  <tr class="grp"><td></td><td></td><td>Inngående saldo</td><td></td><td></td><td></td><td class="num">${kr(open)}</td><td></td></tr>
  ${ledgerRows}
  <tr class="sum"><td></td><td></td><td>Utgående saldo</td><td></td><td class="num">${kr(sumIn)}</td><td class="num">${kr(sumOut)}</td><td class="num">${kr(bal)}</td><td></td></tr>
  </tbody></table></div>`;
}

/* ---------- Rapporter ---------- */
function vRapporter() {
  const r = ui.rep;
  const tabs = [['resultat', 'Resultat'], ['person', 'Per person'], ['balanse', 'Balanse']];
  let h = `<h1>Rapporter</h1><div class="tabs">${tabs.map(([k, n]) => `<a data-act="setUi" data-k="rep.tab" data-v="${k}" class="${r.tab === k ? 'on' : ''}">${n}</a>`).join('')}</div>`;
  if (r.tab === 'resultat') h += repResultat();
  else if (r.tab === 'person') h += repPerson();
  else h += repBalanse();
  return h;
}
function repResultat() {
  const r = ui.rep, X = ix();
  let cols, colOf, extend, drill;
  if (r.mode === 'm') {
    const y = String(r.year);
    const cy = new Date().getFullYear();
    const elapsed = +y === cy ? new Date().getMonth() + 1 : 12;
    cols = [...MONTHS, 'Sum', 'Snitt/mnd'];
    colOf = t => t.date.startsWith(y) ? +t.date.slice(5, 7) - 1 : -1;
    extend = a => { const s = a.slice(0, 12).reduce((x, v) => x + v, 0); a[12] = s; a[13] = s / elapsed; };
    drill = c => c < 12 ? { from: `${y}-${pad(c + 1)}-01`, to: `${y}-${pad(c + 1)}-${lastDay(+y, c + 1)}` } : { from: `${y}-01-01`, to: `${y}-12-31` };
  } else {
    const ys = X.years;
    cols = [...ys.map(String), 'Snitt/år'];
    colOf = t => ys.indexOf(+t.date.slice(0, 4));
    extend = a => { a[ys.length] = a.slice(0, ys.length).reduce((x, v) => x + v, 0) / ys.length; };
    drill = c => c < ys.length ? { from: `${ys[c]}-01-01`, to: `${ys[c]}-12-31` } : {};
  }
  const n = cols.length;
  const sections = ['I', 'E'].map(kind => {
    const m = catMatrix(kind, n, colOf, r.person, r.splitUn);
    for (const a of m.values()) extend(a);
    return { title: KIND_N[kind], kind, m };
  });
  ui.drill = c => ({ ...drill(c), person: r.person });
  return `<div class="filters">
    <span class="seg"><button data-act="setUi" data-k="rep.mode" data-v="m" class="${r.mode === 'm' ? 'on' : ''}">Måneder</button><button data-act="setUi" data-k="rep.mode" data-v="y" class="${r.mode === 'y' ? 'on' : ''}">År mot år</button></span>
    ${r.mode === 'm' ? `<label class="f">År<select data-ui="rep.year">${yearOptions(r.year)}</select></label>` : ''}
    <label class="f">Person<select data-ui="rep.person">${personOptions(r.person, 'Hele husholdningen')}</select></label>
    ${r.person && r.person !== '_' ? `<label class="row small"><input type="checkbox" data-ui="rep.splitUn" ${r.splitUn ? 'checked' : ''}> Fordel felles/ufordelt likt</label>` : ''}
    <label class="row small"><input type="checkbox" data-ui="rep.sub" ${r.sub ? 'checked' : ''}> Vis underkategorier</label>
    <span class="spacer"></span><span class="muted small">Klikk på et beløp for å se føringene bak.</span>
  </div>
  <div class="tablewrap">${matrixTable(cols, sections, r.sub)}</div>`;
}
function matrixTable(cols, sections, showSub, fmt = kr0z) {
  const n = cols.length;
  let h = `<table class="t compact"><thead><tr><th>Kategori</th>${cols.map(c => `<th class="num">${esc(c)}</th>`).join('')}</tr></thead><tbody>`;
  const totals = {};
  for (const s of sections) {
    const { rows, total } = matrixRows(s.kind, s.m, n, showSub);
    totals[s.kind] = total;
    h += `<tr class="sec"><td colspan="${n + 1}">${s.title}</td></tr>`;
    for (const r of rows) {
      const cls = r.sub ? 'sub' : (showSub && r.hasKids ? 'grp' : '');
      const name = r.own ? '<span class="muted">(direkte på hovedkategori)</span>' : esc(r.c.name);
      h += `<tr class="${cls}"><td>${name}</td>${r.vals.map((v, i) => `<td class="num drill" data-act="drill" data-kind="${s.kind}" data-cat="${r.c.id}" ${r.own ? 'data-exact="1"' : ''} data-col="${i}" title="${kr(v)}">${fmt(v)}</td>`).join('')}</tr>`;
    }
    h += `<tr class="sum"><td>Sum ${s.title.toLowerCase()}</td>${total.map((v, i) => `<td class="num drill" data-act="drill" data-kind="${s.kind}" data-col="${i}" title="${kr(v)}">${fmt(v)}</td>`).join('')}</tr>`;
  }
  if (totals.I && totals.E) {
    h += `<tr class="sum"><td>Resultat (inntekter – kostnader)</td>${totals.I.map((v, i) => { const x = v - totals.E[i]; return `<td class="num ${x < 0 ? 'neg' : 'pos'}" title="${kr(x)}">${fmt(x)}</td>`; }).join('')}</tr>`;
  }
  return h + '</tbody></table>';
}
function repPerson() {
  const r = ui.rep;
  const y = String(r.year);
  const ps = db.persons;
  const showUn = !r.splitUn;
  const cols = [...ps.map(p => p.name), ...(showUn ? ['Felles / ufordelt'] : []), 'Sum'];
  const n = cols.length;
  const colIdx = new Map(ps.map((p, i) => [p.id, i]));
  if (showUn) colIdx.set('_', ps.length);
  const sections = ['I', 'E'].map(kind => {
    const m = new Map();
    for (const t of db.tx) {
      if (t.type !== kind || !t.date.startsWith(y)) continue;
      for (const l of t.lines) {
        let a = m.get(l.cat); if (!a) m.set(l.cat, a = zeros(n));
        for (const [p, v] of lineShares(l, r.splitUn)) { const i = colIdx.get(p); if (i !== undefined) a[i] += v; }
        a[n - 1] += l.amt;
      }
    }
    return { title: KIND_N[kind], kind, m };
  });
  ui.drill = c => ({ from: `${y}-01-01`, to: `${y}-12-31`, person: c < ps.length ? ps[c].id : (showUn && c === ps.length ? '_' : '') });
  return `<div class="filters">
    <label class="f">År<select data-ui="rep.year">${yearOptions(r.year)}</select></label>
    <label class="row small"><input type="checkbox" data-ui="rep.splitUn" ${r.splitUn ? 'checked' : ''}> Fordel felles/ufordelt likt på alle personer</label>
    <label class="row small"><input type="checkbox" data-ui="rep.sub" ${r.sub ? 'checked' : ''}> Vis underkategorier</label>
    <span class="spacer"></span><span class="muted small">Fordeling settes per linje i føringen, eller som standard på kategorien (Oppsett › Kategorier).</span>
  </div>
  <div class="tablewrap">${matrixTable(cols, sections, r.sub)}</div>`;
}
function repBalanse() {
  const r = ui.rep;
  const d = r.asof || today();
  const prev = `${+d.slice(0, 4) - 1}${d.slice(4)}`;
  const b1 = balances(d), b0 = balances(prev);
  let h = `<div class="filters"><label class="f">Per dato<input type="date" data-ui="rep.asof" value="${d}"></label></div>
  <div class="tablewrap free"><table class="t"><thead><tr><th>Konto</th><th class="num">${fdate(prev)}</th><th class="num">${fdate(d)}</th><th class="num">Endring</th></tr></thead><tbody>`;
  const tot = { A: [0, 0], L: [0, 0] };
  for (const g of ['A', 'L']) {
    h += `<tr class="sec"><td colspan="4">${GROUP_N[g]}</td></tr>`;
    for (const [tk, tv] of Object.entries(ACC_TYPES)) {
      if (tv.g !== g) continue;
      const list = accountsOrdered(true).filter(a => a.type === tk && (Math.abs(b1.get(a.id) || 0) >= 0.005 || Math.abs(b0.get(a.id) || 0) >= 0.005));
      if (!list.length) continue;
      let s0 = 0, s1 = 0;
      h += `<tr class="grp"><td colspan="4">${tv.n}</td></tr>`;
      for (const a of list) {
        const v0 = b0.get(a.id) || 0, v1 = b1.get(a.id) || 0; s0 += v0; s1 += v1;
        h += `<tr class="sub click" data-act="openLedger" data-id="${a.id}"><td>${esc(a.name)}</td><td class="num">${kr(v0)}</td><td class="num">${kr(v1)}</td><td class="num ${v1 - v0 < 0 ? 'neg' : 'pos'}">${kr(v1 - v0)}</td></tr>`;
      }
      tot[g][0] += s0; tot[g][1] += s1;
    }
    h += `<tr class="sum"><td>Sum ${GROUP_N[g].toLowerCase()}</td><td class="num">${kr(tot[g][0])}</td><td class="num">${kr(tot[g][1])}</td><td class="num">${kr(tot[g][1] - tot[g][0])}</td></tr>`;
  }
  const n0 = tot.A[0] + tot.L[0], n1 = tot.A[1] + tot.L[1];
  h += `<tr class="sum"><td>Netto formue</td><td class="num">${kr(n0)}</td><td class="num">${kr(n1)}</td><td class="num ${n1 - n0 < 0 ? 'neg' : 'pos'}">${kr(n1 - n0)}</td></tr></tbody></table></div>`;
  return h;
}

/* ---------- Budsjett ---------- */
function budArr(y, catId) { return db.budget[y]?.[catId]; }
function vBudsjett() {
  const b = ui.bud;
  const y = String(b.year);
  let h = `<div class="row"><h1>Budsjett ${y}</h1></div>
  <div class="filters">
    <label class="f">År<select data-ui="bud.year">${[...new Set([...ix().years, Math.max(...ix().years) + 1, +b.year])].sort((a, c) => c - a).map(v => `<option value="${v}" ${v === +b.year ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
    <span class="seg"><button data-act="setUi" data-k="bud.mode" data-v="f" class="${b.mode === 'f' ? 'on' : ''}">Oppfølging</button><button data-act="setUi" data-k="bud.mode" data-v="e" class="${b.mode === 'e' ? 'on' : ''}">Rediger budsjett</button></span>
    ${b.mode === 'f' ? `<label class="f">Til og med<select data-ui="bud.upto">${MONTHS_L.map((n, i) => `<option value="${i + 1}" ${+b.upto === i + 1 ? 'selected' : ''}>${n}</option>`).join('')}</select></label>` :
      `<button class="btn" data-act="budFromActual">Fyll fra faktiske tall ${+y - 1}</button><button class="btn" data-act="budCopyPrev">Kopier budsjett fra ${+y - 1}</button>`}
  </div>`;
  if (b.mode === 'e') return h + budEdit(y);
  return h + budFollow(y, +b.upto);
}
function budEdit(y) {
  let h = `<p class="muted small">Skriv inn månedsbeløp. «=» kopierer januar til alle måneder. Budsjett på hovedkategori og underkategorier summeres i oppfølgingen.</p><div class="tablewrap"><table class="t compact budget"><thead><tr><th>Kategori</th>${MONTHS.map(m => `<th class="num">${m}</th>`).join('')}<th class="num">Sum år</th><th></th></tr></thead><tbody>`;
  for (const kind of ['I', 'E']) {
    h += `<tr class="sec"><td colspan="15">${KIND_N[kind]}</td></tr>`;
    for (const { c, depth } of catList(kind)) {
      const a = budArr(y, c.id) || zeros(12);
      h += `<tr class="${depth ? 'sub' : 'grp'}"><td>${esc(c.name)}</td>${a.map((v, i) => `<td><input data-bud="${c.id}" data-m="${i}" value="${v ? NF0.format(v) : ''}"></td>`).join('')}<td class="num" id="bs-${c.id}">${kr0z(a.reduce((s, v) => s + v, 0))}</td><td><button class="btn sm link" data-act="budFill" data-id="${c.id}" title="Kopier januar til alle måneder">=</button></td></tr>`;
    }
  }
  return h + '</tbody></table></div>';
}
function budFollow(y, upto) {
  const py = String(+y - 1);
  // kolonner: 0 budsjett hittil, 1 faktisk hittil, 2 avvik, 3 budsjett år, 4 faktisk i fjor samme periode
  const res = {};
  for (const kind of ['I', 'E']) {
    const m = new Map();
    const get = id => { let a = m.get(id); if (!a) m.set(id, a = zeros(5)); return a; };
    for (const [cid, arr] of Object.entries(db.budget[y] || {})) {
      const c = cat(cid); if (!c || c.kind !== kind) continue;
      const a = get(cid);
      a[3] += arr.reduce((s, v) => s + v, 0);
      a[0] += arr.slice(0, upto).reduce((s, v) => s + v, 0);
    }
    for (const t of db.tx) {
      if (t.type !== kind) continue;
      const ty = t.date.slice(0, 4), tm = +t.date.slice(5, 7);
      if (tm > upto) continue;
      if (ty === y) for (const l of t.lines) get(l.cat)[1] += l.amt;
      else if (ty === py) for (const l of t.lines) get(l.cat)[4] += l.amt;
    }
    for (const a of m.values()) a[2] = kind === 'E' ? a[0] - a[1] : a[1] - a[0];
    res[kind] = matrixRows(kind, m, 5, true);
  }
  ui.drill = () => ({ from: `${y}-01-01`, to: `${y}-${pad(upto)}-${lastDay(+y, upto)}` });
  const row = (r, kind, cls, name) => {
    const [bud, act, dev, budY, prev] = r.vals;
    const pct = bud ? act / bud : 0;
    const over = kind === 'E' ? act > bud : act < bud;
    return `<tr class="${cls}"><td>${name}</td><td class="num">${kr0z(bud)}</td><td class="num drill" data-act="drill" data-kind="${kind}" ${r.c ? `data-cat="${r.c.id}"` : ''} ${r.own ? 'data-exact="1"' : ''} data-col="0">${kr0z(act)}</td><td class="num ${dev < 0 ? 'neg' : 'pos'}">${bud ? kr0(dev) : ''}</td><td>${bud ? `<div class="bar ${over && kind === 'E' ? 'over' : ''}" title="${Math.round(pct * 100)} %"><div style="width:${Math.min(100, pct * 100)}%"></div></div>` : ''}</td><td class="num muted">${kr0z(budY)}</td><td class="num muted">${kr0z(prev)}</td></tr>`;
  };
  let h = `<div class="tablewrap"><table class="t compact"><thead><tr><th>Kategori</th><th class="num">Budsjett hittil</th><th class="num">Faktisk hittil</th><th class="num">Avvik</th><th style="width:120px">Forbruk</th><th class="num">Budsjett hele året</th><th class="num">Faktisk i fjor (samme periode)</th></tr></thead><tbody>`;
  for (const kind of ['I', 'E']) {
    h += `<tr class="sec"><td colspan="7">${KIND_N[kind]}</td></tr>`;
    for (const r of res[kind].rows) h += row(r, kind, r.sub ? 'sub' : (r.hasKids ? 'grp' : ''), r.own ? '<span class="muted">(direkte på hovedkategori)</span>' : esc(r.c.name));
    h += row({ vals: res[kind].total }, kind, 'sum', 'Sum ' + KIND_N[kind].toLowerCase());
  }
  const t = res.I.total.map((v, i) => i === 2 ? null : v - res.E.total[i]);
  h += `<tr class="sum"><td>Resultat</td><td class="num">${kr0(t[0])}</td><td class="num">${kr0(t[1])}</td><td class="num">${kr0(t[1] - t[0])}</td><td></td><td class="num muted">${kr0(t[3])}</td><td class="num muted">${kr0(t[4])}</td></tr>`;
  return h + '</tbody></table></div>';
}

/* ---------- Oppsett ---------- */
function vOppsett() {
  const tabs = [['kategorier', 'Kategorier'], ['kontoer', 'Kontoer'], ['personer', 'Personer'], ['data', 'Data og sikkerhetskopi']];
  let h = `<h1>Oppsett</h1><div class="tabs">${tabs.map(([k, n]) => `<a data-act="setUi" data-k="setup" data-v="${k}" class="${ui.setup === k ? 'on' : ''}">${n}</a>`).join('')}</div>`;
  if (ui.setup === 'kategorier') h += setupCats();
  else if (ui.setup === 'kontoer') h += setupAccs();
  else if (ui.setup === 'personer') h += setupPersons();
  else h += setupData();
  return h;
}
function usageCounts() {
  const cnt = new Map(), accCnt = new Map(), perCnt = new Map();
  for (const t of db.tx) {
    accCnt.set(t.acc, (accCnt.get(t.acc) || 0) + 1);
    if (t.to) accCnt.set(t.to, (accCnt.get(t.to) || 0) + 1);
    for (const l of t.lines) {
      cnt.set(l.cat, (cnt.get(l.cat) || 0) + 1);
      if (l.alloc) for (const p in l.alloc.w) perCnt.set(p, (perCnt.get(p) || 0) + 1);
    }
  }
  for (const c of db.categories) if (c.alloc) for (const p in c.alloc.w) perCnt.set(p, (perCnt.get(p) || 0) + 1);
  return { cnt, accCnt, perCnt };
}
function allocText(a) {
  if (!allocSum(a)) return '<span class="muted">Felles</span>';
  return allocChips([{ amt: 1, alloc: a }]);
}
function setupCats() {
  const { cnt } = usageCounts();
  let h = `<div class="row" style="margin-bottom:10px"><label class="row small"><input type="checkbox" data-ui="showArchived" ${ui.showArchived ? 'checked' : ''}> Vis arkiverte</label></div><div class="grid g2">`;
  for (const kind of ['E', 'I']) {
    h += `<div><div class="row"><h2 style="margin:0">${KIND_N[kind]}</h2><span class="spacer"></span><button class="btn sm" data-act="editCat" data-kind="${kind}">+ Ny hovedkategori</button></div>
    <div class="tablewrap free" style="margin-top:8px"><table class="t compact cattree"><thead><tr><th>Kategori</th><th>Standardfordeling</th><th class="num">Føringer</th><th></th></tr></thead><tbody>`;
    for (const { c, depth } of catList(kind, ui.showArchived)) {
      h += `<tr class="${depth ? 'sub' : 'grp'} click" data-act="editCat" data-id="${c.id}"><td>${esc(c.name)}${c.archived ? ' <span class="chip">arkivert</span>' : ''}</td><td>${allocText(c.alloc)}</td><td class="num muted">${cnt.get(c.id) || ''}</td><td>${depth ? '' : `<button class="btn sm link" data-act="editCat" data-kind="${kind}" data-parent="${c.id}">+ under</button>`}</td></tr>`;
    }
    h += '</tbody></table></div></div>';
  }
  return h + '</div>';
}
function setupAccs() {
  const { accCnt } = usageCounts();
  const bal = balances();
  let h = `<div class="row" style="margin-bottom:10px"><button class="btn" data-act="editAcc">+ Ny konto</button><span class="muted small">Rekkefølge brukes i lister og rapporter.</span></div>
  <div class="tablewrap free"><table class="t compact"><thead><tr><th>Konto</th><th>Type</th><th class="num">Inngående saldo</th><th class="num">Saldo nå</th><th class="num">Føringer</th><th>Status</th><th>Rekkefølge</th></tr></thead><tbody>`;
  for (const a of accountsOrdered(true)) {
    h += `<tr class="click" data-act="editAcc" data-id="${a.id}"><td>${esc(a.name)}</td><td>${ACC_TYPES[a.type].n}</td><td class="num">${kr(a.opening)}</td><td class="num">${kr(bal.get(a.id))}</td><td class="num muted">${accCnt.get(a.id) || ''}</td><td>${a.archived ? '<span class="chip">arkivert</span>' : ''}</td><td><button class="btn sm" data-act="accMove" data-id="${a.id}" data-v="-1">↑</button> <button class="btn sm" data-act="accMove" data-id="${a.id}" data-v="1">↓</button></td></tr>`;
  }
  return h + '</tbody></table></div>';
}
function setupPersons() {
  const { perCnt } = usageCounts();
  return `<p class="muted">Personer brukes til å fordele kostnader og inntekter uten egne kategorier per person. Fordelingen settes per linje i føringen, eller som standard på en kategori.</p>
  <div class="card" style="max-width:560px"><table class="t compact"><thead><tr><th>Navn</th><th>Farge</th><th class="num">Brukt</th><th></th></tr></thead><tbody>
  ${db.persons.map(p => `<tr><td><input data-pname="${p.id}" value="${esc(p.name)}"></td><td><input type="color" data-pcolor="${p.id}" value="${p.color}"></td><td class="num muted">${perCnt.get(p.id) || ''}</td><td>${perCnt.get(p.id) ? '' : `<button class="btn sm danger" data-act="delPerson" data-id="${p.id}">Slett</button>`}</td></tr>`).join('')}
  </tbody></table><p><button class="btn" data-act="addPerson">+ Ny person</button></p></div>`;
}
function setupData() {
  const first = db.tx.reduce((m, t) => t.date < m ? t.date : m, '9999'), last = db.tx.reduce((m, t) => t.date > m ? t.date : m, '0000');
  const s = OD.state;
  const odCard = OD.enabled ? `<div class="card"><h2>OneDrive-synkronisering</h2>
    <p>Dataene lagres i din egen OneDrive (mappen <b>Apper › Husregnskap</b>) og synkroniseres mellom PC og mobil. Endringer gjort på to enheter samtidig slås sammen automatisk.</p>
    ${OD.signedIn() ? `<ul class="list-plain"><li><span>Konto</span><b>${esc(OD.user || 'Microsoft-konto')}</b></li><li><span>Status</span><b>${s.needLogin ? '<span class="neg">Innlogging utløpt</span>' : s.status === 'err' ? `<span class="neg">${esc(s.msg)}</span>` : s.status === 'sync' ? 'Synkroniserer…' : 'Synkronisert'}</b></li><li><span>Sist synkronisert</span><b>${s.last ? s.last.toLocaleString('nb-NO') : '–'}</b></li></ul>
      <div class="row" style="margin-top:10px">${s.needLogin ? '<button class="btn primary" data-act="odLogin">Logg inn på nytt</button>' : '<button class="btn primary" data-act="odSync">Synkroniser nå</button>'}<button class="btn" data-act="odLogout">Logg ut</button></div>`
      : `${s.msg ? `<p class="neg">${esc(s.msg)}</p>` : ''}<button class="btn primary" data-act="odLogin">Logg inn med Microsoft</button>`}
  </div>` : OD.configured ? '' : `<div class="card"><h2>OneDrive-synkronisering</h2><p class="muted">Ikke satt opp ennå. Krever at appen ligger på en nettadresse og er registrert hos Microsoft (se config.js).</p></div>`;
  return `<div class="grid g2">${odCard}
  ${OD.enabled ? '' : `<div class="card"><h2>Datafil (anbefalt)</h2>
    <p>Alt lagres automatisk i nettleseren. For trygg lagring – og for å kunne bruke appen på flere PC-er via OneDrive – kan du i tillegg koble til en datafil. Den oppdateres automatisk ved hver endring.</p>
    ${FS_OK ? `<p>${fileHandle ? `Tilkoblet: <b>${esc(fileHandle.name)}</b> ${filePerm ? '✓' : '(trenger tilgang)'}` : '<span class="muted">Ingen datafil tilkoblet.</span>'}</p>
    <div class="row"><button class="btn primary" data-act="fileNew">Lagre til ny datafil…</button><button class="btn" data-act="fileOpen">Åpne eksisterende datafil…</button>${fileHandle ? '<button class="btn" data-act="fileUnlink">Koble fra</button>' : ''}</div>
    <p class="muted small">Tips: Lagre filen i OneDrive-mappen, f.eks. ved siden av denne appen.</p>`
      : '<p class="neg">Denne nettleseren støtter ikke direkte fillagring. Bruk Microsoft Edge eller Google Chrome, eller ta jevnlige sikkerhetskopier under.</p>'}
  </div>`}
  <div class="card"><h2>Sikkerhetskopi</h2>
    <div class="row"><button class="btn" data-act="backup">Last ned sikkerhetskopi (.json)</button><button class="btn" data-act="restore">Gjenopprett fra sikkerhetskopi…</button></div>
    <h3>Eksport</h3><div class="row"><button class="btn" data-act="exportAll">Eksporter alle føringer til Excel (CSV)</button></div>
    <h3>Import fra 1Money</h3><p class="muted small">Erstatter alle data i appen med innholdet i en ny 1Money-eksport (CSV).</p><button class="btn" data-act="import1m">Importer 1Money-CSV…</button>
  </div>
  <div class="card"><h2>Statistikk</h2><ul class="list-plain">
    <li><span>Føringer</span><b>${db.tx.length.toLocaleString('nb-NO')}</b></li>
    <li><span>Periode</span><b>${fdate(first)} – ${fdate(last)}</b></li>
    <li><span>Kontoer</span><b>${db.accounts.length}</b></li>
    <li><span>Kategorier</span><b>${db.categories.length}</b></li>
    <li><span>Personer</span><b>${db.persons.length}</b></li>
    <li><span>Sist endret</span><b>${new Date(db.modified).toLocaleString('nb-NO')}</b></li>
  </ul></div>
  <div class="card"><h2>Faresone</h2><p class="muted small">Sletter alle data i nettleseren. Datafil og sikkerhetskopier påvirkes ikke.</p><button class="btn danger" data-act="wipe">Slett alle data</button></div>
  </div><input type="file" id="fileInput" hidden>`;
}

/* ---------- Føringsskjema ---------- */
let draft = null;
function newDraft(p = {}) {
  const first = accountsOrdered(false)[0];
  return { id: null, no: null, type: p.type || 'E', date: p.date || today(), acc: p.acc || db.settings.lastAcc || first?.id || '', to: '', amount: 0, text: '', lines: [{ cat: '', amt: 0, alloc: null }], rec: false, rec2: false };
}
function openTx(id, preset) {
  const t = id ? db.tx.find(x => x.id === id) : null;
  draft = t ? structuredClone(t) : newDraft(preset);
  if (draft.type !== 'T' && !draft.lines.length) draft.lines.push({ cat: '', amt: 0, alloc: null });
  renderTxModal();
}
function textList() {
  const seen = new Set(), out = [];
  for (const t of sortedTx()) { if (t.text && !seen.has(t.text)) { seen.add(t.text); out.push(t.text); if (out.length > 1500) break; } }
  return out.map(s => `<option value="${esc(s)}">`).join('');
}
function renderTxModal() {
  const d = draft, isT = d.type === 'T';
  openModal(`<div class="mhead"><h2>${d.id ? 'Bilag ' + d.no : 'Ny føring'}</h2><span class="seg">${['E', 'I', 'T'].map(k => `<button data-act="txType" data-v="${k}" class="${d.type === k ? 'on' : ''}">${TYPE_N[k]}</button>`).join('')}</span><button class="btn link" data-act="closeModal" title="Lukk (Esc)">✕</button></div>
  <div class="fgrid">
    <label class="f">Dato<input type="date" name="date" value="${d.date}"></label>
    <label class="f">${d.type === 'I' ? 'Til konto' : 'Fra konto'}<select name="acc">${accOptions(d.acc, true)}</select></label>
    ${isT ? `<label class="f">Til konto<select name="to">${accOptions(d.to, true)}</select></label><label class="f">Beløp<input name="amount" class="amt" value="${fmtIn(d.amount)}" inputmode="decimal" style="text-align:right"></label>` : ''}
    <label class="f span2">Tekst / notat<input name="text" list="dl-text" value="${esc(d.text)}" autocomplete="off" placeholder="F.eks. butikk eller beskrivelse"></label>
  </div>
  ${isT ? '' : `<div class="lines" id="lines">${linesHTML()}</div>`}
  <div class="row" style="margin-top:10px"><label class="row small"><input type="checkbox" name="rec" ${d.rec ? 'checked' : ''}> Avstemt</label><span id="txErr" class="neg small"></span></div>
  <div class="mfoot">${d.id ? '<button class="btn danger" data-act="txDelete">Slett</button><button class="btn" data-act="txCopy">Kopier til ny</button>' : ''}<span class="spacer"></span><button class="btn" data-act="closeModal">Avbryt</button>${d.id ? '' : '<button class="btn" data-act="txSave" data-new="1">Lagre og ny</button>'}<button class="btn primary" data-act="txSave">Lagre <kbd>Ctrl+Enter</kbd></button></div>
  <datalist id="dl-text">${textList()}</datalist>`, 'tx');
  // på mobil settes ikke fokus automatisk (ellers åpnes tastatur/forslagsliste med en gang)
  const f = d.id || isMobile() ? null : $('#modal [name=' + (isT ? 'amount' : 'text') + ']');
  if (f) f.focus();
}
function linesHTML() {
  const d = draft;
  if (isMobile()) catTotals = yearCatTotals();
  const total = d.lines.reduce((s, l) => s + (isFinite(l.amt) ? l.amt : 0), 0);
  return `<div class="lh"><span>Hovedkategori → underkategori</span><span style="text-align:right">Beløp</span><span>Fordeling på person</span><span></span></div>` +
    d.lines.map((l, i) => `<div class="line" data-i="${i}">
      ${catPickHTML(l)}
      <input class="amt ${isNaN(l.amt) ? 'invalid' : ''}" value="${isNaN(l.amt) ? esc(l.raw) : fmtIn(l.amt)}" inputmode="decimal" placeholder="0,00">
      ${allocSelectHTML(l.alloc)}
      <button class="btn sm link" data-act="rmLine" title="Fjern linje" ${d.lines.length < 2 ? 'disabled' : ''}>✕</button>
      ${allocPreset(l.alloc) === 'custom' ? allocGridHTML(l.alloc, l.amt) : ''}
    </div>`).join('') +
    `<div class="lfoot"><button class="btn sm" data-act="addLine">+ Legg til linje (del på flere kategorier)</button><span>Sum: <b id="ltotal">${kr(total)}</b></span></div>`;
}
function allocPreset(a) {
  if (!allocSum(a)) return a && a.custom ? 'custom' : '';
  const ents = Object.entries(a.w).filter(([, v]) => +v);
  if (a.custom) return 'custom';
  if (ents.length === 1 && a.m !== 'k') return 'p:' + ents[0][0];
  if (a.m !== 'k' && ents.length === db.persons.length && db.persons.length > 1 && ents.every(([, v]) => Math.abs(v - ents[0][1]) < 0.02)) return 'eq';
  return 'custom';
}
function allocSelectHTML(a) {
  const v = allocPreset(a);
  const opts = [['', 'Felles / ufordelt'], ...db.persons.map(p => ['p:' + p.id, p.name + ' 100 %']), ...(db.persons.length > 1 ? [['eq', 'Likt på alle']] : []), ['custom', 'Egendefinert…']];
  return `<select class="allocsel">${opts.map(([k, n]) => `<option value="${k}" ${k === v ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select>`;
}
function presetToAlloc(v, old) {
  if (v === '') return null;
  if (v.startsWith('p:')) return { m: 'p', w: { [v.slice(2)]: 100 } };
  if (v === 'eq') return { m: 'p', w: Object.fromEntries(db.persons.map(p => [p.id, r2(100 / db.persons.length)])) };
  const a = old && allocSum(old) ? structuredClone(old) : { m: 'p', w: {} };
  a.custom = true;
  return a;
}
function allocGridHTML(a, amt) {
  return `<div class="allocgrid">${db.persons.map(p => `<label class="row" style="gap:4px"><span class="dot" style="background:${p.color}"></span>${esc(p.name)} <input class="aw" data-p="${p.id}" value="${a.w[p.id] ? NF2.format(a.w[p.id]).replace(/,00$/, '') : ''}" inputmode="decimal"> ${a.m === 'k' ? 'kr' : '%'}</label>`).join('')}
    ${amt === null ? '' : `<span class="seg"><button data-act="allocMode" data-v="p" class="${a.m !== 'k' ? 'on' : ''}">%</button><button data-act="allocMode" data-v="k" class="${a.m === 'k' ? 'on' : ''}">kr</button></span>`}
    <span class="small aw-info">${allocInfo(a, amt)}</span></div>`;
}
function allocInfo(a, amt) {
  const s = allocSum(a);
  if (!s) return '<span class="muted">Fyll inn fordeling</span>';
  if (amt === null) return Math.abs(s - 100) > 0.05 ? `<span class="neg">Sum ${NF2.format(s)} % (skal være 100 %)</span>` : '<span class="pos">✓ 100 %</span>';
  const parts = db.persons.filter(p => +a.w[p.id]).map(p => `${esc(p.name)} ${kr((amt || 0) * a.w[p.id] / s)}`).join(' · ');
  if (a.m === 'k') {
    const rest = r2((amt || 0) - s);
    return rest ? `<span class="neg">Fordelt ${kr(s)} – gjenstår ${kr(rest)}</span>` : `<span class="pos">✓ ${parts}</span>`;
  }
  return Math.abs(s - 100) > 0.05 ? `<span class="neg">Sum ${NF2.format(s)} % (skal være 100 %)</span>` : `<span class="muted">${parts}</span>`;
}
function updateLineInfo(i) {
  const total = draft.lines.reduce((s, l) => s + (isFinite(l.amt) ? l.amt : 0), 0);
  const t = $('#ltotal'); if (t) t.textContent = kr(total);
  const l = draft.lines[i];
  const el = $(`#lines .line[data-i="${i}"] .aw-info`);
  if (el && l.alloc) el.innerHTML = allocInfo(l.alloc, l.amt);
}
function rerenderLines() { const el = $('#lines'); if (el) el.innerHTML = linesHTML(); }

/* Kategorivalg i to trinn: hovedkategori → underkategori */
function subCats(parentId, keep) { return (ix().kids.get(parentId) || []).filter(k => !k.archived || k.id === keep); }
const isMobile = () => matchMedia('(max-width: 700px)').matches;
const CAT_COLORS = ['#42a5f5', '#3f51b5', '#ec407a', '#ffa726', '#43a047', '#ef5350', '#7c4dff', '#d81b60', '#5c6bc0', '#26c6da', '#8bc34a', '#fbc02d', '#8d6e63', '#e53935', '#26a69a', '#ab47bc', '#ff7043', '#78909c'];
const CAT_ICONS = [[/dagligv|mat\b|matvar|butikk/, '🛒'], [/utebesp|restaurant|kafé|kafe/, '🍽️'], [/fritid|hobby|underhold|kultur/, '🎟️'], [/transport|bil|buss|reise\b|drivstoff/, '🚌'],
  [/helse|lege|apotek|tannl/, '💚'], [/gave/, '🎁'], [/fast/, '🧾'], [/klær|sko/, '👕'], [/invest|spar|aksje|fond/, '📈'], [/person|pleie/, '🧍'], [/hytt/, '🏡'], [/hjem|bolig|hus|innbo/, '🏠'],
  [/katt|hund|dyr/, '🐾'], [/ferie|fly/, '✈️'], [/usikk|diverse|annet|øvrig/, '⋯'], [/barn/, '🧸'], [/forsikr/, '🛡️'], [/strøm|energi/, '⚡'], [/telefon|mobil|internett/, '📱'],
  [/lønn|inntekt/, '💰'], [/renter/, '🏦'], [/trening|sport/, '🏃'], [/utdann|skole|kurs/, '🎓'], [/skatt|avgift/, '🏛️'], [/liv|kjærl/, '❤️']];
function catIcon(c) {
  const n = c.name.toLowerCase();
  for (const [re, ic] of CAT_ICONS) if (re.test(n)) return ic;
  return esc(c.name.trim().charAt(0).toUpperCase() || '?');
}
function catColor(c) {
  const p = c.parent ? cat(c.parent) : c;
  const i = ix().parents[p.kind].indexOf(p);
  return CAT_COLORS[(i < 0 ? 0 : i) % CAT_COLORS.length];
}
let catTotals = new Map();
function yearCatTotals() {
  const y = (draft.date || today()).slice(0, 4), m = new Map();
  for (const t of db.tx) {
    if (t.type !== draft.type || !t.date.startsWith(y)) continue;
    for (const l of t.lines) { m.set(l.cat, (m.get(l.cat) || 0) + l.amt); m.set('d:' + l.cat, (m.get('d:' + l.cat) || 0) + l.amt); const p = topCat(l.cat); if (p !== l.cat) m.set(p, (m.get(p) || 0) + l.amt); }
  }
  return m;
}
function catTile(c, act, label, sel) {
  const col = catColor(c), v = catTotals.get(label ? 'd:' + c.id : c.id);
  return `<button type="button" class="ctile ${sel ? 'on' : ''}" data-act="${act}" data-id="${c.id}" style="--cc:${col}"><span class="cname">${esc(label || c.name)}</span><span class="cicon">${catIcon(c)}</span><span class="camt">${v ? 'kr ' + kr0(v) : ''}</span></button>`;
}
/* Mobil: kategorier som rutenett med fargede ikoner. l.pick = 'main' | hovedkategori-id når rutenettet er åpent */
function catGridHTML(l) {
  const c = l.cat ? cat(l.cat) : null;
  if (c && !l.pick) {
    const col = catColor(c);
    return `<div class="catpick"><button type="button" class="catbtn" data-act="catPickOpen" style="--cc:${col}"><span class="cicon">${catIcon(c.parent ? cat(c.parent) : c)}</span><span class="cbtxt">${esc(catLabel(c))}</span><span class="muted small">Endre</span></button></div>`;
  }
  const pid = l.pick && l.pick !== 'main' ? l.pick : '';
  if (pid) {
    const p = cat(pid);
    return `<div class="catpick"><div class="cghead"><button type="button" class="btn sm link" data-act="catPickBack">← Alle kategorier</button><b>${esc(p.name)}</b></div>
      <div class="cgrid">${catTile(p, 'catTileSub', 'Bare ' + p.name, l.cat === p.id)}${subCats(pid, l.cat).map(k => catTile(k, 'catTileSub', '', k.id === l.cat)).join('')}</div></div>`;
  }
  const mains = catList(draft.type, false, c ? (c.parent || c.id) : '').filter(x => !x.depth).map(x => x.c);
  return `<div class="catpick">${c ? '<div class="cghead"><span class="small muted">Velg kategori</span><button type="button" class="btn sm link" data-act="catPickClose">Avbryt</button></div>' : ''}
    <div class="cgrid ${l.bad ? 'invalid' : ''}">${mains.map(p => catTile(p, 'catTileMain', '', c && (c.parent || c.id) === p.id)).join('') || '<span class="muted small">Ingen kategorier – opprett dem under Oppsett.</span>'}</div></div>`;
}
function catPickHTML(l) {
  if (isMobile()) return catGridHTML(l);
  const c = l.cat ? cat(l.cat) : null;
  const pid = c ? (c.parent || c.id) : '';
  const kids = pid ? subCats(pid, l.cat) : [];
  const mains = catList(draft.type, false, pid).filter(x => !x.depth).map(x => x.c);
  return `<div class="catpick">
    <select class="pcat ${l.bad && !pid ? 'invalid' : ''}" title="Hovedkategori"><option value="">Velg hovedkategori…</option>${mains.map(p => `<option value="${p.id}" ${p.id === pid ? 'selected' : ''}>${esc(p.name)}${p.archived ? ' (arkivert)' : ''}</option>`).join('')}</select>
    <select class="scat" title="Underkategori" ${kids.length ? '' : 'disabled'}>${!pid ? '<option value="">Underkategori</option>' : kids.length ? `<option value="">(bare ${esc(cat(pid).name)})</option>${kids.map(k => `<option value="${k.id}" ${k.id === l.cat ? 'selected' : ''}>${esc(k.name)}${k.archived ? ' (arkivert)' : ''}</option>`).join('')}` : '<option value="">(ingen underkategorier)</option>'}</select>
  </div>`;
}
function setLineCat(i, id) {
  const l = draft.lines[i];
  l.cat = id; l.bad = false; l.catText = '';
  const c = id ? cat(id) : null;
  // standardfordeling fra kategorien – erstatter bare en fordeling som selv var satt automatisk
  if (c?.alloc && (!allocSum(l.alloc) || l.autoAlloc)) { l.alloc = structuredClone(c.alloc); l.autoAlloc = true; }
  else if (l.autoAlloc && !c?.alloc) { l.alloc = null; l.autoAlloc = false; }
  rerenderLines();
}

function txModalInput(e) {
  const el = e.target, d = draft; if (!d) return;
  if (el.name === 'date') d.date = el.value;
  else if (el.name === 'acc') d.acc = el.value;
  else if (el.name === 'to') d.to = el.value;
  else if (el.name === 'text') d.text = el.value;
  else if (el.name === 'rec') d.rec = el.checked;
  else if (el.name === 'amount') { d.amount = parseAmount(el.value); el.classList.toggle('invalid', isNaN(d.amount)); }
  const line = el.closest('.line');
  if (!line) return;
  const i = +line.dataset.i, l = d.lines[i];
  if (el.classList.contains('pcat') || el.classList.contains('scat')) {
    if (e.type !== 'change') return;
    const isMain = el.classList.contains('pcat');
    const id = el.value || (isMain ? '' : line.querySelector('.pcat').value);
    setLineCat(i, id);
    const hasKids = id && isMain && subCats(id, '').length > 0;
    focusLine(i, hasKids ? '.scat' : '.amt');
  } else if (el.classList.contains('amt')) {
    l.amt = parseAmount(el.value); l.raw = el.value;
    el.classList.toggle('invalid', isNaN(l.amt));
    if (e.type === 'change' && !isNaN(l.amt)) el.value = fmtIn(l.amt);
    updateLineInfo(i);
  } else if (el.classList.contains('allocsel') && e.type === 'change') {
    l.alloc = presetToAlloc(el.value, l.alloc); l.autoAlloc = false;
    rerenderLines();
    if (el.value === 'custom') focusLine(i, '.aw');
  } else if (el.classList.contains('aw')) {
    const v = parseAmount(el.value);
    l.alloc.w[el.dataset.p] = isNaN(v) ? 0 : v; l.autoAlloc = false;
    updateLineInfo(i);
  }
}
function focusLine(i, sel) { const el = $(`#lines .line[data-i="${i}"] ${sel}`); if (el) { el.focus(); el.select?.(); } }
function applyMemo() {
  const d = draft; if (d.id || !d.text.trim()) return;
  const key = d.text.trim().toLowerCase();
  const prev = sortedTx().find(t => t.type === d.type && t.text.toLowerCase() === key);
  if (!prev) return;
  if (d.type === 'T') { if (!d.to) { d.to = prev.to; const s = $('#modal [name=to]'); if (s) s.value = prev.to; } return; }
  if (d.lines.length === 1 && !d.lines[0].cat && prev.lines.length === 1) {
    d.lines[0].cat = prev.lines[0].cat; d.lines[0].bad = false;
    d.lines[0].alloc = prev.lines[0].alloc ? structuredClone(prev.lines[0].alloc) : (cat(prev.lines[0].cat)?.alloc ? structuredClone(cat(prev.lines[0].cat).alloc) : null);
    rerenderLines(); focusLine(0, '.amt');
  }
}
function txSave(andNew) {
  const d = draft, err = m => { $('#txErr').textContent = m; };
  if (!/^\d{4}-\d\d-\d\d$/.test(d.date)) return err('Ugyldig dato.');
  if (!acc(d.acc)) return err('Velg konto.');
  let lines = [], amount;
  if (d.type === 'T') {
    if (!acc(d.to) || d.to === d.acc) return err('Velg en annen til-konto.');
    amount = parseAmount(d.amount);
    if (isNaN(amount) || !amount) return err('Fyll inn beløp.');
  } else {
    const used = d.lines.filter(l => l.cat || l.amt || l.catText);
    if (!used.length) return err('Fyll inn kategori og beløp.');
    for (const l of used) {
      if (!l.cat || cat(l.cat)?.kind !== d.type) { l.bad = true; rerenderLines(); return err('Velg kategori på alle linjer.'); }
      if (isNaN(l.amt) || !l.amt) return err('Ugyldig eller manglende beløp.');
      let alloc = null;
      if (l.alloc && allocSum(l.alloc)) {
        const s = allocSum(l.alloc);
        if (l.alloc.m === 'k' && Math.abs(s - l.amt) > 0.005) return err('Fordeling i kroner må summere til linjebeløpet.');
        if (l.alloc.m !== 'k' && Math.abs(s - 100) > 0.05) return err('Fordeling i prosent må summere til 100 %.');
        alloc = { m: l.alloc.m === 'k' ? 'k' : 'p', w: Object.fromEntries(Object.entries(l.alloc.w).filter(([, v]) => +v)) };
      }
      lines.push({ cat: l.cat, amt: r2(l.amt), alloc });
    }
    amount = r2(lines.reduce((s, l) => s + l.amt, 0));
  }
  const isNew = !d.id;
  const t = { id: d.id || nid('t'), no: d.no || ++db.seq.no, date: d.date, type: d.type, acc: d.acc, to: d.type === 'T' ? d.to : '', amount, text: d.text.trim(), lines, rec: !!d.rec, rec2: d.type === 'T' ? !!d.rec2 : false };
  const i = db.tx.findIndex(x => x.id === t.id);
  if (i >= 0) db.tx[i] = t; else db.tx.push(t);
  db.settings.lastAcc = t.acc;
  const preset = { type: t.type, date: t.date, acc: t.acc };
  closeModal();
  commit(isNew ? `Bilag ${t.no} lagret` : `Bilag ${t.no} oppdatert`);
  if (andNew) openTx(null, preset);
}

/* ---------- Kategori-, konto- og personredigering ---------- */
let catDraft = null;
function openCat(id, kind, parent) {
  const c = id ? cat(id) : null;
  catDraft = c ? structuredClone(c) : { id: null, name: '', kind, parent: parent || null, archived: false, alloc: null };
  renderCatModal();
}
function renderCatModal() {
  const c = catDraft, X = ix();
  const hasKids = c.id && (X.kids.get(c.id) || []).length > 0;
  const { cnt } = usageCounts();
  const used = c.id ? cnt.get(c.id) || 0 : 0;
  const unallocCount = c.id ? db.tx.reduce((n, t) => n + t.lines.filter(l => l.cat === c.id && !hasAlloc(l)).length, 0) : 0;
  const targets = catList(c.kind, false).filter(({ c: x }) => x.id !== c.id && x.parent !== c.id);
  openModal(`<div class="mhead"><h2>${c.id ? 'Rediger kategori' : 'Ny kategori'} <span class="muted small">(${KIND_N[c.kind].toLowerCase()})</span></h2><button class="btn link" data-act="closeModal">✕</button></div>
  <div class="fgrid">
    <label class="f">Navn<input id="cName" value="${esc(c.name)}"></label>
    <label class="f">Hovedkategori<select id="cParent" ${hasKids ? 'disabled title="Har underkategorier"' : ''}><option value="">(ingen – dette er en hovedkategori)</option>${X.parents[c.kind].filter(p => p.id !== c.id).map(p => `<option value="${p.id}" ${p.id === c.parent ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
    <div class="span2"><label class="f">Standardfordeling på person (foreslås automatisk i nye føringer)</label>
      <div class="lines" id="catAlloc" style="margin-top:4px"><div class="line" data-i="0" style="grid-template-columns:1fr">${allocSelectHTML(c.alloc)}${allocPreset(c.alloc) === 'custom' ? allocGridHTML(c.alloc, null) : ''}</div></div>
      ${c.id && unallocCount ? `<button class="btn sm" data-act="catApplyAlloc" style="margin-top:6px">Bruk standardfordelingen på ${unallocCount} eksisterende ufordelte linjer</button>` : ''}
    </div>
    <label class="row small span2"><input type="checkbox" id="cArch" ${c.archived ? 'checked' : ''}> Arkivert (skjules i nye føringer, beholdes i rapporter)</label>
  </div>
  ${c.id ? `<h3>Slå sammen</h3><div class="row"><span class="small muted">Flytt alle ${used} føringslinjer til</span><select id="cMerge"><option value="">Velg kategori…</option>${targets.map(({ c: x }) => `<option value="${x.id}">${esc(catLabel(x))}</option>`).join('')}</select><button class="btn sm" data-act="catMerge" ${hasKids ? 'disabled title="Flytt underkategoriene først"' : ''}>Flytt og slett denne</button></div>` : ''}
  <div class="mfoot">${c.id && !used && !hasKids ? '<button class="btn danger" data-act="catDelete">Slett</button>' : ''}<span class="spacer"></span><button class="btn" data-act="closeModal">Avbryt</button><button class="btn primary" data-act="catSave">Lagre</button></div>`, 'cat');
  $('#cName').focus();
}
function catModalInput(e) {
  const el = e.target, c = catDraft;
  if (el.classList.contains('allocsel') && e.type === 'change') { c.alloc = presetToAlloc(el.value, c.alloc); refreshCatAlloc(); }
  else if (el.classList.contains('aw')) { const v = parseAmount(el.value); c.alloc.w[el.dataset.p] = isNaN(v) ? 0 : v; const i = $('#catAlloc .aw-info'); if (i) i.innerHTML = allocInfo(c.alloc, null); }
}
function refreshCatAlloc() {
  const c = catDraft;
  if (c.alloc) c.alloc.m = 'p';
  $('#catAlloc').innerHTML = `<div class="line" data-i="0" style="grid-template-columns:1fr">${allocSelectHTML(c.alloc)}${allocPreset(c.alloc) === 'custom' ? allocGridHTML(c.alloc, null) : ''}</div>`;
}
function catCollect() {
  const c = catDraft;
  c.name = $('#cName').value.trim();
  if (!$('#cParent').disabled) c.parent = $('#cParent').value || null;
  c.archived = $('#cArch').checked;
  if (!c.name) { toast('Kategorien må ha et navn'); return null; }
  if (c.alloc && allocSum(c.alloc)) {
    if (Math.abs(allocSum(c.alloc) - 100) > 0.05) { toast('Fordelingen må summere til 100 %'); return null; }
    c.alloc = { m: 'p', w: Object.fromEntries(Object.entries(c.alloc.w).filter(([, v]) => +v)) };
  } else c.alloc = null;
  const dup = db.categories.find(x => x.id !== c.id && x.kind === c.kind && (x.parent || null) === (c.parent || null) && x.name.toLowerCase() === c.name.toLowerCase());
  if (dup) { toast('Det finnes allerede en kategori med dette navnet her'); return null; }
  return c;
}
function catSave() {
  const c = catCollect(); if (!c) return;
  if (c.id) Object.assign(cat(c.id), c);
  else { c.id = nid('c'); db.categories.push(c); }
  closeModal(); commit('Kategori lagret');
}

function openAcc(id) {
  const a = id ? acc(id) : { id: null, name: '', type: 'bank', opening: 0, archived: false, note: '' };
  const { accCnt } = usageCounts();
  const used = id ? accCnt.get(id) || 0 : 0;
  openModal(`<div class="mhead"><h2>${id ? 'Rediger konto' : 'Ny konto'}</h2><button class="btn link" data-act="closeModal">✕</button></div>
  <div class="fgrid">
    <label class="f">Navn<input id="aName" value="${esc(a.name)}"></label>
    <label class="f">Type<select id="aType">${Object.entries(ACC_TYPES).map(([k, v]) => `<option value="${k}" ${k === a.type ? 'selected' : ''}>${v.n} (${GROUP_N[v.g].toLowerCase()})</option>`).join('')}</select></label>
    <label class="f">Inngående saldo (før første føring)<input id="aOpen" value="${fmtIn(a.opening) || '0,00'}" style="text-align:right"></label>
    <label class="f">Notat<input id="aNote" value="${esc(a.note || '')}"></label>
    <label class="row small span2"><input type="checkbox" id="aArch" ${a.archived ? 'checked' : ''}> Arkivert (skjules i nye føringer)</label>
  </div>
  ${id ? `<h3>Slå sammen</h3><div class="row"><span class="small muted">Flytt alle ${used} føringer og inngående saldo til</span><select id="aMerge"><option value="">Velg konto…</option>${accOptions('', false, true).replace(`<option value="${id}"`, `<option disabled value="${id}"`)}</select><button class="btn sm" data-act="accMerge" data-id="${id}">Flytt og slett denne</button></div>` : ''}
  <div class="mfoot">${id && !used ? `<button class="btn danger" data-act="accDelete" data-id="${id}">Slett</button>` : ''}<span class="spacer"></span><button class="btn" data-act="closeModal">Avbryt</button><button class="btn primary" data-act="accSave" data-id="${id || ''}">Lagre</button></div>`, 'acc');
  $('#aName').focus();
}

/* ---------- Eksport / import ---------- */
function download(name, content, type) {
  const blob = content instanceof Blob ? content : new Blob([content], { type });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
function exportCSV(list, name) {
  const ps = db.persons;
  const q = v => { v = String(v ?? ''); return /[;"\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
  const n = v => (r2(v) || 0).toFixed(2).replace('.', ',');
  const head = ['Bilag', 'Dato', 'Type', 'Konto', 'Til konto', 'Hovedkategori', 'Underkategori', 'Tekst', 'Beløp', ...ps.map(p => 'Andel ' + p.name), 'Felles/ufordelt', 'Avstemt'];
  const rows = [head.join(';')];
  for (const t of [...list].sort((a, b) => a.date.localeCompare(b.date) || a.no - b.no)) {
    const base = [t.no, fdate(t.date), TYPE_N[t.type], accName(t.acc), t.to ? accName(t.to) : ''];
    if (t.type === 'T') { rows.push([...base, '', '', t.text, n(t.amount), ...ps.map(() => ''), '', t.rec ? 'Ja' : ''].map(q).join(';')); continue; }
    for (const l of t.lines) {
      const c = cat(l.cat), p = c?.parent ? cat(c.parent) : null;
      const sign = t.type === 'E' ? -1 : 1;
      const sh = new Map(lineShares(l));
      rows.push([...base, p ? p.name : c?.name, p ? c.name : '', t.text, n(sign * l.amt), ...ps.map(x => sh.has(x.id) ? n(sign * sh.get(x.id)) : ''), sh.has('_') ? n(sign * sh.get('_')) : '', t.rec ? 'Ja' : ''].map(q).join(';'));
    }
  }
  download(name, '﻿' + rows.join('\r\n'), 'text/csv;charset=utf-8');
}
function pickFile(accept) {
  return new Promise(res => {
    const inp = document.createElement('input'); inp.type = 'file'; inp.accept = accept;
    inp.onchange = () => res(inp.files[0] || null);
    inp.click();
  });
}
function stamp() { const d = new Date(); return `${isoOf(d)}_${pad(d.getHours())}${pad(d.getMinutes())}`; }

/* ---------- Handlinger ---------- */
const ACT = {
  nav(el) { ui.view = el.dataset.v; ui.accId = null; try { localStorage.setItem('hr-view', ui.view); } catch { } render(); window.scrollTo(0, 0); },
  newTx(el) { openTx(null, el.dataset.acc ? { acc: el.dataset.acc } : {}); },
  editTx(el) { openTx(el.dataset.id); },
  closeModal,
  setUi(el) { setPath(el.dataset.k, el.dataset.v); rerenderKeep(); },
  more() { ui.limit += 500; rerenderKeep(); },
  clearFilter() { ui.f = blankFilter(); ui.limit = 300; render(); },
  msDone(el) { el.closest('details.ms').open = false; },
  odLogin() { closeModal(); OD.login(); },
  async odSync() { await OD.sync(); if (ui.view === 'oppsett') rerenderKeep(); },
  odLogout() { if (!confirm('Logge ut av OneDrive på denne enheten? Dataene blir liggende både her og i OneDrive, men synkroniseres ikke før du logger inn igjen.')) return; OD.logout(); render(); },
  toggleFilters() { ui.showFilters = !ui.showFilters; rerenderKeep(); },
  msClear(el) { ui.f[el.dataset.k] = []; ui.limit = 300; msRefresh(el.dataset.k); },
  quickPeriod(el) { ui.f.from = el.dataset.a; ui.f.to = el.dataset.b; ui.limit = 300; rerenderKeep(); },
  openLedger(el) { ui.view = 'kontoer'; ui.accId = el.dataset.id; render(); window.scrollTo(0, 0); },
  closeLedger() { ui.accId = null; render(); },
  goData() { ui.view = 'oppsett'; ui.setup = 'data'; render(); },
  drill(el) {
    const ctx = ui.drill(+el.dataset.col) || {};
    const c = el.dataset.cat || '';
    ui.f = { ...blankFilter(), from: ctx.from || '', to: ctx.to || '', person: arr(ctx.person), type: arr(el.dataset.kind), cat: c ? [el.dataset.exact ? 'x:' + c : c] : [] };
    ui.limit = 300; ui.view = 'foringer'; render(); window.scrollTo(0, 0);
  },
  drillOv(el) {
    const d = new Date(), y = d.getFullYear(), m = d.getMonth() + 1;
    ui.f = { ...blankFilter(), from: `${y}-${pad(m)}-01`, to: `${y}-${pad(m)}-${lastDay(y, m)}`, cat: [el.dataset.cat], type: ['E'] };
    ui.view = 'foringer'; render();
  },
  rec(el) {
    const t = db.tx.find(x => x.id === el.dataset.id); if (!t) return;
    t[el.dataset.side] = el.checked; commit('', false);
    rerenderKeep();
  },
  recUpto(el) {
    const d = $('#recUpto').value; if (!d) return;
    let n = 0;
    for (const t of db.tx) {
      if (t.date > d) continue;
      if (t.acc === el.dataset.id && !t.rec) { t.rec = true; n++; }
      if (t.to === el.dataset.id && !t.rec2) { t.rec2 = true; n++; }
    }
    commit(`${n} føringer merket som avstemt`);
  },
  // føringsskjema
  txType(el) { draft.type = el.dataset.v; if (draft.type !== 'T') { draft.lines = draft.lines.filter(l => !l.cat || cat(l.cat)?.kind === draft.type); if (!draft.lines.length) draft.lines.push({ cat: '', amt: draft.amount || 0, alloc: null }); } else draft.amount = draft.amount || draft.lines.reduce((s, l) => s + (l.amt || 0), 0); renderTxModal(); },
  addLine() {
    draft.lines.push({ cat: '', amt: 0, alloc: null });
    rerenderLines(); if (!isMobile()) focusLine(draft.lines.length - 1, '.pcat');
  },
  catTileMain(el) {
    const i = +el.closest('.line').dataset.i, l = draft.lines[i], id = el.dataset.id;
    if (subCats(id, l.cat).length) { l.pick = id; rerenderLines(); return; }
    l.pick = null; setLineCat(i, id); focusLine(i, '.amt');
  },
  catTileSub(el) { const i = +el.closest('.line').dataset.i; draft.lines[i].pick = null; setLineCat(i, el.dataset.id); focusLine(i, '.amt'); },
  catPickOpen(el) { draft.lines[+el.closest('.line').dataset.i].pick = 'main'; rerenderLines(); },
  catPickBack(el) { draft.lines[+el.closest('.line').dataset.i].pick = 'main'; rerenderLines(); },
  catPickClose(el) { draft.lines[+el.closest('.line').dataset.i].pick = null; rerenderLines(); },
  rmLine(el) { const i = +el.closest('.line').dataset.i; draft.lines.splice(i, 1); rerenderLines(); },
  allocMode(el) {
    const line = el.closest('.line'); const i = +line.dataset.i;
    if (modalKind === 'cat') return;
    const l = draft.lines[i]; const old = l.alloc.m; const nm = el.dataset.v; if (old === nm) return;
    const s = allocSum(l.alloc);
    if (s) for (const k in l.alloc.w) l.alloc.w[k] = r2(nm === 'k' ? (l.amt || 0) * l.alloc.w[k] / s : l.alloc.w[k] / s * 100);
    l.alloc.m = nm; l.alloc.custom = true; l.autoAlloc = false; rerenderLines();
  },
  txSave(el) { txSave(!!el.dataset.new); },
  txDelete() { if (confirm(`Slette bilag ${draft.no}? Dette kan ikke angres.`)) { const no = draft.no; db.tx = db.tx.filter(t => t.id !== draft.id); closeModal(); commit(`Bilag ${no} slettet`); } },
  txCopy() { draft = { ...structuredClone(draft), id: null, no: null, date: today(), rec: false, rec2: false }; renderTxModal(); toast('Kopi – juster og lagre'); },
  // kategorier
  editCat(el, e) { e.stopPropagation(); openCat(el.dataset.id, el.dataset.kind, el.dataset.parent); },
  catSave,
  catDelete() { if (!confirm('Slette kategorien?')) return; db.categories = db.categories.filter(c => c.id !== catDraft.id); for (const y in db.budget) delete db.budget[y][catDraft.id]; closeModal(); commit('Kategori slettet'); },
  catMerge() {
    const to = $('#cMerge').value; if (!to) return toast('Velg kategori å flytte til');
    const from = catDraft.id;
    if (!confirm(`Flytte alle føringslinjer fra «${catLabel(from)}» til «${catLabel(to)}» og slette «${catLabel(from)}»?`)) return;
    for (const t of db.tx) for (const l of t.lines) if (l.cat === from) l.cat = to;
    for (const y in db.budget) { const b = db.budget[y]; if (b[from]) { b[to] = (b[to] || zeros(12)).map((v, i) => v + b[from][i]); delete b[from]; } }
    db.categories = db.categories.filter(c => c.id !== from);
    closeModal(); commit('Kategoriene er slått sammen');
  },
  catApplyAlloc() {
    const c = catCollect(); if (!c) return;
    if (!c.alloc) return toast('Velg en standardfordeling først');
    Object.assign(cat(c.id), c);
    let n = 0;
    for (const t of db.tx) for (const l of t.lines) if (l.cat === c.id && !hasAlloc(l)) { l.alloc = structuredClone(c.alloc); n++; }
    closeModal(); commit(`Fordeling satt på ${n} linjer`);
  },
  // kontoer
  editAcc(el, e) { e.stopPropagation(); openAcc(el.dataset.id); },
  accSave(el) {
    const id = el.dataset.id;
    const name = $('#aName').value.trim(); if (!name) return toast('Kontoen må ha et navn');
    const opening = parseAmount($('#aOpen').value); if (isNaN(opening)) return toast('Ugyldig inngående saldo');
    if (db.accounts.some(a => a.id !== id && a.name.toLowerCase() === name.toLowerCase())) return toast('Det finnes allerede en konto med dette navnet');
    const vals = { name, type: $('#aType').value, opening, note: $('#aNote').value.trim(), archived: $('#aArch').checked };
    if (id) Object.assign(acc(id), vals);
    else db.accounts.push({ id: nid('a'), order: db.accounts.length, ...vals });
    closeModal(); commit('Konto lagret');
  },
  accDelete(el) { if (!confirm('Slette kontoen?')) return; db.accounts = db.accounts.filter(a => a.id !== el.dataset.id); if (ui.accId === el.dataset.id) ui.accId = null; closeModal(); commit('Konto slettet'); },
  accMerge(el) {
    const from = el.dataset.id, to = $('#aMerge').value; if (!to || to === from) return toast('Velg konto å flytte til');
    if (!confirm(`Flytte alle føringer fra «${accName(from)}» til «${accName(to)}» og slette «${accName(from)}»?`)) return;
    for (const t of db.tx) { if (t.acc === from) t.acc = to; if (t.to === from) t.to = to; }
    const removed = db.tx.filter(t => t.type === 'T' && t.acc === t.to).length;
    db.tx = db.tx.filter(t => !(t.type === 'T' && t.acc === t.to));
    acc(to).opening = r2((acc(to).opening || 0) + (acc(from).opening || 0));
    db.accounts = db.accounts.filter(a => a.id !== from);
    if (ui.accId === from) ui.accId = to;
    closeModal(); commit('Kontoene er slått sammen' + (removed ? ` (${removed} interne overføringer fjernet)` : ''));
  },
  accMove(el, e) {
    e.stopPropagation();
    const list = accountsOrdered(true); const i = list.findIndex(a => a.id === el.dataset.id); const j = i + +el.dataset.v;
    if (j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j], list[i]];
    list.forEach((a, k) => a.order = k);
    commit();
  },
  // personer
  addPerson() { db.persons.push({ id: nid('p'), name: 'Ny person', color: PERSON_COLORS[db.persons.length % PERSON_COLORS.length] }); commit(); },
  delPerson(el) { if (!confirm('Slette personen?')) return; db.persons = db.persons.filter(p => p.id !== el.dataset.id); commit('Person slettet'); },
  // budsjett
  budFill(el) {
    const y = String(ui.bud.year), id = el.dataset.id;
    const a = budArr(y, id); if (!a) return;
    a.fill(a[0]); commit('', false); rerenderKeep();
  },
  budFromActual() {
    const y = String(ui.bud.year), py = String(+y - 1);
    if (!confirm(`Fylle budsjett ${y} med faktiske tall fra ${py} (avrundet til nærmeste 100)? Eksisterende budsjett for ${y} overskrives.`)) return;
    const b = db.budget[y] = {};
    for (const t of db.tx) {
      if (t.type === 'T' || !t.date.startsWith(py)) continue;
      const m = +t.date.slice(5, 7) - 1;
      for (const l of t.lines) (b[l.cat] ||= zeros(12))[m] += l.amt;
    }
    for (const k in b) b[k] = b[k].map(v => Math.round(v / 100) * 100);
    commit('Budsjett fylt fra faktiske tall');
  },
  budCopyPrev() {
    const y = String(ui.bud.year), py = String(+y - 1);
    if (!db.budget[py]) return toast(`Ingen budsjett for ${py}`);
    if (!confirm(`Kopiere budsjett fra ${py} til ${y}? Eksisterende budsjett for ${y} overskrives.`)) return;
    db.budget[y] = structuredClone(db.budget[py]); commit('Budsjett kopiert');
  },
  // data
  async fileNew() {
    try {
      const h = await showSaveFilePicker({ suggestedName: 'husregnskap-data.json', types: [{ description: 'Husregnskap-datafil', accept: { 'application/json': ['.json'] } }] });
      fileHandle = h; filePerm = true; await idb.set('fileHandle', h); await writeFile(); render(); toast('Datafil koblet til og lagret');
    } catch (e) { if (e.name !== 'AbortError') toast('Feil: ' + e.message); }
  },
  async fileOpen() {
    try {
      const [h] = await showOpenFilePicker({ types: [{ description: 'Husregnskap-datafil', accept: { 'application/json': ['.json'] } }] });
      const p = await h.requestPermission({ mode: 'readwrite' });
      const data = JSON.parse(await (await h.getFile()).text());
      if (data.app !== 'husregnskap') throw new Error('Filen er ikke en Husregnskap-datafil');
      if (!confirm(`Åpne datafilen «${h.name}» (${data.tx.length} føringer, sist endret ${new Date(data.modified).toLocaleString('nb-NO')})? Dataene i nettleseren erstattes.`)) return;
      db = migrate(data); fileHandle = h; filePerm = p === 'granted';
      await idb.set('fileHandle', h); invalidate(); await idb.set('db', db); lastSave = new Date(); render(); toast('Datafil åpnet');
    } catch (e) { if (e.name !== 'AbortError') toast('Feil: ' + e.message); }
  },
  async fileUnlink() { if (!confirm('Koble fra datafilen? Filen slettes ikke, men oppdateres ikke lenger.')) return; fileHandle = null; filePerm = false; await idb.del('fileHandle'); render(); },
  async fileGrant() {
    try { filePerm = (await fileHandle.requestPermission({ mode: 'readwrite' })) === 'granted'; if (filePerm) { saveErr = null; await syncFromFile(); } } catch (e) { toast('Feil: ' + e.message); }
    render();
  },
  backup() { download(`husregnskap-sikkerhetskopi_${stamp()}.json`, JSON.stringify(db), 'application/json'); },
  async restore() {
    const f = await pickFile('.json,application/json'); if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      if (data.app !== 'husregnskap') throw new Error('Filen er ikke en Husregnskap-sikkerhetskopi');
      if (!confirm(`Gjenopprette fra «${f.name}» (${data.tx.length} føringer)? Alle nåværende data erstattes.`)) return;
      db = migrate(data); db.modified = Date.now(); commit('Gjenopprettet fra sikkerhetskopi');
    } catch (e) { alert('Kunne ikke lese filen: ' + e.message); }
  },
  exportAll() { exportCSV(db.tx, `husregnskap-foringer_${stamp()}.csv`); },
  exportFiltered() { exportCSV(filterTx(ui.f), `husregnskap-utvalg_${stamp()}.csv`); },
  async import1m() {
    const f = await pickFile('.csv,text/csv'); if (!f) return;
    try {
      const nd = import1Money(await f.text());
      if (!confirm(`Importere ${nd.tx.length} føringer, ${nd.accounts.length} kontoer og ${nd.categories.length} kategorier fra «${f.name}»? ALLE nåværende data (også føringer, budsjett og fordelinger gjort i denne appen) erstattes. Ta gjerne sikkerhetskopi først.`)) return;
      db = nd; commit('Import fullført');
    } catch (e) { alert('Import feilet: ' + e.message); }
  },
  wipe() {
    if (!confirm('Slette ALLE data i nettleseren? Dette kan ikke angres (datafil og sikkerhetskopier påvirkes ikke).')) return;
    if (prompt('Skriv SLETT for å bekrefte') !== 'SLETT') return;
    const keep = db.persons; db = emptyDb(); db.persons = keep; commit('Alle data slettet');
  },
};

/* ---------- Hendelser ---------- */
const closeMs = except => $$('details.ms[open]').forEach(d => { if (d !== except) d.open = false; });
document.addEventListener('click', e => {
  const msd = e.target.closest('details.ms');
  if (msd && e.target === msd) { msd.open = false; return; } // trykk på mørk bakgrunn (mobil)
  closeMs(msd);
  const el = e.target.closest('[data-act]');
  if (!el || el.disabled) return;
  if (el.tagName === 'INPUT' && el.type === 'checkbox' && el.dataset.act === 'rec') { ACT.rec(el, e); return; }
  const fn = ACT[el.dataset.act]; if (!fn) return;
  if (el.tagName === 'A' || el.tagName === 'BUTTON') e.preventDefault();
  fn(el, e);
});
$('#modal-bg').addEventListener('mousedown', e => { if (e.target.id === 'modal-bg') closeModal(); });
let qTimer;
function onField(e) {
  const el = e.target;
  if (el.closest('#modal')) {
    if (modalKind === 'tx') { txModalInput(e); if (el.name === 'text' && e.type === 'change') applyMemo(); }
    else if (modalKind === 'cat') catModalInput(e);
    return;
  }
  if (el.dataset.per && e.type === 'change') {
    const p = periodOf(ui.f);
    if (el.dataset.per === 'y') { if (el.value) setPeriod(+el.value, p.y ? +p.m : 0); else { ui.f.from = ui.f.to = ''; rerenderKeep(); } }
    else setPeriod(+(p.y || ui.f.from.slice(0, 4) || new Date().getFullYear()), +el.value);
    return;
  }
  if (el.dataset.ms && e.type === 'change') {
    const k = el.dataset.ms;
    ui.f[k] = el.checked ? [...ui.f[k], el.value] : ui.f[k].filter(v => v !== el.value);
    ui.limit = 300; msRefresh(k);
    return;
  }
  if (el.classList.contains('ms-search')) {
    const q = el.value.trim().toLowerCase();
    const items = $$('.ms-it', el.closest('.ms-panel'));
    items.forEach(it => it.hidden = !!q && !it.dataset.s.includes(q));
    return;
  }
  if (el.dataset.f !== undefined) {
    if (e.type === 'input' && el.tagName !== 'INPUT') return;
    ui.f[el.dataset.f] = el.value; ui.limit = 300;
    if (el.dataset.f === 'q') { clearTimeout(qTimer); qTimer = setTimeout(() => { rerenderKeep(); const q = $('#q'); if (q) { q.focus(); q.setSelectionRange(q.value.length, q.value.length); } }, 200); }
    else if (e.type === 'change') rerenderKeep();
    return;
  }
  if (el.dataset.ui !== undefined && e.type === 'change') {
    let v = el.type === 'checkbox' ? el.checked : el.value;
    setPath(el.dataset.ui, v); rerenderKeep();
    return;
  }
  if (el.dataset.bud && e.type === 'change') {
    const y = String(ui.bud.year), id = el.dataset.bud, m = +el.dataset.m;
    const v = parseAmount(el.value);
    if (isNaN(v)) { el.classList.add('invalid'); return; }
    el.classList.remove('invalid');
    db.budget[y] ||= {}; const a = db.budget[y][id] ||= zeros(12);
    a[m] = v; el.value = v ? NF0.format(v) : '';
    if (!a.some(x => x)) delete db.budget[y][id];
    const s = $('#bs-' + id); if (s) s.textContent = kr0z(a.reduce((x, y) => x + y, 0));
    commit('', false);
    return;
  }
  if (el.dataset.pname && e.type === 'change') { const p = ix().per.get(el.dataset.pname); p.name = el.value.trim() || p.name; commit('Lagret', false); return; }
  if (el.dataset.pcolor && e.type === 'change') { ix().per.get(el.dataset.pcolor).color = el.value; commit('', false); return; }
}
document.addEventListener('input', onField);
document.addEventListener('change', onField);
document.addEventListener('toggle', e => { if (e.target.matches?.('details.ms') && e.target.open) e.target.querySelector('.ms-search')?.focus(); }, true);
document.addEventListener('keydown', e => {
  const inField = /INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName);
  if (modalKind) {
    if (e.key === 'Escape') { closeModal(); e.preventDefault(); }
    else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      document.activeElement?.dispatchEvent(new Event('change', { bubbles: true }));
      if (modalKind === 'tx') txSave(false); else if (modalKind === 'cat') catSave(); else if (modalKind === 'acc') $('[data-act=accSave]')?.click();
      e.preventDefault();
    }
    return;
  }
  if (e.key === 'Escape' && $('details.ms[open]')) { const d = $('details.ms[open]'); d.open = false; d.querySelector('summary').focus(); return; }
  if (!inField && !e.ctrlKey && !e.metaKey && !e.altKey) {
    if (e.key === 'n' || e.key === 'N') { openTx(null, {}); e.preventDefault(); }
    else if (e.key === '/') { ui.view = 'foringer'; render(); $('#q')?.focus(); e.preventDefault(); }
  }
});

/* ---------- Oppstart ---------- */
// Startdata (1Money-historikken) lastes bare når appen kjøres lokalt – de publiseres aldri på nett.
function loadStartData() {
  if (window.START_CSV) return Promise.resolve(true);
  if (!/^(file:|http:\/\/(localhost|127\.0\.0\.1))/.test(location.href)) return Promise.resolve(false);
  return new Promise(res => { const s = document.createElement('script'); s.src = 'data/startdata.js'; s.onload = () => res(!!window.START_CSV); s.onerror = () => res(false); document.head.appendChild(s); });
}
async function init() {
  if (OD.enabled) await OD.handleRedirect();
  let data = null, firstRun = false;
  try { data = await idb.get('db'); } catch (e) { saveErr = 'Nettleserlagring utilgjengelig: ' + e.message; }
  try { fileHandle = (await idb.get('fileHandle')) || null; } catch { fileHandle = null; }
  if (data) db = migrate(data);
  else if (!OD.signedIn() && await loadStartData()) {
    try { db = import1Money(window.START_CSV); firstRun = true; }
    catch (e) { db = emptyDb(); alert('Kunne ikke importere startdata: ' + e.message); }
    await persist();
  } else db = emptyDb();
  if (fileHandle && !OD.enabled) {
    try { filePerm = (await fileHandle.queryPermission({ mode: 'readwrite' })) === 'granted'; } catch { filePerm = false; }
    if (filePerm) await syncFromFile();
  }
  render();
  if (OD.enabled && OD.signedIn()) {
    await OD.sync();
    if (OD.state.needLogin && OD.autoLogin()) return;
    renderStatus();
  }
  if (OD.enabled && !OD.signedIn() && !db.tx.length) {
    openModal(`<div class="mhead"><h2>Velkommen til Husregnskap</h2></div>
    <p>Logg inn med Microsoft-kontoen din for å hente regnskapet fra OneDrive. Dataene lagres i din egen OneDrive og synkroniseres mellom PC og mobil.</p>
    ${OD.state.msg ? `<p class="neg">${esc(OD.state.msg)}</p>` : ''}
    <p class="muted small">Første gang: logg inn, og velg deretter «Gjenopprett fra sikkerhetskopi» under Oppsett › Data for å laste opp regnskapet fra PC-en.</p>
    <div class="mfoot"><button class="btn" data-act="restore">Gjenopprett fra sikkerhetskopi…</button><span class="spacer"></span><button class="btn primary" data-act="odLogin">Logg inn med Microsoft</button></div>`, 'info');
  } else if (firstRun) {
    openModal(`<div class="mhead"><h2>Velkommen til Husregnskap</h2></div>
    <p>Historikken fra 1Money er importert:</p>
    <ul><li><b>${db.tx.length.toLocaleString('nb-NO')}</b> føringer (${fdate(db.tx[0]?.date)} – ${fdate(db.tx.at(-1)?.date)})</li><li><b>${db.accounts.length}</b> kontoer med inngående saldo beregnet slik at saldoene stemmer med 1Money</li><li><b>${db.categories.length}</b> kategorier og underkategorier</li>${db.persons.length ? `<li>Personene <b>${db.persons.map(p => esc(p.name)).join('</b> og <b>')}</b>. Kategorier med et av navnene i seg har fått personen som standardfordeling.</li>` : ''}</ul>
    <p>Alt lagres automatisk i nettleseren. Jeg anbefaler å også koble til en <b>datafil</b> i OneDrive-mappen, så har du en trygg kopi og kan bruke appen fra flere PC-er.</p>
    <div class="mfoot"><span class="spacer"></span><button class="btn" data-act="closeModal">Senere</button>${FS_OK ? '<button class="btn primary" data-act="welcomeFile">Koble til datafil nå</button>' : ''}</div>`, 'info');
  }
}
ACT.welcomeFile = async () => { closeModal(); await ACT.fileNew(); };
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => { });
init();
