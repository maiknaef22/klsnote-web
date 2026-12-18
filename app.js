// KLSnote – Tablet-App (nur Anzeige, offline-fähig)
const CFG = window.KLS_CONFIG;
const APP_VERSION = '0.28.3';
const WEB_STAND = '18.12.-b';   // Stand der Web-Dateien (zum Prüfen, ob der Browser die neuen Dateien hat)   // Version der App (in config.js steht nur noch die Server-Adresse)
const $ = (s) => document.querySelector(s);
let tab = 'docs';   // 'docs' | 'bms' | 'fav'
const expanded = new Set();   // aufgeklappte Dokumente
// Gültigkeit: Dokument nur in den gewählten Jahren anzeigen (Datum des Tablets); keine Jahre = immer
const validNow = (d) => !d || !d.years || !d.years.length || d.years.includes(new Date().getFullYear());
const visibleDocs = () => state.index.docs.filter(validNow);
// aufgeklappte Kategorien merken (bleibt nach Neustart erhalten)
let openCats = new Set();
try { openCats = new Set(JSON.parse(localStorage.getItem('klsOpenCats') || '[]')); } catch (e) { /* egal */ }
const saveOpen = () => { try { localStorage.setItem('klsOpenCats', JSON.stringify([...openCats])); } catch (e) { /* egal */ } };

/* ============================================================ Speicher
 * Auf dem Tablet (Capacitor): Dateien im App-Speicher (Filesystem-Plugin)
 * Im Browser (zum Testen am PC): IndexedDB
 */
const Cap = window.Capacitor;
const isNative = !!(Cap && Cap.isNativePlatform && Cap.isNativePlatform());
const store = isNative ? nativeStore() : idbStore();
// Browser-Version: Dokumente erst beim Öffnen laden (ausser „alle speichern“ ist eingeschaltet)
const webLazy = () => !isNative && !(state.settings && state.settings.keepAll);
const canOpen = (d) => !!(d && (state.files[d.id] || webLazy() || d.udoc));
const missCls = (d) => (d && state.files[d.id] ? '' : webLazy() || (d && d.udoc) ? ' remote' : ' missing');   // eigene Dokumente: beim Öffnen laden

function nativeStore() {
  const FS = Cap.Plugins.Filesystem;
  const DIR = 'DATA';
  return {
    async getState() {
      try {
        const r = await FS.readFile({ path: 'state.json', directory: DIR, encoding: 'utf8' });
        return JSON.parse(r.data);
      } catch { return null; }
    },
    async setState(s) {
      await FS.writeFile({ path: 'state.json', directory: DIR, encoding: 'utf8', data: JSON.stringify(s) });
    },
    async writeFile(name, base64) {
      await FS.writeFile({ path: 'docs/' + name, directory: DIR, data: base64, recursive: true });
    },
    async deleteFile(name) {
      try { await FS.deleteFile({ path: 'docs/' + name, directory: DIR }); } catch { /* schon weg */ }
    },
    async fileUrl(name) {
      const { uri } = await FS.getUri({ path: 'docs/' + name, directory: DIR });
      return Cap.convertFileSrc(uri);
    },
    releaseUrl() {},
    async writeText(name, pages) {
      await FS.writeFile({ path: 'text/' + name + '.json', directory: DIR, encoding: 'utf8', data: JSON.stringify(pages), recursive: true });
    },
    async readText(name) {
      try { return JSON.parse((await FS.readFile({ path: 'text/' + name + '.json', directory: DIR, encoding: 'utf8' })).data); } catch { return null; }
    },
    async deleteText(name) {
      try { await FS.deleteFile({ path: 'text/' + name + '.json', directory: DIR }); } catch { /* schon weg */ }
    },
  };
}

function idbStore() {
  const db = new Promise((res, rej) => {
    const r = indexedDB.open('klsnote', 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('kv'); r.result.createObjectStore('files'); };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  const tx = async (storeName, mode, fn) => {
    const d = await db;
    return new Promise((res, rej) => {
      const t = d.transaction(storeName, mode);
      const req = fn(t.objectStore(storeName));
      t.oncomplete = () => res(req && req.result);
      t.onerror = () => rej(t.error);
    });
  };
  return {
    getState: () => tx('kv', 'readonly', (s) => s.get('state')).then((v) => v || null),
    setState: (st) => tx('kv', 'readwrite', (s) => s.put(st, 'state')),
    writeFile: (name, b64) => tx('files', 'readwrite', (s) => s.put(b64ToBlob(b64), name)),
    deleteFile: (name) => tx('files', 'readwrite', (s) => s.delete(name)),
    fileUrl: async (name) => URL.createObjectURL(await tx('files', 'readonly', (s) => s.get(name))),
    releaseUrl: (url) => URL.revokeObjectURL(url),
    writeText: (name, pages) => tx('files', 'readwrite', (s) => s.put(pages, 'txt:' + name)),
    readText: (name) => tx('files', 'readonly', (s) => s.get('txt:' + name)).then((v) => v || null),
    deleteText: (name) => tx('files', 'readwrite', (s) => s.delete('txt:' + name)),
  };
}

function b64ToBlob(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: 'application/pdf' });
}

/* ============================================================ Zustand */
let state = {
  settings: { serverUrl: CFG.SERVER_URL, user: '', pin: '', key: '' },
  index: { version: null, docs: [], bookmarks: [] },   // zuletzt vollständig synchronisierter Index
  files: {},                            // id -> { modified, file }
  lastSync: null,
  fav: { d: [], b: [] },
  view: 'list',
  pc: {},                               // Seitenzahl pro Datei (wird beim Einlesen/Öffnen ermittelt)                         // Darstellung der Dokumente: 'list' oder 'tiles'
  txt: {},                              // Volltext-Index: Dateiname -> Anzahl Seiten (0 = kein Text, -1 = Fehler)                // Favoriten auf diesem Tablet (Dokument-IDs, Abschnitt-IDs)
  favNames: {},                         // eigene Namen für Favoriten, z. B. { 'd:ID': 'Mein Name' }
  myBm: [],                             // eigene (lokale) Lesezeichen dieses Tablets
  notes: {},                            // Kommentare pro Benutzer: { benutzer: [ {id, docId, p, x, y, text, created, updated} ] }
};
const saveState = () => store.setState(state);

/* ============================================================ Server */
// Gerätebezeichnung für die Verwaltung (z. B. "SM-X210 · Android 14")
/** POST an die Web-App (text/plain → keine CORS-Vorabfrage, klappt auch im Browser) */
/* ---- Ladebildschirm mit Ladebalken (Hochladen, Speichern, Rechnen) */
const Loader = (() => {
  let el = null, count = 0, delay = 0, raf = 0, job = null, batch = null, shown = false;
  const ensure = () => {
    if (el) return el;
    el = document.createElement('div');
    el.className = 'klsload hidden';
    el.innerHTML = '<div class="klsbox"><div class="klsspin"></div><b class="klst"></b><div class="klss"></div><div class="klsbar"><i></i></div><div class="klsp"></div></div>';
    document.body.appendChild(el);
    return el;
  };
  const paint = () => {
    const e = ensure();
    if (!job) return;
    e.querySelector('.klst').textContent = job.title;
    e.querySelector('.klss').textContent = batch ? batch.name : (job.sub || '');
    let pct = null;
    if (job.est) pct = job.done ? 1 : 0.95 * (1 - Math.exp(-(Date.now() - job.t0) / job.est));
    if (job.pct != null) pct = job.pct;
    if (batch && pct != null) pct = (batch.i + pct) / batch.n;
    if (batch && pct == null) pct = batch.i / batch.n;
    const bar = e.querySelector('.klsbar');
    bar.classList.toggle('ind', pct == null);
    bar.querySelector('i').style.width = pct == null ? '' : Math.round(pct * 100) + '%';
    e.querySelector('.klsp').textContent = (batch ? 'Datei ' + (batch.i + 1) + ' von ' + batch.n + (pct != null ? ' · ' : '') : '') + (pct != null ? Math.round(pct * 100) + ' %' : '');
  };
  const loop = () => { paint(); raf = job && (job.est || batch) ? requestAnimationFrame(loop) : 0; };
  const open = () => { ensure().classList.remove('hidden'); shown = true; if (!raf) loop(); };
  return {
    /* start(Titel, {sub, bytes, now}) – bei grossen Daten läuft der Balken nach geschätzter Dauer */
    start(title, o) {
      o = o || {};
      count++;
      if (job && job.lock && !o.lock) return { nested: true };
      const bytes = o.bytes || 0;
      job = { title, sub: o.sub || '', t0: Date.now(), est: bytes > 150000 ? 1500 + bytes / 350 : 0, pct: o.pct == null ? null : o.pct, lock: !!o.lock };
      clearTimeout(delay);
      if (o.now || bytes > 150000 || batch) open(); else delay = setTimeout(() => { if (count > 0) open(); }, 250);
      paint();
      return job;
    },
    set(p) { if (job) { Object.assign(job, p); paint(); } },
    end(tk) {
      count = Math.max(0, count - 1);
      if (tk && tk.nested) return;
      if (job) job.done = true;
      paint();
      if (count === 0 && !batch) this.hide();
    },
    size(b) { return b < 1048576 ? Math.max(1, Math.round(b / 1024)) + ' KB' : (b / 1048576).toFixed(1) + ' MB'; },
    batch(i, n, name) { batch = n ? { i, n, name: name || '' } : null; if (batch) open(); paint(); },
    hide() {
      clearTimeout(delay); cancelAnimationFrame(raf); raf = 0;
      count = 0; job = null; batch = null;
      if (el && shown) { el.classList.add('hidden'); shown = false; }
    },
  };
})();

async function apiPost(body) {
  let url;
  try { url = new URL(state.settings.serverUrl); } catch (e) { const err = new Error('Server-Adresse ungültig'); err.server = true; throw err; }
  let r;
  try {
    r = await fetch(url.toString(), { method: 'POST', redirect: 'follow', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ ...body, user: state.settings.user || '', pin: state.settings.pin || '' }) });
  } catch (e) { const err = new Error('Keine Verbindung zum Server.'); err.offline = true; throw err; }
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch (e) { /* keine JSON-Antwort */ }
  if (!j) { const err = new Error(`Unerwartete Antwort vom Server (HTTP ${r.status}).`); err.server = true; throw err; }
  if (!j.ok) { const e = new Error(j.error || 'Serverfehler'); e.server = true; e.code = j.code; throw e; }
  return j;
}

function deviceLabel() {
  const ua = navigator.userAgent || '';
  const m = ua.match(/Android ([\d.]+);\s*([^;)]+)/);
  if (m) return `${m[2].trim()} · Android ${m[1]}`;
  const br = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'Mac' : /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Linux/.test(ua) ? 'Linux' : '';
  return `Browser · ${br}${os ? ' · ' + os : ''}`;
}

async function api(params) {
  let url;
  try { url = new URL(state.settings.serverUrl); } catch (e) {
    const err = new Error('Die Server-Adresse ist ungültig. Unter „Server“ die Web-App-URL eintragen.'); err.server = true; throw err;
  }
  if (/HIER_DEINE_ID/.test(url.href)) {
    const err = new Error('Die Server-Adresse fehlt noch. Unter „Server“ die Web-App-URL eintragen.'); err.server = true; throw err;
  }
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  if (state.settings.user) {
    url.searchParams.set('user', state.settings.user);
    if (state.settings.pin) url.searchParams.set('pin', state.settings.pin);
    url.searchParams.set('dev', deviceLabel());
  } else url.searchParams.set('key', state.settings.key);

  let r;
  try { r = await fetch(url.toString(), { redirect: 'follow' }); }
  catch (e) { const err = new Error('Keine Verbindung zum Server. Internet prüfen.'); err.offline = true; throw err; }
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch (e) { /* keine JSON-Antwort */ }
  if (!j) {
    const err = new Error(/accounts\.google|ServiceLogin|signin/i.test(text)
      ? 'Der Server verlangt eine Google-Anmeldung. In Apps Script die Bereitstellung auf „Wer hat Zugriff: Jeder“ stellen.'
      : r.status === 404 ? 'Server-Adresse nicht gefunden (404). Die Web-App-URL prüfen (muss auf /exec enden).'
      : `Unerwartete Antwort vom Server (HTTP ${r.status}).`);
    err.server = true; throw err;
  }
  if (!j.ok) { const e = new Error(j.error || 'Serverfehler'); e.server = true; e.code = j.code; throw e; }
  return j;
}

/* ============================================================ Synchronisation */
// Datei löschen – ausser sie ist gerade in der Dokumentansicht offen (dann nach dem Schliessen)
const pendingDelete = new Set();
async function safeDelete(name) {
  if (currentDoc && state.files[currentDoc.id] && state.files[currentDoc.id].file === name && viewerOpen()) { pendingDelete.add(name); return; }
  if (openFile === name) { pendingDelete.add(name); return; }
  await store.deleteFile(name);
  await dropText(name);
}
async function flushDeletes() {
  for (const n of [...pendingDelete]) {
    if (n === openFile) continue;
    await store.deleteFile(n); await dropText(n); pendingDelete.delete(n);
  }
}
async function dropText(name) {
  try { await store.deleteText('th_' + name); } catch (e) { /* egal */ }
  for (const k of [...thumbMem.keys()]) if (k.startsWith(name + '|')) thumbMem.delete(k);
  if (!state.txt || !(name in state.txt)) return;
  delete state.txt[name];
  textCache.delete(name);
  try { await store.deleteText(name); } catch (e) { /* egal */ }
}
let openFile = null;   // Dateiname des aktuell angezeigten PDFs

// Schnelle Prüfung: gibt es eine neue Veröffentlichung? Dann synchronisieren.
let checking = false;
async function checkForUpdate(reason) {
  if (syncing || checking || !(state.settings.user || state.settings.key)) return;
  if (navigator.onLine === false) return;
  checking = true;
  try {
    const r = await api({ action: 'version' });
    noteAppUpdate(r.app);
    if (state.notesDirty || Date.now() - (state.notesSyncedAt || 0) > 5 * 60e3) syncNotes();   // Kommentare von anderen Geräten holen
    const missing = !webLazy() && state.index.docs.some((d) => !state.files[d.id]);
    if ((r.version && r.version !== state.index.version) || missing) {
      setStatus(r.version !== state.index.version ? 'Neue Version gefunden – synchronisiere …' : 'Lade fehlende Dokumente …');
      checking = false;
      await sync();
      return;
    }
  } catch (e) { /* offline oder Server nicht erreichbar: später nochmals */ }
  checking = false;
}
let syncing = false;

async function sync() {
  if (syncing || !(state.settings.user || state.settings.key)) return;
  syncing = true;
  $('#syncBtn').disabled = true;
  $('#syncBtn').classList.add('spinning');
  setStatus('Prüfe …');
  try {
    const idx = await api({ action: 'index', app: APP_VERSION });
    if (typeof idx.prefix === 'string') state.settings.prefix = idx.prefix;
    state.settings.canShare = idx.canShare === true;

    const todo = idx.docs.filter((d) => state.files[d.id] ? state.files[d.id].modified !== d.modified : !webLazy());
    let errors = 0;

    for (let i = 0; i < todo.length; i++) {          // nacheinander, nicht parallel (Apps-Script-Limits)
      const d = todo[i];
      setStatus(`Lade ${i + 1}/${todo.length}: ${d.title}`);
      try {
        const f = await api({ action: 'file', id: d.id });
        const name = `${d.id}_${Date.parse(d.modified)}.pdf`;
        await store.writeFile(name, f.data);
        const old = state.files[d.id];
        state.files[d.id] = { modified: d.modified, file: name };
        await saveState();                             // Fortschritt sichern (Abbruch = kein Problem)
        if (old && old.file !== name) await safeDelete(old.file);
      } catch (e) {
        errors++;
        console.warn('Download fehlgeschlagen', d.title, e);
      }
    }

    // Nicht mehr freigegebene Dokumente entfernen
    const keep = new Set(idx.docs.map((d) => d.id).concat(udocList().map((d) => d.id)));
    for (const id of Object.keys(state.files)) {
      if (!keep.has(id)) { await safeDelete(state.files[id].file); delete state.files[id]; }
    }

    state.index = { version: idx.version, docs: idx.docs, bookmarks: idx.bookmarks || [], categories: idx.categories || [] };
    state.lastSync = new Date().toISOString();
    await saveState();
    renderList();
    api({ action: 'done', version: idx.version || '' }).catch(() => {});
    syncNotes();
    loadUdocs();
    setTimeout(buildTextIndex, 1500);
    setStatus(errors ? `${errors} Dokument(e) nicht geladen` : null, !!errors);
    if (!errors) doneAnim(todo.length);
  } catch (e) {
    if (e.server) setStatus(e.message, true);
    else setStatus(null, false, true);                 // offline: einfach mit lokalem Stand weiter
    if (e.code === 'USER' || e.code === 'PIN') { setStatus(e.message + ' – bitte neu anmelden', true); }
  } finally {
    syncing = false;
    $('#syncBtn').disabled = false;
    $('#syncBtn').classList.remove('spinning');
  }
}

/** Browser-Version: ein Dokument beim Öffnen herunterladen und im Browser speichern */
async function fetchDoc(d) {
  const meta = (state.index.docs || []).find((x) => x.id === d.id) || d;
  setStatus(`Lade „${meta.title}“ …`);
  try {
    const f = await api({ action: 'file', id: d.id });
    const name = `${d.id}_${Date.parse(meta.modified)}.pdf`;
    await store.writeFile(name, f.data);
    state.files[d.id] = { modified: meta.modified, file: name };
    await saveState();
    setStatus(null);
    setTimeout(buildTextIndex, 1500);
    return state.files[d.id];
  } catch (e) {
    setStatus(null);
    alert(e.offline ? 'Das Dokument konnte nicht geladen werden – keine Internetverbindung.' : 'Das Dokument konnte nicht geladen werden: ' + e.message);
    return null;
  }
}

// Kurzer Haken am Sync-Knopf; bei neuen Dokumenten zusätzlich Hinweis
function doneAnim(n) {
  const b = $('#syncBtn');
  b.textContent = '✓';
  b.classList.add('ok');
  setTimeout(() => { b.textContent = '⟳'; b.classList.remove('ok'); }, 1500);
  if (n) {
    const t = $('#syncToast');
    t.textContent = `${n} Dokument${n > 1 ? 'e' : ''} aktualisiert`;
    t.classList.remove('on'); void t.offsetWidth; t.classList.add('on');
    setTimeout(() => t.classList.remove('on'), 2500);
  }
}

function setStatus(text, warn = false, offline = false) {
  const el = $('#status');
  if (!text) {
    const t = state.lastSync
      ? new Date(state.lastSync).toLocaleString('de-CH', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
      : 'nie';
    text = (offline ? 'Offline · ' : '') + 'Stand ' + t;
  }
  el.textContent = text;
  el.classList.toggle('warn', warn);
}

/* ============================================================ App-Update */
function cmpVer(a, b) {
  const x = String(a || '0').split('.').map(Number), y = String(b || '0').split('.').map(Number);
  for (let i = 0; i < 3; i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d < 0 ? -1 : 1; }
  return 0;
}
// Info vom Server merken und Hinweis anzeigen, wenn eine neuere App bereitsteht
function noteAppUpdate(app) {
  const before = JSON.stringify(state.appUpdate || null);
  state.appUpdate = app && app.version && app.url ? app : null;
  if (JSON.stringify(state.appUpdate) !== before) saveState();
  showUpdateBar();
}
function showUpdateBar() {
  const bar = $('#updBar');
  const a = state.appUpdate;
  const need = isNative && a && cmpVer(a.version, APP_VERSION) > 0;   // im Browser gibt es kein App-Update
  bar.classList.toggle('hidden', !need);
  if (need) bar.innerHTML = `<span>⬆ <b>Neue App-Version ${esc(a.version)}</b> verfügbar${a.notes ? ' – ' + esc(a.notes) : ''}</span><button id="updGo">Jetzt aktualisieren</button>`;
  if (need) $('#updGo').onclick = () => startAppUpdate();
  if (need) askAppUpdate();
}
/* ---- App-Aktualisierung wie bei den Näf-Apps: beim Öffnen fragen, die App lädt die neue Version selbst und startet die Installation */
const apkPlugin = () => isNative && Cap && Cap.Plugins && Cap.Plugins.ApkInstaller;
let updAsked = '';                  // pro App-Start und Version nur einmal fragen
function askAppUpdate() {
  const a = state.appUpdate;
  if (!a || updAsked === a.version || document.visibilityState !== 'visible' || document.querySelector('.updov')) return;
  updAsked = a.version;
  setTimeout(() => startAppUpdate(true), 600);
}
function startAppUpdate(auto) {
  const a = state.appUpdate; if (!a) return;
  const P = apkPlugin();
  const ov = document.createElement('div');
  ov.className = 'updov';
  const card = (html) => { ov.innerHTML = `<div class="card">${html}</div>`; };
  const ask = () => {
    card(`<h2 style="margin-top:0">⬆ Neue Version verfügbar</h2>
      <p>Version <b>${esc(a.version)}</b> ist bereit (installiert: ${esc(APP_VERSION)}).${a.notes ? `<br><span style="color:var(--muted)">${esc(a.notes)}</span>` : ''}</p>
      <p>Jetzt aktualisieren? Du bleibst angemeldet; Favoriten, Kommentare und Dokumente bleiben erhalten.</p>
      <p class="msg" style="color:var(--muted)">${a.size ? `Grösse ${a.size} MB – ` : ''}am besten im WLAN.</p>
      <div class="row"><button class="secondary" id="updLater">Später</button><button id="updDl">Aktualisieren</button></div>`);
    ov.querySelector('#updLater').onclick = () => ov.remove();
    ov.querySelector('#updDl').onclick = () => (P ? selfInstall() : browserDownload());
  };
  /* Neue Apps (mit eingebautem Installer): herunterladen mit Fortschritt, dann Android-Installation */
  const selfInstall = async () => {
    card(`<h2 style="margin-top:0">Aktualisierung</h2><p id="updTxt">Neue Version wird heruntergeladen …</p>
      <div class="updprog"><div id="updBarIn"></div></div><p class="msg" id="updPct" style="color:var(--muted)">0 %</p>`);
    let h = null;
    try {
      h = await P.addListener('progress', (e) => {
        const b = ov.querySelector('#updBarIn'), t = ov.querySelector('#updPct');
        if (b) b.style.width = (e.pct || 0) + '%';
        if (t) t.textContent = `${e.pct || 0} %` + (e.total ? ` – ${(e.bytes / 1048576).toFixed(1)} von ${(e.total / 1048576).toFixed(1)} MB` : '');
      });
    } catch (e) { /* ohne Fortschritt */ }
    try {
      await P.install({ url: a.url });
      card(`<h2 style="margin-top:0">Installation</h2>
        <p>Android fragt jetzt: <b>„Aktualisieren“</b> bzw. <b>„Installieren“</b> antippen.</p>
        <p class="msg" style="color:var(--muted)">Beim ersten Mal verlangt Android evtl. die Erlaubnis „Apps aus dieser Quelle installieren“ für KLSnote – einschalten und zurück. KLSnote startet danach neu.</p>
        <div class="row"><button class="secondary" id="updClose">Schliessen</button><button id="updAgain">Nochmals starten</button></div>`);
      ov.querySelector('#updClose').onclick = () => ov.remove();
      ov.querySelector('#updAgain').onclick = () => selfInstall();
    } catch (e) {
      card(`<h2 style="margin-top:0">Aktualisierung fehlgeschlagen</h2><p>${esc(e && e.message ? e.message : String(e))}</p>
        <div class="row"><button class="secondary" id="updLater">Später</button><button class="secondary" id="updBrowser">Über den Browser laden</button><button id="updRetry">Nochmals</button></div>`);
      ov.querySelector('#updLater').onclick = () => ov.remove();
      ov.querySelector('#updRetry').onclick = () => selfInstall();
      ov.querySelector('#updBrowser').onclick = () => browserDownload();
    } finally { if (h && h.remove) h.remove(); }
  };
  /* Ältere Apps ohne Installer: Download im Browser */
  const browserDownload = () => {
    card(`<h2 style="margin-top:0">App aktualisieren auf ${esc(a.version)}</h2>
      <ol>
        <li>Der Browser lädt jetzt die neue App (${a.size || '?'} MB).</li>
        <li>Wenn der Download fertig ist: in der Benachrichtigung bzw. unter <b>Downloads</b> auf <b>KLSnote-${esc(a.version)}.apk</b> tippen.</li>
        <li><b>Aktualisieren / Installieren</b> bestätigen (beim ersten Mal ggf. „Aus dieser Quelle zulassen“).</li>
        <li>KLSnote wieder öffnen – Anmeldung, Favoriten und Dokumente bleiben erhalten.</li>
      </ol>
      <div class="row"><button id="updLater">Schliessen</button></div>`);
    ov.querySelector('#updLater').onclick = () => ov.remove();
    const L = isNative && Cap.Plugins && Cap.Plugins.AppLauncher;
    if (L) L.openUrl({ url: a.url }).catch(() => { window.location.href = a.url; });
    else if (isNative) window.location.href = a.url;
    else window.open(a.url, '_blank');
  };
  document.querySelectorAll('.updov').forEach((x) => x.remove());
  document.body.appendChild(ov);
  if (auto || P) ask(); else browserDownload();
}

/* ============================================================ Volltextsuche */
const textCache = new Map();        // Dateiname -> Text pro Seite
let indexing = false;
let ftQuery = null;                 // aktive Volltextsuche (null = aus)
let ftShown = 60;                   // Anzahl angezeigter Kacheln
let hl = null;                      // Markierung im Dokument { term, p, y }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Text eines PDFs Seite für Seite auslesen
async function extractText(file) {
  const lib = await loadPdfJs();
  const url = await store.fileUrl(file);
  const task = lib.getDocument({ url });
  try {
    const doc = await task.promise;
    notePages(file, doc.numPages);
    const pages = [];
    const n = Math.min(doc.numPages, 3000);
    for (let i = 1; i <= n; i++) {
      const pg = await doc.getPage(i);
      const tc = await pg.getTextContent();
      let t = '';
      for (const it of tc.items) t += it.str + (it.hasEOL ? '\n' : ' ');
      pages.push(t.replace(/[ \t]+/g, ' ').trim());
      pg.cleanup();
      if (i % 4 === 0) await sleep(0);
    }
    return pages;
  } finally {
    try { task.destroy(); } catch (e) { /* egal */ }
    store.releaseUrl(url);
  }
}

// Im Hintergrund alle noch nicht erfassten Dokumente einlesen
async function buildTextIndex() {
  if (indexing) return;
  state.txt = state.txt || {};
  const todo = state.index.docs.map((d) => state.files[d.id] && state.files[d.id].file).filter((f) => f && !(f in state.txt));
  if (!todo.length) return;
  indexing = true;
  let i = 0;
  try {
    for (const f of todo) {
      i++;
      if (!syncing) setStatus(`Textsuche wird vorbereitet: ${i}/${todo.length}`);
      while (viewerOpen() && document.visibilityState === 'visible' && !ftQuery) await sleep(3000);   // Dokumentansicht nicht ausbremsen
      let pages;
      try { pages = await extractText(f); } catch (e) { pages = null; }
      if (pages) {
        await store.writeText(f, pages);
        textCache.set(f, pages);
        state.txt[f] = pages.some((t) => t.length > 3) ? pages.length : 0;
      } else state.txt[f] = -1;
      if (i % 3 === 0 || i === todo.length) await saveState();
      if (ftQuery && tab === 'docs') renderList();
    }
  } finally {
    indexing = false;
    if (!syncing) setStatus();
    if (ftQuery && tab === 'docs') renderList();
  }
}

async function loadTexts(files) {
  for (const f of files) {
    if (textCache.has(f) || !(state.txt[f] > 0)) continue;
    textCache.set(f, (await store.readText(f)) || []);
  }
}

function snippet(text, at, len) {
  const a = Math.max(0, at - 70), b = Math.min(text.length, at + len + 90);
  return (a > 0 ? '… ' : '') + esc(text.slice(a, at)) + '<mark>' + esc(text.slice(at, at + len)) + '</mark>' +
    esc(text.slice(at + len, b)) + (b < text.length ? ' …' : '');
}

async function searchText(q) {
  const term = q.toLowerCase();
  const docs = visibleDocs().filter((d) => state.files[d.id])
    .sort((a, b) => a.category.localeCompare(b.category, 'de') || a.title.localeCompare(b.title, 'de'));
  await loadTexts(docs.map((d) => state.files[d.id].file));
  const hits = [];
  const docSet = new Set();
  for (const d of docs) {
    const pages = textCache.get(state.files[d.id].file) || [];
    pages.forEach((t, i) => {
      const lo = t.toLowerCase();
      let k = lo.indexOf(term);
      if (k < 0) return;
      const first = k;
      let n = 0;
      while (k >= 0) { n++; k = lo.indexOf(term, k + term.length); }
      hits.push({ d, page: i + 1, n, snip: snippet(t, first, term.length) });
      docSet.add(d.id);
    });
  }
  return { hits, docs: docSet.size };
}

// Seite kleiner rendern, Ausschnitt um den Treffer mit gelber Markierung
const tilePdf = new Map();
async function tileDoc(file) {
  if (!tilePdf.has(file)) {
    const lib = await loadPdfJs();
    const url = await store.fileUrl(file);
    const task = lib.getDocument({ url });
    tilePdf.set(file, { task, url });
    if (tilePdf.size > 4) {                           // nicht zu viele PDFs gleichzeitig offen halten
      const [k, v] = tilePdf.entries().next().value;
      try { v.task.destroy(); } catch (e) { /* egal */ }
      store.releaseUrl(v.url); tilePdf.delete(k);
    }
  }
  return tilePdf.get(file).task.promise;
}
function closeTileDocs() {
  for (const v of tilePdf.values()) { try { v.task.destroy(); } catch (e) { /* egal */ } store.releaseUrl(v.url); }
  tilePdf.clear();
}

// Positionen eines Begriffs auf einer Seite (in Viewport-Koordinaten)
async function findBoxes(page, vp, term) {
  const lib = await loadPdfJs();
  const tc = await page.getTextContent();
  const out = [];
  // Breiten der Textteile mit ähnlicher Schrift messen → genauere Position im Satz
  const m = (findBoxes.ctx = findBoxes.ctx || document.createElement('canvas').getContext('2d'));
  for (const it of tc.items) {
    const lo = it.str.toLowerCase();
    let k = lo.indexOf(term);
    if (k < 0 || !it.str.length) continue;
    const tx = lib.Util.transform(vp.transform, it.transform);
    const fh = Math.hypot(tx[2], tx[3]);
    const w = it.width * vp.scale;
    const st = (tc.styles && tc.styles[it.fontName]) || {};
    m.font = `${Math.max(4, fh)}px ${st.fontFamily || 'sans-serif'}`;
    const fullW = m.measureText(it.str).width || 1;
    while (k >= 0) {
      const x0 = m.measureText(it.str.slice(0, k)).width / fullW;
      const x1 = m.measureText(it.str.slice(0, k + term.length)).width / fullW;
      out.push({ x: tx[4] + w * x0, y: tx[5] - fh, w: Math.max(4, w * (x1 - x0)), h: fh * 1.2 });
      k = lo.indexOf(term, k + term.length);
    }
  }
  return out;
}

async function renderTile(tile) {
  const d = state.index.docs.find((x) => x.id === tile.dataset.doc);
  if (!d || !state.files[d.id]) return;
  const term = ftQuery.toLowerCase();
  try {
    const doc = await tileDoc(state.files[d.id].file);
    const page = await doc.getPage(Number(tile.dataset.page));
    const box = tile.querySelector('.tprev');
    const W = box.clientWidth || 300, H = box.clientHeight || 150;
    const v1 = page.getViewport({ scale: 1 });
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    // vergrössert rendern (Text lesbar), Ausschnitt um den Treffer
    const ZOOM = 2.2;
    const vp = page.getViewport({ scale: (W / v1.width) * dpr * ZOOM });
    const boxes = await findBoxes(page, vp, term);
    const full = document.createElement('canvas');
    full.width = Math.floor(vp.width); full.height = Math.floor(vp.height);
    await page.render({ canvasContext: full.getContext('2d'), viewport: vp }).promise;
    const cropW = Math.floor(W * dpr), cropH = Math.floor(H * dpr);
    const b0 = boxes[0];
    // Treffer etwa auf 30 % der Breite und 45 % der Höhe
    let x = b0 ? Math.round(b0.x - cropW * 0.3) : 0;
    let y = b0 ? Math.round(b0.y + b0.h / 2 - cropH * 0.45) : 0;
    x = Math.max(0, Math.min(full.width - cropW, x));
    y = Math.max(0, Math.min(full.height - cropH, y));
    const c = document.createElement('canvas');
    c.width = Math.min(cropW, full.width); c.height = Math.min(cropH, full.height);
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    g.drawImage(full, x, y, c.width, c.height, 0, 0, c.width, c.height);
    for (const r of boxes) {
      g.fillStyle = 'rgba(255, 214, 0, .42)';
      g.strokeStyle = 'rgba(230, 120, 0, .95)';
      g.lineWidth = 2 * dpr;
      g.fillRect(r.x - x - 3, r.y - y - 3, r.w + 6, r.h + 6);
      g.strokeRect(r.x - x - 3, r.y - y - 3, r.w + 6, r.h + 6);
    }
    c.style.width = '100%';
    box.innerHTML = ''; box.appendChild(c);
    if (b0) tile.dataset.y = String(Math.max(0, b0.y / full.height));
    page.cleanup();
  } catch (e) {
    tile.querySelector('.tprev').innerHTML = '<span class="tnone">Vorschau nicht möglich</span>';
  }
}

let tileObs = null;
async function renderFulltext() {
  const list = $('#list');
  const q = ftQuery;
  const total = state.index.docs.filter((d) => state.files[d.id]).length;
  const ready = state.index.docs.filter((d) => state.files[d.id] && (state.files[d.id].file in (state.txt || {}))).length;
  const noText = state.index.docs.filter((d) => state.files[d.id] && state.txt[state.files[d.id].file] === 0).length;
  list.innerHTML = `<p class="empty">Suche „${esc(q)}“ …</p>`;
  const { hits, docs } = await searchText(q);
  if (ftQuery !== q) return;                       // Suche wurde inzwischen geändert
  tileObs && tileObs.disconnect();
  const head = `<div class="fthead">
      <div><b>${hits.length} Treffer</b> für „${esc(q)}“${hits.length ? ` in ${docs} Dokument${docs === 1 ? '' : 'en'}` : ''}</div>
      <button class="secondary" id="ftClose">✕ Suche beenden</button></div>
    ${ready < total ? `<p class="ftinfo">⏳ ${total - ready} von ${total} Dokumenten werden noch für die Suche vorbereitet – Ergebnisse werden ergänzt.</p>` : ''}
    ${webLazy() && total < visibleDocs().length ? `<p class="ftinfo">🌐 Browser-Version: Durchsucht werden nur die ${total} bereits geöffneten von ${visibleDocs().length} Dokumenten. Für die Suche in allen Dokumenten unter ⚙ „Alle Dokumente in diesem Browser speichern“ einschalten.</p>` : ''}
    ${noText ? `<p class="ftinfo">${noText} Dokument${noText === 1 ? '' : 'e'} ohne lesbaren Text (z. B. eingescannt) können nicht durchsucht werden.</p>` : ''}`;
  const shown = hits.slice(0, ftShown);
  list.innerHTML = head + (hits.length ? `<div class="tiles">${shown.map((h) => `
      <div class="tile" data-doc="${esc(h.d.id)}" data-page="${h.page}">
        <div class="tprev"><span class="tnone">…</span></div>
        <div class="tmeta"><b>${esc(h.d.title)}</b><span>S. ${h.page}${h.n > 1 ? ` · ${h.n}×` : ''}</span></div>
        <div class="tsnip">${h.snip}</div>
      </div>`).join('')}</div>` + (hits.length > ftShown ? `<p style="text-align:center"><button id="ftMore">Weitere ${Math.min(60, hits.length - ftShown)} anzeigen</button></p>` : '')
    : `<p class="empty">Kein Dokument enthält „${esc(q)}“.</p>`);
  $('#ftClose').onclick = () => { ftQuery = null; $('#search').value = ''; closeTileDocs(); renderList(); };
  if ($('#ftMore')) $('#ftMore').onclick = () => { ftShown += 60; renderFulltext(); };
  tileObs = new IntersectionObserver((es) => es.forEach((e) => {
    if (e.isIntersecting && !e.target.dataset.done) { e.target.dataset.done = '1'; renderTile(e.target); }
  }), { root: list, rootMargin: '300px 0px' });
  list.querySelectorAll('.tile').forEach((t) => {
    tileObs.observe(t);
    t.onclick = () => {
      const d = state.index.docs.find((x) => x.id === t.dataset.doc);
      if (!d) return;
      hl = { term: ftQuery.toLowerCase(), p: Number(t.dataset.page), y: Number(t.dataset.y || 0) };
      list.querySelectorAll('.tile.sel').forEach((x) => x.classList.remove('sel'));
      t.classList.add('sel');
      openDoc(d);
    };
  });
}

// Treffer im geöffneten Dokument gelb markieren
async function markHits(div, page, w) {
  if (!hl) return;
  const v1 = page.getViewport({ scale: 1 });
  const vp = page.getViewport({ scale: w / v1.width });
  const boxes = await findBoxes(page, vp, hl.term);
  const off = Number(div.dataset.y0 || 0) * Math.round(w * v1.height / v1.width);
  for (const r of boxes) {
    const m = document.createElement('div');
    m.className = 'hl';
    Object.assign(m.style, { left: (r.x - 2) + 'px', top: (r.y - off - 2) + 'px', width: (r.w + 4) + 'px', height: (r.h + 4) + 'px' });
    div.appendChild(m);
  }
}

/* ============================================================ Dokument-Infos */
let pcDirty = false;
function notePages(file, n) {
  state.pc = state.pc || {};
  if (file && n && state.pc[file] !== n) { state.pc[file] = n; pcDirty = true; }
}
const pagesOf = (d) => { const f = state.files[d.id]; return f && state.pc ? state.pc[f.file] || 0 : 0; };
function yearsLabel(y) {
  if (!y || !y.length) return '';
  const a = y.slice().sort((p, q) => p - q);
  const cont = a.every((v, i) => !i || v === a[i - 1] + 1);
  return 'gültig ' + (a.length > 2 && cont ? `${a[0]}–${a[a.length - 1]}` : a.join(', '));
}
// Infozeile: Seiten · Gültigkeit (· weitere Angaben)
function docInfo(d, extra) {
  const parts = [];
  if (extra) parts.push(esc(extra));
  const n = pagesOf(d);
  if (n) parts.push(`${n} Seite${n === 1 ? '' : 'n'}`);
  const y = yearsLabel(d.years);
  if (y) parts.push(`<span class="yr">${esc(y)}</span>`);
  const nc = notesOf(d.id).length, ns = sharedOf(d.id).length;
  if (nc) parts.push(`<span class="nc" title="Meine Kommentare">💬 ${nc}</span>`);
  if (ns) parts.push(`<span class="nc pub" title="Freigegebene Kommentare">📢 ${ns}</span>`);
  return parts.join(' · ');
}

/* ============================================================ Kachelansicht */
const thumbMem = new Map();          // Vorschaubilder im Speicher: Schlüssel -> dataURL
let thumbObs = null;
const tilesMode = () => state.view === 'tiles';

// Vorschau einer Seite (ab Anteil y0) als kleines JPEG; Dokument-Vorschau (S. 1) wird auch dauerhaft gespeichert
async function thumbFor(file, page, y0) {
  const key = `${file}|${page}|${y0 || 0}`;
  if (thumbMem.has(key)) return thumbMem.get(key);
  const persist = page === 1 && !y0;
  if (persist) {
    const saved = await store.readText('th_' + file);
    if (saved) { thumbMem.set(key, saved); return saved; }
  }
  const doc = await tileDoc(file);
  notePages(file, doc.numPages);
  const pg = await doc.getPage(Math.min(page, doc.numPages));
  const v1 = pg.getViewport({ scale: 1 });
  const W = 420;
  const vp = pg.getViewport({ scale: W / v1.width });
  const full = document.createElement('canvas');
  full.width = Math.floor(vp.width); full.height = Math.floor(vp.height);
  await pg.render({ canvasContext: full.getContext('2d'), viewport: vp }).promise;
  const H = Math.round(W * 0.62);
  const top = Math.max(0, Math.min(full.height - H, Math.round((y0 || 0) * full.height) - (y0 ? 8 : 0)));
  const c = document.createElement('canvas');
  c.width = W; c.height = Math.min(H, full.height);
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  g.drawImage(full, 0, top, W, c.height, 0, 0, W, c.height);
  pg.cleanup();
  const url = c.toDataURL('image/jpeg', 0.72);
  thumbMem.set(key, url);
  if (persist) store.writeText('th_' + file, url).catch(() => {});
  return url;
}

function observeThumbs(root) {
  thumbObs && thumbObs.disconnect();
  thumbObs = new IntersectionObserver((es) => es.forEach(async (e) => {
    if (!e.isIntersecting || e.target.dataset.done) return;
    e.target.dataset.done = '1';
    const t = e.target;
    try {
      const url = await thumbFor(t.dataset.file, Number(t.dataset.page || 1), Number(t.dataset.y0 || 0));
      t.innerHTML = `<img src="${url}" alt="">`;
    } catch (err) { t.innerHTML = '<span class="tnone">keine Vorschau</span>'; }
  }), { root: $('#list'), rootMargin: '400px 0px' });
  root.querySelectorAll('.tprev[data-file]').forEach((t) => thumbObs.observe(t));
}

// Kachel für ein Dokument
function docTile(d, opts = {}) {
  const f = state.files[d.id];
  const have = !!f;
  const secs = allBms().filter((b) => bmDocIds(b).includes(d.id)).sort(secOrder);
  const fm = secs.findIndex(isMulti);
  const title = opts.name || d.title;
  const t = document.createElement('div');
  t.className = 'tile dtile' + missCls(d);
  t.dataset.doc = d.id;
  t.innerHTML = `
    <div class="tprev" ${have ? `data-file="${esc(f.file)}" data-page="1"` : ''}><span class="tnone">${have ? '…' : webLazy() ? '☁ antippen zum Öffnen' : 'noch nicht geladen'}</span></div>
    <div class="tmeta"><b title="${esc(d.title)}">${d.udoc ? docIco(d) + ' ' : ''}${esc(title)}</b>${opts.ren ? '<button class="ren" title="Eigenen Namen geben">✏️</button>' : ''}${opts.ren ? '' : udocBtns(d)}${starHtml('d', d.id)}</div>
    <div class="tinfo">${opts.name ? esc(d.title) + ' · ' : ''}${esc(d.category || '')}</div>
    <div class="tinfo t2">${[docInfo(d), udocExtra(d)].filter(Boolean).join(' ') || '&nbsp;'}</div>
    ${secs.length ? `<button class="tsecs">🔖 ${secs.length} Abschnitt${secs.length > 1 ? 'e' : ''} <span class="arr">▸</span></button>
      <div class="tseclist hidden">${secs.map((b, i) => (i === fm ? '<div class="tsechead">⧉ Multiabschnitte</div>' : '') + `<div class="tsec${b.local ? ' local' : ''}${isMulti(b) ? ' multi' : ''}" data-bm="${esc(b.id)}"><span>${isMulti(b) ? '⧉' : bmIco(b)} ${esc(b.title)}</span><span class="pg">${esc(isMulti(b) ? 'S. ' + b.parts.map(pgRange).join(', ') : pgText(b))}</span></div>`).join('')}</div>` : ''}`;
  udocDrag(t, d);
  t.onclick = (e) => {
    if (e.target.closest('.ren')) { e.stopPropagation(); return renameFav('d', d.id, d.title); }
    if (udocClick(e, d)) return;
    if (starClick(e, 'd', d.id)) return;
    const ts = e.target.closest('.tsecs');
    if (ts) { ts.classList.toggle('open'); t.querySelector('.tseclist').classList.toggle('hidden'); return; }
    const sec = e.target.closest('.tsec');
    if (!canOpen(d)) return alert('Dieses Dokument ist noch nicht auf dem Gerät. Bitte synchronisieren.');
    if (sec) return openDoc(d, secs.find((b) => b.id === sec.dataset.bm));
    openDoc(d);
  };
  return t;
}

// Kachel für einen Abschnitt (Vorschau ab seinem Anfang)
function secTile(b, d, opts = {}) {
  const f = d && state.files[d.id];
  const t = document.createElement('div');
  t.className = 'tile dtile' + missCls(d);
  t.dataset.bm = b.id;
  t.innerHTML = `
    <div class="tprev" ${f ? `data-file="${esc(f.file)}" data-page="${b.from}" data-y0="${b.fromY || 0}"` : ''}><span class="tnone">${f ? '…' : webLazy() ? '☁ antippen zum Öffnen' : 'noch nicht geladen'}</span></div>
    <div class="tmeta"><b title="${esc(b.title)}">${bmIco(b)} ${esc(opts.name || b.title)}</b>${opts.ren ? '<button class="ren" title="Eigenen Namen geben">✏️</button>' : ''}${starHtml('b', b.id)}</div>
    <div class="tinfo">${opts.name ? esc(b.title) + ' · ' : ''}${d ? esc(d.title) + ' · ' : ''}${pgText(b)}</div>
    ${b.local ? `<div class="tinfo t2">${bmTag(b)}<span class="tbtns">${opts.ren ? '' : myBmBtns(b)}</span></div>` : ''}`;
  if (b.local) t.classList.add('local');
  t.onclick = (e) => {
    if (e.target.closest('.ren')) { e.stopPropagation(); return renameFav('b', b.id, b.title); }
    if (myBmClick(e, b)) return;
    if (starClick(e, 'b', b.id)) return;
    if (!canOpen(d)) return alert('Das Dokument ist noch nicht auf dem Gerät. Bitte synchronisieren.');
    openDoc(d, b);
  };
  return t;
}

function updateViewBtn() {
  const b = $('#viewBtn');
  if (!b) return;
  b.textContent = tilesMode() ? '☰' : '▦';
  b.title = tilesMode() ? 'Als Liste anzeigen' : 'Als Kacheln anzeigen';
  b.classList.toggle('hidden', !!ftQuery);
}

/* ============================================================ Lesezeichen: global + lokal */
// global = zentral in der Verwaltung · eigene (📍) = pro Benutzer, auf dem Server gesichert, auf all seinen Geräten
// freigegeben (📢) = eigene Abschnitte von Kantonsmitarbeitern, die für andere freigegeben sind
function myBmsAll() {                                    // eigene Abschnitte inkl. gelöschter (für den Abgleich)
  if (!state.ubm || typeof state.ubm !== 'object') state.ubm = {};
  migrateLocalBms();
  return (state.ubm[noteKey()] = state.ubm[noteKey()] || []);
}
const myBms = () => myBmsAll().filter((b) => !b.deleted);
function sharedBms() {
  if (!state.sbm || typeof state.sbm !== 'object') state.sbm = {};
  return (state.sbm[noteKey()] = state.sbm[noteKey()] || []);
}
/** frühere „nur auf diesem Tablet“-Lesezeichen einmalig dem angemeldeten Benutzer übergeben */
function migrateLocalBms() {
  if (!Array.isArray(state.myBm) || !state.myBm.length || !state.settings.user) return;
  const now = new Date().toISOString();
  const list = (state.ubm[noteKey()] = state.ubm[noteKey()] || []);
  for (const b of state.myBm) if (!list.some((x) => x.id === b.id)) list.push({ ...b, created: b.created || now, updated: now });
  state.myBm = [];
  state.notesDirty = true;
  setTimeout(() => { saveState(); queueNotesSync(); }, 0);
}
/** verknüpfte Stellen (ref) mit dem aktuellen Stand des Ursprungs-Abschnitts auflösen */
function resolveRefs(list) {
  const map = {};
  list.forEach((b) => { map[b.id] = b; });
  const partsOf = (b, depth) => (isMulti(b) ? [].concat(...b.parts.map((pt) => one(b, pt, depth))) : [{ docId: b.docId, from: b.from, fromY: b.fromY, to: b.to, toY: b.toY, shape: b.shape }]);
  const one = (b, pt, depth) => {
    const src = pt.ref && map[pt.ref];
    if (!src || src === b || depth > 4) return [{ ...pt, docId: pt.docId || b.docId }];
    const sp = partsOf(src, depth + 1);
    const pick = pt.refk !== undefined && pt.refk !== null ? sp[pt.refk] : (sp.length === 1 ? sp[0] : null);
    if (pick) return [{ ...pick, ref: pt.ref, refk: pt.refk, refTitle: src.title, label: pt.label || pick.label }];
    if (pt.refk === undefined || pt.refk === null) return sp.map((x, k) => ({ ...x, ref: pt.ref, refk: k, refTitle: src.title }));
    return [{ ...pt, docId: pt.docId || b.docId }];
  };
  return list.map((b) => {
    if (!isMulti(b) || !b.parts.some((pt) => pt.ref)) return b;
    const parts = [].concat(...b.parts.map((pt, i) => one(b, pt, 0).map((x) => ({ ...x, _src: i }))));   // _src = gespeicherte Stelle
    const p0 = parts[0];
    return { ...b, parts, docId: p0.docId, from: p0.from, fromY: p0.fromY, to: p0.to, toY: p0.toY };
  });
}
function allBms() {
  const own = myBms().map((b) => ({ ...b, local: true }));
  const sh = sharedBms().filter((b) => !b.deleted).map((b) => ({ ...b, shared: true }));
  return resolveRefs([...(state.index.bookmarks || []), ...own, ...sh]);
}
/** Freigabe-Symbol: 🌐 für alle mit dem Dokument, 📢 nur für Kantonsmitarbeiter */
const shareIco = (x) => (x && x.share === 'all' ? '🌐' : '📢');
const bmIco = (b) => (b && b.local ? '📍' : b && b.shared ? shareIco(b) : '🔖');
const bmTag = (b) => (b && b.local ? `<span class="loctag" title="Eigener Abschnitt – auf all deinen Geräten">eigenes${b.share ? ' · ' + shareIco(b) + ' freigegeben' : ''}</span>`
  : b && b.shared ? `<span class="loctag pub" title="Freigegeben von ${esc(b.authorName || '')}">${shareIco(b)} ${esc(b.authorName || b.author || '')}</span>` : '');
/* Multiabschnitt = Abschnitt aus mehreren Stellen (parts) */
const isMulti = (b) => !!(b && Array.isArray(b.parts) && b.parts.length > 1);
const bmParts = (b) => (isMulti(b) ? b.parts : [b]);
const pgRange = (p) => `${p.from}${p.to > p.from ? '–' + p.to : ''}`;
const partDoc = (b, pt) => (pt && pt.docId) || b.docId;
const bmDocIds = (b) => (isMulti(b) ? [...new Set(b.parts.map((pt) => partDoc(b, pt)))] : [b.docId]);
const crossDoc = (b) => bmDocIds(b).length > 1;
const pgText = (b) => (isMulti(b) ? `${b.parts.length} Stellen · S. ` : 'S. ') + bmParts(b).map(pgRange).join(', ');
// Abschnitte eines Dokuments: einfache nach Seite, Multiabschnitte ganz unten
/** Reihenfolge der Abschnitte: zuerst „Sortierung“ aus der Verwaltung, ohne Zahl nach Seite/Position; Multiabschnitte am Schluss */
const secSortKey = (v) => (v === null || v === undefined || v === '' || isNaN(Number(v)) ? 1e9 : Number(v));
const secOrder = (x, y) => (isMulti(x) ? 1 : 0) - (isMulti(y) ? 1 : 0) || secSortKey(x.sort) - secSortKey(y.sort) || x.from - y.from || (x.fromY || 0) - (y.fromY || 0) || x.title.localeCompare(y.title, 'de');
const bmIcoRow = (b) => (b.local ? '📍' : b.shared ? shareIco(b) : isMulti(b) ? '⧉' : '↳');

async function deleteMyBm(id) {
  const b = myBmsAll().find((x) => x.id === id);
  if (!b || b.deleted || !window.confirm(`Eigenen Abschnitt „${b.title}“ löschen?${b.share ? ' Er ist freigegeben und verschwindet auch bei den anderen.' : ''}`)) return false;
  Object.assign(b, { deleted: true, title: '', parts: undefined, updated: new Date().toISOString() });   // Grabstein für den Abgleich
  favList('b').splice(0, favList('b').length, ...favList('b').filter((x) => x !== id));
  if (state.favNames) delete state.favNames['b:' + id];
  if (range && range.id === id && currentDoc) await openDoc(currentDoc);
  await saveState();
  queueNotesSync();
  refreshAfterBm();
  favToast('Abschnitt gelöscht');
  return true;
}
function refreshAfterBm() {
  renderListKeepScroll();
  if (mk || rectDrag) { bmLayoutPending = true; return; }   // während des Markierens Seiten nicht neu aufbauen
  if (pdf && viewerOpen() && !range) { const pos = currentPos(); layoutPages(0, pos ? { p: pos.p, y: pos.y } : null); }
}
let bmLayoutPending = false;
/** Klick auf ✏️ / 🗑 eines eigenen Abschnitts abfangen; true = erledigt */
function myBmClick(e, b) {
  if (!b || !b.local) return false;
  if (e.target.closest('.bmren')) { e.stopPropagation(); editMyBm(b.id); return true; }
  if (e.target.closest('.bmdel')) { e.stopPropagation(); deleteMyBm(b.id); return true; }
  return false;
}
const myBmBtns = (b) => (b && b.local ? '<button class="bmren" title="Bearbeiten">✏️</button><button class="bmdel" title="Löschen">🗑</button>' : '');
const newBmId = () => 'U' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const cleanPart = (x) => { const o = { docId: x.docId, from: x.from, fromY: x.fromY || 0, to: x.to, toY: x.toY == null ? 1 : x.toY }; if (x.shape) o.shape = x.shape; if (x.label) o.label = String(x.label).slice(0, 80); if (x.ref) { o.ref = x.ref; if (x.refk !== undefined && x.refk !== null) o.refk = x.refk; } return o; };
/* Stelle, die mit einem vorhandenen Abschnitt verknüpft bleibt (ändert sich der Ursprung, ändert sie sich mit) */
const linkPart = (b, pt, k) => ({ ...cleanPart({ ...pt, docId: partDoc(b, pt) }), ref: b.id, refTitle: b.title, ...(isMulti(b) ? { refk: k } : {}) });
const shapeIco = (x) => (x && x.shape ? (x.shape.type === 'rect' ? '▭ ' : '✎ ') : '');
const partLabel = (x) => `${docTitle(x.docId)} · ${shapeIco(x)}S. ${pgRange(x)}`;

/** Position (Seite + Anteil) bei px vom oberen Rand des Anzeigebereichs */
function posAt(px) {
  const box = $('#pages');
  const top = box.scrollTop + box.offsetTop + px;
  let last = null;
  for (const el of box.querySelectorAll('.page')) {
    const t = el.offsetTop, h = el.offsetHeight;
    last = el;
    if (t + h > top) {
      const f = Math.max(0, Math.min(1, (top - t) / h));
      const y0 = Number(el.dataset.y0 || 0), y1 = Number(el.dataset.y1 || 1);
      return { p: Number(el.dataset.n), y: Math.round((y0 + f * (y1 - y0)) * 1000) / 1000, el, f };
    }
  }
  return last ? { p: Number(last.dataset.n), y: Number(last.dataset.y1 || 1), el: last, f: 1 } : null;
}

/* ---- rote Linie (verschiebbar): Stelle an die Linie scrollen oder die Linie ziehen → „Anfang hier“ / „Ende hier“ */
let mkLineFrac = 0.3;                            // Lage der Linie im Anzeigebereich (0–1)
const mkLineY = () => Math.round($('#pages').clientHeight * mkLineFrac);
function placeMkLine() {
  const ln = $('#mkLine'), box = $('#pages');
  ln.style.top = (box.offsetTop + mkLineY()) + 'px';
}
function setupMkLineDrag() {
  const ln = $('#mkLine');
  let drag = null;
  ln.addEventListener('pointerdown', (e) => {
    e.preventDefault(); e.stopPropagation();
    drag = { y: e.clientY, f: mkLineFrac };
    ln.setPointerCapture(e.pointerId);
    ln.classList.add('drag');
  });
  ln.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const h = $('#pages').clientHeight;
    mkLineFrac = Math.max(0.04, Math.min(0.96, drag.f + (e.clientY - drag.y) / h));
    placeMkLine();
    updateMark();
  });
  const end = () => { drag = null; ln.classList.remove('drag'); };
  ln.addEventListener('pointerup', end);
  ln.addEventListener('pointercancel', end);
}
/** „Anfang hier“ / „Ende hier“: Stelle an der Linie übernehmen */
function confirmMark() {
  if (!mk) return finishMulti();
  if (mk.kind === 'poly') return finishPoly();
  if (mk.kind !== 'line') return;
  const p = posAt(mkLineY());
  if (!p) return;
  setMarkAt({ docId: p.el.dataset.doc || currentDoc.id, p: p.p, y: p.y }, p.el, p.f);
}

/* ---- Anlegen im Dokument: Start antippen → Ende antippen → Fenster (wie in der Verwaltung)
   myMulti sammelt Stellen für einen Multiabschnitt – auch über mehrere Dokumente (bleibt beim Dokumentwechsel) */
let mk = null;                                   // { step: 'start'|'end', A: {docId,p,y} }
const myMulti = { parts: [], fill: null, editId: null };
let mkKind = 'line';                              // zuletzt gewählte Art: line | rect | poly
function showMkMenu() {
  if (!pdf || !currentDoc) return;
  const m = $('#mkMenu');
  m.classList.toggle('hidden');
  m.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.kind === mkKind));
}
function startMark(kind) {
  if (!pdf || !currentDoc) return;
  stopPlacing();
  $('#mkMenu').classList.add('hidden');
  if (kind) mkKind = kind;
  if (mk) stopMark(true);
  mk = { kind: mkKind, step: 'start', A: null, pts: [], pg: null };
  $('#mkBar').classList.remove('hidden');
  $('#mkBtn').classList.add('on');
  $('#pages').classList.add('picking');
  $('#pages').classList.toggle('shaping', mkKind === 'rect');     // Rechteck ziehen statt scrollen
  $('#mkLine').classList.toggle('hidden', mkKind !== 'line');
  if (mkKind === 'line') placeMkLine();
  updateMark();
}
function stopMark(keepMulti) {
  mk = null;
  if (!keepMulti && remark) {                        // Neu-Markieren abgebrochen (z. B. anderes Dokument geöffnet)
    const r = remark; remark = null;
    if (r.multi) { myMulti.parts = r.multi.parts; myMulti.editId = r.multi.editId; }
  }
  if (bmLayoutPending) { bmLayoutPending = false; setTimeout(refreshAfterBm, 0); }
  $('#pages') && $('#pages').querySelectorAll('.bmmark').forEach((x) => x.remove());
  $('#pages') && $('#pages').classList.remove('picking', 'shaping');
  $('#pages') && $('#pages').querySelectorAll('.bmshape.temp').forEach((x) => x.remove());
  $('#mkLine') && $('#mkLine').classList.add('hidden');
  $('#mkMenu') && $('#mkMenu').classList.add('hidden');
  if (!keepMulti && !myMulti.parts.length && !myMulti.editId) { $('#mkBar').classList.add('hidden'); $('#mkBtn').classList.remove('on'); }
  else updateMark();
}
/** Stellen werden gesammelt (Multiabschnitt) → im neu geöffneten Dokument gleich weiter markieren */
function resumeMark() { if (myMulti.parts.length || myMulti.editId) startMark(mkKind); }
function dropMulti() { myMulti.parts = []; myMulti.fill = null; myMulti.editId = null; stopMark(); $('#mkBar').classList.add('hidden'); $('#mkBtn').classList.remove('on'); }
function updateMark() {
  const bar = $('#mkBar');
  const n = myMulti.parts.length;
  const ed = myMulti.editId ? myBms().find((x) => x.id === myMulti.editId) : null;
  const pre = remark ? `<b>📐 Bereich von Stelle ${remark.idx + 1} neu markieren${remark.ed ? ` („${esc(remark.ed.title)}“)` : ''}:</b> ` : ed ? `<b>Stelle für „${esc(ed.title)}“:</b> ` : n ? `<b>⧉ ${n} Stelle${n > 1 ? 'n' : ''} gesammelt</b> (${myMulti.parts.map((x) => esc(partLabel(x))).join(', ')}). ` : '<b>📍 Neuer Abschnitt:</b> ';
  const at = mk ? posAt(mkLineY()) : null;
  const where = at ? ` <span class="mkpos">Linie: Seite ${at.p}</span>` : '';
  const kind = mk ? mk.kind : null;
  const txt = !mk ? 'Tippe oben auf 📍+, um die nächste Stelle zu markieren – auch in einem anderen Dokument.'
    : kind === 'rect' ? '▭ Fenster: mit dem Finger bzw. der Maus ein Rechteck über die Stelle ziehen. (Zum Blättern vorher hinscrollen.)'
    : kind === 'poly' ? (mk.pts.length ? `✎ Freihand: ${mk.pts.length} Punkt${mk.pts.length > 1 ? 'e' : ''} auf Seite ${mk.pg.dataset.n} – weiter rundherum antippen, dann „Fertig ✓“.`
      : '✎ Freihand: Punkte rund um die Stelle antippen (auf einer Seite), dann „Fertig ✓“.')
    : mk.step === 'start' ? 'Anfang an die rote Linie scrollen (oder die Linie ziehen) → „Anfang hier“ – oder direkt auf die Stelle tippen.'
    : `Start: Seite ${mk.A.p} – jetzt das Ende an die Linie bringen → „Ende hier“ – oder auf das Ende tippen.`;
  $('#mkText').innerHTML = pre + txt + (kind === 'line' ? where : '');
  $('#mkLine').dataset.label = mk && mk.step === 'end' ? '■ Ende' : '▶ Anfang';
  $('#mkOk').classList.toggle('hidden', !(n && !mk) && !(mk && kind === 'line') && !(mk && kind === 'poly'));
  $('#mkOk').textContent = !mk ? 'Fertig …' : kind === 'poly' ? 'Fertig ✓' : mk.step === 'start' ? 'Anfang hier' : 'Ende hier';
  $('#mkOk').disabled = !!(mk && kind === 'poly' && mk.pts.length < 3);
  $('#mkUndo').classList.toggle('hidden', !(mk && kind === 'poly' && mk.pts.length));
  $('#mkCancel').textContent = remark ? 'Abbrechen' : n || ed ? '✕ Verwerfen' : 'Abbrechen';
  bar.classList.remove('hidden');
}
/** Tippen auf eine Seite im Markier-Modus */
function markClick(e) {
  if (!mk) return;
  const pg = e.target.closest('.page');
  if (!pg || e.target.closest('.seclabel, .notepin, .notearea, .notehl')) return;
  e.stopPropagation();
  if (mk.kind === 'rect') return;                       // Fenster: wird gezogen (pointerdown/up)
  if (mk.kind === 'poly') return addPolyPoint(pg, e);
  const r = pg.getBoundingClientRect();
  const fy = Math.max(0, Math.min(1, (e.clientY - r.top) / r.height));
  const y0 = Number(pg.dataset.y0 || 0), y1 = Number(pg.dataset.y1 || 1);
  setMarkAt({ docId: pg.dataset.doc || currentDoc.id, p: Number(pg.dataset.n), y: Math.round((y0 + fy * (y1 - y0)) * 1000) / 1000 }, pg, fy);
}
/* ---- Fenster und Freihand: Koordinaten als Anteil der ganzen Seite (auch bei zugeschnittenen Seiten) */
function pageFrac(pg, cx, cy) {
  const r = pg.getBoundingClientRect();
  const fx = Math.max(0, Math.min(1, (cx - r.left) / r.width)), fy = Math.max(0, Math.min(1, (cy - r.top) / r.height));
  const x0 = Number(pg.dataset.x0 || 0), x1 = Number(pg.dataset.x1 || 1), y0 = Number(pg.dataset.y0 || 0), y1 = Number(pg.dataset.y1 || 1);
  return { x: Math.round((x0 + fx * (x1 - x0)) * 10000) / 10000, y: Math.round((y0 + fy * (y1 - y0)) * 10000) / 10000 };
}
const shapeBox = (sh) => {
  if (sh.type === 'rect') return { x: sh.x, y: sh.y, w: sh.w, h: sh.h };
  const xs = sh.pts.map((q) => q[0]), ys = sh.pts.map((q) => q[1]);
  const x = Math.min(...xs), y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
};
/** Form als Overlay auf einer (evtl. zugeschnittenen) Seite zeichnen – für Vorschau und Rahmen */
function shapeOverlay(pg, sh, cls) {
  const x0 = Number(pg.dataset.x0 || 0), x1 = Number(pg.dataset.x1 || 1), y0 = Number(pg.dataset.y0 || 0), y1 = Number(pg.dataset.y1 || 1);
  const X = (v) => ((v - x0) / (x1 - x0)) * 100, Y = (v) => ((v - y0) / (y1 - y0)) * 100;
  const el = document.createElement('div');
  el.className = 'bmshape ' + (cls || '');
  if (sh.type === 'rect') Object.assign(el.style, { left: X(sh.x) + '%', top: Y(sh.y) + '%', width: (sh.w / (x1 - x0)) * 100 + '%', height: (sh.h / (y1 - y0)) * 100 + '%' });
  else el.innerHTML = `<svg viewBox="0 0 100 100" preserveAspectRatio="none"><polygon points="${sh.pts.map((q) => X(q[0]) + ',' + Y(q[1])).join(' ')}"/>` +
    (cls && cls.includes('temp') ? sh.pts.map((q) => `<circle cx="${X(q[0])}" cy="${Y(q[1])}" r="0.9"/>`).join('') : '') + '</svg>';
  pg.appendChild(el);
  return el;
}
const shapePart = (docId, p, sh) => { const b = shapeBox(sh); return { docId, from: p, to: p, fromY: b.y, toY: Math.min(1, b.y + b.h), shape: sh }; };
// Fenster: Rechteck ziehen
let rectDrag = null;
function rectDown(e) {
  if (!mk || mk.kind !== 'rect') return;
  const pg = e.target.closest('.page');
  if (!pg) return;
  e.preventDefault();
  const a = pageFrac(pg, e.clientX, e.clientY);
  rectDrag = { pg, a, el: null };
  try { pg.setPointerCapture(e.pointerId); } catch (x) { /* egal */ }
}
function rectMove(e) {
  if (!rectDrag) return;
  const b = pageFrac(rectDrag.pg, e.clientX, e.clientY), a = rectDrag.a;
  const sh = { type: 'rect', x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) };
  rectDrag.sh = sh;
  if (rectDrag.el) rectDrag.el.remove();
  rectDrag.el = shapeOverlay(rectDrag.pg, sh, 'temp');
}
function rectUp() {
  if (!rectDrag) return;
  const d = rectDrag; rectDrag = null;
  if (!d.sh || d.sh.w < 0.02 || d.sh.h < 0.01) { if (d.el) d.el.remove(); return favToast('Zum Markieren ein Rechteck ziehen.'); }
  const part = shapePart(d.pg.dataset.doc || currentDoc.id, Number(d.pg.dataset.n), d.sh);
  mk = null;
  $('#pages').classList.remove('picking', 'shaping');
  openBmDlg(part);
}
// Freihand: Punkte antippen
const pgKey = (pg) => (pg.dataset.doc || currentDoc.id) + '#' + pg.dataset.n;
function addPolyPoint(pg, e) {
  if (mk.pg && pgKey(mk.pg) !== pgKey(pg)) return favToast('Alle Punkte auf derselben Seite setzen.');
  mk.pg = pg;
  mk.pts.push((({ x, y }) => [x, y])(pageFrac(pg, e.clientX, e.clientY)));
  drawPoly();
  updateMark();
}
function drawPoly() {
  $('#pages').querySelectorAll('.bmshape.temp').forEach((x) => x.remove());
  if (mk && mk.pg && mk.pts.length) shapeOverlay(mk.pg, { type: 'poly', pts: mk.pts.length > 2 ? mk.pts : mk.pts.concat([mk.pts[mk.pts.length - 1]]) }, 'temp poly');
}
function undoPoly() { if (mk && mk.pts.length) { mk.pts.pop(); if (!mk.pts.length) mk.pg = null; drawPoly(); updateMark(); } }
function finishPoly() {
  if (!mk || mk.pts.length < 3) return;
  const part = shapePart(mk.pg.dataset.doc || currentDoc.id, Number(mk.pg.dataset.n), { type: 'poly', pts: mk.pts.slice() });
  mk = null;
  $('#pages').classList.remove('picking', 'shaping');
  openBmDlg(part);
}

/** Start bzw. Ende setzen (aus Antippen oder von der roten Linie) */
function setMarkAt(at, pg, fy) {
  if (!mk) return;
  const line = document.createElement('div');
  line.className = 'bmmark ' + mk.step;
  line.style.top = fy * 100 + '%';
  line.innerHTML = `<span>${mk.step === 'start' ? '▶ Start' : '■ Ende'}</span>`;
  if (mk.step === 'start') {
    $('#pages').querySelectorAll('.bmmark').forEach((x) => x.remove());
    pg.appendChild(line);
    mk = { ...mk, kind: 'line', step: 'end', A: at };     // Art behalten, sonst fehlt der Knopf „Ende hier“
    return updateMark();
  }
  let A = mk.A, B = at;
  if (A.docId !== B.docId) { favToast('Start und Ende müssen im selben Dokument liegen.'); return; }
  if (B.p < A.p || (B.p === A.p && B.y < A.y)) [A, B] = [B, A];
  if (A.p === B.p && B.y - A.y < 0.02) B = { ...B, y: Math.min(1, A.y + 0.1) };
  pg.appendChild(line);
  mk = null;
  $('#pages').classList.remove('picking');
  openBmDlg({ docId: A.docId, from: A.p, fromY: A.y, to: B.p, toY: B.y });
}

/* ---- Fenster: neuer Abschnitt / neue Stelle / bearbeiten */
let bmDlgState = null;
function shareSelectHtml(val) {
  if (!canShare()) return '';
  const px = myPrefix();
  return `<label class="ndshare">Sichtbar für <select id="bmShare">
    <option value="">🔒 Nur für mich</option><option value="all">🌐 Für alle mit diesem Dokument</option><option value="prefix">📢 Nur für ${esc(px)}</option></select></label>`;
}
function partsHtml(parts, editable) {
  return parts.map((x, i) => `<div class="bmpart"><span class="bmpk">Stelle ${i + 1}</span>` +
    (editable ? `<input class="bmplabel" data-pl="${i}" value="${esc(x.label || '')}" maxlength="80" placeholder="Beschriftung, z. B. Öl ablassen">` : x.label ? `<b class="bmpl">${esc(x.label)}</b>` : '') +
    `<span class="bmpd">${esc(docTitle(x.docId))}</span><b>${shapeIco(x)}S. ${pgRange(x)}</b>` +
    (x.ref ? `<span class="loctag" title="Verknüpft: ändert sich „${esc(x.refTitle || '')}“, ändert sich diese Stelle mit">🔗 ${esc(x.refTitle || 'verknüpft')}</span>` : '') +
    (editable ? `<span class="grow"></span><button class="secondary bmremark" data-pr="${i}" title="Den Bereich dieser Stelle im Dokument neu markieren">📐 Bereich</button>${i ? `<button class="secondary" data-pu="${i}" title="Nach oben">↑</button>` : ''}<button class="secondary" data-px="${i}" title="Entfernen">✕</button>` : '') + '</div>').join('');
}
/** cur = gerade markierte Stelle (oder null beim Bearbeiten) */
function openBmDlg(cur, editBm) {
  const rm = remark; remark = null;
  const ed = rm ? rm.ed : editBm || (myMulti.editId ? myBms().find((x) => x.id === myMulti.editId) : null);
  let parts;
  if (rm) {                                         // Bereich einer Stelle neu markiert (oder abgebrochen)
    parts = rm.parts.slice();
    if (cur) { const old = parts[rm.idx]; parts[rm.idx] = { ...cur, ...(old.label ? { label: old.label } : {}) }; }
    myMulti.fill = rm.fill;
    if (rm.multi) { myMulti.parts = rm.multi.parts; myMulti.editId = rm.multi.editId; }
  } else {
  parts = ed ? (isMulti(ed) ? ed.parts.map(cleanPart) : [cleanPart({ ...ed })]) : myMulti.parts.slice();
  if (ed && myMulti.editId === ed.id && !editBm) parts = parts.concat(myMulti.parts);
  if (cur) parts.push(cur);
  }
  bmDlgState = { ed, parts, cur };
  const dlg = $('#bmDlg');
  const def = cur ? `${docTitle(cur.docId)} · S. ${pgRange(cur)}` : '';
  const fill = myMulti.fill || {};
  dlg.querySelector('.bmdbody').innerHTML = `
    <h3 id="bmdTitle"></h3>
    <div id="bmdParts"></div>
    <label>Name<input id="bmName" autocomplete="off" value="${esc(rm ? rm.fill.t : ed ? ed.title : fill.t || '')}" placeholder="${esc(def)}"></label>
    ${shareSelectHtml()}
    <label class="bmadd">⧉ Vorhandenen Abschnitt anhängen<select id="bmAppend"><option value="">– auswählen –</option>
      ${allBms().filter((b) => !ed || b.id !== ed.id).filter((b) => bmDocIds(b).some((id) => anyDoc(id)))
        .sort((x, y) => docTitle(x.docId).localeCompare(docTitle(y.docId), 'de') || x.from - y.from)
        .map((b) => `<option value="${esc(b.id)}">${bmIco(b)} ${esc(b.title)} (${esc(docTitle(b.docId))}, ${esc(pgText(b))})</option>`).join('')}</select></label>
    <p class="bmhint">Stellen mit 🔗 sind mit dem ursprünglichen Abschnitt verknüpft und ändern sich mit, wenn dieser geändert wird.</p>`;
  if ($('#bmShare')) $('#bmShare').value = rm ? rm.fill.s : ed ? ed.share || '' : fill.s || '';
  const draw = () => {
    const n = bmDlgState.parts.length;
    $('#bmdTitle').textContent = ed ? (n > 1 ? `Multiabschnitt bearbeiten (${n} Stellen)` : 'Abschnitt bearbeiten') : n > 1 ? `Neuer Multiabschnitt (${n} Stellen)` : 'Neuer eigener Abschnitt';
    $('#bmdParts').innerHTML = n > 1 || ed ? partsHtml(bmDlgState.parts, true) : `<p class="bmhint">${esc(def)}</p>`;
    $('#bmDel').classList.toggle('hidden', !ed);
  };
  draw();
  $('#bmdParts').onclick = (e) => {
    const x = e.target.closest('[data-px]'), up = e.target.closest('[data-pu]'), rmk = e.target.closest('[data-pr]');
    const P = bmDlgState.parts;
    if (rmk) return startRemark(Number(rmk.dataset.pr));
    if (x) { if (P.length <= 1) return favToast('Mindestens eine Stelle muss bleiben.'); P.splice(Number(x.dataset.px), 1); }
    if (up) { const i = Number(up.dataset.pu); P.splice(i - 1, 0, P.splice(i, 1)[0]); }
    draw();
  };
  $('#bmdParts').oninput = (e) => {                 // Beschriftung einer Stelle
    const t = e.target.closest('[data-pl]');
    if (t && bmDlgState) bmDlgState.parts[Number(t.dataset.pl)].label = t.value.slice(0, 80);
  };
  $('#bmAppend').onchange = (e) => {
    const src = allBms().find((b) => b.id === e.target.value);
    e.target.value = '';
    if (!src) return;
    bmParts(src).forEach((pt, k) => bmDlgState.parts.push(linkPart(src, pt, k)));
    draw();
    favToast(`„${src.title}“ angehängt`);
  };
  dlg.classList.remove('hidden');
  setTimeout(() => $('#bmName').focus(), 50);
}
/* ---- Bereich einer Stelle neu markieren: Dokument der Stelle öffnen, gleiche Art (Linie/Fenster/Freihand), danach zurück ins Fenster */
let remark = null;                                // { parts, idx, ed, fill }
async function startRemark(i) {
  const st = bmDlgState; if (!st) return;
  const pt = st.parts[i];
  const d = anyDoc(pt.docId);
  if (!d) return favToast('Dieses Dokument ist auf diesem Gerät nicht verfügbar.');
  const r = { parts: st.parts.map((x) => ({ ...x })), idx: i, ed: st.ed, fill: { t: $('#bmName').value, s: $('#bmShare') ? $('#bmShare').value : '' },
    multi: { parts: myMulti.parts, editId: myMulti.editId } };
  $('#bmDlg').classList.add('hidden'); bmDlgState = null;
  myMulti.parts = []; myMulti.editId = null;        // während des Neu-Markierens keine gesammelten Stellen fortsetzen
  await openDoc(d, null, { jump: { p: pt.from, y: Math.max(0, (pt.fromY || 0) - 0.05) } });
  remark = r;                                       // erst nach dem Öffnen (openDoc beendet laufendes Markieren)
  startMark(pt.shape ? pt.shape.type : 'line');
}
function cancelRemark() { if (remark) openBmDlg(null); }   // Fenster mit den bisherigen Stellen wieder öffnen
function closeBmDlg() { $('#bmDlg').classList.add('hidden'); bmDlgState = null; }
function bmDlgMore() {                               // ＋ Weitere Stelle: diese merken, nächste markieren
  const st = bmDlgState; if (!st) return;
  myMulti.fill = { t: $('#bmName').value, s: $('#bmShare') ? $('#bmShare').value : '' };
  if (st.ed) { myMulti.editId = st.ed.id; myMulti.parts = st.parts.slice(isMulti(st.ed) ? st.ed.parts.length : 1); }
  else myMulti.parts = st.parts.slice();
  closeBmDlg();
  startMark();
}
async function bmDlgSave() {
  const st = bmDlgState; if (!st) return;
  const parts = st.parts.map(cleanPart);
  const p0 = parts[0];
  const now = new Date().toISOString();
  const title = $('#bmName').value.trim() || (st.ed ? st.ed.title : partLabel(p0));
  const share = $('#bmShare') ? $('#bmShare').value : (st.ed ? st.ed.share || '' : '');
  const data = { title, docId: p0.docId, from: p0.from, fromY: p0.fromY, to: p0.to, toY: p0.toY, parts: parts.length > 1 ? parts : undefined,
    shape: parts.length === 1 ? p0.shape : undefined, share, updated: now };
  if (st.ed) Object.assign(myBmsAll().find((x) => x.id === st.ed.id), data);
  else myBmsAll().push({ id: newBmId(), created: now, ...data });
  myMulti.parts = []; myMulti.fill = null; myMulti.editId = null;
  closeBmDlg();
  stopMark();
  $('#mkBar').classList.add('hidden'); $('#mkBtn').classList.remove('on');
  await saveState();
  queueNotesSync();
  refreshAfterBm();
  if (range && st.ed && range.id === st.ed.id && currentDoc) openDoc(currentDoc, allBms().find((b) => b.id === st.ed.id));
  favToast(share ? `${shareIco({ share })} Abschnitt gespeichert und freigegeben` : '📍 Abschnitt gespeichert');
}
function editMyBm(id) {
  const b = myBms().find((x) => x.id === id);
  if (!b) return;
  myMulti.parts = []; myMulti.fill = null; myMulti.editId = null;
  openBmDlg(null, allBms().find((x) => x.id === id) || b);
}

/* ---- ⓘ Anleitung (eingebaut, offline): Tablet-App → Tablet-Anleitung, Web → Kantonsmitarbeiter-Anleitung bzw. Tablet-Anleitung */
function openHelp() {
  const f = isNative ? 'tablet' : (canShare() ? 'web' : 'tablet');
  const fr = $('#helpFrame');
  if (!fr.getAttribute('src')) fr.setAttribute('src', `anleitung/${f}.html`);
  $('#helpView').classList.remove('hidden');
}
function closeHelp() { $('#helpView').classList.add('hidden'); }
/* ---- Doppelklick auf die Fahne eines Abschnitts: kleines Menü */
/** Einfacher Klick → single (verzögert), Doppelklick/-tippen → dbl */
function flagTap(el, single, dbl) {
  let t = 0;
  el.onclick = (ev) => {
    ev.stopPropagation();
    if (t) { clearTimeout(t); t = 0; dbl(); return; }
    t = setTimeout(() => { t = 0; if (single) single(); }, single ? 300 : 400);
  };
  el.ondblclick = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
  el.classList.add('flagtap');
}
function closeFlagMenu() { const m = document.querySelector('.flagmenu'); if (m) m.remove(); document.removeEventListener('pointerdown', flagMenuAway, true); }
function flagMenuAway(e) { if (!e.target.closest('.flagmenu')) closeFlagMenu(); }
/** bm = ganzer Abschnitt, k = Nummer der Stelle (Multiabschnitt) oder null, ctx = 'doc' | 'multi' | 'title' */
function flagMenu(anchor, bm, k, ctx) {
  closeFlagMenu();
  const multi = isMulti(bm) && k !== null && k !== undefined;
  const items = [];
  if (multi && ctx === 'multi') items.push(['donor', '📄', 'Im Spenderdokument öffnen']);
  if (multi && ctx === 'doc') items.push(['openmulti', '⧉', 'Multiabschnitt öffnen']);
  if (bm.local) {
    items.push(['edit', '✏️', 'Bearbeiten']);
    items.push(multi ? ['rmpart', '✕', `Stelle ${k + 1} entfernen`, 'danger'] : ['del', '🗑', isMulti(bm) ? 'Multiabschnitt löschen' : 'Abschnitt löschen', 'danger']);
  }
  const info = bm.local ? '' : bm.shared ? `${shareIco(bm)} Freigegeben von ${esc(bm.authorName || bm.author || '')} – nur lesen`
    : '🔖 Vorgegeben – nur in der Verwaltung änderbar';
  const m = document.createElement('div');
  m.className = 'flagmenu';
  m.innerHTML = `<div class="fmhead">${esc(bm.title)}${multi ? `<span>Stelle ${k + 1} von ${bm.parts.length}${bm.parts[k] && bm.parts[k].label ? ' · ' + esc(bm.parts[k].label) : ''}</span>` : ''}</div>` +
    items.map(([a, i, l, c]) => `<button data-fm="${a}" class="${c || ''}"><span class="fmi">${i}</span>${esc(l)}</button>`).join('') +
    (info ? `<div class="fminfo">${info}</div>` : '');
  document.body.appendChild(m);
  const r = anchor.getBoundingClientRect();
  const W = m.offsetWidth, H = m.offsetHeight;
  m.style.left = Math.max(6, Math.min(r.left, innerWidth - W - 6)) + 'px';
  m.style.top = (r.bottom + 6 + H < innerHeight ? r.bottom + 6 : Math.max(6, r.top - H - 6)) + 'px';
  m.onclick = (e) => {
    const b = e.target.closest('[data-fm]'); if (!b) return;
    closeFlagMenu();
    const a = b.dataset.fm;
    if (a === 'donor') openDonor(bm, k);
    if (a === 'openmulti') openDoc(currentDoc, bm);
    if (a === 'edit') editMyBm(bm.id);
    if (a === 'del') deleteMyBm(bm.id);
    if (a === 'rmpart') removeMyPart(bm.id, k);
  };
  setTimeout(() => document.addEventListener('pointerdown', flagMenuAway, true), 0);
}
/* Stelle eines Multiabschnitts in ihrem Dokument (ganz) öffnen – mit „↩ Zurück zum Abschnitt“ */
let secReturn = null;
async function openDonor(bm, k) {
  const pt = bm.parts[k]; if (!pt) return;
  const d = anyDoc(partDoc(bm, pt));
  if (!d) return favToast('Dieses Dokument ist auf diesem Gerät nicht verfügbar.');
  const back = { bmId: bm.id, docId: currentDoc ? currentDoc.id : d.id, k, title: bm.title };
  secReturn = back;
  await openDoc(d, null, { keepReturn: true, jump: { p: pt.from, y: Math.max(0, (pt.fromY || 0) - 0.04) } });
}
/** Abschnitt über seine Fahne im ganzen Dokument öffnen – „↩ Zurück“ führt an dieselbe Stelle im Dokument */
async function openFromFlag(bm) {
  const d = currentDoc; if (!d) return;
  const pos = currentPos();
  await openDoc(d, bm);
  secReturn = { doc: true, docId: d.id, title: d.title, pos: pos ? { p: pos.p, y: pos.y } : null };
  updateRetBtn();
}
function updateRetBtn() {
  const b = $('#retBtn'); if (!b) return;
  b.classList.toggle('hidden', !secReturn);
  $('#wholeBtn').classList.toggle('hidden', !range || !!(secReturn && secReturn.doc));   // „Zurück zum Dokument“ ersetzt „Ganzes Dokument“
  if (secReturn) { b.textContent = `↩ Zurück zu „${secReturn.title}“`; b.title = secReturn.doc ? 'Zurück an dieselbe Stelle im ganzen Dokument' : 'Zurück zum Multiabschnitt'; }
}
async function returnToSec() {
  const r = secReturn; if (!r) return;
  if (r.doc) {                                         // aus dem Abschnitt zurück ins ganze Dokument
    const d = anyDoc(r.docId);
    secReturn = null; updateRetBtn();
    if (d) await openDoc(d, null, { jump: r.pos });
    return;
  }
  const bm = allBms().find((x) => x.id === r.bmId);
  const d = anyDoc(r.docId) || (bm && bmDocIds(bm).map(anyDoc).find(Boolean));
  secReturn = null; updateRetBtn();
  if (!bm || !d) return favToast('Den Abschnitt gibt es nicht mehr.');
  await openDoc(d, bm);
  const pl = document.querySelectorAll('#pages .partlabel')[r.k];
  if (pl) pl.scrollIntoView({ block: 'start' });
}
/** Eine Stelle aus einem eigenen Multiabschnitt entfernen (bleibt eine übrig → normaler Abschnitt) */
async function removeMyPart(id, k) {
  const b = myBmsAll().find((x) => x.id === id && !x.deleted);
  const res = allBms().find((x) => x.id === id);
  if (!b || !res || !isMulti(res) || !res.parts[k]) return;
  const rp = res.parts[k];
  if (!window.confirm(`Stelle ${k + 1} (S. ${pgRange(rp)}${rp.label ? ' · ' + rp.label : ''}) aus „${b.title}“ entfernen?`)) return;
  const src = rp._src === undefined ? k : rp._src;
  const stored = (b.parts || []).slice();
  const sp = stored[src];
  if (sp && sp.ref && (sp.refk === undefined || sp.refk === null)) {     // ganzer verknüpfter Multiabschnitt → übrige Stellen einzeln verknüpfen
    const sibs = res.parts.filter((x) => x._src === src && x !== rp);
    stored.splice(src, 1, ...sibs.map((x) => ({ ...sp, refk: x.refk })));
  } else stored.splice(src, 1);
  const left = res.parts.filter((x, i) => i !== k);
  const now = new Date().toISOString();
  if (stored.length < 2 && left.length === 1) {
    const p = cleanPart(left[0]);
    Object.assign(b, { docId: p.docId, from: p.from, fromY: p.fromY, to: p.to, toY: p.toY, shape: p.shape, parts: undefined, updated: now });
  } else {
    const p0 = stored[0];
    Object.assign(b, { parts: stored, docId: p0.docId || b.docId, from: p0.from, fromY: p0.fromY || 0, to: p0.to, toY: p0.toY == null ? 1 : p0.toY, shape: undefined, updated: now });
  }
  await saveState();
  queueNotesSync();
  refreshAfterBm();
  if (range && range.id === id) {
    const nb = allBms().find((x) => x.id === id);
    const d = (currentDoc && bmDocIds(nb).includes(currentDoc.id) && currentDoc) || anyDoc(nb.docId) || currentDoc;
    await openDoc(d, nb);
  }
  favToast('Stelle entfernt');
}
/** Fertig (Stellen gesammelt, keine neue mehr) → Fenster öffnen */
function finishMulti() { openBmDlg(null); }

/* ---- vorhandene Abschnitte zu einem eigenen Multiabschnitt verknüpfen (Reiter Lesezeichen) */
let linkSel = null;                              // null = aus, sonst Liste der angekreuzten IDs (in Reihenfolge)
function toggleLinkMode() { linkSel = linkSel ? null : []; renderList(); }
function linkSelected() {
  const list = linkSel.map((id) => allBms().find((b) => b.id === id)).filter(Boolean);
  if (list.length < 2) return favToast('Mindestens zwei Abschnitte ankreuzen.');
  myMulti.parts = []; myMulti.fill = null; myMulti.editId = null;
  const parts = [];
  list.forEach((b) => bmParts(b).forEach((pt, k) => parts.push(linkPart(b, pt, k))));
  myMulti.parts = parts;
  linkSel = null;
  renderList();
  openBmDlg(null);
  myMulti.parts = [];
}

/* ============================================================ Eigene Dokumente (pro Benutzer, auf dem Server) */
// mine = selbst hochgeladen (privat, evtl. mit Kantonsmitarbeitern geteilt oder zur Freigabe beantragt)
// shared = von anderen Kantonsmitarbeitern geteilt (nur für Kantonsmitarbeiter sichtbar)
function udocState() {
  if (!state.udocs || typeof state.udocs !== 'object') state.udocs = {};
  return (state.udocs[noteKey()] = state.udocs[noteKey()] || { mine: [], shared: [] });
}
function udocList() {
  const u = udocState();
  return u.mine.map((x) => ({ ...x, mine: true })).concat(u.shared.map((x) => ({ ...x, mine: false })))
    .map((x) => ({ ...x, udoc: true, place: x.catId || '', category: (x.catId && catName(x.catId)) || (x.mine ? 'Meine Dokumente' : 'Von Kantonsmitarbeitern geteilt'), path: '', catId: '', groups: [] }));
}
let udocLoading = false;
async function loadUdocs(op) {
  if (!state.settings.user || navigator.onLine === false) return;
  if (!op && udocLoading) return;
  udocLoading = true;
  const tk = op && op.op && op.op !== 'list' ? Loader.start(op.op === 'delete' ? 'Wird gelöscht …' : op.op === 'upload' ? 'PDF wird hochgeladen …' : 'Wird gespeichert …') : null;
  try {
    const r = await apiPost({ action: 'udocs', op: 'list', ...(op || {}) });
    const u = udocState();
    const before = JSON.stringify(u);
    u.mine = r.mine || []; u.shared = r.shared || [];
    // geänderte/gelöschte eigene Dokumente: gespeicherte Datei verwerfen
    for (const d of udocList()) { const f = state.files[d.id]; if (f && f.modified !== d.modified) { await safeDelete(f.file); delete state.files[d.id]; } }
    await saveState();
    if (JSON.stringify(u) !== before) renderListKeepScroll();
    return r;
  } catch (e) {
    if (op) throw e;
  } finally { udocLoading = false; tk && Loader.end(tk); }
}
const udocPlaced = (d) => !!(d.place && (state.index.categories || []).some((c) => c.id === d.place));
/** Symbol vor dem Dokument: 📄 offiziell, 🔒 privat, 📢 mit Kantonsmitarbeitern geteilt */
const docIco = (d) => !d.udoc ? '📄' : d.kanton ? '<span title="Mit Kantonsmitarbeitern geteilt">📢</span>' : '<span title="Privat – nur für dich">🔒</span>';
/** Zusatzinfos eigener Dokumente (nur wenn es etwas zu sagen gibt) */
const udocExtra = (d) => !d.udoc ? '' : !d.mine ? `<span class="loctag pub">von ${esc(d.owner || '')}</span>`
  : d.request === 'offen' ? '<span class="loctag wait">📨 Freigabe beantragt</span>' : d.request === 'abgelehnt' ? '<span class="loctag no">✕ Freigabe abgelehnt</span>' : '';
const udocBtns = (d) => d.udoc && d.mine ? '<button class="bmren udbtn" title="Bearbeiten / einordnen / freigeben">✏️</button><button class="bmdel udbtn" title="Löschen">🗑</button>' : '';
function udocClick(e, d) {
  if (!d.udoc || !d.mine) return false;
  if (e.target.closest('.bmren')) { e.stopPropagation(); editUdoc(d.id); return true; }
  if (e.target.closest('.bmdel')) { e.stopPropagation(); deleteUdoc(d.id); return true; }
  return false;
}
/** eigene Dokumente lassen sich im Browser auf eine Kategorie ziehen */
function udocDrag(el, d) {
  if (!d.udoc || !d.mine || isNative) return;
  el.draggable = true;
  el.classList.add('udrag');
  el.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/klsnote-udoc', d.id); e.dataTransfer.effectAllowed = 'move'; document.body.classList.add('dragdoc'); });
  el.addEventListener('dragend', () => { document.body.classList.remove('dragdoc'); dropHi(null); });
}
function addUdocBlock(list, q, addRow) {
  const all = udocList().filter((d) => !udocPlaced(d)).filter((d) => !q || d.title.toLowerCase().includes(q));
  const mine = all.filter((d) => d.mine), shared = all.filter((d) => !d.mine);
  if (q && !all.length) return;
  const mk = (cls, title, sub, items, empty) => {
    const det = document.createElement('details');
    det.className = 'cat lvl1 bmblock udblock ' + cls;
    if (cls === 'mine') det.dataset.cat = '';             // hierhin ziehen = nicht eingeordnet
    det.open = !openCats.has('closed:ud' + cls);
    det.innerHTML = `<summary><span class="cname">${title}<small>${sub}</small></span><span class="count">${items.length}</span></summary>`;
    det.addEventListener('toggle', () => { if (det.open) openCats.delete('closed:ud' + cls); else openCats.add('closed:ud' + cls); saveOpen(); });
    const body = document.createElement('div');
    body.className = 'catbody';
    if (cls === 'mine' && !isNative) {               // Hochladen nur in der Browser-Version
      const bar = document.createElement('div');
      bar.className = 'udbar';
      bar.innerHTML = '<button class="udup">⬆ PDF hochladen</button><input type="file" accept="application/pdf,.pdf" multiple hidden><span class="sub">nur für dich – auf all deinen Geräten. Tipp: PDFs direkt auf eine Kategorie ziehen.</span>';
      if (!isNative) {
        const inp = bar.querySelector('input');
        bar.querySelector('.udup').onclick = () => inp.click();
        inp.onchange = () => { uploadUdocs([...inp.files]); inp.value = ''; };
      }
      body.appendChild(bar);
    }
    if (!items.length && empty) body.insertAdjacentHTML('beforeend', `<p class="empty small">${empty}</p>`);
    items.sort((a, b) => a.title.localeCompare(b.title, 'de'));
    if (tilesMode() && items.length) {
      const grid = document.createElement('div');
      grid.className = 'tiles intree';
      items.forEach((d) => grid.appendChild(docTile(d)));
      body.appendChild(grid);
    } else items.forEach((d) => addRow(body, d));
    det.appendChild(body);
    list.appendChild(det);
  };
  // App (Tablet): kein Hochladen – der Block erscheint nur, wenn schon eigene Dokumente da sind
  if (state.settings.user && (!isNative || mine.length)) mk('mine', '📁 Meine Dokumente', isNative ? 'selbst hochgeladen' : 'selbst hochgeladen – noch nicht eingeordnet', mine, 'Noch keine eigenen Dokumente. Mit „⬆ PDF hochladen“ eigene PDFs ablegen.');
  if (shared.length) mk('kshared', '📢 Von Kantonsmitarbeitern geteilt', 'nur für Kantonsmitarbeiter', shared);
}
const catName = (id) => { const c = (state.index.categories || []).find((x) => x.id === id); return c ? c.name : ''; };
function catOptionsApp(sel) {
  const cats = state.index.categories || [];
  const out = [];
  const walk = (parent, lvl) => cats.filter((c) => (c.parent || '') === parent).sort((a, b) => (a.sort ?? 1e9) - (b.sort ?? 1e9) || a.name.localeCompare(b.name, 'de'))
    .forEach((c) => { out.push(`<option value="${esc(c.id)}" ${c.id === sel ? 'selected' : ''}>${'\u00a0\u00a0'.repeat(lvl)}${lvl ? '└ ' : ''}${esc(c.name)}</option>`); walk(c.id, lvl + 1); });
  walk('', 0);
  return out.join('');
}
async function moveUdoc(id, catId) {
  const d = udocList().find((x) => x.id === id && x.mine);
  if (!d || (d.place || '') === (catId || '')) return;
  try { await loadUdocs({ op: 'update', id, catId: catId || '' }); renderListKeepScroll(); favToast(catId ? `📁 „${d.title}“ → ${catName(catId)}` : `📁 „${d.title}“ → Meine Dokumente`); }
  catch (e) { alert('Verschieben nicht möglich: ' + e.message); }
}
/* ---- Drag & Drop (Browser): PDFs vom Computer oder eigene Dokumente auf eine Kategorie ziehen */
let dragFiles = false, dragTimer = 0;
function dropHi(el) {
  document.querySelectorAll('#list .drophi').forEach((x) => x.classList.remove('drophi'));
  if (el) el.classList.add('drophi');
}
function setupDocDrop() {
  if (isNative) return;
  const list = $('#list');
  const hasFiles = (e) => [...(e.dataTransfer && e.dataTransfer.types || [])].includes('Files');
  const isDoc = (e) => [...(e.dataTransfer && e.dataTransfer.types || [])].includes('text/klsnote-udoc');
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e) || tab !== 'docs' || !state.settings.user) return;
    clearTimeout(dragTimer);
    if (!dragFiles) { dragFiles = true; document.body.classList.add('dragfiles'); renderListKeepScroll(); }   // leere Kategorien als Ziel zeigen
  });
  const endDrag = () => { dragTimer = setTimeout(() => { if (dragFiles) { dragFiles = false; document.body.classList.remove('dragfiles'); dropHi(null); renderListKeepScroll(); } }, 120); };
  window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) endDrag(); });
  window.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); clearTimeout(dragTimer); } });
  window.addEventListener('drop', (e) => { if (hasFiles(e)) { e.preventDefault(); endDrag(); } });
  list.addEventListener('dragover', (e) => {
    if (!hasFiles(e) && !isDoc(e)) return;
    const t = e.target.closest('[data-cat]');
    if (!t) return dropHi(null);
    e.preventDefault();
    e.dataTransfer.dropEffect = isDoc(e) ? 'move' : 'copy';
    dropHi(t.matches('details') ? t.querySelector(':scope > summary') : t);
  });
  list.addEventListener('drop', (e) => {
    const t = e.target.closest('[data-cat]');
    if (!t) return;
    e.preventDefault(); e.stopPropagation();
    dropHi(null);
    const catId = t.dataset.cat || '';
    const id = e.dataTransfer.getData('text/klsnote-udoc');
    if (id) return moveUdoc(id, catId);
    const files = [...(e.dataTransfer.files || [])];
    dragFiles = false; document.body.classList.remove('dragfiles');
    if (files.length) uploadUdocs(files, catId);
  });
}

const fileB64 = (file) => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(String(r.result).split(',')[1] || '');
  r.onerror = () => rej(r.error);
  r.readAsDataURL(file);
});
async function uploadUdocs(files, catId) {
  const pdfs = files.filter((f) => /\.pdf$/i.test(f.name) || f.type === 'application/pdf');
  if (!pdfs.length) return favToast('Bitte PDF-Dateien wählen.');
  let ok = 0;
  const errs = [];
  const tk = Loader.start('PDF wird hochgeladen …', { lock: true, now: true, sub: catId ? '→ ' + catName(catId) : '' });
  try {
    for (const [i, f] of pdfs.entries()) {
      Loader.batch(i, pdfs.length, `${f.name} · ${Loader.size(f.size)}${catId ? ' → ' + catName(catId) : ''}`);
      Loader.set({ t0: Date.now(), est: 1500 + (f.size * 1.37) / 350, done: false });
      try {
        if (f.size > 30 * 1048576) throw new Error('grösser als 30 MB.');
        await loadUdocs({ op: 'upload', name: f.name, data: await fileB64(f), catId: catId || '' });
        ok++;
      } catch (e) { errs.push(`„${f.name}“: ${e.message}`); }
    }
  } finally { Loader.batch(0, 0); Loader.end(tk); }
  renderListKeepScroll();
  if (errs.length) alert('Nicht hochgeladen:\n' + errs.join('\n'));
  if (ok) favToast(`📁 ${ok} Dokument${ok > 1 ? 'e' : ''} hochgeladen${catId ? ' → ' + catName(catId) : ''}`);
}
async function deleteUdoc(id) {
  const d = udocList().find((x) => x.id === id && x.mine);
  if (!d || !window.confirm(`Dein Dokument „${d.title}“ löschen? Es verschwindet auf all deinen Geräten.`)) return;
  try {
    await loadUdocs({ op: 'delete', id });
    if (state.files[id]) { await safeDelete(state.files[id].file); delete state.files[id]; await saveState(); }
    if (currentDoc && currentDoc.id === id) closeViewer();
    renderListKeepScroll();
    favToast('Dokument gelöscht');
  } catch (e) { alert('Löschen nicht möglich: ' + e.message); }
}
function editUdoc(id) {
  const d = udocList().find((x) => x.id === id && x.mine);
  if (!d) return;
  const dlg = $('#udDlg');
  const st = d.request === 'offen' ? 'wait' : d.request === 'abgelehnt' ? 'no' : '';
  dlg.querySelector('.uddbody').innerHTML = `
    <div class="udhead"><span class="udbig">${d.kanton ? '📢' : '🔒'}</span><div><h3>Mein Dokument</h3>
      <div class="udsub">${esc(d.file || '')}${d.sizeMb >= 0.01 ? ' · ' + d.sizeMb + ' MB' : ''}</div></div></div>
    <label class="udf"><span>Titel</span><input id="udTitle" value="${esc(d.title)}"></label>
    <label class="udf"><span>Ablageort</span><select id="udCat"><option value="">📁 Meine Dokumente (nicht eingeordnet)</option>${catOptionsApp(d.place)}</select></label>
    ${canShare() ? `<div class="udf"><span>Sichtbar für</span><div class="udvis">
      <label class="udopt"><input type="radio" name="udVis" value="me" ${d.kanton ? '' : 'checked'}><b>🔒 Nur für mich</b><small>privat, auf all meinen Geräten</small></label>
      <label class="udopt"><input type="radio" name="udVis" value="kanton" id="udKanton" ${d.kanton ? 'checked' : ''}><b>📢 Kantonsmitarbeiter</b><small>alle Kantonsmitarbeiter können es lesen</small></label>
    </div></div>` : ''}
    <div class="udreq ${st}"><div class="udreqt">${st === 'wait' ? '📨 <b>Freigabe für alle beantragt</b><br>Die Verwaltung entscheidet, ob das Dokument für alle übernommen wird.'
      : st === 'no' ? `✕ <b>Freigabe abgelehnt</b> – das Dokument bleibt privat.${d.answer ? '<br>Begründung: „' + esc(d.answer) + '“' : ''}`
      : '🌐 <b>Für alle zur Verfügung stellen?</b><br>Die Verwaltung prüft den Antrag und legt das Dokument ab.'}</div>
      <button id="udReq" class="secondary">${st === 'wait' ? '↩ Antrag zurückziehen' : st === 'no' ? 'Erneut beantragen' : 'Freigabe beantragen'}</button></div>`;
  const ico = dlg.querySelector('.udbig');
  dlg.querySelectorAll('input[name=udVis]').forEach((r) => r.onchange = () => { ico.textContent = $('#udKanton').checked ? '📢' : '🔒'; });
  dlg.classList.remove('hidden');
  const save = async (extra) => {
    const t = $('#udTitle').value.trim();
    const body = { op: 'update', id, ...(t && t !== d.title ? { title: t } : {}), ...(canShare() ? { kanton: $('#udKanton').checked } : {}), catId: $('#udCat').value, ...(extra || {}) };
    try { await loadUdocs(body); dlg.classList.add('hidden'); renderListKeepScroll(); favToast(extra && extra.request ? '📨 Freigabe beantragt' : extra && extra.request === false ? 'Antrag zurückgezogen' : 'Gespeichert'); }
    catch (e) { alert('Speichern nicht möglich: ' + e.message); }
  };
  $('#udReq').onclick = () => save({ request: d.request !== 'offen' });
  $('#udSave').onclick = () => save();
  $('#udCancel').onclick = () => dlg.classList.add('hidden');
  $('#udDel').onclick = async () => { dlg.classList.add('hidden'); await deleteUdoc(id); };
}

/* ============================================================ Vergleich: Kommentare in neue Fassung übernehmen */
let cmp = null;
const cmpDocs = () => visibleDocs().concat(udocList())
  .sort((a, b) => String(a.category || '').localeCompare(String(b.category || ''), 'de') || a.title.localeCompare(b.title, 'de'));
const cmpNorm = (t) => String(t || '').toLowerCase().replace(/\s+/g, ' ').trim();
const CMP_ST = {
  same: ['✓', 'gleiche Stelle'], moved: ['↕', 'verschoben'], miss: ['⚠', 'Text nicht gefunden – gleiche Position, bitte prüfen'],
  manual: ['📍', 'von Hand gesetzt'], doc: ['📄', 'Kommentar zum ganzen Dokument'], dup: ['＝', 'schon im neuen Dokument vorhanden'],
};
function openCmpPicker() {
  const docs = cmpDocs();
  const opt = (d, sel) => { const c = notesOf(d.id).length; return `<option value="${esc(d.id)}" ${d.id === sel ? 'selected' : ''}>${d.udoc ? (d.kanton ? '📢 ' : '🔒 ') : ''}${d.category ? esc(d.category) + ' › ' : ''}${esc(d.title)}${c ? ` (💬 ${c})` : ''}</option>`; };
  const oldDef = currentDoc && viewerOpen() && notesOf(currentDoc.id).length ? currentDoc.id : (docs.find((d) => notesOf(d.id).length) || {}).id;
  $('#cmpOldSel').innerHTML = '<option value="">– wählen –</option>' + docs.map((d) => opt(d, oldDef)).join('');
  $('#cmpNewSel').innerHTML = '<option value="">– wählen –</option>' + docs.map((d) => opt(d, '')).join('');
  const check = () => {
    const o = $('#cmpOldSel').value, n = $('#cmpNewSel').value;
    const c = o ? notesOf(o).length : 0;
    $('#cmpDlgMsg').textContent = !o || !n ? 'Bitte beide Dokumente wählen.' : o === n ? 'Bitte zwei verschiedene Dokumente wählen.'
      : c ? `${c} Kommentar${c > 1 ? 'e' : ''} werden geprüft.` : 'Im alten Dokument hast du keine eigenen Kommentare – der Vergleich zeigt nur die beiden Dokumente.';
    $('#cmpDlgMsg').classList.toggle('warn', !o || !n || o === n);
  };
  $('#cmpOldSel').onchange = check; $('#cmpNewSel').onchange = check;
  $('#cmpSwap').onclick = () => { const o = $('#cmpOldSel').value; $('#cmpOldSel').value = $('#cmpNewSel').value; $('#cmpNewSel').value = o; check(); };
  $('#cmpDlgCancel').onclick = () => $('#cmpDlg').classList.add('hidden');
  $('#cmpGo').onclick = () => {
    if (!$('#cmpOldSel').value || !$('#cmpNewSel').value || $('#cmpOldSel').value === $('#cmpNewSel').value) {
      check(); const m = $('#cmpDlgMsg'); m.classList.remove('shake'); void m.offsetWidth; m.classList.add('shake'); return;
    }
    const all = cmpDocs();
    const o = all.find((d) => d.id === $('#cmpOldSel').value), n = all.find((d) => d.id === $('#cmpNewSel').value);
    $('#cmpDlg').classList.add('hidden');
    startCompare(o, n);
  };
  check();
  $('#cmpDlg').classList.remove('hidden');
}
async function cmpOpenPdf(d) {
  let f = state.files[d.id];
  if (!f && (webLazy() || d.udoc)) f = await fetchDoc(d);
  if (!f) throw new Error(`„${d.title}“ ist noch nicht auf dem Gerät. Bitte synchronisieren.`);
  const lib = await loadPdfJs();
  const url = await store.fileUrl(f.file);
  const task = lib.getDocument({ url });
  return { d, url, task, P: await task.promise, txt: {} };
}
function closeCompare() {
  if (!cmp) return;
  for (const s of [cmp.old, cmp.neu]) if (s) { try { s.task.destroy(); } catch (e) { /* egal */ } try { store.releaseUrl(s.url); } catch (e) { /* egal */ } }
  cmp.obs && cmp.obs.disconnect();
  cmp = null;
  $('#cmpView').classList.add('hidden');
  $('#cmpHint').classList.add('hidden');
  ['#cmpOld', '#cmpNew'].forEach((k) => { $(k + ' .cmppages').innerHTML = ''; });
}
// Text einer Seite mit Positionen (0..1), kleingeschrieben und mit einfachen Leerzeichen
async function cmpText(side, p) {
  if (side.txt[p]) return side.txt[p];
  const lib = await loadPdfJs();
  const page = await side.P.getPage(p);
  const vp = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  let full = '';
  const items = [];
  for (const it of tc.items) {
    const t = cmpNorm(it.str);
    if (!t) continue;
    const tx = lib.Util.transform(vp.transform, it.transform);
    const fh = Math.hypot(tx[2], tx[3]) || 10;
    items.push({ s0: full.length, s1: full.length + t.length, o: String(it.str).replace(/\s+/g, ' ').trim(), x: tx[4] / vp.width, y: (tx[5] - fh) / vp.height, w: Math.max(0.002, it.width / vp.width), h: (fh * 1.25) / vp.height });
    full += t + ' ';
  }
  const orig = items.map((i) => (i.o.length === i.s1 - i.s0 ? i.o : full.slice(i.s0, i.s1))).join(' ') + ' ';   // gleiche Länge wie full
  return (side.txt[p] = { full, orig, items });
}
function cmpRects(t, p, s, e) {
  const out = [];
  for (const it of t.items) {
    if (it.s1 <= s || it.s0 >= e) continue;
    const len = it.s1 - it.s0 || 1;
    const a = Math.max(0, s - it.s0) / len, b = Math.min(len, e - it.s0) / len;
    out.push({ p, x: +(it.x + it.w * a).toFixed(4), y: +it.y.toFixed(4), w: +Math.max(0.004, it.w * (b - a)).toFixed(4), h: +it.h.toFixed(4) });
  }
  return out.slice(0, 60);
}
// Text an der Stelle eines Kommentars im alten Dokument (Anker für die Suche)
function cmpAnchor(t, n) {
  let its = [];
  if (n.w && n.h) its = t.items.filter((i) => i.x + i.w / 2 >= n.x && i.x + i.w / 2 <= n.x + n.w && i.y + i.h / 2 >= n.y && i.y + i.h / 2 <= n.y + n.h);
  if (!its.length) {
    const near = t.items.map((i) => ({ i, d: Math.abs(i.y + i.h / 2 - n.y) + 0.2 * Math.max(0, i.x - n.x - 0.25, n.x - (i.x + i.w) - 0.25) }))
      .sort((a, b) => a.d - b.d)[0];
    if (!near || near.d > 0.06) return null;
    its = t.items.filter((i) => Math.abs(i.y - near.i.y) < 0.006);
  }
  its.sort((a, b) => a.s0 - b.s0);
  const s = its[0].s0;
  let e = Math.min(its[its.length - 1].s1, s + 160);
  if (e - s < 14) e = Math.min(t.full.length, s + 50);            // zu kurz: folgenden Text dazunehmen
  const text = t.full.slice(s, e).trim();
  return text.length >= 4 ? { text, box: { p: n.p, x: its[0].x, y: its[0].y } } : null;
}
async function cmpFind(side, txt, prefP, prefY) {
  const tries = [txt];
  if (txt.length > 50) tries.push(txt.slice(0, 40), txt.slice(-40));
  for (const [ti, q] of tries.entries()) {
    let best = null;
    for (let p = 1; p <= side.P.numPages; p++) {
      const t = await cmpText(side, p);
      for (let k = t.full.indexOf(q); k >= 0; k = t.full.indexOf(q, k + 1)) {
        const r = cmpRects(t, p, k, k + q.length);
        if (!r.length) continue;
        const score = Math.abs(p - prefP) * 2 + Math.abs(r[0].y - prefY);
        if (!best || score < best.score) best = { p, k, t, score };
      }
    }
    if (best) {
      const s = ti === 2 ? Math.max(0, best.k + q.length - txt.length) : best.k;
      return { p: best.p, rects: cmpRects(best.t, best.p, s, s + txt.length) };
    }
  }
  return null;
}
const cmpClamp = (v) => Math.min(0.995, Math.max(0, v));
function cmpShift(c, dp, dx, dy, maxP) {
  const pp = (v) => Math.min(maxP, Math.max(1, v + dp));
  return { ...c, p: c.p ? pp(c.p) : 0, x: cmpClamp((c.x || 0) + dx), y: cmpClamp((c.y || 0) + dy),
    rects: c.rects ? c.rects.map((r) => ({ ...r, p: pp(r.p), x: cmpClamp(r.x + dx), y: cmpClamp(r.y + dy) })) : undefined };
}
const cmpPos = (n) => ({ p: n.p || 0, x: n.x || 0, y: n.y || 0, w: n.w || 0, h: n.h || 0, rects: n.rects ? n.rects.map((r) => ({ ...r })) : undefined });
async function cmpLocate(n) {
  const neu = cmp.neu, maxP = neu.P.numPages;
  if (!n.p) return { cand: cmpPos(n), st: 'doc' };
  let anchor = null;
  if (n.rects && n.rects.length && n.quote) anchor = { text: cmpNorm(n.quote), box: n.rects[0] };
  else if (n.p <= cmp.old.P.numPages) anchor = cmpAnchor(await cmpText(cmp.old, n.p), n);
  const found = anchor && anchor.text.length >= 4 ? await cmpFind(neu, anchor.text, n.p, anchor.box.y) : null;
  if (!found) {
    const c = cmpPos(n);
    return { cand: cmpShift(c, 0, 0, 0, maxP), st: 'miss' };
  }
  const b = found.rects[0];
  const dp = found.p - (anchor.box.p || n.p), dx = b.x - anchor.box.x, dy = b.y - anchor.box.y;
  let cand;
  if (n.rects && n.quote) cand = { p: found.p, x: b.x, y: b.y, w: 0, h: 0, rects: found.rects };
  else cand = cmpShift(cmpPos(n), dp, dx, dy, maxP);
  const same = dp === 0 && Math.abs(dy) < 0.012 && Math.abs(dx) < 0.03;
  return { cand, st: same ? 'same' : 'moved' };
}
async function startCompare(oldD, newD) {
  closeCompare();
  $('#cmpView').classList.remove('hidden');
  $('#cmpInfo').textContent = 'Lade Dokumente …';
  $('#cmpList').innerHTML = '';
  const tk = Loader.start('Dokumente werden geladen …', { now: true, lock: true, sub: `${oldD.title} ⇄ ${newD.title}` });
  try {
    cmp = { items: [], sel: -1, placing: -1 };
    cmp.old = await cmpOpenPdf(oldD);
    cmp.neu = await cmpOpenPdf(newD);
  } catch (e) { Loader.end(tk); closeCompare(); return alert('Vergleich nicht möglich: ' + e.message); }
  $('#cmpOld .cmphd').innerHTML = `<span class="cmptag old">Alt</span> ${esc(oldD.title)} <small>${cmp.old.P.numPages} S.</small>`;
  $('#cmpNew .cmphd').innerHTML = `<span class="cmptag neu">Neu</span> ${esc(newD.title)} <small>${cmp.neu.P.numPages} S.</small>`;
  Loader.set({ title: 'Seiten werden vorbereitet …' });
  await cmpPages();
  const notes = notesOf(oldD.id).filter((n) => !n.deleted);
  const have = notesOf(newD.id);
  Loader.set({ title: 'Kommentare werden gesucht …', pct: 0 });
  for (const [i, n] of notes.entries()) {
    if (!cmp) { Loader.end(tk); return; }
    $('#cmpInfo').textContent = `Suche Stellen im neuen Dokument … ${i + 1}/${notes.length}`;
    Loader.set({ pct: i / notes.length, sub: `Kommentar ${i + 1} von ${notes.length}: ${n.text.slice(0, 60)}` });
    const dup = have.some((x) => x.text === n.text && x.created === n.created);
    let r;
    try { r = await cmpLocate(n); } catch (e) { r = { cand: cmpShift(cmpPos(n), 0, 0, 0, cmp.neu.P.numPages), st: 'miss' }; }
    cmp.items.push({ n, cand: r.cand, st: dup ? 'dup' : r.st, auto: r.st, take: !dup });
  }
  Loader.end(tk);
  cmpRenderList();
  cmpMarks();
  if (cmp.items.length) cmpSelect(cmp.items.findIndex((it) => it.st !== 'doc') >= 0 ? cmp.items.findIndex((it) => it.st !== 'doc') : 0);
}
async function cmpPages() {
  cmp.obs = new IntersectionObserver((es) => es.forEach((e) => {
    if (e.isIntersecting && !e.target.dataset.done) { e.target.dataset.done = '1'; cmpRenderPage(e.target); }
  }), { rootMargin: '600px 0px' });
  for (const [key, side] of [['#cmpOld', cmp.old], ['#cmpNew', cmp.neu]]) {
    const box = $(key + ' .cmppages');
    box.innerHTML = '';
    side.divs = [];
    for (let p = 1; p <= side.P.numPages; p++) {
      const vp = (await side.P.getPage(p)).getViewport({ scale: 1 });
      const div = document.createElement('div');
      div.className = 'cmppg';
      div.dataset.p = p;
      div.style.aspectRatio = `${vp.width} / ${vp.height}`;
      div._side = side;
      div.innerHTML = `<span class="cmppn">S. ${p}</span>`;
      box.appendChild(div);
      side.divs.push(div);
      cmp.obs.observe(div);
    }
  }
  // neues Dokument: Kommentar neu setzen – mit derselben Methode wie ursprünglich (Stelle / Bereich / Text)
  const np = $('#cmpNew .cmppages');
  const at = (e, div) => { const r = div.getBoundingClientRect(); return [Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)), Math.max(0, Math.min(1, (e.clientY - r.top) / r.height))]; };
  np.onclick = (e) => {
    if (!cmp || cmp.placing < 0 || cmp.kind !== 'point') return;
    const div = e.target.closest('.cmppg');
    if (!div) return;
    const [x, y] = at(e, div);
    cmpPlace(Number(div.dataset.p), x, y);
  };
  np.addEventListener('pointerdown', async (e) => {
    if (!cmp || cmp.placing < 0 || cmp.kind === 'point') return;
    const div = e.target.closest('.cmppg');
    if (!div) return;
    e.preventDefault();
    try { np.setPointerCapture(e.pointerId); } catch (err) { /* egal */ }
    const [x, y] = at(e, div);
    const p = Number(div.dataset.p);
    if (cmp.kind === 'area') {
      const el = document.createElement('div');
      el.className = 'cmptmp area';
      Object.assign(el.style, { left: x * 100 + '%', top: y * 100 + '%', width: '0', height: '0' });
      div.appendChild(el);
      cmp.drag = { div, p, x0: x, y0: y, x1: x, y1: y, el };
    } else {
      cmp.drag = { div, p, t: null, k0: -1, k1: -1 };
      const t = await cmpText(cmp.neu, p);
      if (!cmp || !cmp.drag) return;
      cmp.drag.t = t;
      cmp.drag.k0 = cmp.drag.k1 = cmpCharAt(t, x, y);
      cmpTextPreview();
    }
  });
  np.addEventListener('pointermove', (e) => {
    const d = cmp && cmp.drag;
    if (!d) return;
    e.preventDefault();
    const [x, y] = at(e, d.div);
    if (cmp.kind === 'area') {
      d.x1 = x; d.y1 = y;
      Object.assign(d.el.style, { left: Math.min(d.x0, x) * 100 + '%', top: Math.min(d.y0, y) * 100 + '%', width: Math.abs(x - d.x0) * 100 + '%', height: Math.abs(y - d.y0) * 100 + '%' });
    } else if (d.t) { d.k1 = cmpCharAt(d.t, x, y); cmpTextPreview(); }
  });
  const up = () => {
    const d = cmp && cmp.drag;
    if (!d) return;
    if (cmp.kind === 'area') {
      const w = Math.abs(d.x1 - d.x0), h = Math.abs(d.y1 - d.y0);
      if (w < 0.02 || h < 0.006) { d.el.remove(); cmp.drag = null; return favToast('Zum Markieren ein Rechteck ziehen'); }
      return cmpSetCand({ p: d.p, x: Math.min(d.x0, d.x1), y: Math.min(d.y0, d.y1), w, h });
    }
    if (!d.t || d.k0 < 0 || d.k1 < 0) { cmp.drag = null; return; }
    let s = Math.min(d.k0, d.k1), en = Math.max(d.k0, d.k1);
    const t = d.t;
    while (s > 0 && t.full[s - 1] !== ' ') s--;                 // auf ganze Wörter erweitern
    while (en < t.full.length && t.full[en] !== ' ') en++;
    const rects = cmpRects(t, d.p, s, en);
    const quote = t.orig.slice(s, en).trim().slice(0, 300);
    if (!rects.length || quote.length < 2) { cmpTextPreview(true); cmp.drag = null; return favToast('Zum Markieren über den Text ziehen'); }
    cmpSetCand({ p: d.p, x: rects[0].x, y: rects[0].y, w: 0, h: 0, rects, quote });
  };
  np.addEventListener('pointerup', up);
  np.addEventListener('pointercancel', up);
  const syncFrom = (a, b) => {
    a.onscroll = () => {
      if (!cmp || !$('#cmpSync').checked || cmp.syncLock === b) return;
      const pa = [...a.querySelectorAll('.cmppg')], pb = [...b.querySelectorAll('.cmppg')];
      const top = a.scrollTop + 4;
      const i = Math.max(0, pa.findIndex((d) => d.offsetTop + d.offsetHeight > top));
      const t = pb[Math.min(i, pb.length - 1)];
      if (!t || !pa[i]) return;
      cmp.syncLock = a;
      b.scrollTop = t.offsetTop + ((top - pa[i].offsetTop) / pa[i].offsetHeight) * t.offsetHeight - 4;
      clearTimeout(cmp.syncT); cmp.syncT = setTimeout(() => { if (cmp) cmp.syncLock = null; }, 80);
    };
  };
  syncFrom($('#cmpOld'), $('#cmpNew'));
  syncFrom($('#cmpNew'), $('#cmpOld'));
}
async function cmpRenderPage(div) {
  try {
    const page = await div._side.P.getPage(Number(div.dataset.p));
    const vp1 = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: Math.min(3, ((div.clientWidth || 400) * (window.devicePixelRatio || 1)) / vp1.width) });
    const c = document.createElement('canvas');
    c.width = vp.width; c.height = vp.height;
    await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
    div.prepend(c);
  } catch (e) { /* Seite bleibt leer */ }
}
function cmpMarks() {
  document.querySelectorAll('#cmpView .cmpmk').forEach((x) => x.remove());
  const put = (side, pos, i, cls) => {
    if (!pos.p) return;
    const add = (p, st, html) => {
      const div = side.divs[p - 1];
      if (!div) return;
      const el = document.createElement('div');
      el.className = 'cmpmk ' + cls + (i === cmp.sel ? ' on' : '');
      el.dataset.i = i;
      Object.assign(el.style, st);
      if (html) el.innerHTML = html;
      el.onclick = (e) => { if (cmp.placing >= 0) return; e.stopPropagation(); cmpSelect(i); };
      div.appendChild(el);
    };
    const pct = (v) => (v * 100).toFixed(2) + '%';
    if (pos.rects && pos.rects.length) pos.rects.forEach((r) => add(r.p, { left: pct(r.x), top: pct(r.y), width: pct(r.w), height: pct(r.h) }));
    else if (pos.w && pos.h) add(pos.p, { left: pct(pos.x), top: pct(pos.y), width: pct(pos.w), height: pct(pos.h) });
    const a = pos.rects && pos.rects.length ? pos.rects[0] : pos;
    add(a.p || pos.p, { left: pct(a.x), top: pct(a.y) }, `<span>${i + 1}</span>`);
  };
  cmp.items.forEach((it, i) => {
    put(cmp.old, cmpPos(it.n), i, 'old');
    put(cmp.neu, it.cand, i, 'st-' + it.st + (it.take ? '' : ' skip'));
  });
  // Badge = der Punkt mit Nummer; Flächen ohne Nummer
  document.querySelectorAll('#cmpView .cmpmk').forEach((el) => el.classList.toggle('badge', !!el.querySelector('span')));
}
function cmpRenderList() {
  const box = $('#cmpList');
  const n = cmp.items.length, take = cmp.items.filter((it) => it.take).length;
  const cnt = (st) => cmp.items.filter((it) => it.st === st).length;
  $('#cmpInfo').innerHTML = n ? `${n} Kommentar${n > 1 ? 'e' : ''}: <span class="ok">✓ ${cnt('same')}</span> <span class="mv">↕ ${cnt('moved') + cnt('manual')}</span> <span class="ms">⚠ ${cnt('miss')}</span>` : 'Keine eigenen Kommentare im alten Dokument.';
  $('#cmpApply').textContent = `✓ ${take} übernehmen`;
  $('#cmpApply').disabled = !take;
  if (!n) { box.innerHTML = '<p class="empty small">Im alten Dokument gibt es keine eigenen Kommentare. Du kannst die beiden Fassungen trotzdem nebeneinander ansehen.</p>'; return; }
  box.innerHTML = `<div class="cmplh">Kommentare <small>antippen = Stelle zeigen</small></div>` + cmp.items.map((it, i) => {
    const [ic, lb] = CMP_ST[it.st];
    const where = it.st === 'doc' ? '' : it.st === 'moved' || it.st === 'manual' ? ` · S. ${it.n.p} → S. ${it.cand.p}` : ` · S. ${it.cand.p}`;
    return `<div class="cmpit st-${it.st}${i === cmp.sel ? ' on' : ''}${it.take ? '' : ' skip'}" data-i="${i}">
      <div class="cmpitop"><label class="cmpchk" title="Übernehmen"><input type="checkbox" ${it.take ? 'checked' : ''}></label><span class="cmpnr">${i + 1}</span>
        <span class="cmpst">${ic} ${lb}${where}</span></div>
      <div class="cmptx">${esc(it.n.text.length > 160 ? it.n.text.slice(0, 160) + ' …' : it.n.text)}</div>
      ${it.n.quote ? `<div class="cmpq">„${esc(it.n.quote.length > 90 ? it.n.quote.slice(0, 90) + ' …' : it.n.quote)}“</div>` : ''}
      ${it.cand.quote && it.cand.quote !== it.n.quote ? `<div class="cmpq neu">neu: „${esc(it.cand.quote.length > 90 ? it.cand.quote.slice(0, 90) + ' …' : it.cand.quote)}“</div>` : ''}
      ${it.st !== 'doc' ? `<div class="cmpbtns"><button class="secondary cmpset">${{ text: '🔤 Text neu markieren', area: '🖍 Bereich neu ziehen', point: '📍 Neu setzen' }[cmpKind(it.n)]}</button>${it.st === 'manual' ? '<button class="secondary cmpreset">↺ Automatisch</button>' : ''}</div>` : ''}
    </div>`;
  }).join('');
  box.querySelectorAll('.cmpit').forEach((el) => {
    const i = Number(el.dataset.i);
    el.onclick = (e) => {
      if (e.target.closest('.cmpchk')) { cmp.items[i].take = el.querySelector('input').checked; cmpRenderList(); cmpMarks(); return; }
      if (e.target.closest('.cmpset')) { e.stopPropagation(); return cmpStartPlace(i); }
      if (e.target.closest('.cmpreset')) { e.stopPropagation(); return cmpResetAuto(i); }
      cmpSelect(i);
    };
  });
}
function cmpScrollTo(side, key, pos) {
  const a = pos.rects && pos.rects.length ? pos.rects[0] : pos;
  const div = side.divs[(a.p || 1) - 1];
  if (!div) return;
  const pane = $(key);
  cmp.syncLock = pane === $('#cmpOld') ? $('#cmpNew') : $('#cmpOld');      // kein Mitscrollen auslösen
  pane.scrollTop = div.offsetTop + a.y * div.offsetHeight - pane.clientHeight * 0.3;
  clearTimeout(cmp.syncT); cmp.syncT = setTimeout(() => { if (cmp) cmp.syncLock = null; }, 120);
}
function cmpSelect(i) {
  if (!cmp || !cmp.items[i]) return;
  cmp.sel = i;
  const it = cmp.items[i];
  document.querySelectorAll('#cmpList .cmpit').forEach((el) => el.classList.toggle('on', Number(el.dataset.i) === i));
  document.querySelectorAll('#cmpView .cmpmk').forEach((el) => el.classList.toggle('on', Number(el.dataset.i) === i));
  const li = document.querySelector(`#cmpList .cmpit[data-i="${i}"]`);
  li && li.scrollIntoView({ block: 'nearest' });
  if (it.st === 'doc') return;
  cmpScrollTo(cmp.old, '#cmpOld', cmpPos(it.n));
  cmpScrollTo(cmp.neu, '#cmpNew', it.cand);
}
const cmpKind = (n) => (n.rects && n.rects.length && n.quote ? 'text' : n.w && n.h ? 'area' : 'point');
function cmpStartPlace(i) {
  cmp.placing = i;
  cmp.kind = cmpKind(cmp.items[i].n);
  cmpSelect(i);
  $('#cmpNew').classList.add('placing', 'pl-' + cmp.kind);
  $('#cmpHint span').innerHTML = cmp.kind === 'text'
    ? '🔤 Im <b>neuen</b> Dokument mit Finger oder Maus über den Text ziehen, der kommentiert werden soll.'
    : cmp.kind === 'area' ? '🖍 Im <b>neuen</b> Dokument ein Rechteck über den Bereich ziehen.'
      : '📍 Tippe im <b>neuen</b> Dokument auf die Stelle, wo der Kommentar hin soll.';
  $('#cmpHint').classList.remove('hidden');
}
function cmpStopPlace() {
  if (!cmp) return;
  cmp.placing = -1;
  cmp.drag && cmp.drag.el && cmp.drag.el.remove && cmp.drag.el.remove();
  document.querySelectorAll('#cmpNew .cmptmp').forEach((x) => x.remove());
  cmp.drag = null;
  $('#cmpNew').classList.remove('placing', 'pl-text', 'pl-area', 'pl-point');
  $('#cmpHint').classList.add('hidden');
}
// Zeichenposition im Seitentext an einem Punkt (für die Textauswahl im Vergleich)
function cmpCharAt(t, x, y) {
  if (!t.items.length) return -1;
  let best = null;
  for (const i of t.items) {
    const dy = y < i.y ? i.y - y : y > i.y + i.h ? y - i.y - i.h : 0;
    const dx = x < i.x ? i.x - x : x > i.x + i.w ? x - i.x - i.w : 0;
    const d = dy * 4 + dx;
    if (!best || d < best.d) best = { i, d };
  }
  const i = best.i, len = i.s1 - i.s0;
  return i.s0 + Math.round(Math.max(0, Math.min(1, (x - i.x) / i.w)) * len);
}
function cmpTextPreview(clear) {
  document.querySelectorAll('#cmpNew .cmptmp').forEach((x) => x.remove());
  const d = cmp && cmp.drag;
  if (clear || !d || !d.t) return;
  const s = Math.min(d.k0, d.k1), e = Math.max(d.k0, d.k1);
  for (const r of cmpRects(d.t, d.p, s, Math.max(e, s + 1))) {
    const el = document.createElement('div');
    el.className = 'cmptmp text';
    Object.assign(el.style, { left: r.x * 100 + '%', top: r.y * 100 + '%', width: r.w * 100 + '%', height: r.h * 100 + '%' });
    d.div.appendChild(el);
  }
}
function cmpSetCand(c) {
  const i = cmp.placing, it = cmp.items[i];
  cmpStopPlace();
  if (!it) return;
  it.cand = c;
  it.st = 'manual'; it.take = true;
  cmpRenderList(); cmpMarks(); cmpSelect(i);
}
function cmpPlace(p, x, y) {
  const i = cmp.placing, it = cmp.items[i];
  cmpStopPlace();
  if (!it) return;
  const a = it.cand.rects && it.cand.rects.length ? it.cand.rects[0] : it.cand;
  it.cand = cmpShift(it.cand, p - (a.p || p), x - a.x, y - a.y, cmp.neu.P.numPages);
  if (!it.cand.p) it.cand.p = p;
  it.st = 'manual'; it.take = true;
  cmpRenderList(); cmpMarks(); cmpSelect(i);
}
async function cmpResetAuto(i) {
  const it = cmp.items[i];
  const r = await cmpLocate(it.n);
  it.cand = r.cand; it.st = r.st;
  cmpRenderList(); cmpMarks(); cmpSelect(i);
}
async function cmpApplyAll() {
  const take = cmp.items.filter((it) => it.take);
  if (!take.length) return;
  const del = $('#cmpDelOld').checked;
  const miss = take.filter((it) => it.st === 'miss').length;
  if (!window.confirm(`${take.length} Kommentar${take.length > 1 ? 'e' : ''} in „${cmp.neu.d.title}“ übernehmen?` +
    (miss ? `\n\n⚠ ${miss} davon wurden im neuen Text nicht gefunden und stehen an derselben Position wie im alten Dokument.` : '') +
    (del ? `\n\nDie übernommenen Kommentare werden im alten Dokument „${cmp.old.d.title}“ gelöscht.` : ''))) return;
  const now = new Date().toISOString();
  const tk = Loader.start('Kommentare werden übernommen …', { now: true });
  for (const it of take) {
    const n = it.n, c = it.cand;
    const nn = { id: 'N' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), docId: cmp.neu.d.id,
      p: c.p || 0, x: c.x || 0, y: c.y || 0, w: c.w || 0, h: c.h || 0, text: n.text,
      share: canShare() ? n.share || '' : '', created: n.created || now, updated: now };
    if (c.rects && c.rects.length) nn.rects = c.rects;
    if (c.quote || n.quote) nn.quote = c.quote || n.quote;          // neu markierter Text ersetzt das alte Zitat
    myNotes().push(nn);
    if (del) { const o = myNotes().find((x) => x.id === n.id); if (o) { o.deleted = true; o.text = ''; o.updated = now; } }
  }
  state.notesDirty = true;
  await saveState();
  afterNotesChanged();
  queueNotesSync();
  Loader.end(tk);
  const nd = cmp.neu.d;
  closeCompare();
  favToast(`💬 ${take.length} Kommentar${take.length > 1 ? 'e' : ''} übernommen`);
  renderListKeepScroll();
  openDoc(nd);
}
function setupCompare() {
  $('#cmpBtn').onclick = openCmpPicker;
  $('#cmpClose').onclick = closeCompare;
  $('#cmpApply').onclick = cmpApplyAll;
  $('#cmpHintCancel').onclick = cmpStopPlace;
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (cmp && cmp.placing >= 0) return cmpStopPlace();
    if (!$('#cmpDlg').classList.contains('hidden')) return $('#cmpDlg').classList.add('hidden');
  });
}

/* ============================================================ Kommentare (pro Benutzer) */
const noteKey = () => (state.settings.user || state.settings.key || '-').toLowerCase();
function myNotes() {
  if (!state.notes || typeof state.notes !== 'object') state.notes = {};
  return (state.notes[noteKey()] = state.notes[noteKey()] || []);
}
const noteSort = (a, b) => (a.p || 0) - (b.p || 0) || (a.y || 0) - (b.y || 0) || String(a.created).localeCompare(String(b.created));
const notesOf = (docId) => myNotes().filter((n) => n.docId === docId && !n.deleted).sort(noteSort);
// Freigegebene Kommentare anderer Benutzer (nur lesen)
function sharedNotes() {
  if (!state.shared || typeof state.shared !== 'object') state.shared = {};
  return (state.shared[noteKey()] = state.shared[noteKey()] || []);
}
const sharedOf = (docId) => sharedNotes().filter((n) => n.docId === docId && !n.deleted).map((n) => ({ ...n, foreign: true })).sort(noteSort);
const allNotesOf = (docId) => notesOf(docId).concat(sharedOf(docId)).sort(noteSort);
const findNote = (id) => myNotes().find((x) => x.id === id) || sharedOf(currentDoc ? currentDoc.id : '').find((x) => x.id === id);
const myPrefix = () => String(state.settings.prefix || '').trim();
const canShare = () => state.settings.canShare === true && !!myPrefix();
const shareLabel = (n) => n.share === 'all' ? 'für alle mit diesem Dokument' : n.share === 'prefix' ? 'nur für ' + (n.prefix || myPrefix() || 'Präfix') : '';
const authorLabel = (n) => [n.prefix, n.authorName || n.author].filter(Boolean).join(' · ');
const fmtDate = (iso) => { try { return new Date(iso).toLocaleString('de-CH', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' }); } catch (e) { return ''; } };

// ---- Abgleich mit dem Server: Kommentare folgen dem Benutzer auf alle Geräte (Tablet + Browser)
let notesSyncing = false, notesTimer = 0;
async function syncNotes() {
  if (notesSyncing || !state.settings.user || navigator.onLine === false) return;
  notesSyncing = true;
  const key = noteKey();
  const sent = JSON.stringify(myNotes()) + JSON.stringify(myBmsAll());
  try {
    const r = await apiPost({ action: 'notes', notes: myNotes(), bms: myBmsAll() });
    if (noteKey() !== key) return;                     // inzwischen anderer Benutzer
    const local = myNotes();
    const nowState = JSON.stringify(local) + JSON.stringify(myBmsAll());   // Stand jetzt (evtl. während des Abgleichs geändert)
    const map = {};
    (r.notes || []).forEach((n) => { map[n.id] = n; });
    local.forEach((n) => {
      const o = map[n.id];
      if (!o || String(n.updated) > String(o.updated)) map[n.id] = n;
      else if (String(n.updated) === String(o.updated)) map[n.id] = { ...n, ...o, w: o.w || n.w || 0, h: o.h || n.h || 0, rects: o.rects || n.rects, quote: o.quote || n.quote, share: o.share || '' };
    });
    const merged = Object.values(map);
    // eigene Abschnitte: gleiche Regel – pro Abschnitt gewinnt der neuere Stand
    let bmChanged = false;
    if (Array.isArray(r.bms)) {
      const lb = myBmsAll(), bm = {};
      r.bms.forEach((b) => { bm[b.id] = b; });
      lb.forEach((b) => { const o = bm[b.id]; if (!o || String(b.updated) > String(o.updated)) bm[b.id] = b; else if (String(b.updated) === String(o.updated)) bm[b.id] = { ...b, ...o, share: o.share || '' }; });
      const mergedB = Object.values(bm);
      const sb = Array.isArray(r.sharedBms) ? r.sharedBms : sharedBms();
      bmChanged = JSON.stringify(mergedB) !== JSON.stringify(lb) || JSON.stringify(sb) !== JSON.stringify(sharedBms());
      state.ubm[key] = mergedB;
      state.sbm[key] = sb;
    }
    const shared = Array.isArray(r.shared) ? r.shared : sharedNotes();
    const changed = JSON.stringify(merged) !== JSON.stringify(local) || JSON.stringify(shared) !== JSON.stringify(sharedNotes());
    state.notes[key] = merged;
    state.shared[key] = shared;
    if (typeof r.prefix === 'string') state.settings.prefix = r.prefix;
    if (typeof r.canShare === 'boolean') state.settings.canShare = r.canShare;
    state.notesDirty = nowState !== sent;               // während des Abgleichs Neues geschrieben → nochmals
    state.notesSyncedAt = Date.now();
    await saveState();
    if (changed) afterNotesChanged(true);
    else renderNotePanel();
    if (bmChanged) refreshAfterBm();
    if (state.notesDirty) queueNotesSync();
  } catch (e) {
    /* offline oder Server alt: später nochmals */
  } finally { notesSyncing = false; }
}
function queueNotesSync() {
  state.notesDirty = true;
  clearTimeout(notesTimer);
  notesTimer = setTimeout(syncNotes, 1500);
}

let notePlacing = false;
function toggleNotes(open) {
  const pn = $('#notePanel');
  const show_ = open === undefined ? pn.classList.contains('hidden') : open;
  pn.classList.toggle('hidden', !show_);
  pn.style.top = $('#viewer header').offsetHeight + 'px';
  $('#noteBtn').classList.toggle('on', show_);
  if (!show_) stopPlacing();
  renderNotePanel();
  if (show_ && Date.now() - (state.notesSyncedAt || 0) > 30e3) syncNotes();   // freigegebene Kommentare holen
}
function noteItem(n) {
  const pub = n.foreign || n.share;
  return `<div class="npitem${pub ? ' pub' : ''}" data-id="${esc(n.id)}">
      <div class="npmeta">${n.p ? `<span class="nppg">S. ${n.p}${n.rects ? ' · Text' : n.w ? ' · Bereich' : ''}</span>` : '<span class="nppg npdoc">Dokument</span>'}<span>${esc(fmtDate(n.updated || n.created))}</span></div>
      ${n.foreign ? `<div class="npauthor">${shareIco(n)} ${esc(authorLabel(n))}${n.share === 'prefix' ? ` <span class="npvis">nur ${esc(n.prefix || '')}</span>` : ''}</div>`
        : n.share ? `<div class="npauthor">${shareIco(n)} freigegeben ${esc(shareLabel(n))}</div>` : ''}
      ${n.quote ? `<div class="npquote">„${esc(n.quote.length > 120 ? n.quote.slice(0, 120) + ' …' : n.quote)}“</div>` : ''}
      <div class="nptext">${esc(n.text).replace(/\n/g, '<br>')}</div></div>`;
}
function renderNotePanel() {
  const pn = $('#notePanel');
  if (pn.classList.contains('hidden') || !currentDoc) return;
  const list = notesOf(currentDoc.id);
  const others = sharedOf(currentDoc.id);
  const px = canShare() ? myPrefix() : '';
  pn.innerHTML = `<div class="nphead"><b>💬 Kommentare</b><button class="secondary npclose" title="Schliessen">✕</button></div>
    <p class="nphint">${px ? `Deine Kommentare sind nur für dich sichtbar, ausser du gibst sie frei (🌐 für alle mit dem Dokument oder 📢 nur für <b>${esc(px)}</b>).` : 'Deine Kommentare sind nur für dich sichtbar'} – auf all deinen Geräten.<br>${state.notesDirty ? '⏳ Wird gesichert, sobald Internet da ist.' : state.notesSyncedAt ? '☁ Gesichert ' + esc(fmtDate(new Date(state.notesSyncedAt).toISOString())) : ''}</p>
    <p class="nphint">💡 Text kommentieren: Text im Dokument markieren (lange drücken bzw. mit der Maus ziehen) → <b>💬 Kommentieren</b>.</p>
    <div class="npadd"><button id="npAddText">＋ Text</button><button id="npAddArea">＋ Bereich</button><button id="npAddHere">＋ Stelle</button><button id="npAddDoc" class="secondary">＋ Dokument</button></div>
    ${list.length ? '<button id="npCmp" class="secondary npcmp">⇄ In neue Fassung übernehmen …</button>' : ''}
    <h4 class="npsec">Meine Kommentare</h4>
    ${list.length ? '' : '<p class="empty small">Noch keine eigenen Kommentare zu diesem Dokument.</p>'}
    <div class="nplist">${list.map(noteItem).join('')}</div>
    ${others.length ? `<h4 class="npsec pub">📢 Freigegebene Kommentare (${others.length})</h4><div class="nplist">${others.map(noteItem).join('')}</div>` : ''}`;
  pn.querySelector('.npclose').onclick = () => toggleNotes(false);
  $('#npAddHere').onclick = () => startPlacing('point');
  $('#npAddArea').onclick = () => startPlacing('area');
  $('#npAddText').onclick = () => startPlacing('text');
  $('#npAddDoc').onclick = () => editNote({ docId: currentDoc.id, p: 0, x: 0, y: 0 });
  if ($('#npCmp')) $('#npCmp').onclick = openCmpPicker;
  pn.querySelectorAll('.npitem').forEach((el) => el.onclick = () => {
    const n = findNote(el.dataset.id);
    if (!n) return;
    if (n.p && $(`#pages .page[data-n="${n.p}"]`)) { scrollToPos(n.p, Math.max(0, n.y - 0.08)); flashPin(n.id); }
    else if (n.p && range) { toggleWhole().then(() => { scrollToPos(n.p, Math.max(0, n.y - 0.08)); flashPin(n.id); }); }
    if (!isWide()) toggleNotes(false);
    setTimeout(() => editNote(n), n.p ? 350 : 0);
  });
}
let panelWasOpen = false;                             // Kommentar-Leiste nach dem Setzen wieder zeigen
function startPlacing(mode) {
  notePlacing = mode || 'point';
  const pn = $('#notePanel');
  if (!pn.classList.contains('hidden')) { panelWasOpen = true; pn.classList.add('hidden'); }   // Leiste weg, damit sie nichts verdeckt
  $('#pages').classList.toggle('placing', notePlacing !== 'text');
  $('#pages').classList.toggle('placing-area', notePlacing === 'area');
  $('#pages').classList.toggle('placing-text', notePlacing === 'text');
  window.getSelection().removeAllRanges();
  $('#placeHint span').textContent = notePlacing === 'area'
    ? '🖍 Mit dem Finger (oder der Maus) ein Rechteck über den Bereich ziehen, den du kommentieren willst.'
    : notePlacing === 'text'
      ? '🔤 Text markieren: mit der Maus über den Text ziehen – auf dem Tablet lange drücken und die Anfasser ziehen. Dann „💬 Kommentieren“.'
      : '💬 Tippe auf die Stelle im Dokument, wo der Kommentar hin soll.';
  $('#placeHint').classList.remove('hidden');
  $('#placeHint').style.top = ($('#viewer header').offsetHeight + 10) + 'px';
}
function stopPlacing(cancel) {
  notePlacing = false;
  $('#pages').classList.remove('placing', 'placing-area', 'placing-text');
  $('#placeHint').classList.add('hidden');
  if (cancel === true) reopenPanel();
}
function reopenPanel() {
  if (!panelWasOpen) return;
  panelWasOpen = false;
  if (viewerOpen() && currentDoc) toggleNotes(true);
}
function pagesClick(e) {
  if (notePlacing !== 'point') return;
  const pg = e.target.closest('.page:not(.foreign)');
  if (!pg) return;
  const r = pg.getBoundingClientRect();
  const fx = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
  const fy = Math.max(0, Math.min(1, (e.clientY - r.top) / r.height));
  const y0 = Number(pg.dataset.y0 || 0), y1 = Number(pg.dataset.y1 || 1);
  stopPlacing();
  if (currentDoc) editNote({ docId: currentDoc.id, p: Number(pg.dataset.n), x: Math.round(fx * 1000) / 1000, y: Math.round((y0 + fy * (y1 - y0)) * 1000) / 1000 });
}
// ---- Text selbst markieren: unsichtbare Textebene von pdf.js über der Seite
async function addTextLayer(div, page, w, fullH, y0) {
  if (!pdfjs || !pdfjs.TextLayer || div.querySelector('.textLayer')) return;
  const v1 = page.getViewport({ scale: 1 });
  const vp = page.getViewport({ scale: w / v1.width });
  const tl = document.createElement('div');
  tl.className = 'textLayer';
  tl.style.setProperty('--scale-factor', vp.scale);
  tl.style.setProperty('--total-scale-factor', vp.scale);
  tl.style.top = -Math.round(y0 * fullH) + 'px';
  div.appendChild(tl);
  const layer = new pdfjs.TextLayer({ textContentSource: page.streamTextContent ? page.streamTextContent() : await page.getTextContent(), container: tl, viewport: vp });
  await layer.render();
  tl.style.width = w + 'px';
  tl.style.height = fullH + 'px';
}

/** Markierte Textstelle → Rechtecke pro Seite (Anteile der ganzen Seite) */
function selectionToRects() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  const host = range.commonAncestorContainer.nodeType === 1 ? range.commonAncestorContainer : range.commonAncestorContainer.parentElement;
  if (!host || !host.closest('#pages')) return null;
  const pages = [...$('#pages').querySelectorAll('.page:not(.foreign)')];
  const out = [];
  for (const r of range.getClientRects()) {
    if (r.width < 2 || r.height < 2) continue;
    const pg = pages.find((el) => { const b = el.getBoundingClientRect(); return r.top + r.height / 2 >= b.top && r.top + r.height / 2 <= b.bottom; });
    if (!pg) continue;
    const b = pg.getBoundingClientRect();
    const y0 = Number(pg.dataset.y0 || 0), k = Number(pg.dataset.y1 || 1) - y0;
    out.push({ p: Number(pg.dataset.n), x: (r.left - b.left) / b.width, y: y0 + ((r.top - b.top) / b.height) * k, w: r.width / b.width, h: (r.height / b.height) * k });
  }
  if (!out.length) return null;
  // Rechtecke derselben Zeile zusammenfassen
  out.sort((a, b) => a.p - b.p || a.y - b.y || a.x - b.x);
  const lines = [];
  for (const r of out) {
    const l = lines[lines.length - 1];
    if (l && l.p === r.p && Math.abs((l.y + l.h / 2) - (r.y + r.h / 2)) < Math.max(l.h, r.h) * 0.5) {
      const x1 = Math.max(l.x + l.w, r.x + r.w), y1 = Math.max(l.y + l.h, r.y + r.h);
      l.x = Math.min(l.x, r.x); l.y = Math.min(l.y, r.y); l.w = x1 - l.x; l.h = y1 - l.y;
    } else lines.push({ ...r });
  }
  const r3 = (v) => Math.round(Math.max(0, v) * 10000) / 10000;
  return { rects: lines.slice(0, 60).map((l) => ({ p: l.p, x: r3(l.x), y: r3(l.y), w: r3(l.w), h: r3(l.h) })), quote: sel.toString().replace(/\s+/g, ' ').trim().slice(0, 300) };
}
let selTimer = 0;
function onSelectionChange() {
  clearTimeout(selTimer);
  selTimer = setTimeout(() => {
    const btn = $('#selBtn');
    const info = viewerOpen() && currentDoc && (!notePlacing || notePlacing === 'text') ? selectionToRects() : null;
    if (!info) { btn.classList.add('hidden'); return; }
    const rs = window.getSelection().getRangeAt(0).getClientRects();
    const last = rs[rs.length - 1];
    const vb = $('#viewer').getBoundingClientRect();
    btn.classList.remove('hidden');
    const top = Math.min(vb.bottom - 60, last.bottom + 12);
    btn.style.top = top + 'px';
    btn.style.left = Math.max(8, Math.min(vb.right - btn.offsetWidth - 8, last.right - btn.offsetWidth / 2)) + 'px';
  }, 250);
}
function commentSelection() {
  const info = selectionToRects();
  $('#selBtn').classList.add('hidden');
  if (!info || !currentDoc) return;
  if (notePlacing === 'text') stopPlacing();
  window.getSelection().removeAllRanges();
  const f = info.rects[0];
  editNote({ docId: currentDoc.id, p: f.p, x: f.x, y: f.y, rects: info.rects, quote: info.quote });
}

// ---- Textbereich aufziehen
let areaDrag = null;
function areaDown(e) {
  if (notePlacing !== 'area') return;
  const pg = e.target.closest('.page:not(.foreign)');
  if (!pg) return;
  e.preventDefault();
  const r = pg.getBoundingClientRect();
  const el = document.createElement('div');
  el.className = 'notearea temp';
  pg.appendChild(el);
  areaDrag = { pg, r, el, x0: (e.clientX - r.left) / r.width, y0: (e.clientY - r.top) / r.height, x1: 0, y1: 0 };
  areaDrag.x1 = areaDrag.x0; areaDrag.y1 = areaDrag.y0;
  Object.assign(el.style, { left: areaDrag.x0 * 100 + '%', top: areaDrag.y0 * 100 + '%', width: '0', height: '0' });   // sofort sichtbar
  try { $('#pages').setPointerCapture(e.pointerId); } catch (err) { /* egal */ }
}
function areaMove(e) {
  if (!areaDrag) return;
  e.preventDefault();
  const a = areaDrag;
  a.x1 = Math.max(0, Math.min(1, (e.clientX - a.r.left) / a.r.width));
  a.y1 = Math.max(0, Math.min(1, (e.clientY - a.r.top) / a.r.height));
  Object.assign(a.el.style, { left: Math.min(a.x0, a.x1) * 100 + '%', top: Math.min(a.y0, a.y1) * 100 + '%',
    width: Math.abs(a.x1 - a.x0) * 100 + '%', height: Math.abs(a.y1 - a.y0) * 100 + '%' });
}
function areaUp() {
  if (!areaDrag) return;
  const a = areaDrag; areaDrag = null;
  a.el.remove();
  const fx = Math.min(a.x0, a.x1), fw = Math.abs(a.x1 - a.x0);
  const fy = Math.min(a.y0, a.y1), fh = Math.abs(a.y1 - a.y0);
  if (fw < 0.03 || fh < 0.008) { favToast('Zum Markieren über den Text ziehen'); return; }
  const y0 = Number(a.pg.dataset.y0 || 0), y1 = Number(a.pg.dataset.y1 || 1), k = y1 - y0;
  const r3 = (v) => Math.round(v * 1000) / 1000;
  stopPlacing();
  if (currentDoc) editNote({ docId: currentDoc.id, p: Number(a.pg.dataset.n), x: r3(fx), y: r3(y0 + fy * k), w: r3(fw), h: r3(fh * k) });
}

function addNotePins(div, p) {
  if (!currentDoc) return;
  const y0 = Number(div.dataset.y0 || 0), y1 = Number(div.dataset.y1 || 1);
  const k = Math.max(0.001, y1 - y0);
  // Multiabschnitt: Seiten aus einem anderen Dokument zeigen dessen Kommentare
  for (const n of allNotesOf(div.dataset.doc || currentDoc.id)) {
    const pub = n.foreign || n.share ? ' pub' : '';
    const icon = n.foreign || n.share ? shareIco(n) : '💬';
    if (n.rects && n.rects.length) {                   // selbst markierter Text
      const mine = n.rects.filter((r) => r.p === p && r.y + r.h >= y0 && r.y <= y1);
      mine.forEach((r, i) => {
        const hlx = document.createElement('div');
        hlx.className = 'notehl' + pub;
        hlx.dataset.id = n.id;
        hlx.title = (n.foreign ? authorLabel(n) + ': ' : '') + n.text;
        Object.assign(hlx.style, { left: r.x * 100 + '%', width: r.w * 100 + '%', top: ((r.y - y0) / k) * 100 + '%', height: (r.h / k) * 100 + '%' });
        hlx.onclick = (ev) => { if (notePlacing) return; ev.stopPropagation(); editNote(n); };
        div.appendChild(hlx);
      });
      const firstR = n.rects[0];
      if (firstR.p === p && mine.length) {
        const pin = document.createElement('button');
        pin.className = 'notepin' + pub;
        pin.dataset.id = n.id;
        pin.title = (n.foreign ? authorLabel(n) + ': ' : '') + n.text;
        pin.textContent = icon;
        pin.style.left = `calc(${Math.min(1, Math.max(...mine.filter((r) => Math.abs(r.y - firstR.y) < 0.002).map((r) => r.x + r.w))) * 100}% - 4px)`;
        pin.style.top = `calc(${((Math.max(y0, firstR.y) - y0) / k) * 100}% - 22px)`;
        pin.onclick = (ev) => { ev.stopPropagation(); editNote(n); };
        div.appendChild(pin);
      }
      continue;
    }
    if (n.p !== p) continue;
    if (n.w && n.h) {                                  // markierter Textbereich
      if (n.y + n.h < y0 || n.y > y1) continue;
      const ar = document.createElement('div');
      ar.className = 'notearea' + pub;
      ar.dataset.id = n.id;
      ar.title = (n.foreign ? authorLabel(n) + ': ' : '') + n.text;
      Object.assign(ar.style, { left: n.x * 100 + '%', width: n.w * 100 + '%', top: ((n.y - y0) / k) * 100 + '%', height: (n.h / k) * 100 + '%' });
      ar.onclick = (ev) => { if (notePlacing) return; ev.stopPropagation(); editNote(n); };
      div.appendChild(ar);
      const pin = document.createElement('button');
      pin.className = 'notepin' + pub;
      pin.dataset.id = n.id;
      pin.title = (n.foreign ? authorLabel(n) + ': ' : '') + n.text;
      pin.textContent = icon;
      pin.style.left = `calc(${Math.min(1, n.x + n.w) * 100}% - 14px)`;
      pin.style.top = `calc(${((Math.max(y0, n.y) - y0) / k) * 100}% - 18px)`;
      pin.onclick = (ev) => { ev.stopPropagation(); editNote(n); };
      div.appendChild(pin);
      continue;
    }
    if (n.y < y0 - 0.001 || n.y > y1 + 0.001) continue;
    const pin = document.createElement('button');
    pin.className = 'notepin' + pub;
    pin.dataset.id = n.id;
    pin.title = (n.foreign ? authorLabel(n) + ': ' : '') + n.text;
    pin.textContent = icon;
    pin.style.left = `calc(${(n.x || 0.92) * 100}% - 16px)`;
    pin.style.top = `calc(${((n.y - y0) / Math.max(0.001, y1 - y0)) * 100}% - 16px)`;
    pin.onclick = (ev) => { ev.stopPropagation(); editNote(n); };
    div.appendChild(pin);
  }
}
function refreshPins() {
  $('#pages').querySelectorAll('.page').forEach((div) => { div.querySelectorAll('.notepin, .notearea, .notehl').forEach((x) => x.remove()); addNotePins(div, Number(div.dataset.n)); });
}
function flashPin(id) {
  const pin = $(`#pages .notepin[data-id="${CSS.escape(id)}"]`);
  if (pin) { pin.classList.remove('flash'); void pin.offsetWidth; pin.classList.add('flash'); }
  document.querySelectorAll(`#pages .notearea[data-id="${CSS.escape(id)}"], #pages .notehl[data-id="${CSS.escape(id)}"]`)
    .forEach((ar) => { ar.classList.remove('flash'); void ar.offsetWidth; ar.classList.add('flash'); });
}
let noteEditing = null;
function editNote(n) {
  noteEditing = n;
  const ro = !!n.foreign;
  const px = canShare() ? myPrefix() : '';
  $('#noteQuote').textContent = n.quote ? '„' + n.quote + '“' : '';
  $('#noteQuote').classList.toggle('hidden', !n.quote);
  $('#noteWhere').textContent = n.p ? `${n.docId && currentDoc && n.docId !== currentDoc.id ? docTitle(n.docId) + ' · ' : currentDoc ? currentDoc.title + ' · ' : ''}Seite ${n.p}${n.rects && n.rects.length && n.rects[n.rects.length - 1].p !== n.p ? '–' + n.rects[n.rects.length - 1].p : ''}${n.rects ? ' · markierter Text' : n.w ? ' · markierter Textbereich' : ''}` : `${n.docId && currentDoc && n.docId !== currentDoc.id ? docTitle(n.docId) + ' · ' : currentDoc ? currentDoc.title + ' · ' : ''}ganzes Dokument`;
  $('#noteAuthor').textContent = ro ? `${shareIco(n)} ${authorLabel(n)} · ${shareLabel(n)}` : '';
  $('#noteAuthor').classList.toggle('hidden', !ro);
  $('#noteText').value = n.text || '';
  $('#noteText').readOnly = ro;
  $('#noteText').placeholder = px ? 'Dein Kommentar …' : 'Dein Kommentar … (nur für dich sichtbar)';
  // Freigabe nur für Benutzer mit Präfix
  const share_ = !ro && !!px;
  $('#noteShareRow').classList.toggle('hidden', !share_);
  if (share_) {
    $('#noteShare').innerHTML = `<option value="">🔒 Nur für mich</option><option value="all">🌐 Für alle mit diesem Dokument</option><option value="prefix">📢 Nur für ${esc(px)}</option>`;
    $('#noteShare').value = n.share || '';
  }
  $('#noteDel').classList.toggle('hidden', !n.id || ro);
  $('#noteSave').classList.toggle('hidden', ro);
  $('#noteCancel').textContent = ro ? 'Schliessen' : 'Abbrechen';
  $('#noteDate').textContent = n.id ? 'Erstellt ' + fmtDate(n.created) + (n.updated && n.updated !== n.created ? ' · geändert ' + fmtDate(n.updated) : '') : '';
  $('#noteDlg').classList.toggle('ro', ro);
  $('#noteDlg').classList.remove('hidden');
  if (!ro) setTimeout(() => $('#noteText').focus(), 50);
}
function closeNoteDlg() { $('#noteDlg').classList.add('hidden'); noteEditing = null; reopenPanel(); }
async function saveNote() {
  const n = noteEditing;
  const text = $('#noteText').value.trim();
  if (!n || n.foreign) return closeNoteDlg();
  const share = canShare() && !$('#noteShareRow').classList.contains('hidden') ? $('#noteShare').value : (n.share || '');
  if (!text) { if (n.id) return deleteNote(); return closeNoteDlg(); }
  const now = new Date().toISOString();
  if (n.id) { const o = myNotes().find((x) => x.id === n.id); if (o) { o.text = text; o.updated = now; o.share = share; } }
  else myNotes().push({ ...n, id: 'N' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), text, share, created: now, updated: now });
  closeNoteDlg();
  state.notesDirty = true;
  await saveState();
  afterNotesChanged();
  queueNotesSync();
  favToast(share ? `${shareIco({ share })} Kommentar gespeichert und freigegeben` : '💬 Kommentar gespeichert');
}
async function deleteNote() {
  const n = noteEditing;
  if (!n || !n.id || n.foreign || !window.confirm(n.share ? 'Diesen freigegebenen Kommentar löschen? Er verschwindet auch bei allen anderen.' : 'Diesen Kommentar löschen?')) return;
  const o = myNotes().find((x) => x.id === n.id);
  if (o) { o.deleted = true; o.text = ''; o.updated = new Date().toISOString(); }   // als gelöscht markieren → auch auf anderen Geräten weg
  closeNoteDlg();
  state.notesDirty = true;
  await saveState();
  afterNotesChanged();
  queueNotesSync();
  favToast('Kommentar gelöscht');
}
function afterNotesChanged() {
  if (pdf) refreshPins();
  renderNotePanel();
  updateNoteBtn();
  renderListKeepScroll();
}
function updateNoteBtn() {
  const n = currentDoc ? allNotesOf(currentDoc.id).length : 0;
  $('#noteBtn').textContent = n ? `💬 ${n}` : '💬';
}

/* ============================================================ Seiten-Schieber */
let sliding = false;
function setupSlider() {
  const pages = [...$('#pages').querySelectorAll('.page')].map((el) => Number(el.dataset.n));
  const bar = $('#pgBar'), sl = $('#pgSlider');
  if (pages.length < 2) { bar.classList.add('hidden'); return; }
  bar.classList.remove('hidden');
  sl.min = Math.min(...pages); sl.max = Math.max(...pages); sl.step = 1;   // Multiabschnitt: Stellen evtl. nicht in Seitenreihenfolge
  updateSlider(true);
}
function updateSlider(force) {
  if (sliding && !force) return;
  const pos = currentPos();
  if (!pos) return;
  const sl = $('#pgSlider');
  sl.value = pos.p;
  $('#pgLabel').textContent = `Seite ${pos.p} / ${pdf ? pdf.numPages : sl.max}`;
}
function slideTo() {
  const v = Number($('#pgSlider').value);
  $('#pgLabel').textContent = `Seite ${v} / ${pdf ? pdf.numPages : v}`;
  const el = $(`#pages .page[data-n="${v}"]`);
  if (el) { const box = $('#pages'); box.scrollTop = el.offsetTop - box.offsetTop - 12; }
}

/* ============================================================ Favoriten */
const favList = (t) => { state.fav = state.fav || { d: [], b: [] }; return state.fav[t] || (state.fav[t] = []); };
const isFav = (t, id) => favList(t).includes(id);
const favName = (t, id) => (state.favNames || {})[t + ':' + id] || '';
async function renameFav(t, id, current) {
  const n = window.prompt('Eigener Name für diesen Favoriten (leer = Originalname):', favName(t, id) || current);
  if (n === null) return;
  state.favNames = state.favNames || {};
  const v = n.trim();
  if (!v || v === current) delete state.favNames[t + ':' + id]; else state.favNames[t + ':' + id] = v;
  await saveState();
  renderList();
  favToast('Name gespeichert');
}
async function toggleFav(t, id) {
  const l = favList(t);
  const i = l.indexOf(id);
  if (i >= 0) l.splice(i, 1); else l.push(id);
  await saveState();
  renderList();
  updateFavBtn();
  favToast(i >= 0 ? 'Aus Favoriten entfernt' : '⭐ Zu Favoriten hinzugefügt');
}
function favToast(text) {
  const t = $('#syncToast');
  t.textContent = text;
  t.classList.remove('on'); void t.offsetWidth; t.classList.add('on');
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('on'), 1600);
}
const starHtml = (t, id) => `<button class="star${isFav(t, id) ? ' on' : ''}" data-fav="${t}" title="${isFav(t, id) ? 'Aus Favoriten entfernen' : 'Zu Favoriten'}">${isFav(t, id) ? '★' : '☆'}</button>`;
/** Klick auf einen Stern abfangen; true = erledigt */
function starClick(e, t, id) {
  if (!e.target.closest('.star')) return false;
  e.stopPropagation();
  toggleFav(t, id);
  return true;
}
// Stern oben in der Dokumentansicht
function updateFavBtn() {
  const b = $('#favBtn');
  if (!b || !currentDoc) return;
  const t = range && range.id ? 'b' : 'd', id = range && range.id ? range.id : currentDoc.id;
  b.textContent = isFav(t, id) ? '★' : '☆';
  b.classList.toggle('on', isFav(t, id));
  b.title = isFav(t, id) ? 'Aus Favoriten entfernen' : 'Zu Favoriten';
}

function renderFavorites() {
  const q = $('#search').value.trim().toLowerCase();
  const byDoc = Object.fromEntries(visibleDocs().concat(udocList()).map((d) => [d.id, d]));
  const byBm = Object.fromEntries(allBms().map((b) => [b.id, b]));
  const docs = favList('d').map((id) => byDoc[id]).filter(Boolean)
    .filter((d) => !q || (d.title + ' ' + d.category + ' ' + favName('d', d.id)).toLowerCase().includes(q));
  const bms = favList('b').map((id) => byBm[id]).filter((b) => b && byDoc[b.docId])
    .filter((b) => !q || (b.title + ' ' + byDoc[b.docId].title + ' ' + favName('b', b.id)).toLowerCase().includes(q));
  const list = $('#list');
  list.innerHTML = '';
  if (!docs.length && !bms.length) {
    list.innerHTML = `<p class="empty">${favList('d').length + favList('b').length && q ? 'Keine Treffer.'
      : 'Noch keine Favoriten.<br>Tippe bei einem Dokument oder Abschnitt auf ☆, um es hier zu sammeln.<br><small>Die Favoriten gelten nur für dieses Tablet.</small>'}</p>`;
    return;
  }
  const block = (title, items, make) => {
    if (!items.length) return;
    const det = document.createElement('details');
    det.className = 'cat lvl1'; det.open = true;
    det.innerHTML = `<summary><span class="cname">${title}</span><span class="count">${items.length}</span></summary>`;
    const body = document.createElement('div');
    if (tilesMode()) body.className = 'tiles intree';
    items.forEach((x) => body.appendChild(make(x)));
    det.appendChild(body);
    list.appendChild(det);
  };
  if (tilesMode()) {
    block('📄 Dokumente', docs, (d) => docTile(d, { ren: true, name: favName('d', d.id) }));
    block('🔖 Abschnitte', bms, (b) => secTile(b, byDoc[b.docId], { ren: true, name: favName('b', b.id) }));
    observeThumbs(list);
    markSelected();
    return;
  }
  block('📄 Dokumente', docs, (d) => {
    const have = !!state.files[d.id];
    const row = document.createElement('div');
    row.className = 'doc' + missCls(d);
    row.dataset.doc = d.id;
    const nm = favName('d', d.id);
    const inf = docInfo(d);
    row.innerHTML = `<span class="ico">${docIco(d)}</span><div class="t">${esc(nm || d.title)}<div class="p">${nm ? esc(d.title) + ' · ' : ''}${esc(d.category || '')}${inf ? ' · ' + inf : ''}</div></div>` +
      `<button class="ren" title="Eigenen Namen geben">✏️</button>` + starHtml('d', d.id);
    row.onclick = (e) => {
      if (e.target.closest('.ren')) { e.stopPropagation(); return renameFav('d', d.id, d.title); }
      if (starClick(e, 'd', d.id)) return; canOpen(d) ? openDoc(d) : alert('Dieses Dokument ist noch nicht auf dem Gerät. Bitte synchronisieren.'); };
    return row;
  });
  block('🔖 Abschnitte', bms, (b) => {
    const d = byDoc[b.docId], have = !!state.files[d.id];
    const row = document.createElement('div');
    row.className = 'doc' + missCls(d);
    row.dataset.bm = b.id;
    const nm = favName('b', b.id);
    row.innerHTML = `<span class="ico">${bmIco(b)}</span><div class="t">${esc(nm || b.title)}<div class="p">${nm ? esc(b.title) + ' · ' : ''}${esc(d.title)}${b.local ? ' · ' + bmTag(b) : ''}</div></div>` +
      `<span class="pg">S. ${b.from}${b.to > b.from ? '–' + b.to : ''}</span><button class="ren" title="Eigenen Namen geben">✏️</button>` + starHtml('b', b.id);
    row.onclick = (e) => {
      if (e.target.closest('.ren')) { e.stopPropagation(); return renameFav('b', b.id, b.title); }
      if (starClick(e, 'b', b.id)) return; canOpen(d) ? openDoc(d, b) : alert('Das Dokument ist noch nicht auf dem Gerät. Bitte synchronisieren.'); };
    return row;
  });
  markSelected();
}

/* ============================================================ Liste */
function renderList() {
  updateViewBtn();
  $('#tabDocs').classList.toggle('on', tab === 'docs');
  $('#tabBms').classList.toggle('on', tab === 'bms');
  $('#tabFav').classList.toggle('on', tab === 'fav');
  if (tab === 'bms') return renderBookmarks();
  if (tab === 'fav') return renderFavorites();
  if (ftQuery) return renderFulltext();
  if (!tilesMode()) closeTileDocs();
  const q = $('#search').value.trim().toLowerCase();
  // Abschnitte (Lesezeichen) pro Dokument, in Reihenfolge der Seiten
  const secs = {};
  for (const b of allBms()) for (const id of bmDocIds(b)) (secs[id] = secs[id] || []).push(b);   // Multiabschnitt bei jedem Quelldokument
  Object.values(secs).forEach((a) => a.sort(secOrder));
  const secHit = (d) => q && (secs[d.id] || []).some((b) => b.title.toLowerCase().includes(q));
  const docs = visibleDocs().filter((d) =>
    !q || d.title.toLowerCase().includes(q) || d.path.toLowerCase().includes(q) || d.category.toLowerCase().includes(q) || secHit(d));

  const addDocRow = (parent, d) => {
    const have = !!state.files[d.id];
    const row = document.createElement('div');
    row.className = 'doc' + missCls(d) + (d.udoc ? ' udoc' : '');
    row.dataset.doc = d.id;
    const s = secs[d.id] || [];
    const open = s.length && (expanded.has(d.id) || secHit(d));
    const info = [docInfo(d), udocExtra(d)].filter(Boolean).join(' ');
    row.innerHTML = `<span class="ico">${docIco(d)}</span><div class="t">${esc(d.title)}${info ? `<div class="p">${info}</div>` : ''}</div>` +
      (s.length ? `<button class="exp${open ? ' open' : ''}" title="Abschnitte anzeigen">${s.length} Abschnitt${s.length > 1 ? 'e' : ''} <span class="arr">▸</span></button>` : '') +
      udocBtns(d) + starHtml('d', d.id);
    udocDrag(row, d);
    row.onclick = (e) => {
      if (udocClick(e, d)) return;
      if (starClick(e, 'd', d.id)) return;
      if (e.target.closest('.exp')) {                 // auf-/zuklappen
        if (expanded.has(d.id)) expanded.delete(d.id); else expanded.add(d.id);
        return renderList();
      }
      canOpen(d) ? openDoc(d) : alert('Dieses Dokument ist noch nicht auf dem Gerät. Bitte synchronisieren.');
    };
    parent.appendChild(row);
    if (open) {
      const fm = s.findIndex(isMulti);
      for (const [i, b] of s.entries()) {
        if (i === fm) {
          const h = document.createElement('div');
          h.className = 'doc secrow multihead';
          h.innerHTML = '<span class="ico"></span><div class="t">⧉ Multiabschnitte</div>';
          parent.appendChild(h);
        }
        const r = document.createElement('div');
        const hit = q && b.title.toLowerCase().includes(q);
        r.className = 'doc secrow' + missCls(d) + (hit ? ' hit' : '') + (b.local ? ' local' : '') + (isMulti(b) ? ' multi' : '');
        r.dataset.doc = d.id; r.dataset.bm = b.id;
        r.innerHTML = `<span class="ico">${bmIcoRow(b)}</span><div class="t">${esc(b.title)} ${bmTag(b)}</div><span class="pg">${pgText(b)}</span>` + starHtml('b', b.id);
        r.onclick = (e) => { if (starClick(e, 'b', b.id)) return; canOpen(d) ? openDoc(d, b)
          : alert('Dieses Dokument ist noch nicht auf dem Gerät. Bitte synchronisieren.'); };
        parent.appendChild(r);
      }
    }
  };
  const list = $('#list');
  list.innerHTML = '';
  if (q.length >= 2) {                               // Angebot: im Text aller PDFs suchen
    const btn = document.createElement('button');
    btn.className = 'ftoffer';
    btn.innerHTML = `🔎 „${esc($('#search').value.trim())}“ im Text aller Dokumente suchen <span>Enter</span>`;
    btn.onclick = startFulltext;
    list.appendChild(btn);
  }
  if (!docs.length) {
    list.innerHTML += `<p class="empty">${visibleDocs().length ? 'Kein Dokumenttitel passt.' : 'Noch keine Dokumente. Bitte mit dem Internet verbinden und synchronisieren.'}</p>`;
    if (list.querySelector('.ftoffer')) list.querySelector('.ftoffer').onclick = startFulltext;
    addUdocBlock(list, q, addDocRow);
    return;
  }
  const sortKey = (v) => (v === null || v === undefined ? 1e9 : v);

  // ---------- Kategorienbaum aufbauen (Hauptkategorie › Unterkategorie › Unterkategorie)
  const cats = state.index.categories || [];
  const node = {};
  cats.forEach((c) => { node[c.id] = { ...c, kids: [], docs: [] }; });
  const roots = [];
  cats.forEach((c) => (node[c.parent] ? node[c.parent].kids : roots).push(node[c.id]));
  const other = { id: '__none', name: 'Weitere Dokumente', kids: [], docs: [], sort: 1e9 };
  for (const d of docs) {
    if (node[d.catId]) node[d.catId].docs.push(d);
    else if (!cats.length && d.category) {                 // älterer Index ohne Baum: Pfad "A / B / C" aufteilen
      let parentList = roots, key = 'txt:';
      let n = null;
      for (const part of d.category.split(' / ').slice(0, 3)) {
        key += '/' + part;
        if (!node[key]) { node[key] = { id: key, name: part, kids: [], docs: [], sort: null }; parentList.push(node[key]); }
        n = node[key]; parentList = n.kids;
      }
      n.docs.push(d);
    } else other.docs.push(d);
  }
  if (other.docs.length) roots.push(other);
  // eigene (und geteilte) Dokumente, die in eine Kategorie eingeordnet sind
  for (const u of udocList()) if (udocPlaced(u) && node[u.place] && (!q || u.title.toLowerCase().includes(q))) node[u.place].docs.push(u);
  const bySort = (a, b) => sortKey(a.sort) - sortKey(b.sort) || a.name.localeCompare(b.name, 'de');
  const total = (n) => n.docs.length + n.kids.reduce((s, k) => s + total(k), 0);
  const dragging = dragFiles || document.body.classList.contains('dragdoc');

  addUdocBlock(list, q, addDocRow);                  // nicht eingeordnete eigene Dokumente oben
  const topCount = roots.filter((r) => total(r)).length;
  const addNode = (parent, n, level) => {
    if (!total(n) && !(dragging && n.id !== '__none')) return;   // leere Kategorien ausblenden (ausser beim Ziehen)
    const det = document.createElement('details');
    det.className = 'cat lvl' + level;
    if (n.id !== '__none' && !String(n.id).startsWith('txt:')) det.dataset.cat = n.id;   // Ziel für Drag & Drop
    det.open = !!q || dragging || openCats.has(n.id) || (!openCats.size && level === 1 && topCount <= 3);
    det.innerHTML = `<summary><span class="cname">${esc(n.name)}</span><span class="count">${total(n)}</span></summary>`;
    det.addEventListener('toggle', () => { if (det.open) openCats.add(n.id); else openCats.delete(n.id); saveOpen(); });
    const body = document.createElement('div');
    body.className = 'catbody';
    n.kids.sort(bySort).forEach((k) => addNode(body, k, level + 1));
    const sorted = n.docs.sort((a, b) => (a.udoc ? 1 : 0) - (b.udoc ? 1 : 0) || sortKey(a.sort) - sortKey(b.sort) || a.title.localeCompare(b.title, 'de'));
    if (tilesMode() && sorted.length) {
      const grid = document.createElement('div');
      grid.className = 'tiles intree';
      sorted.forEach((d) => grid.appendChild(docTile(d)));
      body.appendChild(grid);
    } else sorted.forEach((d) => addDocRow(body, d));
    if (dragging && !sorted.length && !n.kids.length) body.insertAdjacentHTML('beforeend', '<p class="empty small dropzone">PDF hier ablegen</p>');
    det.appendChild(body);
    parent.appendChild(det);
  };
  roots.sort(bySort).forEach((r) => addNode(list, r, 1));
  if (tilesMode()) observeThumbs(list);
  markSelected();
}

function renderListKeepScroll() {
  if (ftQuery) return;
  const l = $('#list'), y = l.scrollTop;
  renderList();
  l.scrollTop = y;
}

function startFulltext() {
  const q = $('#search').value.trim();
  if (q.length < 2) return;
  ftQuery = q; ftShown = 60; tab = 'docs';
  $('#search').blur();
  renderList();
  buildTextIndex();
}

function renderBookmarks() {
  const q = $('#search').value.trim().toLowerCase();
  const byDoc = Object.fromEntries(visibleDocs().concat(udocList()).map((d) => [d.id, d]));
  const match = (b) => !q || (b.title + ' ' + (b.category || '') + ' ' + (byDoc[b.docId] ? byDoc[b.docId].title : '')).toLowerCase().includes(q);
  const all = allBms();
  const glob = all.filter((b) => !b.local && !b.shared && byDoc[b.docId] && !byDoc[b.docId].udoc);
  const mine = all.filter((b) => b.local && bmDocIds(b).some((id) => byDoc[id]));
  const shrd = all.filter((b) => b.shared && bmDocIds(b).some((id) => byDoc[id]));
  const gItems = glob.filter(match), mItems = mine.filter(match), sItems = shrd.filter(match);
  const list = $('#list');
  list.innerHTML = '';
  // vorhandene Abschnitte zu einem eigenen Multiabschnitt verknüpfen
  const lb = document.createElement('div');
  lb.className = 'linkbar';
  lb.innerHTML = linkSel
    ? `<b>⧉ Verknüpfen:</b> Abschnitte ankreuzen (Reihenfolge = Reihenfolge der Stellen) <span class="grow"></span>
       <button id="linkGo" ${linkSel.length < 2 ? 'disabled' : ''}>⧉ ${linkSel.length} zu eigenem Multiabschnitt</button><button id="linkOff" class="secondary">Abbrechen</button>`
    : '<span class="grow"></span><button id="linkOn" class="secondary" title="Vorhandene Abschnitte (eigene, freigegebene und globale) zu einem eigenen Multiabschnitt zusammenführen">⧉ Abschnitte verknüpfen</button>';
  list.appendChild(lb);
  if (linkSel) { lb.querySelector('#linkGo').onclick = linkSelected; lb.querySelector('#linkOff').onclick = toggleLinkMode; }
  else lb.querySelector('#linkOn').onclick = toggleLinkMode;
  if (q && !gItems.length && !mItems.length && !sItems.length) { const e0 = document.createElement('p'); e0.className = 'empty'; e0.textContent = 'Keine Treffer.'; list.appendChild(e0); return; }
  const sortKey = (v) => (v === null || v === undefined ? 1e9 : v);

  const row = (b) => {
    const d = byDoc[b.docId];
    const have = d && state.files[d.id];
    const r = document.createElement('div');
    r.className = 'doc' + missCls(d) + (b.local ? ' local' : '');
    r.dataset.bm = b.id;
    r.innerHTML = (linkSel ? `<input type="checkbox" class="lsel" ${linkSel.includes(b.id) ? 'checked' : ''}>` : '') + `<span class="ico">${isMulti(b) ? '⧉' : bmIco(b)}</span><div class="t">${esc(b.title)}${d ? `<div class="p">${esc(d.title)}${isMulti(b) ? (crossDoc(b) ? ` + ${bmDocIds(b).length - 1} weitere · Multiabschnitt` : ' · Multiabschnitt') : ''}${b.local && b.share ? ' · 📢 freigegeben' : ''}${b.shared ? ' · 📢 ' + esc(b.authorName || '') : ''}</div>` : ''}</div>` +
      `<span class="pg">${pgText(b)}</span>` + (linkSel ? '' : myBmBtns(b) + starHtml('b', b.id));
    r.onclick = (e) => {
      if (linkSel) {                                  // Auswahl für das Verknüpfen
        e.preventDefault();
        const i = linkSel.indexOf(b.id);
        if (i >= 0) linkSel.splice(i, 1); else linkSel.push(b.id);
        return renderListKeepScroll();
      }
      if (starClick(e, 'b', b.id) || myBmClick(e, b)) return; canOpen(d) ? openDoc(d, b)
      : alert('Das Dokument zu diesem Lesezeichen ist noch nicht auf dem Gerät. Bitte synchronisieren.'); };
    return r;
  };
  const block = (cls, title, sub, count) => {
    const det = document.createElement('details');
    det.className = 'cat lvl1 bmblock ' + cls; det.open = true;
    det.innerHTML = `<summary><span class="cname">${title}<small>${sub}</small></span><span class="count">${count}</span></summary>`;
    const body = document.createElement('div');
    body.className = 'catbody';
    det.appendChild(body);
    list.appendChild(det);
    return body;
  };

  // ---------- gleicher Kategorienbaum wie im Reiter Dokumente (Kategorie des Dokuments)
  const cats = state.index.categories || [];
  const docOrder = (d) => d ? [sortKey(d.sort), d.title] : [1e9, ''];
  const bmSort = (x, y) => {
    const dx = docOrder(byDoc[x.docId]), dy = docOrder(byDoc[y.docId]);
    return dx[0] - dy[0] || String(dx[1]).localeCompare(String(dy[1]), 'de') ||
      secOrder(x, y);
  };
  const tree = (items) => {
    const node = {};
    cats.forEach((c) => { node[c.id] = { ...c, kids: [], items: [] }; });
    const roots = [];
    cats.forEach((c) => (node[c.parent] ? node[c.parent].kids : roots).push(node[c.id]));
    const other = { id: '__none', name: 'Weitere Dokumente', kids: [], items: [], sort: 1e9 };
    for (const b of items) {
      const d = byDoc[b.docId];
      if (d && node[d.catId]) node[d.catId].items.push(b);
      else if (d && !cats.length && d.category) {           // älterer Index ohne Baum
        let parentList = roots, key = 'txt:', n = null;
        for (const part of d.category.split(' / ').slice(0, 3)) {
          key += '/' + part;
          if (!node[key]) { node[key] = { id: key, name: part, kids: [], items: [], sort: null }; parentList.push(node[key]); }
          n = node[key]; parentList = n.kids;
        }
        n.items.push(b);
      } else other.items.push(b);
    }
    if (other.items.length) roots.push(other);
    return roots;
  };
  const bySort = (a, b) => sortKey(a.sort) - sortKey(b.sort) || a.name.localeCompare(b.name, 'de');
  const total = (n) => n.items.length + n.kids.reduce((x, k) => x + total(k), 0);
  const addNode = (parent, n, level, pre, topCount) => {
    if (!total(n)) return;
    const id = pre + n.id;
    const det = document.createElement('details');
    det.className = 'cat lvl' + level;
    det.open = !!q || openCats.has(id) || (!openCats.has('closed:' + id) && level === 2 && topCount <= 3);
    det.innerHTML = `<summary><span class="cname">${esc(n.name)}</span><span class="count">${total(n)}</span></summary>`;
    det.addEventListener('toggle', () => {
      if (det.open) { openCats.add(id); openCats.delete('closed:' + id); } else { openCats.delete(id); openCats.add('closed:' + id); }
      saveOpen();
    });
    const body = document.createElement('div');
    body.className = 'catbody';
    n.kids.sort(bySort).forEach((k) => addNode(body, k, level + 1, pre, topCount));
    const arr = n.items.sort(bmSort);
    if (tilesMode() && arr.length && !linkSel) {
      const grid = document.createElement('div');
      grid.className = 'tiles intree';
      arr.forEach((b) => grid.appendChild(secTile(b, byDoc[b.docId])));
      body.appendChild(grid);
    } else arr.forEach((b) => body.appendChild(row(b)));
    det.appendChild(body);
    parent.appendChild(det);
  };
  const addTree = (body, items, pre) => {
    const roots = tree(items);
    const topCount = roots.filter((r) => total(r)).length;
    roots.sort(bySort).forEach((r) => addNode(body, r, 2, pre, topCount));
  };

  // eigene Abschnitte (folgen dem Benutzer auf alle Geräte)
  if (mItems.length || !q) {
    const body = block('mine', '📍 Meine Abschnitte', 'auf all deinen Geräten', mItems.length);
    if (!mItems.length) body.innerHTML = '<p class="empty small">Noch keine eigenen Abschnitte.<br>Öffne ein Dokument, tippe oben auf <b>📍+</b>, dann auf den Anfang und auf das Ende.</p>';
    else addTree(body, mItems, 'bmm:');
  }
  // freigegebene Abschnitte anderer (Kantonsmitarbeiter)
  if (sItems.length) {
    const body = block('shared', '📢 Freigegebene Abschnitte', 'von Kantonsmitarbeitern', sItems.length);
    addTree(body, sItems, 'bms:');
  }
  // globale Lesezeichen (zentral vorgegeben)
  if (gItems.length || !q) {
    const body = block('glob', '🔖 Globale Lesezeichen', 'zentral vorgegeben, für alle', gItems.length);
    if (!gItems.length) body.innerHTML = '<p class="empty small">Noch keine globalen Lesezeichen vorhanden.</p>';
    else addTree(body, gItems, 'bmg:');
  }
  if (tilesMode()) observeThumbs(list);
  markSelected();
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/* ============================================================ Abschnitte farbig */
const SEC_COLORS = ['#2f6b3a', '#1d5a9a', '#b3261e', '#a15c00', '#6a3d9a', '#00838f', '#c2185b', '#5d4037'];
let currentDoc = null, showMarks = true;

function docSections(docId) {
  const out = [];
  allBms().filter((b) => bmDocIds(b).includes(docId)).sort(secOrder)
    .forEach((b, i) => {
      const color = SEC_COLORS[i % SEC_COLORS.length];
      if (!isMulti(b)) return out.push({ ...b, color, level: 0 });
      // Multiabschnitt: jede Stelle eigener Rahmen „⧉ Titel (1/3)“
      b.parts.forEach((pt, k) => { if (partDoc(b, pt) === docId) out.push({ ...b, ...pt, docId, parts: undefined, title: `⧉ ${b.title} (${k + 1}/${b.parts.length}${pt.label ? ': ' + pt.label : ''})`, multiOf: b, partIdx: k, color, level: 0 }); });
    });
  out.sort((a, b) => a.from - b.from || (a.fromY || 0) - (b.fromY || 0) || a.title.localeCompare(b.title, 'de'));
  out.forEach((b, i) => {
    const st = b.from + (b.fromY || 0);
    b.level = out.slice(0, i).filter((o) => o.to + (o.toY == null ? 1 : o.toY) > st).length;
  });
  return out;
}

function addSecBoxes(div, p, secs) {
  const at = {};                                     // Fahnen, die an derselben Stelle beginnen, untereinander stapeln
  for (const b of secs) {
    if (p < b.from || p > b.to) continue;
    if (b.shape) {                                   // Fenster/Freihand im ganzen Dokument einrahmen
      const el = shapeOverlay(div, b.shape, 'sec' + (b.local ? ' local' : ''));
      el.style.setProperty('--c', b.color);
      const bx = shapeBox(b.shape);
      const lab = document.createElement('span');
      lab.className = 'seclabel';
      lab.style.background = b.color;
      lab.style.position = 'absolute';
      lab.style.left = bx.x * 100 + '%'; lab.style.top = bx.y * 100 + '%';
      lab.textContent = `${b.local ? '📍 ' : b.shared ? shareIco(b) + ' ' : ''}${b.shape.type === 'rect' ? '▭' : '✎'} ${b.title}`;
      flagTap(lab, () => openFromFlag(b.multiOf || b), () => flagMenu(lab, b.multiOf || b, b.multiOf ? b.partIdx : null, 'doc'));
      div.appendChild(lab);
      continue;
    }
    const t = p === b.from ? (b.fromY || 0) : 0;
    const e = p === b.to ? (b.toY == null ? 1 : b.toY) : 1;
    const ins = 4 + b.level * 7;
    const box = document.createElement('div');
    box.className = 'secbox';
    Object.assign(box.style, {
      top: t * 100 + '%', height: (e - t) * 100 + '%', left: ins + 'px', right: ins + 'px',
      borderColor: b.color, background: b.color + '0d',
      borderTopWidth: (p === b.from ? 3 : 0) + 'px', borderBottomWidth: (p === b.to ? 3 : 0) + 'px',
      borderStyle: b.local ? 'dashed' : 'solid',
    });
    if (p === b.from) {
      const lab = document.createElement('span');
      lab.className = 'seclabel';
      lab.style.background = b.color;
      lab.textContent = `${b.local ? '📍 ' : ''}${b.title} · ${pgText(b)}`;
      const key = Math.round((b.fromY || 0) * 50);
      at[key] = (at[key] || 0) + 1;
      if (at[key] > 1) lab.style.top = (at[key] - 1) * 24 + 'px';
      flagTap(lab, () => openFromFlag(b.multiOf || b), () => flagMenu(lab, b.multiOf || b, b.multiOf ? b.partIdx : null, 'doc'));
      box.appendChild(lab);
    }
    div.appendChild(box);
  }
}

function renderLegend() {
  const lg = $('#legend');
  const order = currentDoc ? allBms().filter((b) => bmDocIds(b).includes(currentDoc.id)).sort(secOrder).map((b) => b.id) : [];
  const secs = (currentDoc ? docSections(currentDoc.id) : []).slice()
    .sort((a, b) => order.indexOf((a.multiOf || a).id) - order.indexOf((b.multiOf || b).id) || a.from - b.from || (a.fromY || 0) - (b.fromY || 0));
  if (range || !secs.length) { lg.classList.add('hidden'); return; }
  lg.classList.remove('hidden');
  lg.innerHTML = '';
  const tg = document.createElement('button');
  tg.className = 'secondary lgtoggle';
  tg.textContent = showMarks ? 'Markierungen aus' : 'Markierungen an';
  tg.onclick = () => { showMarks = !showMarks; const box = $('#pages'); layoutPages(box.scrollTop / Math.max(1, box.scrollHeight)); };
  lg.appendChild(tg);
  for (const b of secs) {
    const c = document.createElement('button');
    c.className = 'lgchip';
    c.style.borderColor = b.color;
    c.style.color = b.color;
    if (b.local) c.style.borderStyle = 'dashed';
    c.textContent = `${b.local ? '📍 ' : ''}${b.title} · ${pgText(b)}`;
    c.onclick = () => scrollToPos(b.from, b.fromY || 0);
    lg.appendChild(c);
  }
}

/* ---- Suche im Dokument und Inhaltsverzeichnis (für die Viewer) */
const DocNav = (() => {
  const norm = (t) => String(t || '').toLowerCase().replace(/\s+/g, ' ').trim();
  async function text(pdf, lib, p) {
    pdf._kn = pdf._kn || {};
    if (pdf._kn[p]) return pdf._kn[p];
    const page = await pdf.getPage(p);
    const vp = page.getViewport({ scale: 1 });
    const tc = await page.getTextContent();
    let full = '';
    const items = [];
    for (const it of tc.items) {
      const t = norm(it.str);
      if (!t) continue;
      const tx = lib.Util.transform(vp.transform, it.transform);
      const fh = Math.hypot(tx[2], tx[3]) || 10;
      items.push({ s0: full.length, s1: full.length + t.length, raw: String(it.str).replace(/\s+/g, ' ').trim(),
        x: tx[4] / vp.width, y: (tx[5] - fh) / vp.height, w: Math.max(0.002, it.width / vp.width), h: (fh * 1.25) / vp.height });
      full += t + ' ';
    }
    return (pdf._kn[p] = { full, items });
  }
  function rects(t, s, e) {
    const out = [];
    for (const it of t.items) {
      if (it.s1 <= s || it.s0 >= e) continue;
      const len = it.s1 - it.s0 || 1;
      const a = Math.max(0, s - it.s0) / len, b = Math.min(len, e - it.s0) / len;
      out.push({ x: it.x + it.w * a, y: it.y, w: Math.max(0.006, it.w * (b - a)), h: it.h });
    }
    return out;
  }
  /* alle Treffer eines Suchbegriffs: [{ p, y, rects }] */
  async function search(pdf, lib, term, onProg) {
    const q = norm(term);
    const hits = [];
    if (q.length < 2) return hits;
    for (let p = 1; p <= pdf.numPages; p++) {
      if (onProg && p % 5 === 0) onProg(p, pdf.numPages);
      const t = await text(pdf, lib, p);
      for (let k = t.full.indexOf(q); k >= 0 && hits.length < 999; k = t.full.indexOf(q, k + q.length)) {
        const r = rects(t, k, k + q.length);
        if (r.length) hits.push({ p, y: r[0].y, rects: r });
      }
    }
    return hits;
  }
  /* eingebautes Inhaltsverzeichnis (Lesezeichen des PDFs) */
  async function outline(pdf) {
    let ol = null;
    try { ol = await pdf.getOutline(); } catch (e) { ol = null; }
    if (!ol || !ol.length) return [];
    const out = [];
    const walk = async (arr, lvl) => {
      for (const o of arr) {
        if (out.length >= 600) return;
        let p = null, y = 0;
        try {
          let dest = o.dest;
          if (typeof dest === 'string') dest = await pdf.getDestination(dest);
          if (Array.isArray(dest) && dest[0] != null) {
            p = typeof dest[0] === 'object' ? (await pdf.getPageIndex(dest[0])) + 1 : Number(dest[0]) + 1;
            if (dest[1] && dest[1].name === 'XYZ' && dest[3] != null) {
              const v = (await pdf.getPage(p)).view;
              y = Math.min(1, Math.max(0, 1 - (dest[3] - v[1]) / ((v[3] - v[1]) || 1)));
            }
          }
        } catch (e) { p = null; }
        out.push({ title: String(o.title || '').trim(), lvl, p, y });
        if (o.items && o.items.length && lvl < 4) await walk(o.items, lvl + 1);
      }
    };
    await walk(ol, 0);
    return out.filter(x => x.title);
  }
  /* Zeilen einer Seite (Textteile mit gleicher Höhe zusammengefasst) */
  function lines(t) {
    const its = t.items.slice().sort((a, b) => a.y - b.y || a.x - b.x);
    const out = [];
    for (const it of its) {
      const l = out.length ? out[out.length - 1] : null;
      if (l && Math.abs(l.y - it.y) < Math.max(0.004, it.h * 0.35)) { l.parts.push(it); l.x1 = Math.max(l.x1, it.x + it.w); }
      else out.push({ y: it.y, x0: it.x, x1: it.x + it.w, parts: [it] });
    }
    out.forEach(l => { l.parts.sort((a, b) => a.x - b.x); l.text = l.parts.map(x => x.raw).join(' ').replace(/\s+/g, ' ').trim(); l.x0 = l.parts[0].x; });
    return out;
  }
  /* Inhaltsverzeichnis aus dem Text der ersten Seiten herauslesen (Titel ..... 12) */
  async function fromText(pdf, lib) {
    const n = pdf.numPages;
    const ENTRY = /^(.{3,160}?)[\s.·…_\-–]*\s(\d{1,4})$/;
    const parse = (t) => lines(t).map(l => {
      const m = ENTRY.exec(l.text.replace(/\s*\.{2,}\s*/g, ' … ').replace(/(…\s*)+/g, '… '));
      if (!m) return null;
      const title = m[1].replace(/[\s.·…_\-–]+$/, '').trim();
      const num = Number(m[2]);
      if (!/[A-Za-zÄÖÜäöü]/.test(title) || num < 1 || num > n + 60) return null;
      return { title, printed: num, x0: l.x0 };
    }).filter(Boolean);
    let start = 0;
    for (let p = 1; p <= Math.min(15, n); p++) {
      const t = await text(pdf, lib, p);
      if (/inhaltsverzeichnis|inhalt\b|table of contents|contents|sommaire|indice/.test(t.full) && parse(t).length >= 3) { start = p; break; }
    }
    if (!start) return null;
    let entries = [];
    for (let p = start; p <= Math.min(start + 4, n); p++) {
      const e = parse(await text(pdf, lib, p));
      if (p > start && e.length < 3) break;
      entries = entries.concat(e.map(x => Object.assign(x, { tocPage: p })));
    }
    if (entries.length < 3) return null;
    /* Einrückung → Ebene */
    const xs = [...new Set(entries.map(e => Math.round(e.x0 * 50)))].sort((a, b) => a - b);
    entries.forEach(e => { e.lvl = Math.min(3, xs.indexOf(Math.round(e.x0 * 50))); });
    /* gedruckte Seitenzahl → Seite im PDF: Abstand über die ersten Einträge bestimmen */
    const last = entries[entries.length - 1].tocPage;
    const find = async (title, from, to) => {
      const q = norm(title).replace(/^[\d.]+\s+/, '').slice(0, 40);
      if (q.length < 4) return null;
      for (let p = Math.max(last + 1, from); p <= Math.min(n, to); p++) {
        const t = await text(pdf, lib, p);
        const k = t.full.indexOf(q);
        if (k >= 0) { const r = rects(t, k, k + q.length); return { p, y: r.length ? r[0].y : 0 }; }
      }
      return null;
    };
    const votes = {};
    for (const e of entries.slice(0, 10)) {
      const f = await find(e.title, e.printed - 5, e.printed + 30);
      if (f) votes[f.p - e.printed] = (votes[f.p - e.printed] || 0) + 1;
    }
    const off = Number(Object.keys(votes).sort((a, b) => votes[b] - votes[a])[0] || 0);
    for (const e of entries) {
      e.p = Math.min(n, Math.max(1, e.printed + off));
      const f = await find(e.title, e.p - 1, e.p + 1);
      if (f) { e.p = f.p; e.y = Math.max(0, f.y - 0.01); } else e.y = 0;
    }
    return entries.map(e => ({ title: e.title, lvl: e.lvl, p: e.p, y: e.y, printed: e.printed }));
  }
  /* Inhaltsverzeichnis: zuerst eingebaut, sonst aus dem Text */
  async function toc(pdf, lib) {
    if (pdf._toc) return pdf._toc;
    const ol = await outline(pdf);
    if (ol.length) return (pdf._toc = { source: 'outline', entries: ol });
    const tx = await fromText(pdf, lib);
    return (pdf._toc = tx ? { source: 'text', entries: tx } : { source: 'none', entries: [] });
  }
  return { search, toc, norm };
})();

/* ---------- Suche im geöffneten Dokument */
const vf = { pdf: null, hits: [], i: -1, seq: 0, t: 0 };
async function ensureWhole() {                         // für Sprünge: aus einem Abschnitt ins ganze Dokument wechseln
  if (range && fullRange) await toggleWhole();
}
function findPaint() {
  document.querySelectorAll('#pages .fhit').forEach((x) => x.remove());
  if (vf.pdf !== pdf) return;
  vf.hits.forEach((h, i) => {
    const div = document.querySelector(`#pages .page:not(.foreign)[data-n="${h.p}"]`);
    if (!div) return;
    const y0 = Number(div.dataset.y0 || 0), y1 = Number(div.dataset.y1 || 1), x0 = Number(div.dataset.x0 || 0), x1 = Number(div.dataset.x1 || 1);
    for (const r of h.rects) {
      if (r.y + r.h < y0 || r.y > y1) continue;
      const el = document.createElement('div');
      el.className = 'fhit' + (i === vf.i ? ' on' : '');
      Object.assign(el.style, { left: ((r.x - x0) / (x1 - x0)) * 100 + '%', top: ((r.y - y0) / (y1 - y0)) * 100 + '%', width: (r.w / (x1 - x0)) * 100 + '%', height: (r.h / (y1 - y0)) * 100 + '%' });
      div.appendChild(el);
    }
  });
}
async function findShow(i) {
  if (!vf.hits.length) return;
  vf.i = (i + vf.hits.length) % vf.hits.length;
  $('#findN').textContent = `${vf.i + 1} / ${vf.hits.length}`;
  await ensureWhole();
  const h = vf.hits[vf.i];
  scrollToPos(h.p, Math.max(0, h.y - 0.12));
  findPaint();
}
async function findRun() {
  const term = $('#findQ').value;
  const my = ++vf.seq;
  if (!pdf || DocNav.norm(term).length < 2) { vf.hits = []; vf.i = -1; $('#findN').textContent = ''; findPaint(); return; }
  $('#findN').textContent = 'suche …';
  const res = await DocNav.search(pdf, await loadPdfJs(), term, (p, n) => { if (my === vf.seq) $('#findN').textContent = `suche … ${p}/${n}`; });
  if (my !== vf.seq) return;
  vf.pdf = pdf; vf.hits = res; vf.i = -1;
  $('#findN').textContent = res.length ? res.length + ' Treffer' : 'kein Treffer';
  $('#findN').classList.toggle('none', !res.length);
  if (res.length) findShow(0); else findPaint();
}
function findOpen(on) {
  const show = on === undefined ? $('#findBar').classList.contains('hidden') : on;
  $('#findBar').classList.toggle('hidden', !show);
  $('#findBtn').classList.toggle('on', show);
  if (show) setTimeout(() => $('#findQ').focus(), 30);
  else { vf.hits = []; vf.i = -1; $('#findQ').value = ''; $('#findN').textContent = ''; findPaint(); }
}
/* ---------- Inhaltsverzeichnis */
async function tocOpen(on) {
  const box = $('#tocPanel');
  const show = on === undefined ? box.classList.contains('hidden') : on;
  box.classList.toggle('hidden', !show);
  $('#tocBtn').classList.toggle('on', show);
  if (!show || !pdf) return;
  if (box._pdf === pdf) return;
  box._pdf = pdf;
  box.innerHTML = '<div class="nphead"><b>📑 Inhalt</b><button class="secondary npclose">✕</button></div><p class="empty small">Inhaltsverzeichnis wird gesucht …</p>';
  box.querySelector('.npclose').onclick = () => tocOpen(false);
  const P = pdf;
  const t = await DocNav.toc(P, await loadPdfJs());
  if (box._pdf !== P) return;
  box.innerHTML = `<div class="nphead"><b>📑 Inhalt</b><button class="secondary npclose">✕</button></div>
    <p class="tocsrc">${t.source === 'outline' ? 'Inhaltsverzeichnis aus dem PDF' : t.source === 'text' ? 'aus der Inhaltsverzeichnis-Seite herausgelesen' : ''}</p>` +
    (t.entries.length ? '<div class="toclist">' + t.entries.map((e, i) => `<button class="toci l${e.lvl}" data-i="${i}" ${e.p ? '' : 'disabled'}><span>${esc(e.title)}</span><b>${e.p ? 'S. ' + e.p : ''}</b></button>`).join('') + '</div>'
      : '<p class="empty small">In diesem Dokument wurde kein Inhaltsverzeichnis gefunden. Tipp: 🔎 im Dokument suchen.</p>');
  box.querySelector('.npclose').onclick = () => tocOpen(false);
  box.querySelectorAll('.toci').forEach((b) => b.onclick = async () => {
    const e = t.entries[Number(b.dataset.i)];
    box.querySelectorAll('.toci.on').forEach((x) => x.classList.remove('on'));
    b.classList.add('on');
    await ensureWhole();
    scrollToPos(e.p, Math.max(0, (e.y || 0) - 0.03));
    if (!isWide()) tocOpen(false);
  });
}
function setupFind() {
  $('#findBtn').onclick = () => findOpen();
  $('#findClose').onclick = () => findOpen(false);
  $('#findPrev').onclick = () => (vf.hits.length ? findShow(vf.i - 1) : findRun());
  $('#findNext').onclick = () => (vf.hits.length ? findShow(vf.i + 1) : findRun());
  $('#findQ').addEventListener('input', () => { clearTimeout(vf.t); vf.t = setTimeout(() => { vf.t = 0; findRun(); }, 450); });
  $('#findQ').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (vf.t) { clearTimeout(vf.t); vf.t = 0; findRun(); } else if (vf.hits.length) findShow(vf.i + (e.shiftKey ? -1 : 1)); else findRun();
    }
    if (e.key === 'Escape') { e.stopPropagation(); findOpen(false); }
  });
  $('#tocBtn').onclick = () => tocOpen();
}
function scrollToPos(p, y) {
  const box = $('#pages');
  const el = box.querySelector(`.page:not(.foreign)[data-n="${p}"]`) || box.querySelector(`.page[data-n="${p}"]`);
  if (el) box.scrollTop = el.offsetTop - box.offsetTop + y * el.offsetHeight - 12;
}

/* ============================================================ PDF-Ansicht */
let pdfjs = null, pdf = null, loadingTask = null, pdfUrl = null, observer = null, zoom = 1, range = null, fullRange = null;

async function loadPdfJs() {
  if (!pdfjs) {
    pdfjs = await import('./lib/pdf.min.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = './lib/pdf.worker.min.mjs';
  }
  return pdfjs;
}

async function openDoc(d, bm, opt) {
  const wasOpen0 = viewerOpen();                      // vor dem Laden merken (sonst fehlt der Verlaufseintrag für „Zurück“)
  let f = state.files[d.id];
  if (!f && (webLazy() || d.udoc)) {                  // eigene Dokumente werden beim Öffnen geladen
    if (isWide() || viewerOpen()) { show('viewer'); $('#pages').innerHTML = `<p class="empty" style="color:#fff">Lade „${esc(d.title)}“ …</p>`; }
    f = await fetchDoc(d);
    if (f) renderListKeepScroll();
  }
  if (!f) return;
  const fromSearch = !!(hl && !bm && ftQuery);
  if (!fromSearch) hl = null;
  if (!(opt && opt.keepReturn)) secReturn = null;     // „↩ Zurück zum Abschnitt“ nur nach „Im Spenderdokument öffnen“
  updateRetBtn();
  const jump = fromSearch ? { p: hl.p, y: Math.max(0, hl.y - 0.1) } : (opt && opt.jump) || null;
  stopMark();
  stopPlacing();
  const same = currentDoc && currentDoc.id === d.id && pdf;   // Abschnitt im bereits offenen Dokument
  currentDoc = d;
  range = bm ? { id: bm.id, title: bm.title, from: bm.from, to: bm.to, fromY: bm.fromY || 0, toY: bm.toY == null ? 1 : bm.toY,
    parts: isMulti(bm) ? bm.parts : null, shape: isMulti(bm) ? undefined : bm.shape, local: !!bm.local } : null;
  fullRange = range;
  $('#wholeBtn').classList.toggle('hidden', !range);
  $('#wholeBtn').textContent = 'Ganzes Dokument';
  $('#docTitle').textContent = bm
    ? `${bm.local ? '📍' : isMulti(bm) ? '⧉' : '🔖'} ${bm.title} · ${pgText(bm)}`
    : d.title;
  updateFavBtn();
  if (same) { zoom = 1; await layoutPages(0, jump); markSelected(); resumeMark(); return; }
  const wasOpen = wasOpen0 && viewerOpen();
  // vorheriges Dokument freigeben (im geteilten Bildschirm bleibt die Ansicht offen)
  observer && observer.disconnect();
  releaseExtraPdfs();
  try { loadingTask && loadingTask.destroy(); } catch (e) { /* egal */ }
  loadingTask = null; pdf = null;
  if (pdfUrl) { store.releaseUrl(pdfUrl); pdfUrl = null; }
  openFile = null;
  flushDeletes();
  show('viewer');
  if (!wasOpen) history.pushState({ viewer: true }, '');     // Android-Zurück-Taste schliesst die Ansicht
  markSelected();
  $('#pages').innerHTML = '<p class="empty" style="color:#fff">Öffne …</p>';
  try {
    const lib = await loadPdfJs();
    pdfUrl = await store.fileUrl(f.file);
    openFile = f.file;
    loadingTask = lib.getDocument({ url: pdfUrl });
    pdf = await loadingTask.promise;
    notePages(f.file, pdf.numPages);
    zoom = 1;
    await layoutPages(0, jump);
    resumeMark();
  } catch (e) {
    $('#pages').innerHTML = `<p class="empty" style="color:#fff">Dokument konnte nicht geöffnet werden.<br>${esc(e.message)}</p>`;
  }
}

// Multiabschnitt über mehrere Dokumente: weitere PDFs für die Dauer der Ansicht öffnen
let extraPdfs = {};
/** Dokument nach ID – offizielle und eigene/geteilte (private) Dokumente */
const anyDoc = (id) => visibleDocs().find((x) => x.id === id) || udocList().find((x) => x.id === id) || null;
const docTitle = (id) => { const d = (state.index.docs || []).find((x) => x.id === id) || udocList().find((x) => x.id === id); return d ? d.title : 'anderes Dokument'; };
async function extraPdf(id) {
  if (extraPdfs[id]) return extraPdfs[id].pdf;
  const d = anyDoc(id);                                       // auch eigene/geteilte Dokumente
  if (!d) return null;                                        // Benutzer hat dieses Dokument nicht
  let f = state.files[id];
  if (!f && (webLazy() || d.udoc)) { try { f = await fetchDoc(d); } catch (e) { f = null; } }
  if (!f) return null;
  try {
    const lib = await loadPdfJs();
    const url = await store.fileUrl(f.file);
    const task = lib.getDocument({ url });
    const P = await task.promise;
    extraPdfs[id] = { pdf: P, task, url };
    return P;
  } catch (e) { return null; }
}
function releaseExtraPdfs() {
  for (const x of Object.values(extraPdfs)) {
    try { x.task.destroy(); } catch (e) { /* egal */ }
    try { store.releaseUrl(x.url); } catch (e) { /* egal */ }
  }
  extraPdfs = {};
}

async function layoutPages(keepPos = 0, jumpTo = null) {
  const box = $('#pages');
  observer && observer.disconnect();
  box.innerHTML = '';
  // Abschnitt = eine Stelle, Multiabschnitt = mehrere Stellen hintereinander, sonst ganzes Dokument
  const segs = [];
  for (const sg of (range ? bmParts(range) : [{ from: 1, to: pdf.numPages, fromY: 0, toY: 1 }])) {
    const did = range && sg.docId ? sg.docId : currentDoc.id;
    const P = did === currentDoc.id ? pdf : await extraPdf(did);    // Multiabschnitt: Stelle aus einem anderen Dokument
    if (!P) { segs.push({ missing: did, from: sg.from, to: sg.to }); continue; }
    const f = Math.min(Math.max(1, sg.from), P.numPages);
    segs.push({ P, docId: did, from: f, to: Math.min(Math.max(f, sg.to), P.numPages), fromY: range ? sg.fromY || 0 : 0, toY: range ? (sg.toY == null ? 1 : sg.toY) : 1,
      shape: range && sg.shape ? sg.shape : null, label: range ? sg.label || '' : '' });
  }
  const s0 = segs.find((x) => x.P);
  if (!s0) { box.innerHTML = '<p class="empty" style="color:#fff">Die Stellen dieses Multiabschnitts sind auf diesem Gerät nicht verfügbar.</p>'; return; }
  const first = await s0.P.getPage(s0.from);
  const base = first.getViewport({ scale: 1 });
  // Seitensperre: genau eine ganze Seite in den sichtbaren Bereich einpassen
  const fitW = Math.min(box.clientWidth - 24, (box.clientHeight - 24) * base.width / base.height);
  const width = Math.max(120, Math.round(state.pageLock ? fitW : (box.clientWidth - 24) * zoom));
  box.classList.toggle('locked', !!state.pageLock);
  $('#zoomVal').textContent = state.pageLock ? 'Seite' : Math.round(zoom * 100) + ' %';
  renderLegend();
  const secs = !range && showMarks && currentDoc ? docSections(currentDoc.id) : [];

  observer = new IntersectionObserver((entries) => {
    entries.forEach((en) => en.isIntersecting && renderPage(en.target));
  }, { root: box, rootMargin: '1000px 0px' });

  for (const [k, sg] of segs.entries()) {
  if (segs.length > 1) {
    const pl = document.createElement('div');
    pl.className = 'partlabel';
    const dt = crossDoc(range) ? docTitle(sg.docId || sg.missing) + ' · ' : '';   // mehrere Dokumente: jede Stelle nennt ihr Dokument
    pl.textContent = `⧉ Stelle ${k + 1} von ${segs.length} · ${sg.label ? sg.label + ' · ' : ''}${dt}S. ${pgRange(sg)}`;
    pl.title = 'Doppelklick: Stelle im Spenderdokument öffnen, bearbeiten oder entfernen';
    flagTap(pl, null, () => { const bm = allBms().find((x) => x.id === (range && range.id)); if (bm) flagMenu(pl, bm, k, 'multi'); });
    box.appendChild(pl);
  }
  if (sg.missing) {
    const mi = document.createElement('p');
    mi.className = 'empty partmissing';
    mi.textContent = 'Diese Stelle stammt aus einem Dokument, das auf diesem Gerät nicht verfügbar ist.';
    box.appendChild(mi);
    continue;
  }
  const from = sg.from, to = sg.to;
  for (let n = from; n <= to; n++) {
    const div = document.createElement('div');
    const foreign = sg.P !== pdf;
    div.className = 'page' + (foreign ? ' foreign' : '');
    div.dataset.n = n;
    if (foreign) { div._pdf = sg.P; div.dataset.doc = sg.docId; }
    // Abschnitt kann mitten auf einer Seite beginnen/enden → Seite zuschneiden
    let y0 = n === from ? sg.fromY : 0;
    let y1 = n === to ? sg.toY : 1;
    let x0 = 0, x1 = 1;
    if (sg.shape) {                                  // Fenster/Freihand: genau diesen Ausschnitt zeigen
      const bx = shapeBox(sg.shape);
      const pad = 0.01;
      x0 = Math.max(0, bx.x - pad); x1 = Math.min(1, bx.x + bx.w + pad); y0 = Math.max(0, bx.y - pad); y1 = Math.min(1, bx.y + bx.h + pad);
      div.dataset.x0 = x0; div.dataset.x1 = x1;
      div._shape = sg.shape;
      div.classList.add('cropped');
    }
    div.dataset.y0 = y0;
    div.dataset.y1 = y1;
    div.style.width = width + 'px';
    div.style.height = Math.round(width / (x1 - x0) * base.height / base.width * (y1 - y0)) + 'px';
    if (secs.length) addSecBoxes(div, n, secs);
    if (!sg.shape) addNotePins(div, n);               // auch Kommentare von Seiten aus anderen Dokumenten (Multiabschnitt)
    box.appendChild(div);
    if (range) {
      const lbl = document.createElement('div');
      lbl.className = 'pagelabel';
      lbl.textContent = 'Seite ' + n;
      box.appendChild(lbl);
    }
    observer.observe(div);
  }
  }
  if (keepPos) box.scrollTop = keepPos * box.scrollHeight;
  if (jumpTo) scrollToPos(jumpTo.p, jumpTo.y);     // zu einer Stelle springen (Seite + Anteil)
  findPaint();                                      // Suchtreffer wieder einzeichnen
  if (!$('#tocPanel').classList.contains('hidden') && $('#tocPanel')._pdf !== pdf) tocOpen(true);   // anderes Dokument → dessen Inhalt
  setupSlider();
  updateNoteBtn();
  renderNotePanel();
  box.classList.add('moving');
  clearTimeout(box._idle); box._idle = setTimeout(() => box.classList.remove('moving'), 3000);
}

async function renderPage(div) {
  if (div.dataset.done) return;
  div.dataset.done = '1';
  const page = await (div._pdf || pdf).getPage(+div.dataset.n);
  const x0 = Number(div.dataset.x0 || 0), x1 = Number(div.dataset.x1 || 1);
  const w = parseFloat(div.style.width) / (x1 - x0);   // Fenster/Freihand: Seite so gross, dass der Ausschnitt die Breite füllt
  const v1 = page.getViewport({ scale: 1 });
  const hFull = w * v1.height / v1.width;
  const dpr = Math.max(0.5, Math.min(window.devicePixelRatio || 1, 2, 8000 / w, Math.sqrt(24e6 / (w * hFull))));   // Grenze für sehr starken Zoom
  const vp = page.getViewport({ scale: (w / v1.width) * dpr });
  const c = document.createElement('canvas');
  c.width = Math.floor(vp.width);
  c.height = Math.floor(vp.height);
  const fullH = Math.round(w * v1.height / v1.width);
  const y0 = Number(div.dataset.y0 || 0), y1 = Number(div.dataset.y1 || 1);
  c.style.width = w + 'px';
  c.style.height = fullH + 'px';
  c.style.marginTop = -Math.round(y0 * fullH) + 'px';
  if (x0) c.style.marginLeft = -Math.round(x0 * w) + 'px';
  div.style.height = Math.round(fullH * (y1 - y0)) + 'px';
  if (div._shape && div._shape.type === 'poly') {      // Freihand: ausserhalb der Form ausblenden
    const X = (v) => ((v - x0) / (x1 - x0)) * 100, Y = (v) => ((v - y0) / (y1 - y0)) * 100;
    c.style.clipPath = `polygon(${div._shape.pts.map((q) => (X(q[0]) * (x1 - x0) + x0 * 100) + '% ' + (Y(q[1]) * (y1 - y0) + y0 * 100) + '%').join(', ')})`;
  }
  div.appendChild(c);
  await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
  if (div._shape) { shapeOverlay(div, div._shape, 'frame'); return; }
  addTextLayer(div, page, w, fullH, y0).catch(() => {});
  if (hl && !div._pdf) markHits(div, page, w).catch(() => {});
}

async function toggleWhole() {
  if (range) {                                       // Abschnitt → ganzes Dokument, an der Abschnittsstelle
    const at = { p: range.from, y: range.fromY || 0 };
    range = null;
    $('#wholeBtn').textContent = 'Nur Abschnitt';
    updateFavBtn();
    $('#docTitle').textContent = currentDoc.title;
    await layoutPages(0, at);
  } else if (fullRange) {
    range = fullRange;
    $('#wholeBtn').textContent = 'Ganzes Dokument';
    updateFavBtn();
    $('#docTitle').textContent = `${range.local ? '📍' : isMulti(range) ? '⧉' : '🔖'} ${range.title} · ${pgText(range)}`;
    await layoutPages();
  }
}

const ZMIN = 0.25, ZMAX = 8;
function setZoom(z) { return zoomTo(z, $('#pages').clientHeight / 2, $('#pages').clientWidth / 2); }

/** Zoomen und die Stelle unter (ax, ay) – Pixel im Anzeigebereich – an ihrem Platz halten */
async function zoomTo(z, ay, ax) {
  if (!pdf) return;
  const box = $('#pages');
  if (state.pageLock) { state.pageLock = false; updateLockBtn(); saveState(); favToast('Seitensperre aus – freies Zoomen'); }
  const nz = Math.min(ZMAX, Math.max(ZMIN, z));
  const pos = posAt(ay);
  const fx = (box.scrollLeft + ax) / Math.max(1, box.scrollWidth);
  zoom = nz;
  await layoutPages(0, null);
  if (pos) {
    const el = box.querySelector(`.page[data-n="${pos.p}"]`);
    if (el) {
      const y0 = Number(el.dataset.y0 || 0), y1 = Number(el.dataset.y1 || 1);
      const f = (pos.y - y0) / Math.max(0.001, y1 - y0);
      box.scrollTop = el.offsetTop - box.offsetTop + f * el.offsetHeight - ay;
    }
  }
  box.scrollLeft = fx * box.scrollWidth - ax;
  updateSlider(true);
}

// ---- Seitensperre: immer eine ganze Seite, seitenweise blättern
function updateLockBtn() {
  const b = $('#lockBtn');
  b.classList.toggle('on', !!state.pageLock);
  b.title = state.pageLock ? 'Seitensperre aus (frei scrollen und zoomen)' : 'Seitensperre: immer eine ganze Seite, seitenweise blättern';
}
async function togglePageLock() {
  if (!pdf) return;
  const pos = currentPos();
  state.pageLock = !state.pageLock;
  if (!state.pageLock) zoom = 1;
  updateLockBtn();
  saveState();
  await layoutPages(0, null);
  if (pos) gotoPage(pos.p, true);
}
function gotoPage(n, instant) {
  const box = $('#pages');
  const el = box.querySelector(`.page[data-n="${n}"]`);
  if (!el) return;
  box.scrollTo({ top: el.offsetTop - box.offsetTop - 12, behavior: instant ? 'auto' : 'smooth' });
}
function stepPage(dir) {
  const pos = currentPosMid();
  if (!pos) return;
  const pages = [...$('#pages').querySelectorAll('.page')].map((e) => Number(e.dataset.n));
  const i = pages.indexOf(pos.p);
  const t = pages[Math.max(0, Math.min(pages.length - 1, i + dir))];
  if (t !== undefined) gotoPage(t);
}
function currentPosMid() { return posAt($('#pages').clientHeight / 2); }

// ---- Gesten: zwei Finger = zoomen, Ctrl + Mausrad (oder Touchpad-Zoom) = zoomen
function setupGestures() {
  const box = $('#pages');
  let pinch = null, wz = null, wTimer = 0, wheelLock = 0, wheelAcc = 0;
  const dist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  const preview = (r, ox, oy) => {
    box.style.setProperty('--pz', r);
    box.style.setProperty('--pox', ox + 'px');
    box.style.setProperty('--poy', (oy + box.scrollTop) + 'px');
    box.classList.add('pinching');
  };
  const endPreview = () => { box.classList.remove('pinching'); box.style.removeProperty('--pz'); };
  box.addEventListener('touchstart', (e) => {
    if (e.touches.length === 2 && pdf) {
      const r = box.getBoundingClientRect();
      pinch = { d0: dist(e.touches), r: 1, z0: state.pageLock ? currentZoomFactor() : zoom,
        cx: (e.touches[0].clientX + e.touches[1].clientX) / 2 - r.left, cy: (e.touches[0].clientY + e.touches[1].clientY) / 2 - r.top };
      e.preventDefault();
    }
  }, { passive: false });
  box.addEventListener('touchmove', (e) => {
    if (pinch && e.touches.length === 2) {
      e.preventDefault();
      pinch.r = Math.min(ZMAX / pinch.z0, Math.max(ZMIN / pinch.z0, dist(e.touches) / pinch.d0));
      preview(pinch.r, pinch.cx + box.scrollLeft, pinch.cy);
    }
  }, { passive: false });
  const endPinch = () => {
    if (!pinch) return;
    const p = pinch; pinch = null;
    endPreview();
    if (Math.abs(p.r - 1) > 0.03) zoomTo(p.z0 * p.r, p.cy, p.cx);
  };
  box.addEventListener('touchend', (e) => { if (e.touches.length < 2) endPinch(); });
  box.addEventListener('touchcancel', endPinch);

  box.addEventListener('wheel', (e) => {
    if (!pdf) return;
    if (e.ctrlKey || e.metaKey) {                       // zoomen
      e.preventDefault();
      const r = box.getBoundingClientRect();
      if (!wz) wz = { z0: state.pageLock ? currentZoomFactor() : zoom, f: 1, ax: e.clientX - r.left, ay: e.clientY - r.top };
      wz.f = Math.min(ZMAX / wz.z0, Math.max(ZMIN / wz.z0, wz.f * Math.exp(-e.deltaY * 0.0025)));
      preview(wz.f, wz.ax + box.scrollLeft, wz.ay);
      clearTimeout(wTimer);
      wTimer = setTimeout(() => { const w = wz; wz = null; endPreview(); zoomTo(w.z0 * w.f, w.ay, w.ax); }, 220);
      return;
    }
    if (state.pageLock && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {   // Seitensperre: ein Rad-Schritt = eine Seite
      e.preventDefault();
      wheelAcc += e.deltaY;
      const now = Date.now();
      if (now < wheelLock || Math.abs(wheelAcc) < 30) return;
      stepPage(wheelAcc > 0 ? 1 : -1);
      wheelAcc = 0; wheelLock = now + 350;
    }
  }, { passive: false });

  document.addEventListener('keydown', (e) => {
    if (!viewerOpen() || !pdf || /INPUT|TEXTAREA/.test(document.activeElement.tagName)) return;
    if (state.pageLock && ['PageDown', 'ArrowDown', 'ArrowRight', ' '].includes(e.key)) { e.preventDefault(); stepPage(1); }
    else if (state.pageLock && ['PageUp', 'ArrowUp', 'ArrowLeft'].includes(e.key)) { e.preventDefault(); stepPage(-1); }
    else if ((e.ctrlKey || e.metaKey) && (e.key === '+' || e.key === '=')) { e.preventDefault(); setZoom((state.pageLock ? currentZoomFactor() : zoom) * 1.25); }
    else if ((e.ctrlKey || e.metaKey) && e.key === '-') { e.preventDefault(); setZoom((state.pageLock ? currentZoomFactor() : zoom) / 1.25); }
  });
}
/** Zoomfaktor, der der eingepassten Seite entspricht (für den Übergang aus der Seitensperre) */
function currentZoomFactor() {
  const box = $('#pages'), el = box.querySelector('.page');
  return el ? parseFloat(el.style.width) / Math.max(1, box.clientWidth - 24) : 1;
}

function closeViewer() {
  stopMark();
  stopPlacing();
  toggleNotes(false);
  closeNoteDlg();
  observer && observer.disconnect();
  releaseExtraPdfs();
  try { loadingTask && loadingTask.destroy(); } catch (e) { /* egal */ }
  loadingTask = null; pdf = null;
  if (pdfUrl) { store.releaseUrl(pdfUrl); pdfUrl = null; }
  $('#pages').innerHTML = '';
  currentDoc = null;
  openFile = null;
  hl = null;
  document.querySelectorAll('#list .tile.sel').forEach((x) => x.classList.remove('sel'));
  show('main');
  markSelected();
  flushDeletes();
}

/* ============================================================ Einrichtung */
function openSetup(canCancel) {
  $('#userInput').value = state.settings.user || '';
  $('#pinInput').value = state.settings.pin || '';
  $('#urlInput').value = state.settings.serverUrl || CFG.SERVER_URL;
  $('#setupMsg').textContent = '';
  $('#setupCancel').classList.toggle('hidden', !canCancel);
  $('#appVer').textContent = (isNative ? 'App-Version ' : 'Browser-Version ') + APP_VERSION + ' · Stand ' + WEB_STAND;
  $('#keepAllRow').classList.toggle('hidden', isNative);
  $('#keepAll').checked = !!state.settings.keepAll;
  show('setup');
}

async function saveSetup() {
  const user = $('#userInput').value.trim();
  const pin = $('#pinInput').value.trim();
  const url = $('#urlInput').value.trim();
  if (!user) { $('#setupMsg').textContent = 'Bitte Benutzernamen eingeben.'; return; }
  const prev = { ...state.settings };
  const changedUser = (prev.user || '').toLowerCase() !== user.toLowerCase();
  state.settings = { user, pin, key: '', serverUrl: url, keepAll: !isNative && $('#keepAll').checked };
  if (state.settings.keepAll && navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  $('#setupMsg').textContent = 'Verbinde …';
  $('#setupSave').disabled = true;
  try {
    const r = await api({ action: 'index', app: APP_VERSION });
    if (changedUser) state.lastSync = null;
    state.settings.display = r.device || user;
    state.settings.prefix = r.prefix || '';
    state.settings.canShare = r.canShare === true;
    if (changedUser) state.notesSyncedAt = 0;
    await saveState();
    show('main');
    showUser(r.device || user);
    setStatus(`Angemeldet als ${r.device || user}`);
    sync();
  } catch (e) {
    state.settings = prev;
    if (e.code === 'PIN') $('#pinRow').classList.remove('hidden');
    $('#setupMsg').textContent = e.message;
  } finally { $('#setupSave').disabled = false; }
}

function showUser(name) {
  const el = $('#userBadge');
  if (!el) return;
  el.textContent = '👤 ' + (name || state.settings.display || state.settings.user || '');
  el.classList.toggle('hidden', !state.settings.user);
}

/* ============================================================ Start */
// Breiter Bildschirm (Tablet quer / grosses Tablet): Liste links, Dokument rechts
const isWide = () => window.innerWidth >= 900;
let fullMode = false;   // auf breitem Bildschirm: Dokument im Vollbild statt halbe Seite
const viewerOpen = () => !$('#viewer').classList.contains('hidden');

function show(id) {
  if (id !== 'viewer') fullMode = false;
  const split = id === 'viewer' && isWide() && !fullMode;
  document.body.classList.toggle('split', split);
  ['setup', 'main', 'viewer'].forEach((s) =>
    $('#' + s).classList.toggle('hidden', !(s === id || (split && s === 'main'))));
  $('#backBtn').textContent = split ? '✕ Schliessen' : '‹ Zurück';
  const fb = $('#fullBtn');
  if (fb) {
    fb.classList.toggle('hidden', !(id === 'viewer' && isWide()));
    fb.textContent = fullMode ? '◧ Geteilt' : '⤢ Vollbild';
    fb.title = fullMode ? 'Wieder Liste links und Dokument rechts' : 'Dokument über den ganzen Bildschirm (gleiche Stelle)';
  }
}

// aktuelle Lese-Position (Seite + Anteil) – damit beim Umschalten dieselbe Stelle sichtbar bleibt
function currentPos() {
  const box = $('#pages');
  const top = box.scrollTop + box.offsetTop + 12;
  for (const el of box.querySelectorAll('.page')) {
    const t = el.offsetTop, h = el.offsetHeight;
    if (t + h > top) return { p: Number(el.dataset.n), y: Math.max(0, Math.min(1, (top - t) / h)), y0: Number(el.dataset.y0 || 0), y1: Number(el.dataset.y1 || 1) };
  }
  return null;
}

async function toggleFull() {
  if (!pdf) return;
  const pos = currentPos();
  fullMode = !fullMode;
  show('viewer');
  // Anteil innerhalb der (evtl. zugeschnittenen) Seite bleibt gleich
  await layoutPages(0, pos ? { p: pos.p, y: pos.y } : null);
}

// Gewähltes Dokument / gewählten Abschnitt in der Liste markieren
function markSelected() {
  document.querySelectorAll('#list .doc.sel, #list .dtile.sel').forEach((el) => el.classList.remove('sel'));
  if (!currentDoc || !viewerOpen()) return;
  const sel = range && range.id
    ? `#list .doc[data-bm="${CSS.escape(range.id)}"], #list .dtile[data-bm="${CSS.escape(range.id)}"], #list .dtile[data-doc="${CSS.escape(currentDoc.id)}"]`
    : `#list .doc[data-doc="${CSS.escape(currentDoc.id)}"]:not(.secrow), #list .dtile[data-doc="${CSS.escape(currentDoc.id)}"]`;
  document.querySelectorAll(sel).forEach((el) => el.classList.add('sel'));
}

async function start() {
  const saved = await store.getState();
  if (saved) state = { ...state, ...saved, settings: { ...state.settings, ...saved.settings } };

  $('#search').addEventListener('input', () => { if (ftQuery && $('#search').value.trim() !== ftQuery) ftQuery = null; renderList(); });
  $('#search').addEventListener('keydown', (e) => { if (e.key === 'Enter') startFulltext(); });
  $('#tabDocs').onclick = () => { tab = 'docs'; ftQuery = null; renderList(); };
  $('#tabBms').onclick = () => { tab = 'bms'; renderList(); };
  $('#tabFav').onclick = () => { tab = 'fav'; renderList(); };
  $('#viewBtn').onclick = async () => {
    state.view = tilesMode() ? 'list' : 'tiles';
    updateViewBtn();
    renderList();
    await saveState();
  };
  $('#favBtn').onclick = () => {
    if (!currentDoc) return;
    if (range && range.id) toggleFav('b', range.id); else toggleFav('d', currentDoc.id);
  };
  $('#syncBtn').onclick = sync;
  $('#settingsBtn').onclick = () => openSetup(true);
  $('#helpBtn').onclick = openHelp;
  $('#helpClose').onclick = closeHelp;
  $('#setupSave').onclick = saveSetup;
  $('#setupCancel').onclick = () => show('main');
  $('#backBtn').onclick = () => { if (fullMode && isWide()) toggleFull(); else history.back(); };   // im Vollbild: zurück zur geteilten Ansicht
  $('#zoomIn').onclick = () => setZoom((state.pageLock ? currentZoomFactor() : zoom) * 1.25);
  $('#wholeBtn').onclick = toggleWhole;
  $('#retBtn').onclick = returnToSec;
  flagTap($('#docTitle'), null, () => { const bm = range && allBms().find((x) => x.id === range.id); if (bm) flagMenu($('#docTitle'), bm, null, 'title'); });
  $('#fullBtn').onclick = toggleFull;
  setupDocDrop();
  setupCompare();
  setupFind();
  $('#mkBtn').onclick = showMkMenu;                     // Auswahl: Linie / Fenster / Freihand (auch zum Wechseln)
  $('#mkMenu').onclick = (e) => { const b = e.target.closest('[data-kind]'); if (b) startMark(b.dataset.kind); };
  $('#mkUndo').onclick = undoPoly;
  $('#pages').addEventListener('pointerdown', rectDown);
  $('#pages').addEventListener('pointermove', rectMove);
  $('#pages').addEventListener('pointerup', rectUp);
  $('#pages').addEventListener('pointercancel', () => { if (rectDrag && rectDrag.el) rectDrag.el.remove(); rectDrag = null; });
  $('#mkOk').onclick = confirmMark;
  setupMkLineDrag();
  $('#mkCancel').onclick = () => { if (remark) { stopMark(true); $('#mkBar').classList.add('hidden'); $('#mkBtn').classList.remove('on'); return cancelRemark(); } if (myMulti.parts.length || myMulti.editId) { if (window.confirm('Gesammelte Stellen verwerfen?')) dropMulti(); } else dropMulti(); };
  $('#pages').addEventListener('click', markClick, true);          // Markier-Modus: Tippen setzt Start/Ende
  $('#bmCancel').onclick = () => { closeBmDlg(); if (myMulti.parts.length || myMulti.editId) updateMark(); else stopMark(); };
  $('#bmMore').onclick = () => { bmDlgMore(); };
  $('#bmSave').onclick = bmDlgSave;
  $('#bmDel').onclick = async () => { const st = bmDlgState; if (st && st.ed && (await deleteMyBm(st.ed.id))) closeBmDlg(); };
  $('#pages').addEventListener('scroll', () => {
    if (!$('#pages')._raf) $('#pages')._raf = requestAnimationFrame(() => { $('#pages')._raf = 0; updateSlider(); if (mk) updateMark(); });
  }, { passive: true });
  $('#pages').addEventListener('click', pagesClick);
  $('#pages').addEventListener('pointerdown', areaDown);
  document.addEventListener('selectionchange', onSelectionChange);
  $('#selBtn').addEventListener('pointerdown', (e) => e.preventDefault());   // Markierung beim Tippen nicht verlieren
  $('#selBtn').onclick = commentSelection;
  $('#pages').addEventListener('scroll', () => $('#selBtn').classList.add('hidden'), { passive: true });
  $('#pages').addEventListener('pointermove', areaMove);
  $('#pages').addEventListener('pointerup', areaUp);
  $('#pages').addEventListener('pointercancel', areaUp);
  $('#noteBtn').onclick = () => toggleNotes();
  $('#placeCancel').onclick = () => { window.getSelection().removeAllRanges(); stopPlacing(true); };
  // Text-Modus: mit der Maus markiert → gleich kommentieren
  $('#pages').addEventListener('mouseup', () => { if (notePlacing === 'text') setTimeout(() => { if (notePlacing === 'text' && selectionToRects()) commentSelection(); }, 30); });
  $('#noteSave').onclick = saveNote;
  $('#noteCancel').onclick = closeNoteDlg;
  $('#noteDel').onclick = deleteNote;
  $('#noteDlg').addEventListener('click', (e) => { if (e.target.id === 'noteDlg') closeNoteDlg(); });
  const sl = $('#pgSlider');
  sl.addEventListener('input', () => { sliding = true; slideTo(); });
  sl.addEventListener('change', () => { slideTo(); setTimeout(() => { sliding = false; updateSlider(); }, 200); });
  sl.addEventListener('pointerup', () => setTimeout(() => { sliding = false; }, 250));
  // Abschnitts-Fahnen nur beim Bewegen zeigen, in Ruhe durchsichtig (damit sie den Text nicht verdecken)
  const pagesBox = $('#pages');
  let idleT = 0;
  const wake = () => {
    pagesBox.classList.add('moving');
    clearTimeout(idleT);
    idleT = setTimeout(() => pagesBox.classList.remove('moving'), 2500);
  };
  ['scroll', 'touchstart', 'touchmove', 'pointerdown', 'wheel'].forEach((ev) => pagesBox.addEventListener(ev, wake, { passive: true }));
  $('#zoomOut').onclick = () => setZoom((state.pageLock ? currentZoomFactor() : zoom) / 1.25);
  $('#lockBtn').onclick = togglePageLock;
  updateLockBtn();
  setupGestures();
  window.addEventListener('popstate', () => { if (!$('#viewer').classList.contains('hidden')) closeViewer(); });
  window.addEventListener('online', () => setTimeout(() => checkForUpdate('online'), 1500));
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkForUpdate('resume'); });
  window.addEventListener('focus', () => checkForUpdate('focus'));
  setInterval(() => { if (document.visibilityState !== 'hidden') checkForUpdate('timer'); }, (CFG.CHECK_SEC || 120) * 1000);
  let rs = 0;
  window.addEventListener('resize', () => {
    clearTimeout(rs);
    rs = setTimeout(() => {
      if (!viewerOpen()) return;
      const before = document.body.classList.contains('split');
      show('viewer');
      if (mk) placeMkLine();
      const pos = currentPos();
      if (pdf) layoutPages(0, pos ? { p: pos.p, y: pos.y } : null);
    }, 250);
  });
  setInterval(sync, CFG.AUTO_SYNC_MIN * 60 * 1000);
  // Jahreswechsel: Liste neu aufbauen, damit die Gültigkeit sofort stimmt (auch offline)
  let lastYear = new Date().getFullYear();
  setInterval(() => { const y = new Date().getFullYear(); if (y !== lastYear) { lastYear = y; renderList(); } }, 10 * 60 * 1000);

  // neu ermittelte Seitenzahlen speichern und in der Liste anzeigen
  setInterval(() => { if (pcDirty) { pcDirty = false; saveState(); if (!viewerOpen() || isWide()) renderListKeepScroll(); } }, 15000);
  $('#userInput').addEventListener('keydown', (e) => e.key === 'Enter' && saveSetup());
  $('#pinInput').addEventListener('keydown', (e) => e.key === 'Enter' && saveSetup());
  if (!(state.settings.user || state.settings.key)) { openSetup(false); return; }
  showUser();
  showUpdateBar();
  show('main');
  setTimeout(buildTextIndex, 8000);
  renderList();
  setStatus();
  sync();
}

start();
