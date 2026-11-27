// OSD engine: .osd parsing, fonts, per-frame composition and drawing.
import { store } from './store.js';

// ---------------- .osd file ----------------
// Walksnail Avatar format: 40-byte header (4-char firmware id, ..., u16 cols @36, u16 rows @38),
// then frames: u32 timestamp (ms) + cols*rows u16 glyph codes.
export function parseOSD(buffer) {
  const buf = buffer instanceof ArrayBuffer ? buffer : buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
  const dv = new DataView(buf);
  if (buf.byteLength < 40) throw new Error('File too small to be an OSD recording');
  const fc = String.fromCharCode(...new Uint8Array(buf, 0, 4)).replace(/[^A-Za-z0-9]/g, '');
  let cols = dv.getUint16(36, true), rows = dv.getUint16(38, true);
  if (!(cols > 0 && cols <= 128 && rows > 0 && rows <= 64)) { cols = 53; rows = 20; }
  const cells = cols * rows;
  const fsz = 4 + cells * 2;
  const count = Math.floor((buf.byteLength - 40) / fsz);
  const times = new Float64Array(count);
  const glyphs = new Uint16Array(count * cells);
  for (let i = 0; i < count; i++) {
    const o = 40 + i * fsz;
    times[i] = dv.getUint32(o, true);
    for (let c = 0; c < cells; c++) glyphs[i * cells + c] = dv.getUint16(o + 4 + c * 2, true);
  }
  // make timestamps monotonic (defensive)
  for (let i = 1; i < count; i++) if (times[i] < times[i - 1]) times[i] = times[i - 1];
  return { fc, cols, rows, cells, count, times, glyphs, durationMs: count ? times[count - 1] : 0 };
}

export const FC_NAMES = { BTFL: 'Betaflight', ARDU: 'ArduPilot', INAV: 'INAV', QUIC: 'Quicksilver', EMUF: 'EmuFlight', KISS: 'KISS' };

export function frameIndexAt(osd, ms) {
  if (!osd.count || ms < 0) return -1;
  let lo = 0, hi = osd.count - 1;
  if (ms >= osd.times[hi]) return hi;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (osd.times[mid] <= ms) lo = mid; else hi = mid - 1;
  }
  return lo;
}
export const frameGlyphs = (osd, i) => osd.glyphs.subarray(i * osd.cells, (i + 1) * osd.cells);

const loading = new Map();
export function ensureOSD(osdId) {
  const have = store.osdData.get(osdId);
  if (have) return Promise.resolve(have);
  if (loading.has(osdId)) return loading.get(osdId);
  const meta = store.osd(osdId);
  if (!meta) return Promise.resolve(null);
  const p = window.api.read(meta.path).then((bytes) => {
    const parsed = parseOSD(bytes);
    store.osdData.set(osdId, parsed);
    loading.delete(osdId);
    store.emit('osd-loaded', osdId);
    return parsed;
  }).catch((e) => { loading.delete(osdId); console.error(e); return null; });
  loading.set(osdId, p);
  return p;
}
export const getOSD = (osdId) => { const d = store.osdData.get(osdId); if (!d && osdId) ensureOSD(osdId); return d || null; };

// ---------------- fonts ----------------
export const BUILTIN_FONTS = [
  { id: 'bf-default', fw: 'Betaflight', name: 'Default', file: 'fonts/betaflight/default.mcm' },
  { id: 'bf-betaflight', fw: 'Betaflight', name: 'Betaflight', file: 'fonts/betaflight/betaflight.mcm' },
  { id: 'bf-clarity', fw: 'Betaflight', name: 'Clarity', file: 'fonts/betaflight/clarity.mcm' },
  { id: 'bf-bold', fw: 'Betaflight', name: 'Bold', file: 'fonts/betaflight/bold.mcm' },
  { id: 'bf-impact', fw: 'Betaflight', name: 'Impact', file: 'fonts/betaflight/impact.mcm' },
  { id: 'bf-vision', fw: 'Betaflight', name: 'Vision', file: 'fonts/betaflight/vision.mcm' },
  { id: 'ap-hd', fw: 'ArduPilot', name: 'HD Original', file: 'fonts/ardupilot/user_ardu_36.png' },
  { id: 'ap-nexus', fw: 'ArduPilot', name: 'HD Nexus', file: 'fonts/ardupilot/WS_APC_Nexus_36.png' },
  { id: 'ap-conthrax', fw: 'ArduPilot', name: 'HD Conthrax', file: 'fonts/ardupilot/WS_APC_Conthrax_36.png' },
  { id: 'ap-sphere', fw: 'ArduPilot', name: 'HD Sphere', file: 'fonts/ardupilot/WS_APC_Sphere_36.png' },
  { id: 'ap-night', fw: 'ArduPilot', name: 'HD Night', file: 'fonts/ardupilot/WS_ARDU_Night_36.png' },
  { id: 'ap-clarity', fw: 'ArduPilot', name: 'Clarity', file: 'fonts/ardupilot/clarity.mcm' },
  { id: 'ap-bfstyle', fw: 'ArduPilot', name: 'BF style', file: 'fonts/ardupilot/bfstyle.mcm' },
  { id: 'ap-bold', fw: 'ArduPilot', name: 'Bold', file: 'fonts/ardupilot/bold.mcm' },
  { id: 'inav-default', fw: 'INAV', name: 'Default', file: 'fonts/inav/default.mcm' },
  { id: 'inav-clarity', fw: 'INAV', name: 'Clarity', file: 'fonts/inav/clarity.mcm' },
  { id: 'inav-bold', fw: 'INAV', name: 'Bold', file: 'fonts/inav/bold.mcm' },
  { id: 'inav-impact', fw: 'INAV', name: 'Impact', file: 'fonts/inav/impact.mcm' },
  { id: 'inav-vision', fw: 'INAV', name: 'Vision', file: 'fonts/inav/vision.mcm' },
];
export const AUTO_FONT = { BTFL: 'bf-default', ARDU: 'ap-hd', INAV: 'inav-default' };

let appPath = '';
export function setAppPath(p) { appPath = p; }

const fontCache = new Map(); // key -> font
const fontLoading = new Map();

function parseMCM(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!/^MAX7456/.test(lines[0])) throw new Error('Not a MAX7456 .mcm font');
  const data = lines.slice(1);
  const count = Math.floor(data.length / 64);
  const gw = 12, gh = 18, per = 16;
  const canvas = new OffscreenCanvas(per * gw, Math.ceil(count / per) * gh);
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(canvas.width, canvas.height);
  for (let g = 0; g < count; g++) {
    const ox = (g % per) * gw, oy = Math.floor(g / per) * gh;
    for (let b = 0; b < 54; b++) {
      const byte = parseInt(data[g * 64 + b], 2);
      for (let k = 0; k < 4; k++) {
        const v = (byte >> (6 - k * 2)) & 3;
        const px = (b * 4 + k) % gw, py = Math.floor((b * 4 + k) / gw);
        const i = ((oy + py) * canvas.width + ox + px) * 4;
        if (v === 0) { img.data[i + 3] = 255; }                       // black
        else if (v === 2) { img.data[i] = img.data[i + 1] = img.data[i + 2] = 255; img.data[i + 3] = 255; } // white
      }
    }
  }
  ctx.putImageData(img, 0, 0);
  return { gw, gh, count, per, atlas: canvas, pixel: true };
}

async function parsePNGFont(bytes) {
  const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
  // Walksnail fonts: one column of glyphs, glyph height = 1.5 x width (24x36, 36x54, 12x18).
  let gw = bmp.width, gh = Math.round(bmp.width * 1.5);
  if (bmp.height % gh !== 0 && bmp.width % 24 === 0 && bmp.width > 36) { gw = 24; gh = 36; }
  if (bmp.width % 36 === 0 && bmp.width > 36 && bmp.height % 54 === 0) { gw = 36; gh = 54; }
  const colsIn = Math.max(1, Math.floor(bmp.width / gw));
  const rowsIn = Math.floor(bmp.height / gh);
  const count = colsIn * rowsIn;
  const per = 16;
  const canvas = new OffscreenCanvas(per * gw, Math.ceil(count / per) * gh);
  const ctx = canvas.getContext('2d');
  for (let g = 0; g < count; g++) {
    // multi-column fonts are stored column-major (page per column)
    const sx = Math.floor(g / rowsIn) * gw, sy = (g % rowsIn) * gh;
    ctx.drawImage(bmp, sx, sy, gw, gh, (g % per) * gw, Math.floor(g / per) * gh, gw, gh);
  }
  return { gw, gh, count, per, atlas: canvas, pixel: gw <= 12 };
}

export function fontDef(id) {
  if (!id) return null;
  if (id.startsWith('custom:')) {
    const p = id.slice(7);
    return { id, fw: 'Custom', name: p.split(/[\\/]/).pop(), path: p };
  }
  return BUILTIN_FONTS.find((f) => f.id === id) || null;
}

export function resolveFontId(fc) {
  const id = store.project.osdStyle.fontId;
  if (id && id !== 'auto') return id;
  return AUTO_FONT[fc] || 'bf-default';
}

async function loadBase(id) {
  const def = fontDef(id);
  if (!def) throw new Error('Unknown font ' + id);
  const p = def.path || (appPath + '/' + def.file);
  const bytes = await window.api.read(p);
  if (p.toLowerCase().endsWith('.mcm')) return parseMCM(new TextDecoder().decode(bytes));
  return parsePNGFont(bytes);
}

function tinted(base, color, amount) {
  if (!amount) return base;
  const c = new OffscreenCanvas(base.atlas.width, base.atlas.height);
  const ctx = c.getContext('2d');
  ctx.drawImage(base.atlas, 0, 0);
  ctx.globalCompositeOperation = 'multiply';
  ctx.globalAlpha = amount;
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'destination-in';
  ctx.drawImage(base.atlas, 0, 0);
  return { ...base, atlas: c };
}

// Returns a ready font synchronously, or null while it loads (store emits 'font-loaded').
export function getFont(id) {
  const st = store.project.osdStyle;
  const key = `${id}|${st.tint}|${st.tintAmount}`;
  if (fontCache.has(key)) return fontCache.get(key);
  const baseKey = `${id}|base`;
  if (fontCache.has(baseKey)) {
    const f = tinted(fontCache.get(baseKey), st.tint, st.tintAmount);
    fontCache.set(key, f);
    return f;
  }
  if (!fontLoading.has(baseKey)) {
    fontLoading.set(baseKey, loadBase(id).then((f) => {
      fontCache.set(baseKey, f);
      store.emit('font-loaded', id);
    }).catch((e) => { console.error(e); store.emit('font-error', { id, error: e }); })
      .finally(() => fontLoading.delete(baseKey)));
  }
  return null;
}
export function loadFontAsync(id) {
  const f = getFont(id); if (f) return Promise.resolve(f);
  return new Promise((res) => {
    const off = store.on('font-loaded', (fid) => { if (fid === id) { off(); res(getFont(id)); } });
    const off2 = store.on('font-error', (e) => { if (e.id === id) { off2(); off(); res(null); } });
  });
}

// ---------------- composition ----------------
const BLANK = (g) => g === 0 || g === 32;

// What the OSD shows at timeline time t (null when there is nothing).
export function osdStateAt(t) {
  const l = store.clipAt(t);
  if (!l || !l.clip.osdId) return null;
  const osd = getOSD(l.clip.osdId);
  if (!osd) return { pending: true };
  const local = l.clip.in + (t - l.start);
  const ms = (local - (l.clip.osdOffset || 0)) * 1000;
  if (ms < -50 || ms > osd.durationMs + 1000) return null;
  const fi = Math.max(0, frameIndexAt(osd, Math.max(0, ms)));
  const src = frameGlyphs(osd, fi);
  const edits = store.project.frameEdits[l.clip.osdId];
  const all = store.project.frameEdits['*video'];
  const layers = [all, edits?.['*'], edits?.[fi]].filter((x) => x && Object.keys(x).length);
  let grid = src;
  if (layers.length) {
    grid = new Uint16Array(src);
    for (const layer of layers) for (const k in layer) grid[+k] = layer[k];
  }
  const items = store.project.items.filter((it) => (it.from == null || t >= it.from) && (it.to == null || t < it.to));
  // our own flight timer
  const ft = store.project.flightTimer;
  let timer = '';
  if (ft?.enabled && ft.liftoff != null && ft.col != null && ft.row != null) {
    timer = timerText(t);
    if (grid === src) grid = new Uint16Array(src);
    const w = Math.max(ft.w || 4, timer.length);
    const end = Math.min(osd.cols - 1, ft.col + (ft.w || 4) - 1);   // right-aligned like the real OSD
    for (let i = 0; i < w; i++) { const c = end - i; if (c >= 0) grid[ft.row * osd.cols + c] = 0; }
    [...timer].forEach((ch, i) => { const c = end - timer.length + 1 + i; if (c >= 0) grid[ft.row * osd.cols + c] = ch.charCodeAt(0); });
  }
  return { osd, osdId: l.clip.osdId, clipId: l.clip.id, frame: fi, grid, items, cols: osd.cols, rows: osd.rows, fc: osd.fc,
    key: `${l.clip.osdId}:${fi}:${items.map((i) => i.id).join(',')}:${timer}` };
}

// Flight time at timeline time t: 0 before liftoff, counting up, frozen after landing.
export function flightSeconds(t) {
  const ft = store.project.flightTimer;
  if (ft.liftoff == null) return 0;
  const stop = ft.land != null && ft.land > ft.liftoff ? ft.land : Infinity;
  return Math.max(0, Math.min(t, stop) - ft.liftoff);
}
export function timerText(t) { return fmtTimer(flightSeconds(t)); }
export function fmtTimer(sec) {
  const s = Math.floor(Math.max(0, sec) + 1e-6);
  const hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = s % 60;
  return hh ? `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}` : `${mm}:${String(ss).padStart(2, '0')}`;
}

// Look for the OSD's own timer ("0:00", "12:34") — prefers one next to the fly-time symbol, low on screen.
export function findTimer(grid, cols, rows) {
  const digit = (g) => g >= 48 && g <= 57;
  let best = null;
  for (let r = 0; r < rows; r++) for (let c = 1; c < cols - 2; c++) {
    const i = r * cols + c;
    if (grid[i] !== 58 || !digit(grid[i - 1]) || !digit(grid[i + 1]) || !digit(grid[i + 2])) continue;
    let start = c - 1; while (start > 0 && digit(grid[r * cols + start - 1])) start--;
    let end = c + 2; while (end + 1 < cols && (digit(grid[r * cols + end + 1]) || grid[r * cols + end + 1] === 58)) end++;
    let score = r;
    for (let k = 1; k <= 4; k++) { const g = grid[r * cols + start - k]; if (g === 0x9c || g === 0x9b || g === 0x08 || g === 0xe0) score += 50; }
    if (!best || score > best.score) best = { col: start, row: r, w: end - start + 1, score };
  }
  return best;
}

// Where the OSD grid sits on a W x H canvas.
export function geometry(W, H, cols, rows, style = store.project.osdStyle) {
  const baseCh = H / rows;
  const baseCw = (baseCh * 2) / 3;
  const s = style.scale || 1;
  const cw = baseCw * s, ch = baseCh * s;
  const x0 = (W - cw * cols) / 2 + (style.offsetX || 0) * W;
  const y0 = (H - ch * rows) / 2 + (style.offsetY || 0) * H;
  return { cw, ch, x0, y0, cols, rows };
}

export function textToGlyphs(text) {
  return text.split('\n').map((line) => [...line].map((ch) => {
    const c = ch.charCodeAt(0);
    return c < 512 ? c : 63;
  }));
}

// Item glyphs as rows (from the grid or from replacement text).
export function itemGlyphRows(item, grid, cols) {
  if (item.text != null && item.text !== '') return textToGlyphs(item.text);
  const out = [];
  for (let r = 0; r < item.h; r++) {
    const row = [];
    for (let c = 0; c < item.w; c++) {
      const col = item.col + c, rr = item.row + r;
      row.push(col < cols ? grid[rr * cols + col] || 0 : 0);
    }
    out.push(row);
  }
  return out;
}

function drawGlyph(ctx, font, g, x, y, w, h) {
  if (BLANK(g) || g >= font.count) return;
  const sx = (g % font.per) * font.gw, sy = Math.floor(g / font.per) * font.gh;
  ctx.drawImage(font.atlas, sx, sy, font.gw, font.gh, x, y, w, h);
}

// Draw a full OSD frame. Returns false if the font isn't ready yet.
export function drawOSD(ctx, W, H, state, { style = store.project.osdStyle } = {}) {
  if (!state || state.pending) return true;
  const font = getFont(resolveFontId(state.fc));
  if (!font) return false;
  const { cols, rows, grid, items } = state;
  const geo = geometry(W, H, cols, rows, style);
  ctx.save();
  ctx.globalAlpha = style.opacity ?? 1;
  ctx.imageSmoothingEnabled = !!style.smooth;
  ctx.imageSmoothingQuality = 'high';
  // cells owned by an item are drawn by the item itself
  const mask = new Uint8Array(cols * rows);
  for (const it of items) {
    for (let r = it.row; r < it.row + it.h && r < rows; r++)
      for (let c = it.col; c < it.col + it.w && c < cols; c++) mask[r * cols + c] = 1;
  }
  // pixel-align cells to avoid seams
  for (let r = 0; r < rows; r++) {
    const y = Math.round(geo.y0 + r * geo.ch), yh = Math.round(geo.y0 + (r + 1) * geo.ch) - y;
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      if (mask[i]) continue;
      const g = grid[i];
      if (BLANK(g)) continue;
      const x = Math.round(geo.x0 + c * geo.cw), xw = Math.round(geo.x0 + (c + 1) * geo.cw) - x;
      drawGlyph(ctx, font, g, x, y, xw, yh);
    }
  }
  for (const it of items) {
    if (it.hidden) continue;
    const glyphRows = itemGlyphRows(it, grid, cols);
    const sc = it.scale || 1;
    const cw = geo.cw * sc, ch = geo.ch * sc;
    const bx = geo.x0 + (it.col + (it.dx || 0)) * geo.cw;
    const by = geo.y0 + (it.row + (it.dy || 0)) * geo.ch;
    glyphRows.forEach((row, r) => row.forEach((g, c) => {
      const x = Math.round(bx + c * cw), y = Math.round(by + r * ch);
      drawGlyph(ctx, font, g, x, y, Math.round(bx + (c + 1) * cw) - x, Math.round(by + (r + 1) * ch) - y);
    }));
  }
  ctx.restore();
  return true;
}

// Bounding box of an item on screen (in canvas px).
export function itemRect(it, geo) {
  const sc = it.scale || 1;
  let w = it.w, hh = it.h;
  if (it.text != null && it.text !== '') {
    const lines = it.text.split('\n');
    w = Math.max(1, ...lines.map((l) => l.length)); hh = Math.max(1, lines.length);
  }
  return {
    x: geo.x0 + (it.col + (it.dx || 0)) * geo.cw,
    y: geo.y0 + (it.row + (it.dy || 0)) * geo.ch,
    w: w * geo.cw * sc, h: hh * geo.ch * sc,
  };
}

// Text preview of a region (ASCII-ish), used for naming items.
export function regionText(grid, cols, col, row, w, h) {
  let s = '';
  for (let r = row; r < row + h; r++) {
    let line = '';
    for (let c = col; c < col + w; c++) {
      const g = grid[r * cols + c];
      line += g >= 33 && g < 127 ? String.fromCharCode(g) : BLANK(g) ? ' ' : '·';
    }
    s += (s ? ' ' : '') + line.trim();
  }
  return s.replace(/\s+/g, ' ').trim();
}

// Find groups of cells that are ever used during the recording.
// Symbol codes the firmwares put in front of GPS coordinates.
const COORD_ICONS = {
  BTFL: { 0x89: 'GPS latitude', 0x98: 'GPS longitude' },
  ARDU: { 0xA6: 'GPS latitude', 0xA7: 'GPS longitude' },
  INAV: { 0xA6: 'GPS latitude', 0xA7: 'GPS longitude' },
};

// Find GPS coordinates (numbers like 50.3621241) so each one becomes its own item.
function findCoordinates(osd, step) {
  const { cols, rows, count } = osd;
  const spans = []; // { row, c0, c1, n, icon }
  let sampled = 0;
  for (let f = 0; f < count; f += step) {
    const g = frameGlyphs(osd, f);
    sampled++;
    for (let r = 0; r < rows; r++) {
      let line = '';
      for (let c = 0; c < cols; c++) {
        const x = g[r * cols + c];
        line += (x >= 48 && x <= 57) || x === 46 || x === 45 ? String.fromCharCode(x) : '#';
      }
      for (const m of line.matchAll(/-?\d{1,3}\.\d{4,}/g)) {
        let c0 = m.index, c1 = m.index + m[0].length - 1, icon = null;
        // include the symbol in front of the number (up to 4 cells to the left)
        for (let k = 1; k <= 4 && c0 - k >= 0; k++) {
          const x = g[r * cols + c0 - k];
          if (!BLANK(x)) { icon = x; c0 -= k; break; }
        }
        const hit = spans.find((s) => s.row === r && c0 <= s.c1 + 1 && c1 >= s.c0 - 1);
        const sp = hit || { row: r, c0, c1, n: 0, icons: {} };
        if (!hit) spans.push(sp);
        sp.c0 = Math.min(sp.c0, c0); sp.c1 = Math.max(sp.c1, c1); sp.n++;
        if (icon != null) sp.icons[icon] = (sp.icons[icon] || 0) + 1;
      }
    }
  }
  const names = COORD_ICONS[osd.fc] || {};
  const found = spans.filter((s) => s.n >= Math.max(2, sampled * 0.02)).sort((a, b) => a.row - b.row || a.c0 - b.c0);
  return found.map((s, i) => {
    // name by the symbol shown in front of it most of the time (rows can swap when the OSD screen changes)
    const [top, n] = Object.entries(s.icons).sort((a, b) => b[1] - a[1])[0] || [];
    const sure = top != null && n / s.n > 0.8 && names[top];
    return { col: s.c0, row: s.row, w: s.c1 - s.c0 + 1, h: 1, fixed: true,
      name: sure ? names[top] : `GPS coordinate ${i + 1}` };
  });
}

export function detectItems(osd) {
  const { cols, rows, count } = osd;
  const used = new Uint32Array(cols * rows);
  const step = Math.max(1, Math.floor(count / 600));
  let sampled = 0;
  for (let f = 0; f < count; f += step) {
    const g = frameGlyphs(osd, f);
    for (let i = 0; i < g.length; i++) if (!BLANK(g[i])) used[i]++;
    sampled++;
  }
  // GPS coordinates first: they sit right under each other and next to messages,
  // so the general grouping below would glue them to their neighbours.
  const coords = findCoordinates(osd, step);
  for (const b of coords) for (let c = b.col; c < b.col + b.w; c++) used[b.row * cols + c] = 0;
  // Cells shown most of the time (steady items) are grouped separately from cells that
  // only flash up now and then (status messages), otherwise messages glue everything together.
  const steady = new Uint8Array(cols * rows), rare = new Uint8Array(cols * rows);
  for (let i = 0; i < used.length; i++) {
    if (!used[i]) continue;
    if (used[i] / sampled >= 0.15) steady[i] = 1; else rare[i] = 1;
  }
  const boxes = [...coords];
  components(steady, cols, rows, boxes);
  // drop rare cells inside steady boxes, group the rest
  for (const b of boxes) for (let r = b.row; r < b.row + b.h; r++) for (let c = b.col; c < b.col + b.w; c++) rare[r * cols + c] = 0;
  components(rare, cols, rows, boxes);
  // fold tiny fragments (icons, blinking marks) into a neighbour at most one cell away
  const gap = (a, b) => Math.max(0, Math.max(a.col, b.col) - Math.min(a.col + a.w, b.col + b.w), Math.max(a.row, b.row) - Math.min(a.row + a.h, b.row + b.h));
  for (let changed = true; changed;) {
    changed = false;
    for (let i = 0; i < boxes.length && !changed; i++) {
      const a = boxes[i];
      if (a.fixed || a.w * a.h > 3) continue;
      let best = -1, bestScore = Infinity;
      boxes.forEach((b, j) => {
        if (j === i || b.fixed) return;
        const g = gap(a, b);
        const score = g * 1000 - b.w * b.h; // nearest first, then the bigger one
        if (g <= 1 && score < bestScore) { best = j; bestScore = score; }
      });
      if (best < 0) continue;
      const b = boxes[best];
      const c0 = Math.min(a.col, b.col), r0 = Math.min(a.row, b.row);
      boxes[best] = { col: c0, row: r0, w: Math.max(a.col + a.w, b.col + b.w) - c0, h: Math.max(a.row + a.h, b.row + b.h) - r0 };
      boxes.splice(i, 1);
      changed = true;
    }
  }
  const inside = (a, b) => a.col >= b.col && a.row >= b.row && a.col + a.w <= b.col + b.w && a.row + a.h <= b.row + b.h;
  const kept = boxes.filter((a, i) => a.fixed || !boxes.some((b, j) => j !== i && !b.fixed && inside(a, b) && (!inside(b, a) || j < i)));
  return nameBoxes(osd, kept);
}

function components(on, cols, rows, boxes) {
  // 1) horizontal runs per row, bridging single-cell gaps (e.g. "THROTTLE ARMED")
  const segs = [];
  for (let r = 0; r < rows; r++) {
    let c = 0;
    while (c < cols) {
      if (!on[r * cols + c]) { c++; continue; }
      let e = c;
      // extend while the next used cell is at most 2 blanks away
      for (;;) {
        let n = e + 1;
        while (n < cols && n <= e + 3 && !on[r * cols + n]) n++;
        if (n < cols && n <= e + 3 && on[r * cols + n]) e = n; else break;
      }
      segs.push({ r, c0: c, c1: e });
      c = e + 1;
    }
  }
  // 2) stack runs from neighbouring rows only when they line up (similar span)
  const parent = segs.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < segs.length; i++) for (let j = i + 1; j < segs.length; j++) {
    const a = segs[i], b = segs[j];
    if (b.r !== a.r + 1) continue;
    const ov = Math.min(a.c1, b.c1) - Math.max(a.c0, b.c0) + 1;
    if (ov <= 0) continue;
    const big = Math.max(a.c1 - a.c0, b.c1 - b.c0) + 1;
    if (ov / big >= 0.5) parent[find(j)] = find(i);
  }
  const groups = new Map();
  segs.forEach((s, i) => {
    const k = find(i);
    const g = groups.get(k) || { minC: 1e9, maxC: -1, minR: 1e9, maxR: -1 };
    g.minC = Math.min(g.minC, s.c0); g.maxC = Math.max(g.maxC, s.c1); g.minR = Math.min(g.minR, s.r); g.maxR = Math.max(g.maxR, s.r);
    groups.set(k, g);
  });
  for (const g of groups.values()) boxes.push({ col: g.minC, row: g.minR, w: g.maxC - g.minC + 1, h: g.maxR - g.minR + 1 });
}

function nameBoxes(osd, boxes) {
  const { cols, count } = osd;
  // name each box using the busiest frame for that region
  const mid = frameGlyphs(osd, Math.floor(count / 2));
  return boxes.map((b) => {
    let best = mid, bestN = -1;
    for (let f = 0; f < count; f += Math.max(1, Math.floor(count / 40))) {
      const g = frameGlyphs(osd, f); let n = 0;
      for (let r = b.row; r < b.row + b.h; r++) for (let c = b.col; c < b.col + b.w; c++) if (!BLANK(g[r * cols + c])) n++;
      if (n > bestN) { bestN = n; best = g; }
    }
    const txt = regionText(best, cols, b.col, b.row, b.w, b.h);
    if (b.name) return b;
    return { ...b, name: txt ? (txt.length > 22 ? txt.slice(0, 21) + '…' : txt) : `Item ${b.col},${b.row}` };
  }).sort((a, b) => a.row - b.row || a.col - b.col);
}
