// Video preview: gap-free playback across clips, OSD overlay, mouse tools, quick frame export.
import { store } from './store.js';
import { h, icon, iconBtn, $, clamp, fmtTime, mediaUrl, uid, toast, stripExt, basename, dragPointer, joinPath } from './util.js';
import { osdStateAt, drawOSD, geometry, itemRect, regionText, resolveFontId, loadFontAsync } from './osd.js';

let stageWrap, stage, canvas, ctx, vids, active = 0, timeEl, durEl, playBtn, hintEl, toolBtns = {};
let playing = false;
let dirty = true;
let lastState = null;
let geoCache = null;
const audioEls = new Map();
const proxyBusy = new Set();
let info = null;
let hoverItem = null;
let rubber = null; // rectangle being drawn (grid coords)

export const player = {
  get playing() { return playing; },
  play, pause, toggle: () => (playing ? pause() : play()), seek, step,
  activeVideo: () => vids[active],
};

export function initPreview(el, appInfo) {
  info = appInfo;
  const mk = () => h('video', { class: 'pv', preload: 'auto', crossorigin: 'anonymous', playsinline: true, muted: true });
  vids = [mk(), mk()];
  vids.forEach((v, i) => {
    v.style.opacity = i === 0 ? 1 : 0;
    v.addEventListener('error', () => onVideoError(v));
    v.addEventListener('seeked', () => { dirty = true; });
    v.addEventListener('loadeddata', () => { dirty = true; });
  });
  canvas = h('canvas', { class: 'overlay', tabindex: '0' });
  ctx = canvas.getContext('2d');
  hintEl = h('div', { class: 'stage-hint' });
  stage = h('div', { class: 'stage' }, vids[0], vids[1], canvas, hintEl);
  stageWrap = h('div', { class: 'stage-wrap' }, stage);

  const tool = (id, ic, label, key) => (toolBtns[id] = h('button', { class: 'tool', title: `${label} (${key})`, onclick: () => setTool(id) }, icon(ic, 16), h('span', {}, label)));
  const toolbar = h('div', { class: 'preview-tools' },
    h('div', { class: 'seg' }, tool('items', 'pointer', 'Items', 'V'), tool('move', 'move', 'Move OSD', 'M'), tool('chars', 'type', 'Characters', 'T')),
    h('div', { class: 'spacer' }),
    h('span', { class: 'osd-info muted small' }),
    iconBtn('panel', 'Show / hide settings panel', () => store.emit('toggle-inspector')),
  );

  timeEl = h('span', { class: 'tc' }, '00:00:00');
  durEl = h('span', { class: 'tc dim' }, '00:00:00');
  playBtn = h('button', { class: 'play-btn', title: 'Play / pause (Space)', onclick: () => player.toggle() }, icon('play', 18));
  const frameMenu = h('div', { class: 'menu hidden' },
    h('button', { onclick: () => { hideMenu(); exportFrame({ ask: true }); } }, icon('save', 14), 'Save frame as…'),
    h('button', { onclick: () => { hideMenu(); exportFrame({ osdOnly: true }); } }, icon('osd', 14), 'Save OSD only (transparent)'),
    h('button', { onclick: () => { hideMenu(); exportFrame({ clipboard: true }); } }, icon('clipboard', 14), 'Copy frame to clipboard'),
    h('button', { onclick: () => { hideMenu(); chooseFrameFolder(); } }, icon('folder', 14), 'Change frames folder…'));
  const hideMenu = () => frameMenu.classList.add('hidden');
  document.addEventListener('pointerdown', (e) => { if (!frameMenu.parentElement.contains(e.target)) hideMenu(); });
  const transport = h('div', { class: 'transport' },
    h('div', { class: 'tc-box' }, timeEl, h('span', { class: 'dim' }, ' / '), durEl),
    h('div', { class: 'transport-mid' },
      iconBtn('skip-back', 'Go to start (Home)', () => seek(0)),
      iconBtn('step-back', 'Previous frame (←)', () => step(-1)),
      playBtn,
      iconBtn('step-forward', 'Next frame (→)', () => step(1)),
      iconBtn('skip-forward', 'Go to end (End)', () => seek(store.duration()))),
    h('div', { class: 'transport-right' },
      h('div', { class: 'split-btn' },
        h('button', { class: 'btn sm', title: 'Quick export: save this frame as PNG (F)', onclick: () => exportFrame({}) }, icon('camera', 14), 'Frame'),
        h('button', { class: 'btn sm caret', title: 'More frame export options', onclick: () => frameMenu.classList.toggle('hidden') }, icon('chevron-down', 13)),
        frameMenu)));

  const inspectorHost = h('div', { class: 'inspector', id: 'inspector' });
  el.append(h('div', { class: 'preview-main' }, toolbar, stageWrap, transport), inspectorHost);

  new ResizeObserver(fitStage).observe(stageWrap);
  setupPointer();
  setupKeys();

  store.on('project', (k) => { if (k !== 'time') { dirty = true; updateDuration(); if (!playing) syncToPlayhead(); } });
  store.on('osd-loaded', () => (dirty = true));
  store.on('font-loaded', () => (dirty = true));
  store.on('seek', (t) => seek(t));
  store.on('tool', () => (dirty = true));
  setTool(store.ui.tool);
  requestAnimationFrame(loop);
  updateDuration();
  return inspectorHost;
}

// ---------------- layout ----------------
function fitStage() {
  const { width: W, height: H } = store.output();
  const r = stageWrap.getBoundingClientRect();
  const pad = 16;
  const s = Math.max(0.05, Math.min((r.width - pad * 2) / W, (r.height - pad * 2) / H));
  const w = Math.floor(W * s), hh = Math.floor(H * s);
  stage.style.width = w + 'px'; stage.style.height = hh + 'px';
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(w * dpr); canvas.height = Math.round(hh * dpr);
  dirty = true;
}
let lastOut = '';
function updateDuration() {
  durEl.textContent = fmtTime(store.duration());
  const o = store.output(); const k = o.width + 'x' + o.height;
  if (k !== lastOut) { lastOut = k; fitStage(); }
}

// ---------------- playback ----------------
const vel = () => vids[active];
const other = () => vids[1 - active];
const fps = () => store.output().fps || 60;

function urlFor(clip) {
  const m = store.video(clip.mediaId);
  return m ? mediaUrl(m.proxyPath || m.path) : '';
}
function setTime(el, t) {
  const apply = () => { if (Math.abs(el.currentTime - t) > 0.0005) el.currentTime = t; };
  if (el.readyState >= 1) apply(); else el.addEventListener('loadedmetadata', apply, { once: true });
}
function load(el, clip, local) {
  const url = urlFor(clip);
  if (el.dataset.src !== url) { el.dataset.src = url; el.src = url; }
  el.dataset.clip = clip.id;
  setTime(el, local);
}
function show(i) {
  active = i;
  vids[i].style.opacity = store.project.layers.video.visible ? 1 : 0;
  vids[1 - i].style.opacity = 0;
}
function applyAudioSettings() {
  const s = store.project.layers.sound;
  for (const v of vids) { v.muted = !(s.enabled && s.camera); v.volume = clamp(s.volume ?? 1, 0, 1); }
}

function preloadAfter(l) {
  const lay = store.layout();
  const next = lay[l.index + 1];
  if (!next) return;
  const o = other();
  if (o.dataset.clip === next.clip.id && Math.abs(o.currentTime - next.clip.in) < 0.05) return;
  load(o, next.clip, next.clip.in);
}

export function seek(t) {
  const D = store.duration();
  t = clamp(t, 0, Math.max(0, D));
  store.ui.playhead = t;
  const l = store.clipAt(t);
  if (l) {
    const local = l.clip.in + (t - l.start);
    const url = urlFor(l.clip);
    if (vel().dataset.src === url) { vel().dataset.clip = l.clip.id; setTime(vel(), local); }
    else if (other().dataset.src === url) { other().dataset.clip = l.clip.id; setTime(other(), local); swapPause(); }
    else load(vel(), l.clip, local);
    show(active);
    if (!playing) preloadAfter(l);
    else vel().play().catch(() => {});
  } else {
    vids.forEach((v) => (v.style.opacity = 0));
  }
  syncAudio(true);
  dirty = true;
  timeEl.textContent = fmtTime(t, fps());
  store.emit('time', t);
}
function swapPause() { const old = vel(); show(1 - active); old.pause(); }
function syncToPlayhead() { seek(store.ui.playhead); }

export function step(frames) {
  if (playing) pause();
  seek(store.ui.playhead + frames / fps());
}

export function play() {
  if (!store.project.timeline.video.length && !store.project.timeline.audio.length) { toast('Add some videos to the timeline first'); return; }
  if (store.ui.playhead >= store.duration() - 0.01) seek(0);
  playing = true;
  applyAudioSettings();
  playBtn.replaceChildren(icon('pause', 18));
  const l = store.clipAt(store.ui.playhead);
  if (l) { vel().dataset.clip = l.clip.id; vel().play().catch(() => {}); preloadAfter(l); }
  syncAudio(true);
  store.emit('playing', true);
}
export function pause() {
  playing = false;
  vids.forEach((v) => v.pause());
  for (const a of audioEls.values()) a.pause();
  playBtn.replaceChildren(icon('play', 18));
  store.emit('playing', false);
  dirty = true;
}

function advance() {
  const lay = store.layout();
  const cur = lay.find((l) => l.clip.id === vel().dataset.clip);
  const D = store.duration();
  if (!cur) { seek(store.ui.playhead); return; } // timeline changed under us
  const el = vel();
  const t = cur.start + (el.currentTime - cur.clip.in);
  const endLocal = cur.clip.out;
  if (el.currentTime >= endLocal - 0.5 / fps() || el.ended) {
    const next = lay[cur.index + 1];
    if (!next) {
      store.ui.playhead = Math.min(cur.end, D);
      if (store.ui.playhead >= D - 0.02) { pause(); seek(D); }
      return;
    }
    const o = other();
    if (o.dataset.src !== urlFor(next.clip)) load(o, next.clip, next.clip.in);
    else { o.dataset.clip = next.clip.id; if (Math.abs(o.currentTime - next.clip.in) > 0.05) setTime(o, next.clip.in); }
    o.play().catch(() => {});
    const old = el;
    show(1 - active);
    old.pause();
    store.ui.playhead = next.start;
    setTimeout(() => preloadAfter(next), 50);
    return;
  }
  store.ui.playhead = clamp(t, cur.start, cur.end);
}

// Sound layer clips play through <audio> elements kept in sync with the playhead.
function syncAudio(force = false) {
  const s = store.project.layers.sound;
  const t = store.ui.playhead;
  const live = new Set();
  for (const c of store.project.timeline.audio) {
    const a = store.audio(c.audioId); if (!a) continue;
    const len = c.out - c.in;
    const inside = s.enabled && t >= c.start && t < c.start + len;
    let el = audioEls.get(c.id);
    if (!inside) { if (el && !el.paused) el.pause(); continue; }
    live.add(c.id);
    if (!el) { el = new Audio(); el.crossOrigin = 'anonymous'; el.preload = 'auto'; audioEls.set(c.id, el); }
    const url = mediaUrl(a.path);
    if (el.dataset.src !== url) { el.dataset.src = url; el.src = url; }
    el.volume = clamp((c.volume ?? 1) * (s.volume ?? 1), 0, 1);
    const want = c.in + (t - c.start);
    if (force || Math.abs(el.currentTime - want) > 0.25) { try { el.currentTime = want; } catch {} }
    if (playing && el.paused) el.play().catch(() => {});
    if (!playing && !el.paused) el.pause();
  }
  for (const [id, el] of audioEls) if (!live.has(id)) { el.pause(); if (!store.project.timeline.audio.find((c) => c.id === id)) { el.src = ''; audioEls.delete(id); } }
}

let lastWall = 0;
function loop(now) {
  requestAnimationFrame(loop);
  if (playing) {
    const before = store.ui.playhead;
    const vd = store.videoDuration();
    if (before < vd - 1e-3 || !store.project.timeline.audio.length) advance();
    else {
      // past the last video clip: run on wall clock for the sound layer
      store.ui.playhead = Math.min(store.duration(), before + (now - lastWall) / 1000);
      vids.forEach((v) => (v.style.opacity = 0));
      if (store.ui.playhead >= store.duration() - 1e-3) pause();
    }
    syncAudio(false);
    timeEl.textContent = fmtTime(store.ui.playhead, fps());
    store.emit('time', store.ui.playhead);
    dirty = true;
  }
  lastWall = now;
  if (dirty) { dirty = false; draw(); }
}

async function onVideoError(el) {
  const clip = store.project.timeline.video.find((c) => c.id === el.dataset.clip);
  const m = clip && store.video(clip.mediaId);
  if (!m || m.proxyPath || proxyBusy.has(m.id)) return;
  proxyBusy.add(m.id);
  const t = toast(`The preview can't play ${m.name} (${m.vcodec}). Making a preview copy… (export still uses the original)`, { timeout: 0 });
  try {
    m.proxyPath = await window.api.proxy(m.path);
    t.close(); toast('Preview copy ready', { kind: 'ok' });
    el.dataset.src = '';
    syncToPlayhead();
  } catch (e) { t.close(); toast(String(e.message || e), { kind: 'error', timeout: 8000 }); }
  finally { proxyBusy.delete(m.id); }
}

// ---------------- drawing ----------------
function cssSize() { return { W: stage.clientWidth, H: stage.clientHeight }; }

function draw() {
  const dpr = window.devicePixelRatio || 1;
  const { W, H } = cssSize();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const t = store.ui.playhead;
  const st = osdStateAt(t);
  lastState = st && !st.pending ? st : null;
  vids[active].style.opacity = store.project.layers.video.visible && store.clipAt(t) ? 1 : 0;
  hintEl.textContent = !store.project.timeline.video.length ? 'Import videos, select the parts, and press Join' : '';
  hintEl.classList.toggle('show', !store.project.timeline.video.length);
  const infoEl = $('.osd-info');
  if (!lastState) { geoCache = null; if (infoEl) infoEl.textContent = st?.pending ? 'Loading OSD…' : store.project.timeline.video.length ? 'No OSD here' : ''; return; }
  const geo = geometry(W, H, lastState.cols, lastState.rows);
  geoCache = geo;
  if (infoEl) {
    const o = store.osd(lastState.osdId);
    infoEl.textContent = `${o?.name || ''} · frame ${lastState.frame + 1}/${lastState.osd.count}`;
  }
  if (store.project.layers.osd.visible) {
    if (!drawOSD(ctx, W, H, lastState)) dirty = true;
  }
  drawToolOverlay(geo);
}

function drawToolOverlay(geo) {
  const tool = store.ui.tool;
  const { cols, rows } = lastState;
  if (tool === 'move') {
    ctx.save();
    ctx.strokeStyle = 'rgba(255,122,69,.9)'; ctx.setLineDash([6, 4]); ctx.lineWidth = 1;
    ctx.strokeRect(geo.x0 + .5, geo.y0 + .5, geo.cw * cols, geo.ch * rows);
    ctx.restore();
  }
  if (tool === 'items') {
    ctx.save();
    for (const it of lastState.items) {
      const r = itemRect(it, geo);
      const sel = it.id === store.ui.selectedItem;
      ctx.setLineDash(sel ? [] : [4, 3]);
      ctx.strokeStyle = sel ? '#ff7a45' : it.id === hoverItem ? 'rgba(255,255,255,.85)' : 'rgba(255,255,255,.35)';
      ctx.lineWidth = sel ? 2 : 1;
      ctx.strokeRect(r.x - 1, r.y - 1, r.w + 2, r.h + 2);
      if (it.hidden) {
        ctx.fillStyle = 'rgba(255,90,90,.12)'; ctx.fillRect(r.x, r.y, r.w, r.h);
        ctx.beginPath(); ctx.moveTo(r.x, r.y); ctx.lineTo(r.x + r.w, r.y + r.h); ctx.strokeStyle = 'rgba(255,120,120,.6)'; ctx.stroke();
      }
      // dashed ghost of the original place when moved
      if ((it.dx || it.dy) && sel) {
        ctx.setLineDash([2, 3]); ctx.strokeStyle = 'rgba(255,122,69,.5)'; ctx.lineWidth = 1;
        ctx.strokeRect(geo.x0 + it.col * geo.cw, geo.y0 + it.row * geo.ch, it.w * geo.cw, it.h * geo.ch);
      }
    }
    if (rubber) {
      const x = Math.min(rubber.c0, rubber.c1), y = Math.min(rubber.r0, rubber.r1);
      const w = Math.abs(rubber.c1 - rubber.c0) + 1, hh = Math.abs(rubber.r1 - rubber.r0) + 1;
      ctx.setLineDash([]); ctx.fillStyle = 'rgba(255,122,69,.15)'; ctx.strokeStyle = '#ff7a45';
      ctx.fillRect(geo.x0 + x * geo.cw, geo.y0 + y * geo.ch, w * geo.cw, hh * geo.ch);
      ctx.strokeRect(geo.x0 + x * geo.cw, geo.y0 + y * geo.ch, w * geo.cw, hh * geo.ch);
    }
    ctx.restore();
  }
  if (tool === 'chars') {
    ctx.save();
    ctx.strokeStyle = 'rgba(255,255,255,.08)'; ctx.lineWidth = 1;
    ctx.beginPath();
    for (let c = 0; c <= cols; c++) { const x = Math.round(geo.x0 + c * geo.cw) + .5; ctx.moveTo(x, geo.y0); ctx.lineTo(x, geo.y0 + rows * geo.ch); }
    for (let r = 0; r <= rows; r++) { const y = Math.round(geo.y0 + r * geo.ch) + .5; ctx.moveTo(geo.x0, y); ctx.lineTo(geo.x0 + cols * geo.cw, y); }
    ctx.stroke();
    // mark edited cells
    const ed = store.project.frameEdits[lastState.osdId] || {};
    ctx.fillStyle = 'rgba(255,122,69,.18)';
    for (const layer of [store.project.frameEdits['*video'], ed['*'], ed[lastState.frame]]) if (layer) for (const k in layer) {
      const c = k % cols, r = Math.floor(k / cols);
      ctx.fillRect(geo.x0 + c * geo.cw, geo.y0 + r * geo.ch, geo.cw, geo.ch);
    }
    const sb = selBox();
    if (sb && (sb.w > 1 || sb.h > 1)) {
      ctx.fillStyle = 'rgba(255,122,69,.22)'; ctx.strokeStyle = '#ff7a45'; ctx.lineWidth = 1.5; ctx.setLineDash([4, 3]);
      ctx.fillRect(geo.x0 + sb.col * geo.cw, geo.y0 + sb.row * geo.ch, sb.w * geo.cw, sb.h * geo.ch);
      ctx.strokeRect(geo.x0 + sb.col * geo.cw, geo.y0 + sb.row * geo.ch, sb.w * geo.cw, sb.h * geo.ch);
      ctx.setLineDash([]);
    }
    const cur = store.ui.charCursor;
    if (cur != null) {
      const c = cur % cols, r = Math.floor(cur / cols);
      ctx.strokeStyle = '#ff7a45'; ctx.lineWidth = 2;
      ctx.strokeRect(geo.x0 + c * geo.cw, geo.y0 + r * geo.ch, geo.cw, geo.ch);
    }
    ctx.restore();
  }
}

// ---------------- tools ----------------
export function setTool(t) {
  store.ui.tool = t;
  for (const [k, b] of Object.entries(toolBtns)) b.classList.toggle('active', k === t);
  canvas.dataset.tool = t;
  if (t === 'chars') { store.ui.inspectorTab = 'chars'; canvas.focus(); }
  else if (t === 'items' && store.ui.inspectorTab === 'chars') store.ui.inspectorTab = 'items';
  else if (t === 'move') store.ui.inspectorTab = 'look';
  store.emit('tool', t);
  dirty = true;
}

function localPos(e) { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
function cellAt(p, geo, cols, rows) {
  const c = Math.floor((p.x - geo.x0) / geo.cw), r = Math.floor((p.y - geo.y0) / geo.ch);
  return { c: clamp(c, 0, cols - 1), r: clamp(r, 0, rows - 1), inside: c >= 0 && c < cols && r >= 0 && r < rows };
}
function hitItem(p) {
  if (!lastState || !geoCache) return null;
  for (let i = lastState.items.length - 1; i >= 0; i--) {
    const it = lastState.items[i]; const r = itemRect(it, geoCache);
    if (p.x >= r.x - 3 && p.x <= r.x + r.w + 3 && p.y >= r.y - 3 && p.y <= r.y + r.h + 3) return it;
  }
  return null;
}

function setupPointer() {
  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    store.ui.focus = 'preview';
    canvas.focus();
    const tool = store.ui.tool;
    const p0 = localPos(e);
    if (!lastState || !geoCache) return;
    const geo = geoCache;
    if (tool === 'move') {
      if (store.project.layers.osd.locked) return lockedToast();
      const st = store.project.osdStyle;
      const sx = st.offsetX, sy = st.offsetY;
      const { W, H } = cssSize();
      let moved = false;
      dragPointer(e, (dx, dy) => {
        if (!moved) { store.checkpoint('Move OSD'); moved = true; }
        st.offsetX = sx + dx / W; st.offsetY = sy + dy / H;
        store.changed('osd-live');
      }, () => { if (moved) store.changed('osd'); });
      return;
    }
    if (tool === 'items') {
      const it = hitItem(p0);
      if (it) {
        store.ui.selectedItem = it.id;
        store.ui.inspectorTab = 'items';
        store.emit('project', 'selection');
        if (store.project.layers.osd.locked) return;
        const real = store.project.items.find((x) => x.id === it.id);
        const sdx = real.dx || 0, sdy = real.dy || 0;
        let moved = false;
        dragPointer(e, (dx, dy, ev) => {
          if (!moved && Math.hypot(dx, dy) < 3) return;
          if (!moved) { store.checkpoint('Move item'); moved = true; }
          let nx = sdx + dx / geo.cw, ny = sdy + dy / geo.ch;
          if (!ev.shiftKey) { nx = Math.round(nx); ny = Math.round(ny); }
          real.dx = nx; real.dy = ny;
          store.changed('osd-live');
        }, () => { if (moved) store.changed('osd'); });
        return;
      }
      // draw a new item rectangle
      const c0 = cellAt(p0, geo, lastState.cols, lastState.rows);
      if (!c0.inside) { store.ui.selectedItem = null; store.emit('project', 'selection'); dirty = true; return; }
      rubber = { c0: c0.c, r0: c0.r, c1: c0.c, r1: c0.r, moved: false };
      dragPointer(e, (dx, dy, ev) => {
        const c1 = cellAt(localPos(ev), geo, lastState.cols, lastState.rows);
        rubber.c1 = c1.c; rubber.r1 = c1.r; rubber.moved = rubber.moved || Math.hypot(dx, dy) > 4; dirty = true;
      }, () => {
        const r = rubber; rubber = null; dirty = true;
        if (!r.moved) { store.ui.selectedItem = null; store.emit('project', 'selection'); return; }
        if (store.project.layers.osd.locked) return lockedToast();
        const col = Math.min(r.c0, r.c1), row = Math.min(r.r0, r.r1);
        const w = Math.abs(r.c1 - r.c0) + 1, hh = Math.abs(r.r1 - r.r0) + 1;
        createItem({ col, row, w, h: hh });
      });
      return;
    }
    if (tool === 'chars') {
      const c = cellAt(p0, geo, lastState.cols, lastState.rows);
      if (!c.inside) { store.ui.charSel = null; dirty = true; return; }
      store.ui.charCursor = c.r * lastState.cols + c.c;
      store.ui.charSel = { c0: c.c, r0: c.r, c1: c.c, r1: c.r };
      store.emit('char-cursor'); dirty = true;
      dragPointer(e, (dx, dy, ev) => {
        const c1 = cellAt(localPos(ev), geo, lastState.cols, lastState.rows);
        store.ui.charSel.c1 = c1.c; store.ui.charSel.r1 = c1.r; dirty = true;
      }, () => { const b = selBox(); if (b) store.ui.charCursor = b.row * lastState.cols + b.col; canvas.focus(); store.emit('char-cursor'); });
    }
  });
  canvas.addEventListener('pointermove', (e) => {
    if (store.ui.tool !== 'items') return;
    const it = hitItem(localPos(e));
    const id = it ? it.id : null;
    canvas.style.cursor = it ? 'move' : 'crosshair';
    if (id !== hoverItem) { hoverItem = id; dirty = true; }
  });
  canvas.addEventListener('wheel', (e) => {
    if (store.ui.tool !== 'move' || !lastState) return;
    e.preventDefault();
    if (store.project.layers.osd.locked) return;
    const st = store.project.osdStyle;
    if (!wheelTimer) store.checkpoint('Scale OSD');
    clearTimeout(wheelTimer); wheelTimer = setTimeout(() => { wheelTimer = null; }, 400);
    st.scale = clamp(Math.round(st.scale * (e.deltaY < 0 ? 1.03 : 1 / 1.03) * 1000) / 1000, 0.2, 4);
    store.changed('osd-live');
  }, { passive: false });
  canvas.addEventListener('dblclick', () => {
    if (store.ui.tool === 'move') store.mutate('Reset OSD position', (p) => { p.osdStyle.offsetX = 0; p.osdStyle.offsetY = 0; p.osdStyle.scale = 1; });
  });
}
let wheelTimer = null;
function lockedToast() { toast('The OSD layer is locked (unlock it in Layers)'); }

export function createItem(box, extra = {}) {
  const name = lastState ? regionText(lastState.grid, lastState.cols, box.col, box.row, box.w, box.h) : '';
  const it = { id: uid('item'), name: name ? (name.length > 22 ? name.slice(0, 21) + '…' : name) : `Item ${box.col},${box.row}`,
    col: box.col, row: box.row, w: box.w, h: box.h, dx: 0, dy: 0, scale: 1, hidden: false, text: null, from: null, to: null, manual: true, ...extra };
  store.mutate('New item', (p) => p.items.push(it));
  store.ui.selectedItem = it.id;
  store.ui.inspectorTab = 'items';
  store.emit('project', 'selection');
  return it;
}

// ---------------- character editing ----------------
// Selected block of cells (null if none).
export function selBox() {
  const s = store.ui.charSel; if (!s) return null;
  const col = Math.min(s.c0, s.c1), row = Math.min(s.r0, s.r1);
  return { col, row, w: Math.abs(s.c1 - s.c0) + 1, h: Math.abs(s.r1 - s.r0) + 1 };
}
function editLayer(p) {
  if (store.ui.charScope === 'video') return (p.frameEdits['*video'] ||= {});
  const ed = (p.frameEdits[lastState.osdId] ||= {});
  return (ed[store.ui.charScope === 'clip' ? '*' : String(lastState.frame)] ||= {});
}
export function writeCells(cells, glyph) {
  if (!lastState) return toast('No OSD at this point of the timeline');
  if (store.project.layers.osd.locked) return lockedToast();
  store.mutate(glyph ? 'Edit characters' : 'Erase characters', (p) => { const layer = editLayer(p); for (const c of cells) layer[c] = glyph; });
  dirty = true;
}
export function writeGlyph(cell, glyph, { advance = true } = {}) {
  writeCells([cell], glyph);
  if (advance && lastState) store.ui.charCursor = Math.min(cell + 1, lastState.cols * lastState.rows - 1);
  store.ui.charSel = null;
  store.emit('char-cursor');
}
function selCells() {
  const b = selBox(); if (!b || !lastState) return [];
  const out = [];
  for (let r = b.row; r < b.row + b.h; r++) for (let c = b.col; c < b.col + b.w; c++) out.push(r * lastState.cols + c);
  return out;
}
export function clearEdits(scope) {
  if (!lastState) return;
  store.mutate('Clear edits', (p) => {
    if (scope === 'video') { delete p.frameEdits['*video']; return; }
    const ed = p.frameEdits[lastState.osdId]; if (!ed) return;
    if (scope === 'all') { delete p.frameEdits[lastState.osdId]; delete p.frameEdits['*video']; }
    else if (scope === 'clip') delete ed['*'];
    else delete ed[lastState.frame];
  });
}
export const currentOSDState = () => lastState;

function setupKeys() {
  canvas.addEventListener('keydown', (e) => {
    if (store.ui.tool !== 'chars' || store.ui.charCursor == null || !lastState) return;
    const cols = lastState.cols, n = cols * lastState.rows;
    let cur = store.ui.charCursor;
    const k = e.key;
    let handled = true;
    const multi = selCells();
    if (multi.length > 1 && (k === 'Backspace' || k === 'Delete')) {
      writeCells(multi, 0);
      e.preventDefault(); e.stopPropagation(); store.emit('char-cursor'); return;
    }
    if (k.startsWith('Arrow') || k === 'Escape') store.ui.charSel = null;
    if (k === 'ArrowLeft') cur = Math.max(0, cur - 1);
    else if (k === 'ArrowRight') cur = Math.min(n - 1, cur + 1);
    else if (k === 'ArrowUp') cur = Math.max(0, cur - cols);
    else if (k === 'ArrowDown') cur = Math.min(n - 1, cur + cols);
    else if (k === 'Backspace') { cur = Math.max(0, cur - 1); writeGlyph(cur, 0, { advance: false }); }
    else if (k === 'Delete') writeGlyph(cur, 0, { advance: false });
    else if (k === 'Escape') cur = null;
    else if (k.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) { writeGlyph(cur, k === ' ' ? 0 : k.charCodeAt(0)); cur = store.ui.charCursor; }
    else handled = false;
    if (handled) { e.preventDefault(); e.stopPropagation(); store.ui.charCursor = cur; store.emit('char-cursor'); dirty = true; }
  });
}
export const previewTyping = () => document.activeElement === canvas && store.ui.tool === 'chars' && store.ui.charCursor != null;
export function invalidate() { dirty = true; }

// ---------------- quick frame export ----------------
async function chooseFrameFolder() {
  const r = await window.api.openDialog({ properties: ['openDirectory', 'createDirectory'], title: 'Folder for exported frames' });
  if (r) { store.project.exportSettings.frameFolder = r[0]; store.changed('settings'); toast('Frames will be saved to ' + r[0]); }
}

export async function renderFrameCanvas({ osdOnly = false } = {}) {
  const { width: W, height: H } = store.output();
  const c = new OffscreenCanvas(W, H);
  const cx = c.getContext('2d');
  const t = store.ui.playhead;
  if (!osdOnly && store.project.layers.video.visible && store.clipAt(t)) {
    const v = vel();
    if (v.readyState >= 2 && v.videoWidth) {
      const s = Math.min(W / v.videoWidth, H / v.videoHeight);
      const w = v.videoWidth * s, hh = v.videoHeight * s;
      cx.fillStyle = '#000'; cx.fillRect(0, 0, W, H);
      cx.drawImage(v, (W - w) / 2, (H - hh) / 2, w, hh);
    }
  }
  if (store.project.layers.osd.visible) {
    const st = osdStateAt(t);
    if (st && !st.pending) {
      await loadFontAsync(resolveFontId(st.fc));
      drawOSD(cx, W, H, st);
    }
  }
  return c;
}

export async function exportFrame({ ask = false, osdOnly = false, clipboard = false } = {}) {
  if (!store.project.timeline.video.length) return toast('Nothing to export yet');
  try {
    const c = await renderFrameCanvas({ osdOnly });
    const blob = await c.convertToBlob({ type: 'image/png' });
    if (clipboard) {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      return toast('Frame copied to clipboard', { kind: 'ok' });
    }
    const l = store.clipAt(store.ui.playhead);
    const m = l && store.video(l.clip.mediaId);
    const name = `${m ? stripExt(m.name) : 'frame'}_${fmtTime(store.ui.playhead, fps()).replace(/:/g, '-')}${osdOnly ? '_osd' : ''}.png`;
    let out;
    const folder = store.project.exportSettings.frameFolder || joinPath(info.pictures, 'OSD Splice', info.sep);
    if (ask) {
      out = await window.api.saveDialog({ title: 'Save frame', defaultPath: joinPath(folder, name, info.sep), filters: [{ name: 'PNG image', extensions: ['png'] }] });
      if (!out) return;
    } else out = joinPath(folder, name, info.sep);
    await window.api.write(out, new Uint8Array(await blob.arrayBuffer()));
    toast('Saved ' + basename(out), { kind: 'ok', action: { label: 'Show', run: () => window.api.showInFolder(out) } });
  } catch (e) {
    console.error(e);
    toast('Could not export frame: ' + (e.message || e), { kind: 'error' });
  }
}
