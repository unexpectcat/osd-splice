// App bootstrap: layout, top bar, project files, keyboard shortcuts.
import { store, newProject } from './store.js';
import { $, h, icon, iconBtn, toast, basename, modal, stripExt } from './util.js';
import { setAppPath } from './osd.js';
import { initMedia, importPaths, droppedPaths, removeSelectedMedia, importDialog } from './media.js';
import { initExplorer } from './explorer.js';
import { initPreview, player, setTool, exportFrame, previewTyping } from './preview.js';
import { initInspector, deleteItem } from './inspector.js';
import { initTimeline, splitAtPlayhead, deleteSelected, selectAllClips, fitZoom } from './timeline.js';
import { initExport, openExport } from './export.js';
import { setMarker } from './flighttimer.js';

const info = await window.api.info();
setAppPath(info.appPath);

// ---------- top bar ----------
const titleEl = h('span', { class: 'proj-name' });
const topbar = $('#topbar');
topbar.append(
  h('div', { class: 'brand' }, h('div', { class: 'logo' }, icon('osd', 16)), h('span', {}, 'OSD Splice')),
  h('div', { class: 'tb-group' },
    h('button', { class: 'tb-btn', title: 'New project (Ctrl+N)', onclick: newProj }, 'New'),
    h('button', { class: 'tb-btn', title: 'Open project (Ctrl+O)', onclick: () => openProject() }, 'Open'),
    h('button', { class: 'tb-btn', title: 'Save project (Ctrl+S)', onclick: () => saveProject() }, 'Save'),
    h('button', { class: 'tb-btn', title: 'Import video / OSD / sound files (Ctrl+I)', onclick: importDialog }, 'Import')),
  h('div', { class: 'tb-group' },
    iconBtn('undo', 'Undo (Ctrl+Z)', () => doUndo()),
    iconBtn('redo', 'Redo (Ctrl+Shift+Z)', () => doRedo())),
  h('div', { class: 'tb-center' }, titleEl),
  h('div', { class: 'tb-group' },
    h('button', { class: 'btn', title: 'Save this frame as a PNG (F)', onclick: () => exportFrame({}) }, icon('camera', 15), 'Export frame'),
    h('button', { class: 'btn primary', title: 'Export the whole timeline as one video (Ctrl+E)', onclick: openExport }, icon('upload', 15), 'Export video')));

function updateTitle() {
  const name = store.filePath ? basename(store.filePath) : 'Untitled project';
  titleEl.replaceChildren(h('span', {}, name), store.dirty ? h('span', { class: 'dirty', title: 'Unsaved changes' }, '●') : null);
  window.api.setTitle(`${store.dirty ? '• ' : ''}${name} — OSD Splice`);
}
store.on('dirty', updateTitle);

// ---------- panels ----------
initMedia($('#media'));
initExplorer($('#explorer'));
const inspectorHost = initPreview($('#preview'), info);
initInspector(inspectorHost);
initTimeline($('#timeline'));
initExport(info);
updateTitle();

// ---------- resizable layout ----------
const app = $('#workspace');
function loadLayout() {
  const l = JSON.parse(localStorage.getItem('layout') || '{}');
  if (l.left) app.style.setProperty('--left-w', l.left + 'px');
  if (l.top) app.style.setProperty('--top-h', l.top + 'px');
}
loadLayout();
function splitter(el, axis) {
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    const r = app.getBoundingClientRect();
    el.classList.add('active');
    const move = (ev) => {
      if (axis === 'x') app.style.setProperty('--left-w', Math.max(240, Math.min(r.width - 500, ev.clientX - r.left)) + 'px');
      else app.style.setProperty('--top-h', Math.max(200, Math.min(r.height - 160, ev.clientY - r.top)) + 'px');
    };
    const up = () => {
      el.classList.remove('active');
      el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up);
      const cs = getComputedStyle(app);
      localStorage.setItem('layout', JSON.stringify({ left: parseFloat(cs.getPropertyValue('--left-w')), top: parseFloat(cs.getPropertyValue('--top-h')) }));
    };
    el.addEventListener('pointermove', move); el.addEventListener('pointerup', up);
  });
  el.addEventListener('dblclick', () => { localStorage.removeItem('layout'); app.style.removeProperty('--left-w'); app.style.removeProperty('--top-h'); });
}
splitter($('#split-x'), 'x');
splitter($('#split-y'), 'y');

// ---------- drop files anywhere ----------
document.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); });
document.addEventListener('drop', (e) => {
  if (e.defaultPrevented) return;
  const paths = droppedPaths(e);
  if (paths.length) { e.preventDefault(); importPaths(paths); }
});

// ---------- project files ----------
const FILTER = [{ name: 'OSD Splice project', extensions: ['osdproj'] }];

async function confirmDiscard() {
  if (!store.dirty) return true;
  const r = await window.api.message({ type: 'question', buttons: ['Save', "Don't save", 'Cancel'], defaultId: 0, cancelId: 2, message: 'Save changes to this project first?' });
  if (r === 2) return false;
  if (r === 0) return await saveProject();
  return true;
}

async function newProj() {
  if (!(await confirmDiscard())) return;
  player.pause();
  store.load(newProject(), null);
  player.seek(0);
}

export async function saveProject(as = false) {
  let p = store.filePath;
  if (!p || as) {
    const first = store.project.videos[0];
    const def = first ? first.path.replace(/\.[^.\\/]+$/, '') + '.osdproj' : 'project.osdproj';
    p = await window.api.saveDialog({ title: 'Save project', defaultPath: def, filters: FILTER });
    if (!p) return false;
    if (!p.endsWith('.osdproj')) p += '.osdproj';
  }
  const data = { ...store.project, savedAt: new Date().toISOString() };
  data.videos = data.videos.map(({ proxyPath, ...v }) => v);
  await window.api.writeText(p, JSON.stringify(data, null, 1));
  store.filePath = p;
  store.dirty = false;
  store.emit('dirty');
  localStorage.setItem('lastProject', p);
  toast('Project saved', { kind: 'ok' });
  return true;
}

async function openProject(path) {
  if (!(await confirmDiscard())) return;
  if (!path) {
    const r = await window.api.openDialog({ title: 'Open project', properties: ['openFile'], filters: FILTER });
    if (!r) return;
    path = r[0];
  }
  try {
    const data = JSON.parse(await window.api.readText(path));
    if (data.app !== 'osd-splice') throw new Error('Not an OSD Splice project');
    player.pause();
    store.load(data, path);
    localStorage.setItem('lastProject', path);
    // warn about moved files
    const missing = [];
    for (const v of store.project.videos) if (!(await window.api.exists(v.path))) missing.push(basename(v.path));
    if (missing.length) toast(`${missing.length} file(s) can't be found (moved or deleted?): ${missing.slice(0, 3).join(', ')}${missing.length > 3 ? '…' : ''}`, { kind: 'warn', timeout: 9000 });
    player.seek(0);
    setTimeout(fitZoom, 50);
  } catch (e) {
    toast('Could not open project: ' + (e.message || e), { kind: 'error' });
  }
}
store.on('open-project', (p) => openProject(p));

window.api.onCloseRequest(async () => { if (await confirmDiscard()) window.api.confirmClose(); });

// ---------- undo / redo ----------
function doUndo() { const l = store.undoStep(); if (l) { toast('Undo' + (typeof l === 'string' ? ': ' + l : ''), { timeout: 1200 }); player.seek(store.ui.playhead); } }
function doRedo() { const l = store.redoStep(); if (l) { toast('Redo' + (typeof l === 'string' ? ': ' + l : ''), { timeout: 1200 }); player.seek(store.ui.playhead); } }

// ---------- shortcuts ----------
// Frame stepping runs first (capture phase) so dropdowns, sliders and buttons can't swallow the arrows.
//   ← / →        one frame (Shift: one second)
//   , / .        one frame
// While typing in the Characters tool the keys go to the OSD instead (Esc gives them back).
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const isArrow = e.key === 'ArrowLeft' || e.key === 'ArrowRight';
  const isComma = e.key === ',' || e.key === '.' || e.key === '<' || e.key === '>';
  if (!isArrow && !isComma) return;
  const t = e.target;
  const tag = (t.tagName || '').toLowerCase();
  const textField = (tag === 'input' && !['range', 'checkbox', 'radio', 'color', 'button'].includes(t.type)) || tag === 'textarea' || t.isContentEditable;
  if (textField) return;
  if (previewTyping()) return; // typing on the OSD in the Characters tool
  if (tag === 'select' && isArrow) t.blur();
  e.preventDefault();
  e.stopPropagation();
  const back = e.key === 'ArrowLeft' || e.key === ',' || e.key === '<';
  const n = e.shiftKey ? store.output().fps : 1;
  player.step(back ? -n : n);
}, true);

document.addEventListener('keydown', (e) => {
  const tag = (e.target.tagName || '').toLowerCase();
  const typing = tag === 'input' && !['range', 'checkbox', 'radio', 'color'].includes(e.target.type) || tag === 'textarea' || tag === 'select' || e.target.isContentEditable;
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key.toLowerCase();
  if (mod && k === 's') { e.preventDefault(); saveProject(e.shiftKey); return; }
  if (mod && k === 'o') { e.preventDefault(); openProject(); return; }
  if (mod && k === 'n') { e.preventDefault(); newProj(); return; }
  if (mod && k === 'e') { e.preventDefault(); openExport(); return; }
  if (mod && k === 'i') { e.preventDefault(); importDialog(); return; }
  if (typing || previewTyping()) return;
  if (mod && k === 'z') { e.preventDefault(); e.shiftKey ? doRedo() : doUndo(); return; }
  if (mod && k === 'y') { e.preventDefault(); doRedo(); return; }
  if (mod && k === 'a') { e.preventDefault(); selectAllClips(); return; }
  if (mod) return;
  switch (e.key) {
    case ' ': e.preventDefault(); player.toggle(); break;
    case 'Home': player.seek(0); break;
    case 'End': player.seek(store.duration()); break;
    case 'Delete': case 'Backspace':
      if (store.ui.focus === 'preview' && store.ui.selectedItem) { deleteItem(store.ui.selectedItem); break; }
      if (!deleteSelected()) removeSelectedMedia();
      break;
    default:
      if (e.key === '[') setMarker('liftoff');
      else if (e.key === ']') setMarker('land');
      else if (k === 's') splitAtPlayhead();
      else if (k === 'v') setTool('items');
      else if (k === 'm') setTool('move');
      else if (k === 't') setTool('chars');
      else if (k === 'f') exportFrame({});
      else if (k === 'j') player.step(-10 * store.output().fps);
      else if (k === 'l') player.step(10 * store.output().fps);
      else if (k === 'k') player.pause();
  }
});
document.addEventListener('pointerdown', (e) => {
  if (e.target.closest('#media')) store.ui.focus = 'media';
  else if (e.target.closest('#timeline')) store.ui.focus = 'timeline';
  else if (e.target.closest('.stage')) store.ui.focus = 'preview';
}, true);

// reopen last project
const last = localStorage.getItem('lastProject');
if (last && (await window.api.exists(last))) {
  openProject(last).then(() => {});
}
