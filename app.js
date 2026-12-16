import { config } from './config.js';
import {
  GROUPS, PROJECT_TYPES, clientFolderName, extOf, prefixFor, buildName, nextNumber, renumberIfTaken, typeToken, clientToken,
} from './names.js';
import { isNoAccess, isMissingScope, NO_DRIVE_BOX, preloadSignIn } from './drive.js';

const params = new URLSearchParams(location.search);
const demo = params.has('demo');
const LOG_KEY = 'sdh-sorter-log';
const LABELS_KEY = 'sdh-sorter-labels'; // + ":" + the signed-in email; per tab (sessionStorage)
const ROOT_NAME = 'SDH Project Photos';
const NEW = '__new';

const $ = (sel, el = document) => el.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const state = {
  be: null,
  user: null,
  cwd: [],
  folders: [],
  files: [],
  others: [],
  selected: new Set(),
  anchor: null,
  staged: new Map(), // file id -> { file, a }
  hideLabeled: false, // "Hide labeled": labeled photos leave the grid so only the ones left to sort show
  mode: 'finished',
  clientId: '',
  newName: '',
  newAddr: '',
  version: 'web',
  type: PROJECT_TYPES[0],
  otherType: '',
  conId: '',
  conNew: '',
  hoverCat: null,
  clients: [],
  targets: [],
  busy: false,
};
let cards = new Map();

// While photos move (or Undo runs) Sign out is off, so the batch can finish and be logged for Undo.
function setBusy(on) {
  state.busy = on;
  const b = $('#signoutBtn');
  b.disabled = on;
  b.title = on ? 'Wait until the photos finish moving' : '';
}

function say(msg) { $('#status').textContent = msg; }

/* ---------- log (for undo) ---------- */
// Returns null when storage cannot be read, so getLog knows to fall back to the copy in memory.
function readLog() {
  try {
    const log = JSON.parse(localStorage.getItem(LOG_KEY) || '[]');
    return Array.isArray(log) ? log : null;
  } catch { return null; }
}
function writeLog(log) {
  try { localStorage.setItem(LOG_KEY, JSON.stringify(log.slice(0, 20))); return true; } catch { return false; /* storage blocked: undo just won't survive a reload */ }
}
let memoryLog = null;
let storageBad = false;
// Read storage every time, so a batch saved by another tab is never lost.
const getLog = () => {
  const stored = readLog();
  if (stored && !storageBad) return stored;
  return memoryLog ?? stored ?? [];
};
const setLog = (log) => {
  memoryLog = log.slice(0, 20);
  storageBad = !writeLog(memoryLog);
};

/* ---------- labels not moved yet (kept for this tab, so a reload or a new sign-in does not lose them) ---------- */
const labelsKey = () => `${LABELS_KEY}:${state.user?.email || ''}`;
function saveLabels() {
  if (!state.user) return;
  try {
    if (state.staged.size) sessionStorage.setItem(labelsKey(), JSON.stringify([...state.staged.values()]));
    else sessionStorage.removeItem(labelsKey());
  } catch { /* storage blocked or full: labels just won't survive a reload */ }
}
function restoreLabels() {
  let list;
  try { list = JSON.parse(sessionStorage.getItem(labelsKey()) || '[]'); } catch { return 0; }
  if (!Array.isArray(list)) return 0;
  let n = 0;
  for (const s of list) {
    if (s?.file?.id && s.file.parent && s.a?.kind) { state.staged.set(s.file.id, s); n += 1; }
  }
  return n;
}

// Plain words when Drive refuses because this account has no access (wrong Google account, or not shared).
function plainError(e, what = 'this folder') {
  if (isMissingScope(e)) return NO_DRIVE_BOX;
  if (!isNoAccess(e)) return e.message;
  return `This Google account (${state.user?.email || 'unknown'}) cannot open ${what} in Drive. Sign out, then sign in with the account SDH Project Photos is shared with, or ask the folder's owner to share it with this account.`;
}

/* ---------- start up ---------- */
async function boot() {
  $('#signinBtn').addEventListener('click', () => { if ($('#signinBtn').getAttribute('aria-disabled') !== 'true') onSignIn(); });
  if (!demo && !config.CLIENT_ID) {
    $('#setupNote').hidden = false;
    $('#signinBtn').disabled = true;
  } else if (!demo) {
    preloadSignIn();
  }
  if (demo) {
    $('#demoBanner').hidden = false;
    await onSignIn();
  }
}

let signSeq = 0; // bumps on every sign-in and sign-out, so a sign-in still loading steps aside after either

// While a sign-in runs, the button says so and cannot start a second one (a second Google window would win the race).
// aria-disabled, not disabled: a disabled button would drop keyboard focus to the top of the page.
function signingIn(on) {
  const btn = $('#signinBtn');
  btn.setAttribute('aria-disabled', String(on));
  btn.textContent = on ? 'Signing in…' : 'Sign in with Google';
  $('#signinStatus').textContent = on ? 'Signing in…' : ''; // the status line in #app is hidden on this screen
}

async function onSignIn() {
  const mine = ++signSeq;
  const stale = () => mine !== signSeq;
  signingIn(true);
  $('#signinError').hidden = true;
  state.staged = new Map();
  state.selected.clear();
  try {
    const be = demo
      ? (await import('./mock.js')).createMockBackend()
      : (await import('./drive.js')).createDriveBackend();
    if (stale()) return;
    state.be = be;
    const user = await be.signIn();
    if (stale()) return;
    state.user = user;
    const kept = restoreLabels();
    $('#signin').hidden = true;
    $('#app').hidden = false;
    $('#who').textContent = state.user.email;
    $('#who').title = state.user.email;
    let start;
    try {
      await loadLists();
      if (stale()) return;
      start = await startPath();
      if (stale()) return;
    } catch (e) {
      throw new Error(plainError(e, 'the SDH Project Photos folders'));
    }
    renderPanel();
    await openPath(start, { push: 'replace' });
    if (stale()) return;
    refreshUndo();
    if (kept) say(`${kept} photo${kept === 1 ? '' : 's'} still labeled from before. Press Move when ready.`);
  } catch (e) {
    if (stale()) return; // signed out (or signing in again) meanwhile: this answer no longer matters
    $('#signin').hidden = false;
    $('#app').hidden = true;
    const el = $('#signinError');
    el.textContent = e.message;
    el.hidden = false;
  } finally {
    if (!stale()) signingIn(false);
  }
}

function onSignOut() {
  if (state.busy) return;
  const n = state.staged.size;
  if (n && !window.confirm(`${n} photo${n === 1 ? ' is' : 's are'} labeled but not moved yet. Sign out anyway? Those labels will be dropped.`)) return;
  state.staged.clear();
  saveLabels();
  try { state.be?.signOut?.(); } catch { /* already signed out at Google's end */ }
  loadSeq += 1; // a folder still loading must not draw into the next session
  signSeq += 1; // nor a sign-in still loading
  signingIn(false);
  state.be = null;
  state.user = null;
  state.cwd = [];
  state.folders = [];
  state.files = [];
  state.others = [];
  state.selected.clear();
  state.anchor = null;
  // The next person starts with a clean panel: the last client, type and project may not even exist for them.
  Object.assign(state, { mode: 'finished', clientId: '', newName: '', newAddr: '', type: PROJECT_TYPES[0], otherType: '', conId: '', conNew: '', hoverCat: null, hideLabeled: false });
  cards = new Map();
  if ($('#review').open) $('#review').close();
  if ($('#preview').open) $('#preview').close();
  notice('');
  $('#grid').innerHTML = '';
  $('#who').textContent = '';
  $('#app').hidden = true;
  $('#signin').hidden = false;
  $('#signinError').hidden = true;
  say('Signed out.');
}

// The folder in the address (#f=ID) if it is inside SDH Project Photos, else the usual start folder.
async function startPath() {
  const want = folderInHash();
  if (want && want !== config.START_FOLDER_ID) {
    try {
      const chain = await pathTo(want);
      if (chain[0]?.id === config.ROOT_FOLDER_ID) return chain;
    } catch (e) {
      if (!isNoAccess(e)) throw e; // a lost connection is not "that folder is gone"
    }
    notice('The folder in the link could not be opened (it is gone, not shared with you, or outside SDH Project Photos), so the start folder is shown.');
  }
  return pathTo(config.START_FOLDER_ID);
}

// One visible line above the photos; cleared by the next folder opened.
function notice(text) {
  const el = $('#notice');
  el.textContent = text;
  el.hidden = !text;
}

async function loadLists() {
  const root = await state.be.listFolder(config.SORTED_FOLDER_ID);
  const isClient = (f) => !config.NOT_CLIENTS.includes(f.name) && !f.name.startsWith(config.NOT_CLIENT_PREFIX);
  const names = new Set(root.folders.filter(isClient).map((f) => f.name));
  const printsId = root.folders.find((f) => f.name === config.PRINTS_NAME)?.id;
  if (printsId) (await state.be.listFolder(printsId)).folders.filter(isClient).forEach((f) => names.add(f.name));
  state.clients = [...names].sort((a, b) => a.localeCompare(b));
  const unfinishedId = await state.be.findChild(config.ROOT_FOLDER_ID, config.UNFINISHED_NAME);
  state.targets = unfinishedId ? (await state.be.listFolder(unfinishedId)).folders : [];
}

async function pathTo(id) {
  const chain = [];
  let cur = id;
  for (let i = 0; i < 30 && cur; i += 1) { // deep enough for any real folder; stops a loop of bad parents
    const info = await state.be.folderInfo(cur);
    chain.unshift({ id: info.id, name: info.name });
    if (info.id === config.ROOT_FOLDER_ID) break;
    cur = info.parent;
  }
  return chain;
}

/* ---------- browsing ---------- */
// Each folder gets its own browser history entry and address (#f=ID), so Back and Forward move between folders
// and a reload opens the same folder again.
const folderInHash = () => new URLSearchParams(location.hash.slice(1)).get('f');
const urlFor = (id) => `${location.pathname}${location.search}#f=${encodeURIComponent(id)}`;

// push: true adds a history entry, 'replace' rewrites the current one, false leaves history alone (Back/Forward).
// gesture: opened by a click, so a sign-in about to run out can be renewed while Google may still open its window.
async function openPath(cwd, { push = true, gesture = false } = {}) {
  state.cwd = cwd;
  const id = cwd[cwd.length - 1].id;
  const entry = { cwd: cwd.map(({ id: i, name }) => ({ id: i, name })) };
  try {
    if (push === 'replace' || (push && history.state?.cwd?.at(-1)?.id === id)) history.replaceState(entry, '', urlFor(id));
    else if (push) history.pushState(entry, '', urlFor(id));
  } catch { /* history blocked (rare sandboxed frames): browsing still works */ }
  if (push !== 'replace') notice('');
  return loadFolder({ gesture });
}

let loadSeq = 0;

// Returns true when the folder loaded, false when it did not (the error is shown in the grid).
// An older load that a newer click has replaced quietly steps aside and counts as fine.
async function loadFolder({ gesture = false } = {}) {
  const mine = ++loadSeq;
  // Must run before the first await so it still counts as part of the click.
  const renewing = gesture ? state.be.ready?.() : null;
  const here = state.cwd[state.cwd.length - 1];
  $('#grid').innerHTML = '<p class="empty">Loading photos…</p>';
  try {
    await renewing;
    const { folders, files, others } = await state.be.listFolder(here.id);
    if (mine !== loadSeq) return true;
    state.folders = folders;
    state.files = files;
    state.others = others || [];
  } catch (e) {
    if (mine !== loadSeq) return true;
    state.folders = [];
    state.files = [];
    state.others = [];
    state.selected.clear();
    state.anchor = null;
    cards = new Map();
    renderCrumbs();
    syncAll();
    $('#grid').innerHTML = `<p class="empty error">${esc(plainError(e))}</p>`;
    return false;
  }
  state.selected.clear();
  state.anchor = null;
  if ($('#preview').open) $('#preview').close();
  state.version = state.cwd.some((c) => /print/i.test(c.name)) ? 'print' : 'web';
  renderCrumbs();
  renderGrid();
  syncAll();
  return true;
}

function renderCrumbs() {
  $('#crumbs').innerHTML = state.cwd
    .map((c, i) => {
      const last = i === state.cwd.length - 1;
      return `${i ? '<span class="sep" aria-hidden="true">/</span>' : ''}<button type="button" data-i="${i}"${last ? ' aria-current="page"' : ''}>${esc(c.name)}</button>`;
    })
    .join('');
  const kids = state.folders;
  $('#subfolders').innerHTML = kids.length
    ? kids.map((f) => `<button type="button" data-id="${esc(f.id)}">${esc(f.name)}</button>`).join('')
    : '';
}

let thumbFails = 0; // previews that would not load in the folder on screen

function renderGrid() {
  thumbFails = 0;
  const grid = $('#grid');
  const pickMode = !state.files.length && state.folders.length > 0;
  $('#subfolders').classList.toggle('off', pickMode);
  if (!state.files.length) {
    grid.innerHTML = pickMode
      ? `<div class="pick"><h2>Pick a folder to sort</h2><p>No photos right here. Choose a folder below to open it.</p><div class="pickgrid">${state.folders.map((f) => `<button type="button" data-id="${esc(f.id)}">${esc(f.name)}</button>`).join('')}</div></div>`
      : '<p class="empty">No photos in this folder.</p>';
    cards = new Map();
    return;
  }
  grid.innerHTML = state.files.map((f) => `
    <div class="tile"><button type="button" class="photo" data-id="${esc(f.id)}" title="${esc(f.name)}" aria-pressed="false">
      ${f.thumb
    ? `<img src="${esc(f.thumb)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
    : `<span class="nothumb">${esc(extOf(f.name).toUpperCase() || 'FILE')}</span>`}
      <span class="check" aria-hidden="true"></span>
      <span class="fname">${esc(f.name)}</span>
      <span class="tag" hidden></span>
    </button><div class="acts">${f.mimeType?.startsWith('video/') && f.link
    ? `<a class="open" href="${esc(f.link)}" target="_blank" rel="noopener" title="Open or download in Google Drive" aria-label="Open ${esc(f.name)} in Drive (new tab)">Open in Drive</a>`
    : ''}<button type="button" class="zoom" data-zoom="${esc(f.id)}" title="See it bigger" aria-label="See ${esc(f.name)} bigger"><svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><circle cx="6.5" cy="6.5" r="4.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M10 10l4 4" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg></button></div></div>`).join('');
  cards = new Map([...grid.querySelectorAll('.photo')].map((el) => [el.dataset.id, el]));
  state.files.forEach((f) => updateCard(f.id));
}

function labelOf(a) {
  if (a.kind === 'unknown') return 'Unknown';
  if (a.kind === 'construction') return `Construction`;
  return `${a.root ? 'Print · ' : ''}${a.cat.folder}`;
}

function updateCard(id) {
  const el = cards.get(id);
  if (!el) return;
  const sel = state.selected.has(id);
  el.classList.toggle('sel', sel);
  el.setAttribute('aria-pressed', String(sel));
  const s = state.staged.get(id);
  el.classList.toggle('done', !!s);
  if (s) el.dataset.kind = s.a.kind; else delete el.dataset.kind;
  const tag = $('.tag', el);
  tag.hidden = !s;
  tag.textContent = s ? labelOf(s.a) : '';
  tag.title = tag.textContent;
  el.parentElement.hidden = !shownHere(id);
}

// False for a photo "Hide labeled" keeps out of sight. Selecting, Select all and the preview skip those, so a photo
// nobody can see is never relabeled by accident.
const shownHere = (id) => !(state.hideLabeled && state.staged.has(id));

function refreshSelection() {
  cards.forEach((_, id) => updateCard(id));
  syncAll();
}

/* ---------- panel ---------- */
function renderPanel() {
  const modes = [['finished', 'Finished home'], ['construction', 'Construction'], ['unknown', 'Unknown']];
  let body = '';
  if (state.mode === 'finished') {
    body = `
      <div class="field">
        <span class="lbl" id="verLbl">Version</span>
        <div class="chips" role="group" aria-labelledby="verLbl">
          <button type="button" data-version="web" aria-pressed="false">Standard</button>
          <button type="button" data-version="print" aria-pressed="false">Print (high quality)</button>
        </div>
      </div>
      <div class="field">
        <label for="clientSel">Client-house</label>
        <select id="clientSel">
          <option value="">Choose a client-house…</option>
          ${state.clients.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('')}
          <option value="${NEW}">New client-house…</option>
        </select>
      </div>
      <div class="two" id="newClient" hidden>
        <input id="newName" placeholder="Client name" aria-label="Client name" autocomplete="off">
        <input id="newAddr" placeholder="Address" aria-label="Address" autocomplete="off">
      </div>
      <div class="field">
        <span class="lbl" id="typeLbl">Project type</span>
        <div class="chips" role="group" aria-labelledby="typeLbl">
          ${[...PROJECT_TYPES, 'Other'].map((t) => `<button type="button" data-type="${esc(t)}" aria-pressed="false">${esc(t)}</button>`).join('')}
        </div>
        <input id="otherType" placeholder="Project type, like Guest House" aria-label="Project type" hidden autocomplete="off">
      </div>
      ${Object.entries(GROUPS).map(([group, cats]) => `
        <div class="catgroup">
          <h3>${group}</h3>
          <div class="cats">
            ${cats.map((c) => `<button type="button" data-group="${group}" data-folder="${esc(c.folder)}">${esc(c.folder)}</button>`).join('')}
          </div>
        </div>`).join('')}
      <p class="hint" id="hint"></p>`;
  } else if (state.mode === 'construction') {
    body = `
      <div class="field">
        <label for="conSel">Project folder in ${esc(config.UNFINISHED_NAME)}</label>
        <select id="conSel">
          <option value="">Choose a project…</option>
          ${state.targets.map((t) => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join('')}
          <option value="${NEW}">New project folder…</option>
        </select>
        <input id="conNew" placeholder="Client – Address" aria-label="New project folder name" hidden autocomplete="off">
      </div>
      <p class="hint">Construction photos keep their current file names.</p>
      <button type="button" class="primary" id="conGo">Send to ${esc(config.UNFINISHED_NAME)}</button>`;
  } else {
    body = `
      <p class="hint">Not sure where these belong? Mark them unknown. They stay where they are and nothing gets renamed or moved.</p>
      <button type="button" class="primary" id="unkGo">Mark as unknown</button>`;
  }

  $('#panel').innerHTML = `
    <div class="count" id="count"></div>
    <div class="receipt" id="receipt" aria-live="polite"></div>
    <div class="seg" role="group" aria-label="Kind of photo">
      ${modes.map(([m, t]) => `<button type="button" data-mode="${m}" aria-pressed="${state.mode === m}">${t}</button>`).join('')}
    </div>
    ${body}
    <button type="button" class="ghost" id="unlabel" hidden>Remove label from selected</button>`;

  if (state.mode === 'finished') {
    $('#clientSel').value = state.clientId;
    $('#newName').value = state.newName;
    $('#newAddr').value = state.newAddr;
    $('#otherType').value = state.otherType;
  } else if (state.mode === 'construction') {
    $('#conSel').value = state.conId;
    $('#conNew').value = state.conNew;
  }
  syncPanel();
}

function clientFolder() {
  if (state.clientId === NEW) {
    return state.newName.trim() && state.newAddr.trim() ? clientFolderName(state.newName, state.newAddr) : null;
  }
  return state.clientId || null;
}

function projectType() {
  if (state.type === 'Other') return state.otherType.trim() || null;
  return state.type;
}

function conTarget() {
  if (state.conId === NEW) return state.conNew.trim() || null;
  return state.targets.find((t) => t.id === state.conId)?.name || null;
}

function syncPanel() {
  const n = state.selected.size;
  const count = $('#count');
  if (!count) return;
  count.textContent = n ? `${n} photo${n === 1 ? '' : 's'} selected` : 'Select photos to label them';

  const anyStaged = [...state.selected].some((id) => state.staged.has(id));
  $('#unlabel').hidden = !anyStaged;

  if (state.mode === 'finished') {
    $('#newClient').hidden = state.clientId !== NEW;
    $('#otherType').hidden = state.type !== 'Other';
    document.querySelectorAll('[data-version]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.version === state.version)));
    document.querySelectorAll('[data-type]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.type === state.type)));
    const ready = !!clientFolder() && !!projectType();
    if (!n || !ready) state.hoverCat = null; // the room buttons are off now, so drop the stale preview
    document.querySelectorAll('[data-folder]').forEach((b) => { b.disabled = !n || !ready; });
    $('#hint').textContent = !clientFolder()
      ? (state.clientId === NEW ? 'Type the client name and address.' : 'Pick the client-house first.')
      : !projectType()
        ? 'Pick the project type.'
        : !n ? 'Select photos, then tap the room.' : '';
  } else if (state.mode === 'construction') {
    $('#conNew').hidden = state.conId !== NEW;
    $('#conGo').disabled = !n || !conTarget();
  } else {
    $('#unkGo').disabled = !n;
  }
  renderReceipt();
}

function firstSelectedExt() {
  const f = state.files.find((x) => state.selected.has(x.id));
  return (f && extOf(f.name)) || 'jpg';
}

function renderReceipt() {
  const el = $('#receipt');
  if (!el) return;
  const part = (t) => `<span>${esc(t)}</span>`;
  const gap = (t) => `<span class="gap">${esc(t)}</span>`;
  const sep = '<span class="sep" aria-hidden="true">›</span>';
  if (state.mode === 'finished') {
    const cf = clientFolder();
    const type = projectType();
    const hov = state.hoverCat;
    const segs = [part(config.SORTED_NAME), ...(state.version === 'print' ? [part(config.PRINTS_NAME)] : []), cf ? part(cf) : gap('client-house')];
    if (cf) segs.push(type ? part(type) : gap('project type'));
    if (cf && type) segs.push(hov ? part(hov.group) : gap('room'));
    if (cf && type && hov) segs.push(part(hov.cat.folder));
    let name = '';
    if (cf && type && hov) {
      name = `<div class="fname-out">${esc(buildName(prefixFor(cf, type, hov.cat.token), 1, firstSelectedExt()).replace(/_01\./, '_##.'))}</div>`;
    }
    el.innerHTML = `<div class="path">${segs.join(sep)}</div>${name}`;
  } else if (state.mode === 'construction') {
    const t = conTarget();
    el.innerHTML = `<div class="path">${[part(ROOT_NAME), part(config.UNFINISHED_NAME), t ? part(t) : gap('project folder')].join(sep)}</div>
      <div class="fname-out">Names stay as they are</div>`;
  } else {
    el.innerHTML = '<div class="path"><span class="gap">Stays in this folder</span></div>';
  }
}

function syncStaged() {
  const bar = $('#stagedBar');
  const all = [...state.staged.values()];
  const moving = all.filter((s) => s.a.kind !== 'unknown').length;
  const unk = all.length - moving;
  saveLabels(); // every label change passes through here
  bar.hidden = !moving;
  $('#stagedText').textContent = `${moving} photo${moving === 1 ? '' : 's'} labeled but NOT moved yet${unk ? ` (${unk} unknown)` : ''}. Press the button to create the folders and move them.`;
}

function syncAll() {
  const sel = state.selected.size;
  const hid = state.others.length;
  const bad = thumbFails ? `. ${thumbFails} preview${thumbFails === 1 ? '' : 's'} could not load (reload the page to try again)` : '';
  const labeledHere = state.files.filter((f) => state.staged.has(f.id)).length;
  const out = state.hideLabeled ? labeledHere : 0; // photos hidden by "Hide labeled"
  const hb = $('#hideLabeled');
  hb.hidden = !labeledHere;
  hb.textContent = state.hideLabeled ? `Show labeled (${labeledHere})` : 'Hide labeled';
  $('#allHidden').hidden = !(state.files.length && out === state.files.length);
  $('#folderCount').textContent = `${state.files.length} photo${state.files.length === 1 ? '' : 's'} here${out ? ` (${out} labeled, hidden)` : ''}${sel ? `, ${sel} selected` : ''}${hid ? `. ${hid} other file${hid === 1 ? '' : 's'} not shown` : ''}${bad}`;
  syncPanel();
  syncStaged();
}

/* ---------- labeling ---------- */
function stage(a) {
  const picked = state.files.filter((f) => state.selected.has(f.id));
  if (!picked.length) return;
  picked.forEach((f) => state.staged.set(f.id, { file: f, a }));
  state.selected.clear();
  state.anchor = null;
  cards.forEach((_, id) => updateCard(id));
  syncAll();
  say(`${picked.length} photo${picked.length === 1 ? '' : 's'} labeled ${labelOf(a)}.`);
}

function onCategory(group, folder) {
  const cat = GROUPS[group].find((c) => c.folder === folder);
  const cf = clientFolder();
  const type = projectType();
  if (!cf || !type) return;
  stage({
    kind: 'finished',
    root: state.version === 'print' ? config.PRINTS_NAME : null,
    clientFolder: cf,
    type,
    group,
    cat,
  });
}

/* ---------- review and move ---------- */
async function buildPlan() {
  const dirCache = new Map();
  async function dirNames(path, base = config.SORTED_FOLDER_ID) {
    const key = `${base}\u0001${path.join('\u0001')}`;
    if (dirCache.has(key)) return dirCache.get(key);
    let id = base;
    for (const seg of path) {
      if (!id) break;
      id = await state.be.findChild(id, seg);
    }
    let names = [];
    if (id) {
      const listing = await state.be.listFolder(id);
      names = [...listing.files.map((f) => f.name), ...(listing.others || [])];
    }
    dirCache.set(key, names);
    return names;
  }
  // Is the labeled photo still in the folder it was labeled in? Someone else may have sorted or deleted it since
  // (or the labels came back after a reload). One listing per source folder.
  const srcCache = new Map();
  async function current(file) {
    if (!srcCache.has(file.parent)) {
      srcCache.set(file.parent, state.be.listFolder(file.parent).then(
        (l) => new Map(l.files.map((f) => [f.id, f])),
        (e) => { if (isNoAccess(e)) return new Map(); throw e; }, // folder deleted or unshared: nothing to move from it
      ));
    }
    return (await srcCache.get(file.parent)).get(file.id) || null;
  }
  const counters = new Map();
  const items = [];
  const gone = [];
  const twins = []; // construction photos whose name is already in the project folder (or twice in this batch)
  const conNames = new Map(); // project folder -> names this batch puts there
  let unknown = 0;
  for (const { file, a } of state.staged.values()) {
    if (a.kind === 'unknown') { unknown += 1; continue; }
    const now = await current(file);
    if (!now) { gone.push(file); continue; }
    const name = now.name; // renamed by someone meanwhile: Undo must restore the name it has now
    if (a.kind === 'construction') {
      const path = [config.UNFINISHED_NAME, a.target];
      // Construction photos keep their names (Rocco's rule), so say when one would sit next to a file of the same
      // name. Drive keeps both; nothing is overwritten.
      if (!conNames.has(a.target)) conNames.set(a.target, new Set(await dirNames(path, config.ROOT_FOLDER_ID)));
      const there = conNames.get(a.target);
      if (there.has(name)) twins.push({ name, folder: a.target });
      there.add(name);
      items.push({ id: file.id, from: file.parent, oldName: name, newName: name, base: 'root', path });
      continue;
    }
    const path = [...(a.root ? [a.root] : []), a.clientFolder, a.type, a.group, a.cat.folder];
    const prefix = prefixFor(a.clientFolder, a.type, a.cat.token);
    const key = path.join('\u0001');
    const n = counters.get(key) ?? nextNumber(await dirNames(path), prefix);
    counters.set(key, n + 1);
    const ext = extOf(name);
    items.push({ id: file.id, from: file.parent, oldName: name, newName: buildName(prefix, n, ext), base: 'sorted', path, prefix, n, ext });
  }
  return { items, unknown, gone, twins };
}

// Right before moving: re-read each destination folder and, if someone else has added photos with the planned
// numbers since the review, move this batch on to the next free numbers. Returns how many names changed.
async function recheckNumbers(items, dest) {
  const byDest = new Map();
  for (const it of items) {
    if (it.base !== 'sorted') continue;
    const key = destKey(it);
    if (!byDest.has(key)) byDest.set(key, []);
    byDest.get(key).push(it);
  }
  let changed = 0;
  for (const [key, its] of byDest) {
    const listing = await state.be.listFolder(dest.get(key));
    const names = [...listing.files.map((f) => f.name), ...(listing.others || [])];
    const fresh = renumberIfTaken(its, names, its[0].prefix);
    if (!fresh) continue;
    its.forEach((it, i) => {
      if (it.newName !== fresh[i].name) changed += 1;
      it.n = fresh[i].n;
      it.newName = fresh[i].name;
    });
  }
  return changed;
}

const destKey = (it) => `${it.base}\u0001${it.path.join('\u0001')}`;

let plan = null;

async function openReview() {
  if (state.busy) return;
  const renewing = state.be.ready?.(); // from the click, before any await (see loadFolder)
  const dlg = $('#review');
  $('#rvList').innerHTML = '';
  $('#rvProgress').textContent = 'Checking what is already in the folders…';
  $('#rvProgress').className = 'rv-progress';
  $('#rvApply').hidden = true;
  $('#rvCancel').textContent = 'Back';
  $('#rvSummary').textContent = '';
  if (!dlg.open) dlg.showModal();
  try {
    await renewing;
    plan = await buildPlan();
  } catch (e) {
    $('#rvProgress').textContent = plainError(e, 'one of these folders');
    $('#rvProgress').className = 'rv-progress bad';
    return;
  }
  let goneNote = '';
  if (plan.gone.length) {
    // Someone else already moved or deleted these. Drop their labels so they are never renamed a second time.
    plan.gone.forEach((f) => state.staged.delete(f.id));
    cards.forEach((_, id) => updateCard(id));
    syncAll();
    const g = plan.gone.length;
    const shown = plan.gone.slice(0, 5).map((f) => f.name).join(', ');
    goneNote = `${g} labeled photo${g === 1 ? ' is' : 's are'} no longer in ${g === 1 ? 'its' : 'their'} folder (already moved, maybe by someone else, or deleted, or the folder can no longer be opened), so ${g === 1 ? 'it was' : 'they were'} skipped and the label removed: ${shown}${g > 5 ? ` and ${g - 5} more` : ''}.`;
  }
  const groups = new Map();
  plan.items.forEach((it) => {
    const k = [it.base === 'root' ? ROOT_NAME : config.SORTED_NAME, ...it.path].join(' › ');
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(it);
  });
  $('#rvList').innerHTML = [...groups].map(([k, its]) => `
    <section class="rv-group">
      <h3>${esc(k)} <span class="muted">(${its.length})</span></h3>
      <ul>${its.map((it) => `<li><span>${esc(it.oldName)}</span><span>${esc(it.newName)}</span></li>`).join('')}</ul>
    </section>`).join('');
  const n = plan.items.length;
  $('#rvSummary').textContent = n
    ? `${n} photo${n === 1 ? '' : 's'} will move. Missing folders are created. You can undo the batch afterward.`
    : 'Nothing left to move.';
  let twinNote = '';
  if (plan.twins.length) {
    const t = plan.twins.length;
    const folders = [...new Set(plan.twins.map((x) => x.folder))].join(', ');
    const shown = plan.twins.slice(0, 5).map((x) => x.name).join(', ');
    twinNote = `${t} construction photo${t === 1 ? ' has' : 's have'} the same name as a file already in ${folders} (or in this batch): ${shown}${t > 5 ? ` and ${t - 5} more` : ''}. Names stay as they are, so Drive will keep both side by side; nothing is overwritten.`;
  }
  const notes = [goneNote, twinNote].filter(Boolean).join(' ');
  $('#rvProgress').textContent = notes;
  $('#rvProgress').className = notes ? 'rv-progress bad' : 'rv-progress';
  $('#rvApply').textContent = `Move ${n} photo${n === 1 ? '' : 's'}`;
  $('#rvApply').hidden = !n;
}

async function applyPlan() {
  if (!plan || state.busy) return;
  setBusy(true);
  $('#rvApply').hidden = true;
  $('#rvCancel').hidden = true;
  const prog = $('#rvProgress');
  prog.className = 'rv-progress';
  try {
    await state.be.ready?.();
  } catch (e) {
    setBusy(false);
    $('#rvApply').hidden = false;
    $('#rvCancel').hidden = false;
    prog.className = 'rv-progress bad';
    prog.textContent = `No photos were moved. ${e.message}`;
    return;
  }
  // The review list is stale from here on, so clear it. A failure message stays in the progress line.
  $('#rvList').innerHTML = '';
  $('#rvSummary').textContent = '';
  const done = [];
  const failed = [];
  let folderError = null;
  let renumbered = 0;
  let authStop = null; // the sign-in could not be renewed: every further move would fail the same way
  let untried = 0;
  // The undo entry is saved after every move, so a closed tab never loses the record of moved photos.
  const stamp = { time: new Date().toISOString(), user: state.user.email };
  let entry = null;
  const record = (move) => {
    const log = getLog();
    if (!entry) {
      entry = { ...stamp, moves: [] };
      log.unshift(entry);
    } else {
      const i = log.findIndex((b) => b.time === stamp.time && b.user === stamp.user);
      if (i >= 0) log[i] = entry; else log.unshift(entry);
    }
    entry.moves.push(move);
    setLog(log);
  };
  try {
    try {
      prog.textContent = 'Creating folders…';
      const dest = new Map();
      for (const it of plan.items) {
        const key = destKey(it);
        if (dest.has(key)) continue;
        let id = it.base === 'root' ? config.ROOT_FOLDER_ID : config.SORTED_FOLDER_ID;
        for (const seg of it.path) id = await state.be.ensureFolder(id, seg);
        dest.set(key, id);
      }
      prog.textContent = 'Checking the numbers are still free…';
      renumbered = await recheckNumbers(plan.items, dest);
      const queue = [...plan.items];
      const worker = async () => {
        while (queue.length && !authStop) {
          const it = queue.shift();
          const to = dest.get(destKey(it));
          let moved = false;
          try {
            await state.be.moveFile(it.id, it.from, to, it.newName);
            moved = true;
          } catch (e) {
            if (e.auth) {
              // Stop here: each remaining photo would ask Google again and fail. They stay labeled for later.
              authStop = authStop || e.message;
              untried += 1 + queue.length;
              queue.length = 0;
              continue;
            }
            failed.push({ ...it, error: e.message, uncertain: !!e.uncertain });
            // The answer was lost and could not be checked: Drive may have made the move. Log it for Undo with a
            // flag, so Undo looks where the photo really is before moving it back.
            if (e.uncertain) record({ id: it.id, oldName: it.oldName, newName: it.newName, from: it.from, to, maybe: true });
          }
          if (moved) {
            done.push({ ...it, to });
            record({ id: it.id, oldName: it.oldName, newName: it.newName, from: it.from, to });
          }
          prog.textContent = `Moving photos: ${done.length + failed.length} of ${plan.items.length}…`;
        }
      };
      await Promise.all([worker(), worker(), worker()]);
    } catch (e) {
      folderError = e.message;
    }

    let refreshError = null;
    if (done.length) {
      const movedIds = new Set(done.map((d) => d.id));
      movedIds.forEach((id) => state.staged.delete(id));
      saveLabels();
      state.files = state.files.filter((f) => !movedIds.has(f.id));
      state.selected.clear();
      try {
        renderGrid();
        await loadLists();
        renderPanel();
        syncAll();
      } catch (e) {
        refreshError = e.message;
      }
    }
    refreshUndo(); // also after a batch where nothing surely moved: an uncertain move is still logged for Undo

    plan = null;
    let text;
    if (folderError && !done.length) {
      prog.className = 'rv-progress bad';
      text = `No photos were moved. ${folderError}. Your photos are still labeled, so you can try again.`;
    } else if (failed.length || folderError || authStop) {
      prog.className = 'rv-progress bad';
      const shown = failed.slice(0, 10).map((f) => `${f.oldName} (${f.error})`).join('; ');
      const more = failed.length > 10 ? ` and ${failed.length - 10} more` : '';
      let lost = '';
      if (failed.length) lost = ` ${failed.length} did not move: ${shown}${more}.`;
      else if (folderError) lost = ` Some photos did not move: ${folderError}.`;
      text = `${done.length} moved.${lost}${lost ? ' Those photos are still labeled, so you can try again.' : ''}`;
      if (authStop) text += ` Moving stopped: ${authStop} The other ${untried} photo${untried === 1 ? ' was' : 's were'} not moved and ${untried === 1 ? 'is' : 'are'} still labeled (labels are kept through a reload).`;
      const unsure = failed.filter((f) => f.uncertain);
      if (unsure.length) {
        text += ` The connection dropped during ${unsure.length} of those, so ${unsure.length === 1 ? 'it' : 'they'} may have moved after all: check ${unsure.length === 1 ? 'its' : 'their'} new folder before trying again (Undo also covers ${unsure.length === 1 ? 'it' : 'them'}).`;
      }
    } else {
      text = `Done. ${done.length} photo${done.length === 1 ? '' : 's'} moved and renamed.`;
    }
    if (renumbered && done.length) {
      text += ` Other photos were added to the same folder after you checked, so ${renumbered} name${renumbered === 1 ? '' : 's'} got the next free number instead of the one shown.`;
    }
    if (refreshError) text += ` The photos moved, but the list could not refresh: ${refreshError}. Reload the page to see the current folders.`;
    if (storageBad && entry) text += ' This browser would not save the Undo record, so Undo only works until this page is closed or reloaded.';
    prog.textContent = text;
    say(text);
  } finally {
    setBusy(false);
    plan = null;
    $('#rvCancel').hidden = false;
    $('#rvCancel').textContent = 'Close';
  }
}

/* ---------- undo ---------- */
function refreshUndo() {
  const b = getLog()[0];
  const btn = $('#undoBtn');
  btn.disabled = !b;
  btn.textContent = b ? `Undo last batch (${b.moves.length})` : 'Undo last batch';
}

async function undoLast() {
  const log = getLog();
  const b = log[0];
  if (!b || state.busy) return;
  setBusy(true);
  $('#undoBtn').disabled = true;
  try {
    try {
      await state.be.ready?.();
    } catch (e) {
      say(e.message);
      window.alert(e.message); // the status line is for screen readers only, so errors also pop up
      return;
    }
    const when = new Date(b.time).toLocaleString();
    const who = b.user ? ` by ${b.user}` : '';
    const maybes = b.moves.filter((m) => m.maybe).length;
    const upTo = maybes ? 'up to ' : '';
    if (!window.confirm(`Put ${upTo}${b.moves.length} photos back where they were and restore their old names? (Batch from ${when}${who}.)`)) return;
    const failed = [];
    const lost = []; // deleted since, or this account cannot open them any more: retrying would never work
    const homeless = []; // the photo is there, but the folder it came from is gone or cannot be opened: same
    let back = 0;
    let notMoved = 0;
    let undoAuth = null; // why Undo stopped early (the sign-in could not be renewed)
    let untried = 0; // photos Undo did not get to after that
    // A big batch takes a while to put back: show how far it is (every 10 photos, so a screen reader is not flooded).
    $('#undoBtn').textContent = 'Undoing…';
    for (const [i, m] of b.moves.entries()) {
      if (i % 10 === 0) notice(`Putting photos back: ${i} of ${b.moves.length}…`);
      try {
        // Only put back a photo that is still where this batch put it, under the name it gave. If someone moved or
        // renamed it since (or, for a move logged in doubt, the move never happened), their version stands, and
        // Undo does not fail on it every time it is pressed.
        const now = await state.be.folderInfo(m.id);
        const parents = now.parents ?? (now.parent ? [now.parent] : null); // null: Drive hides the folder from this account
        // Already back (an earlier Undo that was cut short): count it, do not move it. Not for a move logged in doubt:
        // there the photo still being in its old place means the move never happened, and the result says that.
        if (!m.maybe && parents?.includes(m.from) && now.name === m.oldName) { back += 1; continue; }
        // When the folder is hidden, try the move: Drive's refusal is then reported for what it is.
        if ((parents && !parents.includes(m.to)) || now.name !== m.newName) { notMoved += 1; continue; }
        await state.be.moveFile(m.id, m.to, m.from, m.oldName);
        back += 1;
      } catch (e) {
        if (e.auth) {
          // The sign-in could not be renewed: keep this photo and the rest of the batch for the next Undo.
          b.moves.slice(i).forEach((x) => failed.push({ move: x, error: e.message }));
          undoAuth = e.message;
          untried = b.moves.length - i;
          break;
        }
        if (isNoAccess(e)) (e.fileExists ? homeless : lost).push(m);
        else failed.push({ move: m, error: e.message });
      }
    }
    // Save against a fresh read of the log, so a batch another tab saved meanwhile is kept.
    const fresh = getLog();
    const at = fresh.findIndex((x) => x.time === b.time && x.user === b.user);
    if (at >= 0) {
      if (failed.length) fresh[at] = { ...fresh[at], moves: failed.map((f) => f.move) };
      else fresh.splice(at, 1);
      setLog(fresh);
    }
    let refreshError = null;
    try {
      await loadLists();
      renderPanel();
      if (!(await loadFolder())) refreshError = 'the folder could not be reloaded';
    } catch (e) {
      refreshError = e.message;
    }
    const isBack = `${back} photo${back === 1 ? ' is' : 's are'} back.`;
    let text;
    if (undoAuth) {
      // Not "could not be moved back": these were never tried. Promise "stays in Undo" only if the record was saved.
      const n = untried;
      const these = `The other ${n} photo${n === 1 ? '' : 's'}`;
      let where = `${n === 1 ? 'stays' : 'stay'} in Undo: press Undo again once signed in.`;
      if (at < 0) where = `${n === 1 ? 'was' : 'were'} not put back, and this batch is no longer in Undo (another tab changed it).`;
      else if (storageBad) where = `${n === 1 ? 'stays' : 'stay'} in Undo only until this page is closed or reloaded (this browser would not save the Undo record).`;
      text = `Undo stopped. ${isBack} ${undoAuth} ${these} ${where}`;
      const earlier = failed.slice(0, failed.length - untried); // real failures before the stop
      if (earlier.length) {
        text += ` Before that, ${earlier.length} photo${earlier.length === 1 ? '' : 's'} could not be moved back: ${earlier.slice(0, 10).map((f) => f.move.newName).join(', ')}${earlier.length > 10 ? ` and ${earlier.length - 10} more` : ''}. First error: ${earlier[0].error.replace(/\.+$/, '')}.`;
      }
    } else if (failed.length) {
      const shown = failed.slice(0, 10).map((f) => f.move.newName).join(', ');
      const more = failed.length > 10 ? ` and ${failed.length - 10} more` : '';
      text = `Undo finished. ${isBack} ${failed.length} photo${failed.length === 1 ? '' : 's'} could not be moved back: ${shown}${more}. First error: ${failed[0].error.replace(/\.+$/, '')}. Press Undo to try those again.`;
    } else {
      text = `Undo finished. ${isBack}`;
    }
    if (notMoved) text += ` ${notMoved} ${notMoved === 1 ? 'was' : 'were'} not where this batch would have put ${notMoved === 1 ? 'it' : 'them'} (the move never happened, or ${notMoved === 1 ? 'it was' : 'they were'} moved again since), so ${notMoved === 1 ? 'it was' : 'they were'} left as ${notMoved === 1 ? 'it is' : 'they are'}.`;
    if (homeless.length) {
      const k = homeless.length;
      const names = homeless.slice(0, 10).map((m) => m.newName).join(', ');
      text += ` ${k} photo${k === 1 ? '' : 's'} could not go back because the folder ${k === 1 ? 'it' : 'they'} came from is gone, or this Google account may no longer move photos there, so ${k === 1 ? 'it stays' : 'they stay'} where the batch put ${k === 1 ? 'it' : 'them'}: ${names}${k > 10 ? ` and ${k - 10} more` : ''}.`;
    }
    if (lost.length) {
      const names = lost.slice(0, 10).map((m) => m.newName).join(', ');
      text += ` ${lost.length} photo${lost.length === 1 ? ' was' : 's were'} deleted since, or this Google account cannot open ${lost.length === 1 ? 'it' : 'them'} any more, so ${lost.length === 1 ? 'it was' : 'they were'} left out of Undo: ${names}${lost.length > 10 ? ` and ${lost.length - 10} more` : ''}.`;
    }
    if (refreshError) text += ` The list could not refresh: ${refreshError}. Reload the page to see the current folders.`;
    say(text);
    notice(text); // the status line is for screen readers only; this line above the photos is the one people see
    if (failed.length || lost.length || homeless.length || notMoved || refreshError) window.alert(text);
  } finally {
    setBusy(false);
    refreshUndo();
  }
}

/* ---------- preview: one photo bigger, to tell the rooms apart ---------- */
let pvIndex = -1;
const pvFailed = new Set(); // big-picture addresses that would not load, while this preview stays open

function openPreview(id) {
  pvIndex = state.files.findIndex((f) => f.id === id);
  if (pvIndex < 0) return;
  // Pictures that failed during an earlier look get another try now (the connection may be back).
  if (pvFailed.size) {
    pvFailed.clear();
    $('#pvImg').removeAttribute('src');
  }
  showPreview();
  if (!$('#preview').open) $('#preview').showModal();
}

function showPreview() {
  const f = state.files[pvIndex];
  if (!f) { if ($('#preview').open) $('#preview').close(); return; }
  const img = $('#pvImg');
  const src = f.big || f.thumb;
  const broken = !!src && pvFailed.has(src); // failed before: the same address will not load now either
  $('#pvNone').hidden = !!src && !broken;
  img.hidden = !src || broken;
  img.alt = f.name;
  if (src && !broken && img.getAttribute('src') !== src) {
    img.classList.add('loading'); // never show the previous photo under this one's name
    img.src = src;
  } else if (!src) img.removeAttribute('src');
  $('#pvName').textContent = f.name;
  $('#pvNote').hidden = !f.mimeType?.startsWith('video/');
  const open = $('#pvOpen');
  open.hidden = !f.link;
  if (f.link) { open.href = f.link; open.setAttribute('aria-label', `Open ${f.name} in Drive (new tab)`); }
  const s = state.staged.get(f.id);
  $('#pvTag').hidden = !s;
  $('#pvTag').textContent = s ? labelOf(s.a) : '';
  $('#pvSelect').setAttribute('aria-pressed', String(state.selected.has(f.id)));
  const shown = state.files.filter((x) => shownHere(x.id));
  const at = shown.indexOf(f);
  $('#pvPos').textContent = at >= 0 ? `${at + 1} of ${shown.length}` : `${pvIndex + 1} of ${state.files.length}`;
  $('#pvPrev').disabled = pvNeighbor(-1) < 0;
  $('#pvNext').disabled = pvNeighbor(1) < 0;
}

// The next photo in direction d (-1 or 1) that is shown in the grid, or -1.
function pvNeighbor(d) {
  for (let i = pvIndex + d; i >= 0 && i < state.files.length; i += d) if (shownHere(state.files[i].id)) return i;
  return -1;
}

function stepPreview(d) {
  const next = pvNeighbor(d);
  if (next < 0) return;
  pvIndex = next;
  showPreview();
  // At the first or last photo the button just used turns off; keep focus inside the preview so the arrows still work.
  const a = document.activeElement;
  if (!a || a === document.body || a.disabled) {
    const other = [$('#pvPrev'), $('#pvNext')].find((b) => !b.disabled);
    (other || $('#pvClose')).focus();
  }
}

/* ---------- events ---------- */
function wire() {
  $('#grid').addEventListener('click', (e) => {
    // "Open in Drive" link is a sibling of the .photo button, so it never reaches the code below
    const el = e.target.closest('.photo');
    if (!el) return;
    const id = el.dataset.id;
    const ids = state.files.map((f) => f.id).filter(shownHere);
    if (e.shiftKey && state.anchor && ids.includes(state.anchor)) {
      const [a, b] = [ids.indexOf(state.anchor), ids.indexOf(id)].sort((x, y) => x - y);
      ids.slice(a, b + 1).forEach((i) => state.selected.add(i));
    } else {
      if (state.selected.has(id)) state.selected.delete(id); else state.selected.add(id);
      state.anchor = id;
    }
    refreshSelection();
  });

  $('#selAll').addEventListener('click', () => {
    const visible = state.files.filter((f) => shownHere(f.id));
    const open = visible.filter((f) => !state.staged.has(f.id));
    (open.length ? open : visible).forEach((f) => state.selected.add(f.id));
    refreshSelection();
  });
  $('#hideLabeled').addEventListener('click', () => {
    state.hideLabeled = !state.hideLabeled;
    if (state.hideLabeled) state.files.forEach((f) => { if (state.staged.has(f.id)) state.selected.delete(f.id); });
    refreshSelection();
    say(state.hideLabeled ? 'Labeled photos are hidden.' : 'Labeled photos are shown again.');
  });
  $('#selNone').addEventListener('click', () => { state.selected.clear(); refreshSelection(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#review').open && !$('#preview').open && !e.target.closest?.('input, select, textarea') && state.selected.size) { state.selected.clear(); refreshSelection(); }
  });

  $('#crumbs').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-i]');
    if (b && !b.hasAttribute('aria-current')) openPath(state.cwd.slice(0, Number(b.dataset.i) + 1), { gesture: true });
  });
  $('#grid').addEventListener('click', (e) => {
    const b = e.target.closest('.pickgrid button[data-id]');
    if (b) openPath([...state.cwd, { id: b.dataset.id, name: b.textContent }], { gesture: true });
  });
  $('#subfolders').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-id]');
    if (b) openPath([...state.cwd, { id: b.dataset.id, name: b.textContent }], { gesture: true });
  });
  // Back and Forward between folders. An entry without a saved path (an address typed by hand) is looked up.
  window.addEventListener('popstate', async (e) => {
    if (!state.be || !state.user || $('#app').hidden) return;
    const cwd = e.state?.cwd;
    if (Array.isArray(cwd) && cwd.length && cwd.every((c) => c?.id)) { openPath(cwd, { push: false }); return; }
    const be = state.be;
    let path;
    try { path = await startPath(); } catch (err) { if (state.be === be) $('#grid').innerHTML = `<p class="empty error">${esc(plainError(err))}</p>`; return; }
    if (state.be === be) openPath(path, { push: 'replace' });
  });
  // A thumbnail that will not load is tried once more a moment later (Drive's preview server sometimes refuses when
  // many load at once). If it fails again it becomes the plain file-type tile, and the folder line counts it.
  $('#grid').addEventListener('error', (e) => {
    const img = e.target;
    if (img?.tagName !== 'IMG' || !img.closest('.photo')) return;
    if (!img.dataset.retried) {
      const again = img.cloneNode();
      again.dataset.retried = '1';
      const shownGrid = $('#grid').firstElementChild;
      setTimeout(() => { if (img.isConnected && $('#grid').firstElementChild === shownGrid) img.replaceWith(again); }, 1200 + Math.random() * 800);
      return;
    }
    const f = state.files.find((x) => x.id === img.closest('.photo').dataset.id);
    const span = document.createElement('span');
    span.className = 'nothumb';
    span.textContent = (f && extOf(f.name).toUpperCase()) || 'FILE';
    img.replaceWith(span);
    thumbFails += 1;
    syncAll();
  }, true); // error events do not bubble, so listen on the way down

  const panel = $('#panel');
  panel.addEventListener('click', (e) => {
    const t = e.target.closest('button');
    if (!t) return;
    if (t.dataset.mode) { state.mode = t.dataset.mode; state.hoverCat = null; renderPanel(); return; }
    if (t.dataset.version) { state.version = t.dataset.version; syncPanel(); return; }
    if (t.dataset.type) { state.type = t.dataset.type; syncPanel(); return; }
    if (t.dataset.folder) { onCategory(t.dataset.group, t.dataset.folder); return; }
    if (t.id === 'conGo') { stage({ kind: 'construction', target: conTarget() }); return; }
    if (t.id === 'unkGo') { stage({ kind: 'unknown' }); return; }
    if (t.id === 'unlabel') {
      state.selected.forEach((id) => state.staged.delete(id));
      refreshSelection();
    }
  });
  panel.addEventListener('change', (e) => {
    if (e.target.id === 'clientSel') state.clientId = e.target.value;
    if (e.target.id === 'conSel') state.conId = e.target.value;
    syncPanel();
  });
  panel.addEventListener('input', (e) => {
    const map = { newName: 'newName', newAddr: 'newAddr', otherType: 'otherType', conNew: 'conNew' };
    if (map[e.target.id]) { state[map[e.target.id]] = e.target.value; syncPanel(); }
  });
  // Windows fires mouseover while the list scrolls under a still mouse; only react when the pointer really moved.
  let lastX = -1;
  let lastY = -1;
  const hover = (e) => {
    if (e.type === 'mouseover') {
      if (e.clientX === lastX && e.clientY === lastY) return;
      lastX = e.clientX; lastY = e.clientY;
    }
    const b = e.target.closest?.('[data-folder]');
    const next = b && !b.disabled ? { group: b.dataset.group, cat: GROUPS[b.dataset.group].find((c) => c.folder === b.dataset.folder) } : null;
    if ((next?.cat ?? null) === (state.hoverCat?.cat ?? null)) return;
    state.hoverCat = next;
    renderReceipt();
  };
  panel.addEventListener('mouseover', hover);
  panel.addEventListener('focusin', hover);
  panel.addEventListener('mouseleave', () => { state.hoverCat = null; renderReceipt(); });

  $('#reviewBtn').addEventListener('click', openReview);
  $('#rvApply').addEventListener('click', applyPlan);
  $('#rvCancel').addEventListener('click', () => $('#review').close());
  $('#review').addEventListener('cancel', (e) => { if (state.busy) e.preventDefault(); });
  $('#undoBtn').addEventListener('click', undoLast);
  $('#signoutBtn').addEventListener('click', onSignOut);

  // Preview: the magnifier on a tile opens it; arrows step through the folder; Select works like a tile click.
  $('#grid').addEventListener('click', (e) => {
    const z = e.target.closest('.zoom');
    if (z) openPreview(z.dataset.zoom);
  });
  $('#pvPrev').addEventListener('click', () => stepPreview(-1));
  $('#pvNext').addEventListener('click', () => stepPreview(1));
  $('#pvClose').addEventListener('click', () => $('#preview').close());
  $('#pvSelect').addEventListener('click', () => {
    const f = state.files[pvIndex];
    if (!f) return;
    if (state.selected.has(f.id)) state.selected.delete(f.id); else state.selected.add(f.id);
    state.anchor = f.id;
    refreshSelection();
    showPreview();
  });
  $('#preview').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight') { e.preventDefault(); stepPreview(1); }
    if (e.key === 'ArrowLeft') { e.preventDefault(); stepPreview(-1); }
  });
  $('#pvImg').addEventListener('load', () => $('#pvImg').classList.remove('loading'));
  // A big preview Drive will not serve: say so instead of a broken image.
  $('#pvImg').addEventListener('error', () => {
    if (!$('#pvImg').getAttribute('src')) return;
    pvFailed.add($('#pvImg').getAttribute('src'));
    $('#pvImg').classList.remove('loading');
    $('#pvImg').hidden = true;
    $('#pvNone').hidden = false;
  });

  window.addEventListener('beforeunload', (e) => {
    // Warn before leaving with labels not yet moved, or while photos are moving.
    if (state.staged.size || state.busy || (storageBad && memoryLog?.length)) { e.preventDefault(); e.returnValue = ''; }
  });
}

// Exposed in demo mode only, so the tests can reach the demo backend.
if (demo) window.__sorter = { state, clientToken, typeToken };

wire();
boot();
