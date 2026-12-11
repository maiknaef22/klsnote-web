// KLSnote – Tablet-App (nur Anzeige, offline-fähig)
const CFG = window.KLS_CONFIG;
const APP_VERSION = '0.24.0';   // Version der App (in config.js steht nur noch die Server-Adresse)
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
const canOpen = (d) => !!(d && (state.files[d.id] || webLazy()));
const missCls = (d) => (d && state.files[d.id] ? '' : webLazy() ? ' remote' : ' missing');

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
    const keep = new Set(idx.docs.map((d) => d.id));
    for (const id of Object.keys(state.files)) {
      if (!keep.has(id)) { await safeDelete(state.files[id].file); delete state.files[id]; }
    }

    state.index = { version: idx.version, docs: idx.docs, bookmarks: idx.bookmarks || [], categories: idx.categories || [] };
    state.lastSync = new Date().toISOString();
    await saveState();
    renderList();
    api({ action: 'done', version: idx.version || '' }).catch(() => {});
    syncNotes();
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
  if (need) $('#updGo').onclick = startAppUpdate;
}
function startAppUpdate() {
  const a = state.appUpdate; if (!a) return;
  const ov = document.createElement('div');
  ov.className = 'updov';
  ov.innerHTML = `<div class="card">
    <h2 style="margin-top:0">App aktualisieren auf ${esc(a.version)}</h2>
    <ol>
      <li>Auf <b>„Download starten“</b> tippen – der Browser lädt die neue App (${a.size || '?'} MB).</li>
      <li>Wenn der Download fertig ist: in der Benachrichtigung bzw. unter <b>Downloads</b> auf <b>KLSnote-${esc(a.version)}.apk</b> tippen.</li>
      <li><b>Aktualisieren / Installieren</b> bestätigen (beim ersten Mal ggf. „Aus dieser Quelle zulassen“).</li>
      <li>KLSnote wieder öffnen – Anmeldung, Favoriten und Dokumente bleiben erhalten.</li>
    </ol>
    <p class="msg" style="color:var(--muted)">Am besten im WLAN. Aktuelle Version: ${esc(APP_VERSION)}</p>
    <div class="row"><button class="secondary" id="updLater">Später</button><button id="updDl">Download starten</button></div></div>`;
  document.body.appendChild(ov);
  ov.querySelector('#updLater').onclick = () => ov.remove();
  ov.querySelector('#updDl').onclick = () => {
    // Download im Browser des Tablets öffnen (dieser lädt die APK herunter)
    const L = isNative && Cap.Plugins && Cap.Plugins.AppLauncher;
    if (L) L.openUrl({ url: a.url }).catch(() => { window.location.href = a.url; });
    else if (isNative) window.location.href = a.url;
    else window.open(a.url, '_blank');
    ov.querySelector('#updDl').textContent = 'Download gestartet …';
  };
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
  const secs = allBms().filter((b) => b.docId === d.id)
    .sort((a, b) => a.from - b.from || (a.fromY || 0) - (b.fromY || 0));
  const title = opts.name || d.title;
  const t = document.createElement('div');
  t.className = 'tile dtile' + missCls(d);
  t.dataset.doc = d.id;
  t.innerHTML = `
    <div class="tprev" ${have ? `data-file="${esc(f.file)}" data-page="1"` : ''}><span class="tnone">${have ? '…' : webLazy() ? '☁ antippen zum Öffnen' : 'noch nicht geladen'}</span></div>
    <div class="tmeta"><b title="${esc(d.title)}">${esc(title)}</b>${opts.ren ? '<button class="ren" title="Eigenen Namen geben">✏️</button>' : ''}${starHtml('d', d.id)}</div>
    <div class="tinfo">${opts.name ? esc(d.title) + ' · ' : ''}${esc(d.category || '')}</div>
    <div class="tinfo t2">${docInfo(d) || '&nbsp;'}</div>
    ${secs.length ? `<button class="tsecs">🔖 ${secs.length} Abschnitt${secs.length > 1 ? 'e' : ''} <span class="arr">▸</span></button>
      <div class="tseclist hidden">${secs.map((b) => `<div class="tsec${b.local ? ' local' : ''}" data-bm="${esc(b.id)}"><span>${bmIco(b)} ${esc(b.title)}</span><span class="pg">S. ${b.from}${b.to > b.from ? '–' + b.to : ''}</span></div>`).join('')}</div>` : ''}`;
  t.onclick = (e) => {
    if (e.target.closest('.ren')) { e.stopPropagation(); return renameFav('d', d.id, d.title); }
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
// global = zentral in der Verwaltung angelegt, lokal = nur auf diesem Tablet
const myBms = () => (state.myBm = state.myBm || []);
function allBms() {
  return [...(state.index.bookmarks || []), ...myBms().map((b) => ({ ...b, local: true }))];
}
const bmIco = (b) => (b && b.local ? '📍' : '🔖');
const bmTag = (b) => (b && b.local ? '<span class="loctag" title="Nur auf diesem Tablet">eigenes</span>' : '');
const pgText = (b) => `S. ${b.from}${b.to > b.from ? '–' + b.to : ''}`;

async function renameMyBm(id) {
  const b = myBms().find((x) => x.id === id);
  if (!b) return;
  const n = window.prompt('Name des Lesezeichens:', b.title);
  if (n === null || !n.trim()) return;
  b.title = n.trim();
  await saveState();
  refreshAfterBm();
  favToast('Name gespeichert');
}
async function deleteMyBm(id) {
  const b = myBms().find((x) => x.id === id);
  if (!b || !window.confirm(`Eigenes Lesezeichen „${b.title}“ löschen?`)) return;
  state.myBm = myBms().filter((x) => x.id !== id);
  favList('b').splice(0, favList('b').length, ...favList('b').filter((x) => x !== id));
  if (state.favNames) delete state.favNames['b:' + id];
  if (range && range.id === id && currentDoc) await openDoc(currentDoc);
  await saveState();
  refreshAfterBm();
  favToast('Lesezeichen gelöscht');
}
function refreshAfterBm() {
  renderListKeepScroll();
  if (pdf && viewerOpen() && !range) { const pos = currentPos(); layoutPages(0, pos ? { p: pos.p, y: pos.y } : null); }
}
/** Klick auf ✏️ / 🗑 eines eigenen Lesezeichens abfangen; true = erledigt */
function myBmClick(e, b) {
  if (!b || !b.local) return false;
  if (e.target.closest('.bmren')) { e.stopPropagation(); renameMyBm(b.id); return true; }
  if (e.target.closest('.bmdel')) { e.stopPropagation(); deleteMyBm(b.id); return true; }
  return false;
}
const myBmBtns = (b) => (b && b.local ? '<button class="bmren" title="Umbenennen">✏️</button><button class="bmdel" title="Löschen">🗑</button>' : '');

// ---- Anlegen im Dokument: Linie an den Anfang scrollen, „Anfang hier“, dann „Ende hier“
let mk = null;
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
      return { p: Number(el.dataset.n), y: Math.round((y0 + f * (y1 - y0)) * 1000) / 1000 };
    }
  }
  return last ? { p: Number(last.dataset.n), y: Number(last.dataset.y1 || 1) } : null;
}
const mkLineY = () => Math.round($('#pages').clientHeight * 0.3);
function placeMkLine() {
  const ln = $('#mkLine'), box = $('#pages');
  ln.style.top = (box.offsetTop + mkLineY()) + 'px';
}
function startMark() {
  if (!pdf || !currentDoc) return;
  mk = { step: 'from' };
  $('#mkLine').classList.remove('hidden');
  $('#mkBar').classList.remove('hidden');
  $('#mkBtn').classList.add('on');
  placeMkLine();
  updateMark();
}
function stopMark() {
  mk = null;
  $('#mkLine').classList.add('hidden');
  $('#mkBar').classList.add('hidden');
  $('#mkBtn').classList.remove('on');
}
function updateMark() {
  if (!mk) return;
  const p = posAt(mkLineY());
  const where = p ? `Seite ${p.p}` : '';
  $('#mkLine').dataset.label = mk.step === 'from' ? '▶ Anfang' : '■ Ende';
  $('#mkText').innerHTML = mk.step === 'from'
    ? `<b>Eigenes Lesezeichen:</b> Den Anfang an die rote Linie scrollen. <span class="mkpos">${where}</span>`
    : `<b>Anfang: Seite ${mk.from.p}</b> – jetzt das Ende an die Linie scrollen. <span class="mkpos">${where}</span>`;
  $('#mkOk').textContent = mk.step === 'from' ? 'Anfang hier' : 'Ende hier';
}
async function confirmMark() {
  if (!mk) return;
  const p = posAt(mkLineY());
  if (!p) return;
  if (mk.step === 'from') { mk.from = p; mk.step = 'to'; updateMark(); return; }
  let a = mk.from, b = p;
  if (b.p < a.p || (b.p === a.p && b.y < a.y)) [a, b] = [b, a];
  if (a.p === b.p && b.y - a.y < 0.02) b = { p: b.p, y: Math.min(1, a.y + 0.1) };
  const def = `${currentDoc.title} · S. ${a.p}${b.p > a.p ? '–' + b.p : ''}`;
  const n = window.prompt('Name für dein Lesezeichen (nur auf diesem Tablet):', def);
  if (n === null) return;                     // abgebrochen → weiter wählen möglich
  const bm = { id: 'L' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), docId: currentDoc.id,
    title: n.trim() || def, from: a.p, to: b.p, fromY: a.y, toY: b.y, created: new Date().toISOString() };
  myBms().push(bm);
  stopMark();
  await saveState();
  refreshAfterBm();
  favToast('📍 Eigenes Lesezeichen gespeichert');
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
  const sent = JSON.stringify(myNotes());
  try {
    const r = await apiPost({ action: 'notes', notes: myNotes() });
    if (noteKey() !== key) return;                     // inzwischen anderer Benutzer
    const local = myNotes();
    const map = {};
    (r.notes || []).forEach((n) => { map[n.id] = n; });
    local.forEach((n) => {
      const o = map[n.id];
      if (!o || String(n.updated) > String(o.updated)) map[n.id] = n;
      else if (String(n.updated) === String(o.updated)) map[n.id] = { ...n, ...o, w: o.w || n.w || 0, h: o.h || n.h || 0, rects: o.rects || n.rects, quote: o.quote || n.quote, share: o.share || '' };
    });
    const merged = Object.values(map);
    const shared = Array.isArray(r.shared) ? r.shared : sharedNotes();
    const changed = JSON.stringify(merged) !== JSON.stringify(local) || JSON.stringify(shared) !== JSON.stringify(sharedNotes());
    state.notes[key] = merged;
    state.shared[key] = shared;
    if (typeof r.prefix === 'string') state.settings.prefix = r.prefix;
    if (typeof r.canShare === 'boolean') state.settings.canShare = r.canShare;
    state.notesDirty = JSON.stringify(local) !== sent;   // während des Abgleichs Neues geschrieben → nochmals
    state.notesSyncedAt = Date.now();
    await saveState();
    if (changed) afterNotesChanged(true);
    else renderNotePanel();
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
      ${n.foreign ? `<div class="npauthor">📢 ${esc(authorLabel(n))}${n.share === 'prefix' ? ` <span class="npvis">nur ${esc(n.prefix || '')}</span>` : ''}</div>`
        : n.share ? `<div class="npauthor">📢 freigegeben ${esc(shareLabel(n))}</div>` : ''}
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
    <p class="nphint">${px ? `Deine Kommentare sind nur für dich sichtbar, ausser du gibst sie frei (📢, als <b>${esc(px)}</b>).` : 'Deine Kommentare sind nur für dich sichtbar'} – auf all deinen Geräten.<br>${state.notesDirty ? '⏳ Wird gesichert, sobald Internet da ist.' : state.notesSyncedAt ? '☁ Gesichert ' + esc(fmtDate(new Date(state.notesSyncedAt).toISOString())) : ''}</p>
    <p class="nphint">💡 Text kommentieren: Text im Dokument markieren (lange drücken bzw. mit der Maus ziehen) → <b>💬 Kommentieren</b>.</p>
    <div class="npadd"><button id="npAddArea">＋ Bereich</button><button id="npAddHere">＋ Stelle</button><button id="npAddDoc" class="secondary">＋ Dokument</button></div>
    <h4 class="npsec">Meine Kommentare</h4>
    ${list.length ? '' : '<p class="empty small">Noch keine eigenen Kommentare zu diesem Dokument.</p>'}
    <div class="nplist">${list.map(noteItem).join('')}</div>
    ${others.length ? `<h4 class="npsec pub">📢 Freigegebene Kommentare (${others.length})</h4><div class="nplist">${others.map(noteItem).join('')}</div>` : ''}`;
  pn.querySelector('.npclose').onclick = () => toggleNotes(false);
  $('#npAddHere').onclick = () => startPlacing('point');
  $('#npAddArea').onclick = () => startPlacing('area');
  $('#npAddDoc').onclick = () => editNote({ docId: currentDoc.id, p: 0, x: 0, y: 0 });
  pn.querySelectorAll('.npitem').forEach((el) => el.onclick = () => {
    const n = findNote(el.dataset.id);
    if (!n) return;
    if (n.p && $(`#pages .page[data-n="${n.p}"]`)) { scrollToPos(n.p, Math.max(0, n.y - 0.08)); flashPin(n.id); }
    else if (n.p && range) { toggleWhole().then(() => { scrollToPos(n.p, Math.max(0, n.y - 0.08)); flashPin(n.id); }); }
    if (!isWide()) toggleNotes(false);
    setTimeout(() => editNote(n), n.p ? 350 : 0);
  });
}
function startPlacing(mode) {
  notePlacing = mode || 'point';
  $('#pages').classList.add('placing');
  $('#pages').classList.toggle('placing-area', notePlacing === 'area');
  $('#placeHint span').textContent = notePlacing === 'area'
    ? '🖍 Mit dem Finger (oder der Maus) über den Textbereich ziehen, den du kommentieren willst. Vorher an die richtige Stelle scrollen.'
    : '💬 Tippe auf die Stelle im Dokument, wo der Kommentar hin soll.';
  $('#placeHint').classList.remove('hidden');
  $('#placeHint').style.top = ($('#viewer header').offsetHeight + 10) + 'px';
  if (!isWide()) $('#notePanel').classList.add('hidden');
}
function stopPlacing() {
  notePlacing = false;
  $('#pages').classList.remove('placing', 'placing-area');
  $('#placeHint').classList.add('hidden');
}
function pagesClick(e) {
  if (notePlacing !== 'point') return;
  const pg = e.target.closest('.page');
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
  const pages = [...$('#pages').querySelectorAll('.page')];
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
    const info = viewerOpen() && currentDoc && !notePlacing ? selectionToRects() : null;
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
  window.getSelection().removeAllRanges();
  const f = info.rects[0];
  editNote({ docId: currentDoc.id, p: f.p, x: f.x, y: f.y, rects: info.rects, quote: info.quote });
}

// ---- Textbereich aufziehen
let areaDrag = null;
function areaDown(e) {
  if (notePlacing !== 'area') return;
  const pg = e.target.closest('.page');
  if (!pg) return;
  e.preventDefault();
  const r = pg.getBoundingClientRect();
  const el = document.createElement('div');
  el.className = 'notearea temp';
  pg.appendChild(el);
  areaDrag = { pg, r, el, x0: (e.clientX - r.left) / r.width, y0: (e.clientY - r.top) / r.height, x1: 0, y1: 0 };
  areaDrag.x1 = areaDrag.x0; areaDrag.y1 = areaDrag.y0;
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
  for (const n of allNotesOf(currentDoc.id)) {
    const pub = n.foreign || n.share ? ' pub' : '';
    const icon = n.foreign || n.share ? '📢' : '💬';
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
  $('#noteWhere').textContent = n.p ? `${currentDoc ? currentDoc.title + ' · ' : ''}Seite ${n.p}${n.rects && n.rects.length && n.rects[n.rects.length - 1].p !== n.p ? '–' + n.rects[n.rects.length - 1].p : ''}${n.rects ? ' · markierter Text' : n.w ? ' · markierter Textbereich' : ''}` : `${currentDoc ? currentDoc.title + ' · ' : ''}ganzes Dokument`;
  $('#noteAuthor').textContent = ro ? `📢 ${authorLabel(n)} · ${shareLabel(n)}` : '';
  $('#noteAuthor').classList.toggle('hidden', !ro);
  $('#noteText').value = n.text || '';
  $('#noteText').readOnly = ro;
  $('#noteText').placeholder = px ? 'Dein Kommentar …' : 'Dein Kommentar … (nur für dich sichtbar)';
  // Freigabe nur für Benutzer mit Präfix
  const share_ = !ro && !!px;
  $('#noteShareRow').classList.toggle('hidden', !share_);
  if (share_) {
    $('#noteShare').innerHTML = `<option value="">🔒 Nur für mich</option><option value="all">📢 Für alle mit diesem Dokument</option><option value="prefix">🔐 Nur für ${esc(px)}</option>`;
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
function closeNoteDlg() { $('#noteDlg').classList.add('hidden'); noteEditing = null; }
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
  favToast(share ? '📢 Kommentar gespeichert und freigegeben' : '💬 Kommentar gespeichert');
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
  sl.min = pages[0]; sl.max = pages[pages.length - 1]; sl.step = 1;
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
  const byDoc = Object.fromEntries(visibleDocs().map((d) => [d.id, d]));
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
    row.innerHTML = `<span class="ico">📄</span><div class="t">${esc(nm || d.title)}<div class="p">${nm ? esc(d.title) + ' · ' : ''}${esc(d.category || '')}${inf ? ' · ' + inf : ''}</div></div>` +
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
  for (const b of allBms()) (secs[b.docId] = secs[b.docId] || []).push(b);
  Object.values(secs).forEach((a) => a.sort((x, y) => x.from - y.from || (x.fromY || 0) - (y.fromY || 0) || x.title.localeCompare(y.title, 'de')));
  const secHit = (d) => q && (secs[d.id] || []).some((b) => b.title.toLowerCase().includes(q));
  const docs = visibleDocs().filter((d) =>
    !q || d.title.toLowerCase().includes(q) || d.path.toLowerCase().includes(q) || d.category.toLowerCase().includes(q) || secHit(d));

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
  const bySort = (a, b) => sortKey(a.sort) - sortKey(b.sort) || a.name.localeCompare(b.name, 'de');
  const total = (n) => n.docs.length + n.kids.reduce((s, k) => s + total(k), 0);

  const addDocRow = (parent, d) => {
    const have = !!state.files[d.id];
    const row = document.createElement('div');
    row.className = 'doc' + missCls(d);
    row.dataset.doc = d.id;
    const s = secs[d.id] || [];
    const open = s.length && (expanded.has(d.id) || secHit(d));
    const info = docInfo(d);
    row.innerHTML = `<span class="ico">📄</span><div class="t">${esc(d.title)}${info ? `<div class="p">${info}</div>` : ''}</div>` +
      (s.length ? `<button class="exp${open ? ' open' : ''}" title="Abschnitte anzeigen">${s.length} Abschnitt${s.length > 1 ? 'e' : ''} <span class="arr">▸</span></button>` : '') +
      starHtml('d', d.id);
    row.onclick = (e) => {
      if (starClick(e, 'd', d.id)) return;
      if (e.target.closest('.exp')) {                 // auf-/zuklappen
        if (expanded.has(d.id)) expanded.delete(d.id); else expanded.add(d.id);
        return renderList();
      }
      canOpen(d) ? openDoc(d) : alert('Dieses Dokument ist noch nicht auf dem Gerät. Bitte synchronisieren.');
    };
    parent.appendChild(row);
    if (open) {
      for (const b of s) {
        const r = document.createElement('div');
        const hit = q && b.title.toLowerCase().includes(q);
        r.className = 'doc secrow' + missCls(d) + (hit ? ' hit' : '') + (b.local ? ' local' : '');
        r.dataset.doc = d.id; r.dataset.bm = b.id;
        r.innerHTML = `<span class="ico">${b.local ? '📍' : '↳'}</span><div class="t">${esc(b.title)} ${bmTag(b)}</div><span class="pg">${pgText(b)}</span>` + starHtml('b', b.id);
        r.onclick = (e) => { if (starClick(e, 'b', b.id)) return; canOpen(d) ? openDoc(d, b)
          : alert('Dieses Dokument ist noch nicht auf dem Gerät. Bitte synchronisieren.'); };
        parent.appendChild(r);
      }
    }
  };

  const topCount = roots.filter((r) => total(r)).length;
  const addNode = (parent, n, level) => {
    if (!total(n)) return;                               // leere Kategorien ausblenden
    const det = document.createElement('details');
    det.className = 'cat lvl' + level;
    det.open = !!q || openCats.has(n.id) || (!openCats.size && level === 1 && topCount <= 3);
    det.innerHTML = `<summary><span class="cname">${esc(n.name)}</span><span class="count">${total(n)}</span></summary>`;
    det.addEventListener('toggle', () => { if (det.open) openCats.add(n.id); else openCats.delete(n.id); saveOpen(); });
    const body = document.createElement('div');
    body.className = 'catbody';
    n.kids.sort(bySort).forEach((k) => addNode(body, k, level + 1));
    const sorted = n.docs.sort((a, b) => sortKey(a.sort) - sortKey(b.sort) || a.title.localeCompare(b.title, 'de'));
    if (tilesMode() && sorted.length) {
      const grid = document.createElement('div');
      grid.className = 'tiles intree';
      sorted.forEach((d) => grid.appendChild(docTile(d)));
      body.appendChild(grid);
    } else sorted.forEach((d) => addDocRow(body, d));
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
  const byDoc = Object.fromEntries(visibleDocs().map((d) => [d.id, d]));
  const match = (b) => !q || (b.title + ' ' + (b.category || '') + ' ' + (byDoc[b.docId] ? byDoc[b.docId].title : '')).toLowerCase().includes(q);
  const glob = (state.index.bookmarks || []).filter((b) => byDoc[b.docId]);
  const mine = myBms().map((b) => ({ ...b, local: true })).filter((b) => byDoc[b.docId]);
  const gItems = glob.filter(match), mItems = mine.filter(match);
  const list = $('#list');
  list.innerHTML = '';
  if (q && !gItems.length && !mItems.length) { list.innerHTML = '<p class="empty">Keine Treffer.</p>'; return; }
  const sortKey = (v) => (v === null || v === undefined ? 1e9 : v);

  const row = (b) => {
    const d = byDoc[b.docId];
    const have = d && state.files[d.id];
    const r = document.createElement('div');
    r.className = 'doc' + missCls(d) + (b.local ? ' local' : '');
    r.dataset.bm = b.id;
    r.innerHTML = `<span class="ico">${bmIco(b)}</span><div class="t">${esc(b.title)}${d ? `<div class="p">${esc(d.title)}</div>` : ''}</div>` +
      `<span class="pg">${pgText(b)}</span>` + myBmBtns(b) + starHtml('b', b.id);
    r.onclick = (e) => { if (starClick(e, 'b', b.id) || myBmClick(e, b)) return; canOpen(d) ? openDoc(d, b)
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
      x.from - y.from || (x.fromY || 0) - (y.fromY || 0) || sortKey(x.sort) - sortKey(y.sort) || x.title.localeCompare(y.title, 'de');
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
    if (tilesMode() && arr.length) {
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

  // eigene Lesezeichen (nur dieses Tablet)
  if (mItems.length || !q) {
    const body = block('mine', '📍 Meine Lesezeichen', 'nur auf diesem Tablet', mItems.length);
    if (!mItems.length) body.innerHTML = '<p class="empty small">Noch keine eigenen Lesezeichen.<br>Öffne ein Dokument und tippe oben auf <b>📍+</b>, um einen Bereich zu markieren.</p>';
    else addTree(body, mItems, 'bmm:');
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
  const out = allBms().filter((b) => b.docId === docId)
    .sort((a, b) => a.from - b.from || (a.fromY || 0) - (b.fromY || 0) || a.title.localeCompare(b.title, 'de'))
    .map((b, i) => ({ ...b, color: SEC_COLORS[i % SEC_COLORS.length], level: 0 }));
  out.forEach((b, i) => {
    const st = b.from + (b.fromY || 0);
    b.level = out.slice(0, i).filter((o) => o.to + (o.toY == null ? 1 : o.toY) > st).length;
  });
  return out;
}

function addSecBoxes(div, p, secs) {
  for (const b of secs) {
    if (p < b.from || p > b.to) continue;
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
      lab.onclick = (ev) => { ev.stopPropagation(); openDoc(currentDoc, b); };
      box.appendChild(lab);
    }
    div.appendChild(box);
  }
}

function renderLegend() {
  const lg = $('#legend');
  const secs = currentDoc ? docSections(currentDoc.id) : [];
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

function scrollToPos(p, y) {
  const box = $('#pages');
  const el = box.querySelector(`.page[data-n="${p}"]`);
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

async function openDoc(d, bm) {
  let f = state.files[d.id];
  if (!f && webLazy()) {
    if (isWide() || viewerOpen()) { show('viewer'); $('#pages').innerHTML = `<p class="empty" style="color:#fff">Lade „${esc(d.title)}“ …</p>`; }
    f = await fetchDoc(d);
    if (f) renderListKeepScroll();
  }
  if (!f) return;
  const fromSearch = !!(hl && !bm && ftQuery);
  if (!fromSearch) hl = null;
  stopMark();
  stopPlacing();
  const same = currentDoc && currentDoc.id === d.id && pdf;   // Abschnitt im bereits offenen Dokument
  currentDoc = d;
  range = bm ? { id: bm.id, title: bm.title, from: bm.from, to: bm.to, fromY: bm.fromY || 0, toY: bm.toY == null ? 1 : bm.toY } : null;
  fullRange = range;
  $('#wholeBtn').classList.toggle('hidden', !range);
  $('#wholeBtn').textContent = 'Ganzes Dokument';
  $('#docTitle').textContent = bm
    ? `${bm.local ? '📍' : '🔖'} ${bm.title} · ${pgText(bm)}`
    : d.title;
  updateFavBtn();
  if (same) { zoom = 1; await layoutPages(0, fromSearch ? { p: hl.p, y: Math.max(0, hl.y - 0.1) } : null); markSelected(); return; }
  const wasOpen = viewerOpen();
  // vorheriges Dokument freigeben (im geteilten Bildschirm bleibt die Ansicht offen)
  observer && observer.disconnect();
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
    await layoutPages(0, fromSearch ? { p: hl.p, y: Math.max(0, hl.y - 0.1) } : null);
  } catch (e) {
    $('#pages').innerHTML = `<p class="empty" style="color:#fff">Dokument konnte nicht geöffnet werden.<br>${esc(e.message)}</p>`;
  }
}

async function layoutPages(keepPos = 0, jumpTo = null) {
  const box = $('#pages');
  observer && observer.disconnect();
  box.innerHTML = '';
  const from = range ? Math.min(Math.max(1, range.from), pdf.numPages) : 1;
  const to = range ? Math.min(Math.max(from, range.to), pdf.numPages) : pdf.numPages;
  const first = await pdf.getPage(from);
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

  for (let n = from; n <= to; n++) {
    const div = document.createElement('div');
    div.className = 'page';
    div.dataset.n = n;
    // Abschnitt kann mitten auf einer Seite beginnen/enden → Seite zuschneiden
    const y0 = range && n === from ? range.fromY || 0 : 0;
    const y1 = range && n === to ? (range.toY == null ? 1 : range.toY) : 1;
    div.dataset.y0 = y0;
    div.dataset.y1 = y1;
    div.style.width = width + 'px';
    div.style.height = Math.round(width * base.height / base.width * (y1 - y0)) + 'px';
    if (secs.length) addSecBoxes(div, n, secs);
    addNotePins(div, n);
    box.appendChild(div);
    if (range) {
      const lbl = document.createElement('div');
      lbl.className = 'pagelabel';
      lbl.textContent = 'Seite ' + n;
      box.appendChild(lbl);
    }
    observer.observe(div);
  }
  if (keepPos) box.scrollTop = keepPos * box.scrollHeight;
  if (jumpTo) scrollToPos(jumpTo.p, jumpTo.y);     // zu einer Stelle springen (Seite + Anteil)
  setupSlider();
  updateNoteBtn();
  renderNotePanel();
  box.classList.add('moving');
  clearTimeout(box._idle); box._idle = setTimeout(() => box.classList.remove('moving'), 3000);
}

async function renderPage(div) {
  if (div.dataset.done) return;
  div.dataset.done = '1';
  const page = await pdf.getPage(+div.dataset.n);
  const w = parseFloat(div.style.width);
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
  div.style.height = Math.round(fullH * (y1 - y0)) + 'px';
  div.appendChild(c);
  await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
  addTextLayer(div, page, w, fullH, y0).catch(() => {});
  if (hl) markHits(div, page, w).catch(() => {});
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
    $('#docTitle').textContent = `🔖 ${range.title} · S. ${range.from}${range.to > range.from ? '–' + range.to : ''}`;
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
  $('#appVer').textContent = (isNative ? 'App-Version ' : 'Browser-Version ') + APP_VERSION;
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
  $('#setupSave').onclick = saveSetup;
  $('#setupCancel').onclick = () => show('main');
  $('#backBtn').onclick = () => { if (fullMode && isWide()) toggleFull(); else history.back(); };   // im Vollbild: zurück zur geteilten Ansicht
  $('#zoomIn').onclick = () => setZoom((state.pageLock ? currentZoomFactor() : zoom) * 1.25);
  $('#wholeBtn').onclick = toggleWhole;
  $('#fullBtn').onclick = toggleFull;
  $('#mkBtn').onclick = () => (mk ? stopMark() : startMark());
  $('#mkOk').onclick = confirmMark;
  $('#mkCancel').onclick = stopMark;
  $('#pages').addEventListener('scroll', () => {
    if (mk) updateMark();
    if (!$('#pages')._raf) $('#pages')._raf = requestAnimationFrame(() => { $('#pages')._raf = 0; updateSlider(); });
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
  $('#placeCancel').onclick = stopPlacing;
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
