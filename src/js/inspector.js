// Settings panel beside the preview: OSD look, items, characters, clip timing.
import { store } from './store.js';
import { h, icon, iconBtn, clamp, fmtTime, toast, basename } from './util.js';
import { BUILTIN_FONTS, FC_NAMES, AUTO_FONT, fontDef, getFont, resolveFontId, detectItems, getOSD, ensureOSD } from './osd.js';
import { setMarker, clearMarker, locateTimer } from './flighttimer.js';
import { fmtTimer } from './osd.js';
import { player } from './preview.js';
import { currentOSDState, writeGlyph, clearEdits, invalidate } from './preview.js';

let root, body, tabsEl;
let pending = false;
let customFonts = JSON.parse(localStorage.getItem('customFonts') || '[]');

export function initInspector(el) {
  root = el;
  tabsEl = h('div', { class: 'tabs small' });
  body = h('div', { class: 'insp-body' });
  root.append(tabsEl, body);
  store.on('project', (k) => { if (k !== 'inspector' && k !== 'osd-live') render(); else if (k === 'osd-live') refreshNumbers(); });
  store.on('tool', render);
  store.on('font-loaded', () => { if (store.ui.inspectorTab === 'chars') render(); });
  store.on('char-cursor', () => { if (store.ui.inspectorTab === 'chars') renderCursorInfo(); });
  store.on('time', () => { if (store.ui.inspectorTab === 'chars') renderCursorInfo(); });
  store.on('toggle-inspector', () => { root.classList.toggle('collapsed'); localStorage.setItem('inspectorCollapsed', root.classList.contains('collapsed') ? '1' : '0'); });
  store.on('import-font', (p) => addCustomFont(p));
  if (localStorage.getItem('inspectorCollapsed') === '1') root.classList.add('collapsed');
  render();
}

// --- live edit helpers (one undo step per slider drag / field edit) ---
function live(label, fn) {
  if (!pending) { store.checkpoint(label); pending = true; }
  fn(store.project);
  store.changed('inspector');
  invalidate();
}
function done() { pending = false; }

function slider({ label, value, min, max, step, fmt = (v) => v, onInput, key }) {
  const out = h('span', { class: 'val' }, fmt(value));
  const inp = h('input', { type: 'range', min, max, step, value, dataset: key ? { key } : {} });
  inp.addEventListener('input', () => { const v = +inp.value; out.textContent = fmt(v); onInput(v); });
  inp.addEventListener('change', done);
  inp.addEventListener('dblclick', () => { if (inp.dataset.default != null) { inp.value = inp.dataset.default; inp.dispatchEvent(new Event('input')); done(); } });
  return h('div', { class: 'field' }, h('label', {}, label, out), inp);
}
function num({ label, value, step = 1, min, max, onInput, width }) {
  const inp = h('input', { type: 'number', value: Number.isFinite(value) ? +(+value).toFixed(3) : '', step, min, max, style: width ? { width } : null });
  inp.addEventListener('input', () => { if (inp.value !== '' && isFinite(+inp.value)) onInput(+inp.value); });
  inp.addEventListener('change', done);
  return h('label', { class: 'num' }, h('span', {}, label), inp);
}
const section = (title, ...kids) => h('div', { class: 'section' }, h('div', { class: 'sec-title' }, title), ...kids);

function tab(id, label) {
  return h('button', { class: 'tab' + (store.ui.inspectorTab === id ? ' active' : ''), onclick: () => { store.ui.inspectorTab = id; render(); } }, label);
}

function render() {
  if (!root) return;
  tabsEl.replaceChildren(tab('look', 'Look'), tab('items', 'Items'), tab('chars', 'Characters'), tab('timer', 'Timer'), tab('clip', 'Clip'));
  const t = store.ui.inspectorTab;
  body.replaceChildren(t === 'look' ? lookTab() : t === 'items' ? itemsTab() : t === 'chars' ? charsTab() : t === 'timer' ? timerTab() : clipTab());
}

// Update slider values while the OSD is dragged on the preview.
function refreshNumbers() {
  if (store.ui.inspectorTab === 'look' && !pending) render();
  if (store.ui.inspectorTab === 'items' && !pending) render();
}

// ---------------- Look ----------------
function currentFc() {
  const l = store.clipAt(store.ui.playhead) || store.layout()[0];
  const o = l?.clip.osdId && store.osd(l.clip.osdId);
  return o?.fc || 'BTFL';
}

function fontSelect() {
  const st = store.project.osdStyle;
  const fc = currentFc();
  const autoName = fontDef(AUTO_FONT[fc] || 'bf-default');
  const sel = h('select', {});
  sel.append(h('option', { value: 'auto' }, `Automatic (${FC_NAMES[fc] || fc} · ${autoName?.name})`));
  for (const fw of ['ArduPilot', 'Betaflight', 'INAV']) {
    const g = h('optgroup', { label: fw });
    for (const f of BUILTIN_FONTS.filter((x) => x.fw === fw)) g.append(h('option', { value: f.id }, `${f.name}`));
    sel.append(g);
  }
  if (customFonts.length) {
    const g = h('optgroup', { label: 'Your fonts' });
    for (const p of customFonts) g.append(h('option', { value: 'custom:' + p }, basename(p)));
    sel.append(g);
  }
  if (st.fontId.startsWith('custom:') && !customFonts.includes(st.fontId.slice(7))) sel.append(h('option', { value: st.fontId }, basename(st.fontId.slice(7))));
  sel.value = st.fontId;
  sel.addEventListener('change', () => { store.mutate('Change font', (p) => { p.osdStyle.fontId = sel.value; }); });
  return sel;
}

async function loadFontDialog() {
  const r = await window.api.openDialog({ title: 'Load OSD font', properties: ['openFile'], filters: [{ name: 'OSD fonts', extensions: ['png', 'mcm'] }] });
  if (r) addCustomFont(r[0]);
}
function addCustomFont(p) {
  if (!customFonts.includes(p)) { customFonts.push(p); localStorage.setItem('customFonts', JSON.stringify(customFonts.slice(-20))); }
  store.mutate('Change font', (pr) => { pr.osdStyle.fontId = 'custom:' + p; });
  toast('Font loaded: ' + basename(p), { kind: 'ok' });
}

function lookTab() {
  const st = store.project.osdStyle;
  const out = store.output();
  const pct = (v) => (v >= 0 ? '+' : '') + (v * 100).toFixed(1) + '%';
  const fitWidth = () => {
    const l = store.layout()[0]; const o = l?.clip.osdId && store.osd(l.clip.osdId);
    const cols = o?.cols || 53, rows = o?.rows || 20;
    const gridW = (out.height / rows) * (2 / 3) * cols;
    store.mutate('Fit OSD', (p) => { p.osdStyle.scale = Math.round(Math.min(4, out.width / gridW) * 1000) / 1000; p.osdStyle.offsetX = 0; });
  };
  return h('div', {},
    section('Font',
      h('div', { class: 'row' }, fontSelect(), iconBtn('download', 'Load a font file (.png Walksnail font or .mcm)', loadFontDialog)),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: st.smooth, onchange: (e) => store.mutate('Smoothing', (p) => (p.osdStyle.smooth = e.target.checked)) }), 'Smooth edges (off = sharp pixels)')),
    section('Position & size',
      h('p', { class: 'hint' }, 'Tip: pick ', h('b', {}, 'Move OSD'), ' above the preview, then drag the OSD and use the mouse wheel to resize it. Double-click resets it.'),
      slider({ label: 'Size', value: st.scale, min: 0.3, max: 2.5, step: 0.005, fmt: (v) => Math.round(v * 100) + '%', onInput: (v) => live('Resize OSD', (p) => (p.osdStyle.scale = v)) }),
      slider({ label: 'Left / right', value: st.offsetX, min: -0.5, max: 0.5, step: 0.001, fmt: pct, onInput: (v) => live('Move OSD', (p) => (p.osdStyle.offsetX = v)) }),
      slider({ label: 'Up / down', value: st.offsetY, min: -0.5, max: 0.5, step: 0.001, fmt: pct, onInput: (v) => live('Move OSD', (p) => (p.osdStyle.offsetY = v)) }),
      h('div', { class: 'row gap' },
        h('button', { class: 'btn sm', onclick: () => store.mutate('Center OSD', (p) => { p.osdStyle.offsetX = 0; p.osdStyle.offsetY = 0; }) }, 'Center'),
        h('button', { class: 'btn sm', onclick: fitWidth, title: 'Scale the OSD so it fills the video width' }, icon('fit', 14), 'Fit width'),
        h('button', { class: 'btn sm', onclick: () => store.mutate('Reset OSD', (p) => { Object.assign(p.osdStyle, { scale: 1, offsetX: 0, offsetY: 0 }); }) }, 'Reset'))),
    section('Appearance',
      slider({ label: 'Opacity', value: st.opacity, min: 0.05, max: 1, step: 0.01, fmt: (v) => Math.round(v * 100) + '%', onInput: (v) => live('Opacity', (p) => (p.osdStyle.opacity = v)) }),
      h('div', { class: 'field' }, h('label', {}, 'Colour'),
        h('div', { class: 'row gap' },
          (() => { const c = h('input', { type: 'color', value: st.tint }); c.addEventListener('input', () => live('Colour', (p) => { p.osdStyle.tint = c.value; if (!p.osdStyle.tintAmount) p.osdStyle.tintAmount = 1; })); c.addEventListener('change', () => { done(); render(); }); return c; })(),
          h('div', { class: 'grow' }, slider({ label: 'Strength', value: st.tintAmount, min: 0, max: 1, step: 0.01, fmt: (v) => Math.round(v * 100) + '%', onInput: (v) => live('Colour', (p) => (p.osdStyle.tintAmount = v)) }))))),
  );
}

// ---------------- Items ----------------
function autoDetect() {
  const l = store.clipAt(store.ui.playhead) || store.layout().find((x) => x.clip.osdId);
  if (!l?.clip.osdId) return toast('No OSD at the playhead. Add a video with OSD to the timeline first.');
  ensureOSD(l.clip.osdId).then((osd) => {
    if (!osd) return toast('Could not read OSD file', { kind: 'error' });
    const found = detectItems(osd);
    // Items you changed (moved, hidden, new text, time range, renamed by hand) are kept;
    // untouched ones are replaced by the new result so re-running picks up improvements.
    const touched = (i) => i.dx || i.dy || i.hidden || (i.text != null && i.text !== '') || i.from != null || i.to != null || (i.scale && i.scale !== 1) || i.manual;
    const keep = store.project.items.filter(touched);
    const overlaps = (a, b) => a.col < b.col + b.w && b.col < a.col + a.w && a.row < b.row + b.h && b.row < a.row + a.h;
    const fresh = found.filter((f) => !keep.some((e) => overlaps(e, f)));
    if (!fresh.length && !found.length) return toast('No OSD items found');
    store.mutate('Find items', (p) => {
      p.items = [...keep, ...fresh.map((f) => ({ id: store.newId('item'), name: f.name, col: f.col, row: f.row, w: f.w, h: f.h, dx: 0, dy: 0, scale: 1, hidden: false, text: null, from: null, to: null }))];
      if (store.ui.selectedItem && !p.items.some((i) => i.id === store.ui.selectedItem)) store.ui.selectedItem = null;
    });
    toast(`Found ${fresh.length} item${fresh.length === 1 ? '' : 's'}` + (keep.length ? ` · kept ${keep.length} you changed` : ''), { kind: 'ok' });
  });
}

function itemsTab() {
  const items = store.project.items;
  const selId = store.ui.selectedItem;
  const list = h('div', { class: 'item-list' });
  for (const it of items) {
    const timed = it.from != null || it.to != null;
    list.append(h('div', { class: 'item-row' + (it.id === selId ? ' selected' : ''), onclick: () => { store.ui.selectedItem = it.id; render(); invalidate(); } },
      h('button', { class: 'icon-btn sm', title: it.hidden ? 'Show' : 'Hide', onclick: (e) => { e.stopPropagation(); store.mutate(it.hidden ? 'Show item' : 'Hide item', () => (it.hidden = !it.hidden)); } }, icon(it.hidden ? 'eye-off' : 'eye', 14)),
      h('span', { class: 'in-name' + (it.hidden ? ' dim' : '') }, it.name || 'Item'),
      it.text != null && it.text !== '' ? h('span', { class: 'badge' }, 'text') : null,
      (it.dx || it.dy) ? h('span', { class: 'badge' }, 'moved') : null,
      timed ? h('span', { class: 'badge', title: 'Only for part of the video' }, icon('clock', 11)) : null,
      h('button', { class: 'icon-btn sm del', title: 'Delete item (the OSD goes back to normal here)', onclick: (e) => { e.stopPropagation(); deleteItem(it.id); } }, icon('trash', 13))));
  }
  const sel = items.find((i) => i.id === selId);
  return h('div', {},
    section('OSD items',
      h('p', { class: 'hint' }, 'An item is a group of OSD characters (battery, altitude, GPS…). With the ', h('b', {}, 'Items'), ' tool, drag over the OSD on the preview to make one, then drag it to move it.'),
      h('div', { class: 'row gap' },
        h('button', { class: 'btn sm primary', onclick: autoDetect }, icon('wand', 14), 'Find items automatically'),
        items.length ? h('button', { class: 'btn sm', onclick: () => store.mutate('Remove all items', (p) => { p.items = []; }) }, 'Remove all') : null),
      items.length ? list : h('div', { class: 'muted small pad' }, 'No items yet.')),
    sel ? itemEditor(sel) : null);
}

export function deleteItem(id) {
  store.mutate('Delete item', (p) => { p.items = p.items.filter((i) => i.id !== id); });
  if (store.ui.selectedItem === id) store.ui.selectedItem = null;
}

function itemEditor(it) {
  const nameInp = h('input', { type: 'text', value: it.name || '' });
  nameInp.addEventListener('input', () => live('Rename item', () => { it.name = nameInp.value; it.manual = true; }));
  nameInp.addEventListener('change', () => { done(); render(); });
  const txt = h('textarea', { rows: 2, placeholder: 'Leave empty to show the real OSD values', spellcheck: 'false' }, it.text ?? '');
  txt.addEventListener('input', () => live('Replace text', () => (it.text = txt.value === '' ? null : txt.value)));
  txt.addEventListener('change', () => { done(); render(); });
  const fmtT = (v) => (v == null ? '—' : fmtTime(v, store.output().fps));
  return h('div', { class: 'item-editor' },
    section('Selected item',
      h('div', { class: 'field' }, h('label', {}, 'Name'), nameInp),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: it.hidden, onchange: (e) => store.mutate('Hide item', () => (it.hidden = e.target.checked)) }), 'Hide this item'),
      h('div', { class: 'sub' }, 'Move (in characters)'),
      h('div', { class: 'row gap' },
        num({ label: '→', value: it.dx || 0, step: 0.5, onInput: (v) => live('Move item', () => (it.dx = v)) }),
        num({ label: '↓', value: it.dy || 0, step: 0.5, onInput: (v) => live('Move item', () => (it.dy = v)) }),
        h('button', { class: 'btn sm', onclick: () => store.mutate('Reset item position', () => { it.dx = 0; it.dy = 0; }) }, 'Reset')),
      slider({ label: 'Size', value: it.scale || 1, min: 0.5, max: 3, step: 0.05, fmt: (v) => Math.round(v * 100) + '%', onInput: (v) => live('Item size', () => (it.scale = v)) }),
      h('div', { class: 'sub' }, 'Area on the original OSD grid'),
      h('div', { class: 'row gap wrap' },
        num({ label: 'col', value: it.col, min: 0, onInput: (v) => live('Item area', () => (it.col = Math.max(0, Math.round(v)))) }),
        num({ label: 'row', value: it.row, min: 0, onInput: (v) => live('Item area', () => (it.row = Math.max(0, Math.round(v)))) }),
        num({ label: 'w', value: it.w, min: 1, onInput: (v) => live('Item area', () => (it.w = Math.max(1, Math.round(v)))) }),
        num({ label: 'h', value: it.h, min: 1, onInput: (v) => live('Item area', () => (it.h = Math.max(1, Math.round(v)))) })),
      h('div', { class: 'field' }, h('label', {}, 'Replace with text'), txt),
      h('div', { class: 'sub' }, 'When does this apply?'),
      h('div', { class: 'time-range' },
        h('span', {}, 'From ', h('b', {}, fmtT(it.from))),
        h('button', { class: 'btn xs', onclick: () => store.mutate('Item start', () => (it.from = store.ui.playhead)) }, 'Set to playhead'),
        it.from != null ? iconBtn('x', 'From the beginning', () => store.mutate('Item start', () => (it.from = null)), 'sm') : null),
      h('div', { class: 'time-range' },
        h('span', {}, 'Until ', h('b', {}, fmtT(it.to))),
        h('button', { class: 'btn xs', onclick: () => store.mutate('Item end', () => (it.to = store.ui.playhead)) }, 'Set to playhead'),
        it.to != null ? iconBtn('x', 'Until the end', () => store.mutate('Item end', () => (it.to = null)), 'sm') : null),
      h('div', { class: 'row gap' },
        h('button', { class: 'btn sm danger', onclick: () => deleteItem(it.id) }, icon('trash', 14), 'Delete item'))));
}

// ---------------- Characters ----------------
let cursorInfoEl = null;
function charsTab() {
  const st = currentOSDState();
  cursorInfoEl = h('div', { class: 'cursor-info' });
  const fontId = resolveFontId(st?.fc || currentFc());
  const font = getFont(fontId);
  const pal = h('canvas', { class: 'palette' });
  const per = 16, cell = 17, cellH = Math.round(cell * 1.5);
  if (font) {
    const count = Math.min(font.count, 512);
    pal.width = per * cell * 2; pal.height = Math.ceil(count / per) * cellH * 2;
    pal.style.width = per * cell + 'px'; pal.style.height = Math.ceil(count / per) * cellH + 'px';
    const c = pal.getContext('2d');
    c.scale(2, 2);
    c.fillStyle = '#2b2c33'; c.fillRect(0, 0, per * cell, Math.ceil(count / per) * cellH);
    c.imageSmoothingEnabled = true;
    for (let g = 0; g < count; g++) {
      const x = (g % per) * cell, y = Math.floor(g / per) * cellH;
      c.drawImage(font.atlas, (g % font.per) * font.gw, Math.floor(g / font.per) * font.gh, font.gw, font.gh, x, y, cell, cellH);
    }
    pal.title = 'Click a symbol to put it at the cursor';
    pal.addEventListener('mousemove', (e) => {
      const r = pal.getBoundingClientRect(); const g = Math.floor((e.clientY - r.top) / cellH) * per + Math.floor((e.clientX - r.left) / cell);
      pal.title = `Symbol ${g} (0x${g.toString(16)})` + (g >= 33 && g < 127 ? ` "${String.fromCharCode(g)}"` : '');
    });
    pal.addEventListener('click', (e) => {
      const r = pal.getBoundingClientRect();
      const g = Math.floor((e.clientY - r.top) / cellH) * per + Math.floor((e.clientX - r.left) / cell);
      if (store.ui.charCursor == null) return toast('First click a place on the OSD in the preview');
      writeGlyph(store.ui.charCursor, g);
      document.querySelector('.overlay')?.focus();
    });
  }
  const scope = (v, label, sub) => h('label', { class: 'radio' }, h('input', { type: 'radio', name: 'scope', checked: store.ui.charScope === v, onchange: () => { store.ui.charScope = v; } }), h('span', {}, h('b', {}, label), h('small', {}, sub)));
  const node = h('div', {},
    section('Edit characters',
      h('p', { class: 'hint' }, 'Pick the ', h('b', {}, 'Characters'), ' tool. Click a place on the OSD and type, or ', h('b', {}, 'drag a box'), ' over characters and press Delete to erase them all. While typing, arrow keys move the cursor; press ', h('b', {}, 'Esc'), ' to use them for frame stepping again.'),
      h('div', { class: 'sub' }, 'Where should edits apply?'),
      scope('video', 'Whole video', 'every part on the timeline — use this to remove GPS, speed…'),
      scope('clip', 'This clip only', 'every frame of the current part'),
      scope('frame', 'This moment only', 'one OSD update (about 0.15 s)'),
      h('p', { class: 'hint' }, 'Erasing a value that changes (GPS, speed) keeps that place empty. To move it instead, use the Items tool.'),
      cursorInfoEl),
    section('Symbols', font ? pal : h('div', { class: 'muted small' }, 'Loading font…')),
    section('Undo edits',
      h('div', { class: 'row gap wrap' },
        h('button', { class: 'btn sm', onclick: () => clearEdits('video') }, 'Whole video'),
        h('button', { class: 'btn sm', onclick: () => clearEdits('clip') }, 'This clip'),
        h('button', { class: 'btn sm', onclick: () => clearEdits('frame') }, 'This moment'),
        h('button', { class: 'btn sm danger', onclick: () => clearEdits('all') }, 'Everything'))));
  renderCursorInfo();
  return node;
}
function renderCursorInfo() {
  if (!cursorInfoEl) return;
  const st = currentOSDState();
  const cur = store.ui.charCursor;
  if (!st) { cursorInfoEl.textContent = 'No OSD at the playhead.'; return; }
  if (cur == null) { cursorInfoEl.textContent = `Frame ${st.frame + 1} of ${st.osd.count}. No cell selected.`; return; }
  const g = st.grid[cur];
  cursorInfoEl.textContent = `Frame ${st.frame + 1} · column ${cur % st.cols}, row ${Math.floor(cur / st.cols)} · symbol ${g}` + (g >= 33 && g < 127 ? ` "${String.fromCharCode(g)}"` : '');
}

// ---------------- Flight timer ----------------
function timerTab() {
  const ft = store.project.flightTimer;
  const fps = store.output().fps;
  const markerRow = (kind, label, ic) => {
    const t = ft[kind];
    return h('div', { class: 'marker-row ' + kind },
      h('span', { class: 'mr-ico' }, icon(ic, 14)),
      h('span', { class: 'mr-label' }, label, h('b', {}, t == null ? 'not set' : fmtTime(t, fps))),
      t != null ? iconBtn('play', 'Go there', () => player.seek(t), 'sm') : null,
      h('button', { class: 'btn xs', onclick: () => setMarker(kind) }, 'Set to playhead'),
      t != null ? iconBtn('x', 'Remove', () => clearMarker(kind), 'sm') : null);
  };
  const flight = ft.liftoff != null ? (ft.land ?? store.duration()) - ft.liftoff : 0;
  return h('div', {},
    section('Flight timer',
      h('p', { class: 'hint' }, 'If the OSD timer stayed at 0:00, mark when you took off and landed. The app draws its own timer in the same place: 0:00 before liftoff, counting during the flight, stopped after landing.'),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: ft.enabled, onchange: async (e) => {
        store.mutate('Flight timer', (p) => (p.flightTimer.enabled = e.target.checked));
        if (e.target.checked && ft.col == null) { await locateTimer(); store.changed('timer'); }
      } }), 'Draw my own flight timer'),
      markerRow('liftoff', 'Liftoff', 'takeoff'),
      markerRow('land', 'Land', 'landing'),
      ft.liftoff != null ? h('div', { class: 'kv' }, h('span', {}, 'Flight time'), h('b', {}, fmtTimer(flight) + (ft.land == null ? ' (until the end)' : ''))) : null,
      h('p', { class: 'hint' }, 'Shortcuts: ', h('b', {}, '['), ' liftoff, ', h('b', {}, ']'), ' land. You can also drag the flags on the timeline.')),
    section('Where it is drawn',
      h('div', { class: 'row gap' },
        h('button', { class: 'btn sm', onclick: async () => { store.checkpoint('Find timer'); await locateTimer(); store.changed('timer'); } }, icon('wand', 14), 'Find the OSD timer')),
      h('div', { class: 'row gap wrap' },
        num({ label: 'col', value: ft.col ?? 0, min: 0, onInput: (v) => live('Timer place', (p) => (p.flightTimer.col = Math.max(0, Math.round(v)))) }),
        num({ label: 'row', value: ft.row ?? 0, min: 0, onInput: (v) => live('Timer place', (p) => (p.flightTimer.row = Math.max(0, Math.round(v)))) }),
        num({ label: 'width', value: ft.w ?? 4, min: 1, onInput: (v) => live('Timer place', (p) => (p.flightTimer.w = Math.max(1, Math.round(v)))) })),
      h('p', { class: 'hint' }, 'Column / row of the first digit on the OSD grid (Characters tool shows them). To move the timer somewhere else, use the Items tool on it.')));
}

// ---------------- Clip ----------------
function clipTab() {
  const sel = store.project.timeline.video.filter((c) => store.ui.selectedClips.has(c.id));
  const clip = sel.length === 1 ? sel[0] : store.clipAt(store.ui.playhead)?.clip;
  if (!clip) return h('div', { class: 'muted small pad' }, 'Select a clip in the timeline.');
  const m = store.video(clip.mediaId);
  const osdSel = h('select', {});
  osdSel.append(h('option', { value: '' }, 'No OSD'));
  for (const o of store.project.osds) osdSel.append(h('option', { value: o.id }, o.name));
  osdSel.value = clip.osdId || '';
  osdSel.addEventListener('change', () => store.mutate('Attach OSD', () => { clip.osdId = osdSel.value || null; }));
  const nudge = (d) => store.mutate('OSD timing', () => (clip.osdOffset = Math.round(((clip.osdOffset || 0) + d) * 1000) / 1000));
  return h('div', {},
    section('Clip',
      h('div', { class: 'kv' }, h('span', {}, 'File'), h('b', { title: m?.path }, m?.name || '?')),
      h('div', { class: 'kv' }, h('span', {}, 'Used part'), h('b', {}, `${fmtTime(clip.in)} – ${fmtTime(clip.out)}`)),
      h('div', { class: 'kv' }, h('span', {}, 'Length'), h('b', {}, fmtTime(clip.out - clip.in)))),
    section('OSD for this clip',
      h('div', { class: 'field' }, h('label', {}, 'OSD file'), osdSel),
      h('div', { class: 'sub' }, 'Timing (if the OSD is early or late)'),
      h('div', { class: 'row gap' },
        h('button', { class: 'btn xs', onclick: () => nudge(-0.1) }, '−0.1s'),
        h('button', { class: 'btn xs', onclick: () => nudge(-1 / 60) }, '−1f'),
        num({ label: 's', value: clip.osdOffset || 0, step: 0.01, width: '70px', onInput: (v) => live('OSD timing', () => (clip.osdOffset = v)) }),
        h('button', { class: 'btn xs', onclick: () => nudge(1 / 60) }, '+1f'),
        h('button', { class: 'btn xs', onclick: () => nudge(0.1) }, '+0.1s')),
      h('p', { class: 'hint' }, 'You can also drag the OSD bar left or right in the timeline.')));
}
