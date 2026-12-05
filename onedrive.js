/* Husregnskap – synkronisering mot egen OneDrive (Microsoft Graph, app-mappe).
   Innlogging: OAuth 2.0 authorization code + PKCE direkte mot Microsoft (ingen tredjepartsbibliotek).
   Dataene lagres komprimert i OneDrive › Apps › <appnavn> › husregnskap.json.gz.
   Ved samtidige endringer på flere enheter slås endringene sammen per føring/konto/kategori. */
'use strict';
const OD = (() => {
  const cfg = window.HR_CONFIG || {};
  const AUTH = `https://login.microsoftonline.com/${cfg.authority || 'common'}/oauth2/v2.0`;
  const SCOPE = 'Files.ReadWrite.AppFolder offline_access openid profile';
  const FILE = 'https://graph.microsoft.com/v1.0/me/drive/special/approot:/husregnskap.json.gz';
  const redirectUri = location.origin + location.pathname.replace(/index\.html$/, '');
  const LS_TOK = 'hr-od-tok', LS_STATE = 'hr-od-sync';

  let tok = readJSON(LS_TOK);
  let st = readJSON(LS_STATE) || {};          // { eTag, syncedModified, user }
  let running = null, again = false, timer = null, startModified = 0;
  const hasDb = () => typeof db !== 'undefined' && !!db;
  const s = { status: 'off', msg: '', last: st.last ? new Date(st.last) : null, needLogin: false };

  function readJSON(k) { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch { return null; } }
  function saveTok() { tok ? localStorage.setItem(LS_TOK, JSON.stringify(tok)) : localStorage.removeItem(LS_TOK); }
  function saveSt() { localStorage.setItem(LS_STATE, JSON.stringify(st)); }
  const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const rnd = n => b64url(crypto.getRandomValues(new Uint8Array(n)));
  function jwtName(idt) {
    try { const p = JSON.parse(decodeURIComponent(escape(atob(idt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))))); return p.preferred_username || p.name || ''; } catch { return ''; }
  }

  /* ---------- innlogging ---------- */
  async function login(silent) {
    if (hasDb()) await persist();
    const verifier = rnd(48);
    const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    const state = rnd(16);
    sessionStorage.setItem('hr-od-pkce', JSON.stringify({ verifier, state, silent: !!silent }));
    const q = new URLSearchParams({ client_id: cfg.clientId, response_type: 'code', redirect_uri: redirectUri, response_mode: 'query', scope: SCOPE, state, code_challenge: challenge, code_challenge_method: 'S256' });
    if (silent) q.set('prompt', 'none');
    if (st.user) q.set('login_hint', st.user);
    location.assign(`${AUTH}/authorize?${q}`);
  }
  async function tokenRequest(params) {
    const r = await fetch(`${AUTH}/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: cfg.clientId, scope: SCOPE, ...params }) });
    const j = await r.json();
    if (!r.ok) { const e = new Error(j.error_description || j.error || 'Innlogging feilet'); e.code = j.error; throw e; }
    tok = { access: j.access_token, refresh: j.refresh_token || tok?.refresh, exp: Date.now() + (j.expires_in - 120) * 1000 };
    if (j.id_token) st.user = jwtName(j.id_token) || st.user;
    st.signed = true; saveSt();
    saveTok();
  }
  /* Kalles ved oppstart: fullfører innlogging hvis vi kommer tilbake fra Microsoft. */
  async function handleRedirect() {
    const u = new URL(location.href);
    const code = u.searchParams.get('code'), err = u.searchParams.get('error'), state = u.searchParams.get('state');
    if (!code && !err) return;
    const pk = JSON.parse(sessionStorage.getItem('hr-od-pkce') || 'null');
    sessionStorage.removeItem('hr-od-pkce');
    history.replaceState(null, '', redirectUri);
    if (!pk || pk.state !== state) { s.msg = 'Innloggingen kunne ikke bekreftes. Prøv igjen.'; return; }
    if (err) {
      if (pk.silent) { sessionStorage.setItem('hr-od-nosilent', '1'); s.needLogin = true; }
      else s.msg = 'Innlogging avbrutt: ' + (u.searchParams.get('error_description') || err);
      return;
    }
    try { await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: pk.verifier }); s.needLogin = false; }
    catch (e) { s.msg = 'Innlogging feilet: ' + e.message; }
  }
  async function token() {
    if (tok?.access && Date.now() < tok.exp) return tok.access;
    if (tok?.refresh) {
      try { await tokenRequest({ grant_type: 'refresh_token', refresh_token: tok.refresh }); return tok.access; }
      catch (e) { if (e.code !== 'invalid_grant' && e.code !== 'interaction_required') throw e; }
    }
    tok = null; saveTok(); s.needLogin = true;
    const err = new Error('Innloggingen har utløpt'); err.login = true; throw err;
  }
  function logout() {
    tok = null; saveTok(); st = {}; saveSt(); idb.del('syncBase');
    s.status = 'off'; s.last = null; s.needLogin = false;
  }

  /* ---------- Graph ---------- */
  async function graph(url, opt = {}) {
    const r = await fetch(url, { ...opt, headers: { Authorization: 'Bearer ' + await token(), ...(opt.headers || {}) } });
    if (r.status === 401) { tok.exp = 0; saveTok(); return fetch(url, { ...opt, headers: { Authorization: 'Bearer ' + await token(), ...(opt.headers || {}) } }); }
    return r;
  }
  async function gzip(obj) { return new Response(new Blob([JSON.stringify(obj)]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer(); }
  async function gunzip(buf) { return JSON.parse(await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).text()); }

  async function download() {
    const r = await graph(FILE + ':/content');
    if (!r.ok) throw new Error('Nedlasting feilet (' + r.status + ')');
    return gunzip(await r.arrayBuffer());
  }
  async function upload(data, eTag) {
    const h = { 'Content-Type': 'application/gzip' };
    if (eTag) h['If-Match'] = eTag; else h['If-None-Match'] = '*';
    const r = await graph(FILE + ':/content', { method: 'PUT', headers: h, body: await gzip(data) });
    if (r.status === 412 || r.status === 409) return null;   // noen andre har lagret i mellomtiden
    if (!r.ok) throw new Error('Opplasting feilet (' + r.status + ')');
    return (await r.json()).eTag;
  }

  /* ---------- sammenslåing (3-veis: sist synkroniserte / denne enheten / OneDrive) ---------- */
  const js = x => x === undefined ? undefined : JSON.stringify(x);
  function pick(b, l, r) {
    const lc = js(l) !== js(b), rc = js(r) !== js(b);
    if (!rc) return l;
    if (!lc) return r;
    return l !== undefined ? l : r;     // begge endret: denne enheten vinner (en sletting her taper mot en endring der)
  }
  function mergeList(b = [], l = [], r = []) {
    const B = new Map(b.map(x => [x.id, x])), L = new Map(l.map(x => [x.id, x])), R = new Map(r.map(x => [x.id, x]));
    const out = [];
    for (const id of new Set([...L.keys(), ...R.keys()])) { const v = pick(B.get(id), L.get(id), R.get(id)); if (v !== undefined) out.push(v); }
    return out;
  }
  const flatBud = bud => { const o = {}; for (const y in bud || {}) for (const c in bud[y]) o[y + '|' + c] = bud[y][c]; return o; };
  function merge(base, local, remote) {
    base ||= {};
    const m = { ...local, modified: Date.now() };
    for (const k of ['accounts', 'categories', 'persons', 'tx']) m[k] = mergeList(base[k], local[k], remote[k]);
    const B = flatBud(base.budget), L = flatBud(local.budget), R = flatBud(remote.budget);
    m.budget = {};
    for (const k of new Set([...Object.keys(L), ...Object.keys(R)])) {
      const v = pick(B[k], L[k], R[k]); if (v === undefined) continue;
      const [y, c] = k.split('|'); (m.budget[y] ||= {})[c] = v;
    }
    m.seq = { id: Math.max(local.seq?.id || 0, remote.seq?.id || 0), no: Math.max(local.seq?.no || 0, remote.seq?.no || 0, ...m.tx.map(t => t.no || 0)) };
    // like bilagsnummer fra to enheter: gi de siste nye numre
    const seen = new Set();
    for (const t of [...m.tx].sort((a, b) => a.no - b.no || (a.id < b.id ? -1 : 1))) { if (seen.has(t.no)) t.no = ++m.seq.no; seen.add(t.no); }
    return m;
  }

  /* ---------- synkronisering ---------- */
  const isEmpty = d => !d.tx.length && !d.accounts.length && !d.categories.length;
  async function syncOnce() {
    s.status = 'sync'; s.msg = ''; renderStatus();
    const meta = await graph(FILE);
    const local = db;
    const dirty = local.modified !== st.syncedModified && !isEmpty(local);
    if (meta.status === 404) {
      if (isEmpty(local)) { s.status = 'ok'; s.msg = 'OneDrive er tom – legg inn eller gjenopprett data.'; return; }
      const e = await upload(local, null);
      if (!e) throw new Error('retry');
      return done(local, e);
    }
    if (!meta.ok) throw new Error('OneDrive svarte ' + meta.status);
    const m = await meta.json();
    if (m.eTag === st.eTag) {
      if (!dirty) return done(local, m.eTag, true);
      const e = await upload(local, m.eTag);
      if (!e) throw new Error('retry');
      return done(local, e);
    }
    // filen er endret et annet sted
    const remote = migrate(await download());
    if (!dirty) { await adopt(remote); return done(remote, m.eTag); }
    const merged = merge(await idb.get('syncBase'), local, remote);
    await adopt(merged);
    const e = await upload(merged, m.eTag);
    if (!e) throw new Error('retry');
    toast('Endringer fra andre enheter er slått sammen med dine');
    return done(merged, e);
  }
  async function adopt(d) {
    if (db.modified !== startModified) d = merge(await idb.get('syncBase'), db, d); // brukeren endret noe mens vi lastet ned
    db = d; invalidate(); await idb.set('db', db); render();
  }
  async function done(d, eTag, unchanged) {
    st.eTag = eTag; st.syncedModified = d.modified; st.last = Date.now(); saveSt();
    if (!unchanged) await idb.set('syncBase', d);
    s.status = 'ok'; s.last = new Date(st.last);
  }
  async function sync() {
    if (!signedIn()) return;
    if (running) { again = true; return running; }
    running = (async () => {
      for (let i = 0; i < 4; i++) {
        startModified = db.modified;
        try { await syncOnce(); break; }
        catch (e) {
          if (e.message === 'retry' && i < 3) continue;
          s.status = 'err';
          if (e.login) { s.msg = 'Logg inn på nytt for å synkronisere.'; }
          else s.msg = navigator.onLine === false ? 'Frakoblet – synkroniserer når nettet er tilbake.' : 'Synkronisering feilet: ' + e.message;
          break;
        }
      }
    })();
    try { await running; } finally {
      running = null; renderStatus();
      if (again || localDirty()) { again = false; schedule(300); }
    }
  }
  function schedule(ms = 1500) { if (!signedIn()) return; clearTimeout(timer); timer = setTimeout(sync, ms); }
  const signedIn = () => !!(cfg.clientId && (tok || st.signed));
  function autoLogin() {   // stille ny innlogging når 24-timers økten er utløpt
    if (s.needLogin && st.signed && !sessionStorage.getItem('hr-od-nosilent')) { login(true); return true; }
    return false;
  }
  const localDirty = () => hasDb() && db.modified !== st.syncedModified && s.status === 'ok';

  document.addEventListener('visibilitychange', () => {
    if (!signedIn() || !hasDb()) return;
    if (document.visibilityState === 'visible') { if (s.needLogin && !modalKind && autoLogin()) return; schedule(200); }
    else if (db.modified !== st.syncedModified) sync();
  });
  window.addEventListener('online', () => schedule(500));

  return {
    get enabled() { return !!cfg.clientId && /^https?:$/.test(location.protocol); },
    get configured() { return !!cfg.clientId; },
    get user() { return st.user || ''; },
    get dirty() { return hasDb() && db.modified !== st.syncedModified; },
    redirectUri, state: s, signedIn, login, logout, handleRedirect, sync, schedule, merge, autoLogin,
  };
})();
