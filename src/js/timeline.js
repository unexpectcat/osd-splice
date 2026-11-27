// Timeline (bottom-right): ruler, Video / OSD / Sound layers, clip editing.
import { store } from './store.js';
import { h, icon, iconBtn, clamp, fmtTime, fmtDur, mediaUrl, uid, toast, dragPointer } from './util.js';
import { player } from './preview.js';
import { setMarker, clearMarker } from './flighttimer.js';
import { importPaths, addVideosToTimeline, droppedPaths, makeClip, suggestions, acceptSuggestion, dismissSuggestion } from './media.js';

const LANE = { video: 72, osd: 44, sound: 48 };
const RULER_H = 34;

let markersEl;
let root, scroller, content, ruler, rulerCanvas, lanes = {}, headers, playheadEl, zoomInput, tcEl;
let dragging = false;
const els = { video: new Map(), osd: new Map(), audio: new Map() };
const thumbCache = new Map();
let follow = true;

const z = () => store.ui.zoom;
const locked = (layer) => store.project.layers[layer]?.locked;

export function initTimeline(el) {
  root = el;
  tcEl = h('span', { class: 'tc' }, '00:00:00:00');
  zoomInput = h('input', { type: 'range', min: 0, max: 1000, value: zoomToSlider(store.ui.zoom), class: 'zoom', title: 'Zoom (Ctrl + mouse wheel)' });
  zoomInput.addEventListener('input', () => setZoom(sliderToZoom(+zoomInput.value)));
  const toolbar = h('div', { class: 'tl-toolbar' },
    h('div', { class: 'tabs' }, h('button', { class: 'tab active' }, icon('layers', 14), 'Layers')),
    h('div', { class: 'tl-tools' },
      iconBtn('scissors', 'Split clip at playhead (S)', splitAtPlayhead),
      iconBtn('trash', 'Delete selected clips (Delete)', deleteSelected),
      h('div', { class: 'tl-sep' }),
      h('button', { class: 'btn sm marker-btn liftoff', title: 'Mark liftoff at the playhead ([) — starts the flight timer', onclick: () => setMarker('liftoff') }, icon('takeoff', 14), 'Liftoff'),
      h('button', { class: 'btn sm marker-btn land', title: 'Mark landing at the playhead (]) — stops the flight timer', onclick: () => setMarker('land') }, icon('landing', 14), 'Land'),
    ),
    h('div', { class: 'spacer' }),
    tcEl,
    h('div', { class: 'spacer' }),
    iconBtn('minus', 'Zoom out', () => setZoom(z() / 1.5)),
    zoomInput,
    iconBtn('plus', 'Zoom in', () => setZoom(z() * 1.5)),
    iconBtn('fit', 'Fit whole timeline', fitZoom),
  );
  headers = h('div', { class: 'tl-headers' });
  rulerCanvas = h('canvas', { class: 'ruler-canvas' });
  ruler = h('div', { class: 'tl-ruler' }, rulerCanvas);
  lanes.video = h('div', { class: 'lane lane-video', dataset: { lane: 'video' } });
  lanes.osd = h('div', { class: 'lane lane-osd', dataset: { lane: 'osd' } });
  lanes.sound = h('div', { class: 'lane lane-sound', dataset: { lane: 'sound' } });
  playheadEl = h('div', { class: 'playhead' }, h('div', { class: 'ph-knob' }));
  markersEl = h('div', { class: 'markers' });
  content = h('div', { class: 'tl-content' }, ruler, lanes.video, lanes.osd, lanes.sound, markersEl, playheadEl);
  scroller = h('div', { class: 'tl-scroll' }, content);
  root.append(toolbar, h('div', { class: 'tl-main' }, headers, scroller));

  scroller.addEventListener('scroll', drawRuler);
  scroller.addEventListener('wheel', onWheel, { passive: false });
  new ResizeObserver(() => { drawRuler(); }).observe(scroller);
  ruler.addEventListener('pointerdown', scrub);
  playheadEl.querySelector('.ph-knob').addEventListener('pointerdown', scrub);
  for (const lane of Object.values(lanes)) {
    lane.addEventListener('pointerdown', (e) => {
      if (e.target !== lane) return;
      store.ui.focus = 'timeline';
      store.ui.selectedClips.clear(); store.ui.selectedAudio.clear();
      scrub(e);
      render();
    });
    lane.addEventListener('dragover', onDragOver);
    lane.addEventListener('dragleave', () => lane.classList.remove('drop'));
    lane.addEventListener('drop', onDrop);
  }
  store.on('project', (k) => { if (k === 'timeline-live') relayout(); else if (k !== 'osd-live' && k !== 'inspector') render(); });
  store.on('time', (t) => { movePlayhead(t); });
  store.on('playing', (p) => { follow = p; });
  store.on('fit-timeline', () => requestAnimationFrame(fitZoom));
  render();
}

// ---------- zoom ----------
const ZMIN = 0.5, ZMAX = 400;
function zoomToSlider(v) { return Math.round((Math.log(v / ZMIN) / Math.log(ZMAX / ZMIN)) * 1000); }
function sliderToZoom(s) { return ZMIN * Math.pow(ZMAX / ZMIN, s / 1000); }
function setZoom(v, anchorX = null) {
  const old = z();
  v = clamp(v, ZMIN, ZMAX);
  const ax = anchorX ?? (store.ui.playhead * old - scroller.scrollLeft);
  const tAnchor = (scroller.scrollLeft + ax) / old;
  store.ui.zoom = v;
  zoomInput.value = zoomToSlider(v);
  render();
  scroller.scrollLeft = tAnchor * v - ax;
  drawRuler();
}
function fitZoom() {
  const D = store.duration();
  if (!D) return;
  setZoom((scroller.clientWidth - 60) / D);
  scroller.scrollLeft = 0;
}
function onWheel(e) {
  if (e.ctrlKey || e.metaKey) {
    e.preventDefault();
    const r = scroller.getBoundingClientRect();
    setZoom(z() * (e.deltaY < 0 ? 1.15 : 1 / 1.15), e.clientX - r.left);
  } else if (!e.shiftKey && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
    e.preventDefault();
    scroller.scrollLeft += e.deltaY;
  }
}

// ---------- ruler ----------
function niceStep() {
  const steps = [1 / 30, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
  for (const s of steps) if (s * z() >= 80) return s;
  return 3600;
}
function drawRuler() {
  const w = scroller.clientWidth, dpr = window.devicePixelRatio || 1;
  if (!w) return;
  rulerCanvas.width = w * dpr; rulerCanvas.height = RULER_H * dpr;
  rulerCanvas.style.width = w + 'px'; rulerCanvas.style.height = RULER_H + 'px';
  const c = rulerCanvas.getContext('2d');
  c.scale(dpr, dpr);
  c.clearRect(0, 0, w, RULER_H);
  const sl = scroller.scrollLeft;
  const major = niceStep(), minor = major / 5;
  const t0 = Math.floor(sl / z() / minor) * minor;
  const t1 = (sl + w) / z();
  const css = getComputedStyle(document.documentElement);
  const dim = css.getPropertyValue('--text-3').trim() || '#666';
  const txt = css.getPropertyValue('--text-2').trim() || '#999';
  c.font = '11px ' + (css.getPropertyValue('--font-ui').trim() || 'sans-serif');
  c.textBaseline = 'top';
  for (let t = t0; t <= t1 + minor; t += minor) {
    const x = t * z() - sl + 8;
    const isMajor = Math.abs(t / major - Math.round(t / major)) < 1e-6;
    c.fillStyle = isMajor ? txt : dim;
    c.beginPath(); c.arc(x, 9, isMajor ? 3 : 1.6, 0, Math.PI * 2); c.fill();
    if (isMajor) {
      c.fillStyle = txt;
      const label = major < 1 ? fmtTime(t, store.output().fps).slice(-5) : t < 60 && major < 60 ? Math.round(t) + 's' : fmtTime(t);
      c.fillText(label, x - 3, 17);
    }
  }
}

// ---------- rendering ----------
const X = (t) => t * z() + 8; // left padding inside lanes

function headerRow(id, label, ic, height) {
  const L = store.project.layers[id];
  const btns = [];
  btns.push(h('button', { class: 'lh-btn' + (L.locked ? ' on' : ''), title: L.locked ? 'Unlock layer' : 'Lock layer', onclick: () => store.mutate('Lock layer', (p) => (p.layers[id].locked = !p.layers[id].locked)) }, icon(L.locked ? 'lock' : 'unlock', 15)));
  if (id === 'sound') {
    btns.push(h('button', { class: 'lh-btn' + (L.enabled ? '' : ' off'), title: L.enabled ? 'Turn sound off' : 'Turn sound on', onclick: () => store.mutate('Sound on/off', (p) => (p.layers.sound.enabled = !p.layers.sound.enabled)) }, icon(L.enabled ? 'volume' : 'volume-x', 15)));
  } else {
    btns.push(h('button', { class: 'lh-btn' + (L.visible ? '' : ' off'), title: L.visible ? 'Hide layer' : 'Show layer', onclick: () => store.mutate('Show/hide layer', (p) => (p.layers[id].visible = !p.layers[id].visible)) }, icon(L.visible ? 'eye' : 'eye-off', 15)));
  }
  const extra = id === 'sound' && L.enabled ? h('div', { class: 'lh-extra' },
    h('label', { class: 'check xsmall', title: 'Include the sound recorded with the video' }, h('input', { type: 'checkbox', checked: L.camera, onchange: (e) => store.mutate('Camera sound', (p) => (p.layers.sound.camera = e.target.checked)) }), 'camera'),
    (() => { const r = h('input', { type: 'range', min: 0, max: 1, step: 0.01, value: L.volume, class: 'vol', title: 'Volume' }); r.addEventListener('input', () => { store.project.layers.sound.volume = +r.value; store.changed('inspector'); }); return r; })()) : null;
  return h('div', { class: `lane-head lh-${id}`, style: { height: height + 'px' } },
    h('div', { class: 'lh-pill' + (id === 'sound' && !L.enabled ? ' disabled' : '') },
      h('div', { class: 'lh-title' }, icon(ic, 14), h('span', {}, label)), extra,
      h('div', { class: 'lh-btns' }, ...btns)));
}

export function render() {
  if (!root || dragging) return;
  const p = store.project;
  const lay = store.layout();
  const D = store.duration();
  const sugs = suggestions();
  const ghostLen = sugs.filter((x) => x.atEnd).reduce((a, x) => a + x.after.reduce((b, v) => b + v.duration, 0), 0);
  const width = Math.max(scroller.clientWidth, X(D + ghostLen) + 400);
  content.style.width = width + 'px';
  headers.replaceChildren(
    h('div', { class: 'lane-head ruler-head', style: { height: RULER_H + 'px' } }),
    headerRow('video', 'Video', 'film', LANE.video),
    headerRow('osd', 'OSD', 'osd', LANE.osd),
    headerRow('sound', 'Sound', 'music', LANE.sound));
  lanes.video.style.height = LANE.video + 'px';
  lanes.osd.style.height = LANE.osd + 'px';
  lanes.sound.style.height = LANE.sound + 'px';
  for (const k of ['video', 'osd', 'sound']) lanes[k].classList.toggle('locked', !!locked(k));
  lanes.video.classList.toggle('hidden-layer', !p.layers.video.visible);
  lanes.osd.classList.toggle('hidden-layer', !p.layers.osd.visible);
  lanes.sound.classList.toggle('disabled', !p.layers.sound.enabled);

  // video
  els.video.clear();
  const vfrag = document.createDocumentFragment();
  if (!lay.length) vfrag.append(h('div', { class: 'lane-empty' }, 'Drop videos here, or select parts in Videos and press Join'));
  for (const l of lay) vfrag.append(videoClipEl(l));
  const ofragGhost = document.createDocumentFragment();
  for (const sug of sugs) ghosts(sug, lay, vfrag, ofragGhost);
  lanes.video.replaceChildren(vfrag);

  // osd
  els.osd.clear();
  const ofrag = document.createDocumentFragment();
  for (const l of lay) { const e = osdClipEl(l); if (e) ofrag.append(e); }
  ofrag.append(ofragGhost);
  // item time ranges as markers
  for (const it of p.items) {
    if (it.from == null && it.to == null) continue;
    const a = it.from ?? 0, b = it.to ?? D;
    ofrag.append(h('div', { class: 'item-range' + (it.id === store.ui.selectedItem ? ' sel' : ''), title: `${it.name}: ${fmtTime(a)} – ${fmtTime(b)}`, style: { left: X(a) + 'px', width: Math.max(2, (b - a) * z()) + 'px' } }));
  }
  lanes.osd.replaceChildren(ofrag);

  // sound
  els.audio.clear();
  const sfrag = document.createDocumentFragment();
  if (p.layers.sound.camera) for (const l of lay) {
    const m = store.video(l.clip.mediaId);
    if (m?.hasAudio) sfrag.append(h('div', { class: 'cam-audio', style: { left: X(l.start) + 'px', width: l.len * z() + 'px' } }, 'camera sound'));
  }
  for (const c of p.timeline.audio) sfrag.append(audioClipEl(c));
  if (!p.layers.sound.enabled) sfrag.append(h('div', { class: 'lane-empty' }, 'Sound is off — click the speaker on the left to turn it on'));
  else if (!p.timeline.audio.length && !lay.some((l) => store.video(l.clip.mediaId)?.hasAudio)) sfrag.append(h('div', { class: 'lane-empty' }, 'Drop music or other sound files here'));
  lanes.sound.replaceChildren(sfrag);

  renderMarkers();
  movePlayhead(store.ui.playhead);
  drawRuler();
}

// ---------- liftoff / land markers ----------
function renderMarkers() {
  const ft = store.project.flightTimer;
  const out = [];
  if (ft.liftoff != null) {
    const end = ft.land != null ? ft.land : store.duration();
    out.push(h('div', { class: 'flight-band' + (ft.land == null ? ' open' : ''), title: 'Flight time', style: { left: X(ft.liftoff) + 'px', width: Math.max(0, (end - ft.liftoff) * z()) + 'px' } }));
  }
  for (const kind of ['liftoff', 'land']) {
    const t = ft[kind];
    if (t == null) continue;
    const flag = h('div', { class: 'mk-flag', title: `${kind === 'liftoff' ? 'Liftoff' : 'Landing'} at ${fmtTime(t)}\nDrag to move · double-click to remove` },
      icon(kind === 'liftoff' ? 'takeoff' : 'landing', 12), kind === 'liftoff' ? 'Liftoff' : 'Land');
    const el = h('div', { class: 'marker ' + kind, style: { left: X(t) + 'px' } }, flag, h('div', { class: 'mk-line' }));
    flag.addEventListener('dblclick', (e) => { e.stopPropagation(); clearMarker(kind); });
    flag.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      const t0 = t; let started = false;
      dragging = true;
      dragPointer(e, (dx) => {
        if (!started && Math.abs(dx) < 3) return;
        if (!started) { store.checkpoint('Move marker'); started = true; }
        const f = store.output().fps;
        store.project.flightTimer[kind] = clamp(Math.round((t0 + dx / z()) * f) / f, 0, store.duration());
        el.style.left = X(store.project.flightTimer[kind]) + 'px';
        player.seek(store.project.flightTimer[kind]);
      }, () => {
        dragging = false;
        if (started) { const ft2 = store.project.flightTimer; if (ft2.land != null && ft2.liftoff != null && ft2.land < ft2.liftoff) [ft2.liftoff, ft2.land] = [ft2.land, ft2.liftoff]; store.changed('timer'); }
        else player.seek(t);
        render();
      });
    });
    out.push(el);
  }
  markersEl.replaceChildren(...out);
}

function relayout() {
  const lay = store.layout();
  for (const l of lay) {
    const e = els.video.get(l.clip.id);
    if (e) { e.style.left = X(l.start) + 'px'; e.style.width = Math.max(4, l.len * z()) + 'px'; }
    const o = els.osd.get(l.clip.id);
    if (o) { const r = osdRange(l); if (r) { o.style.left = X(r.a) + 'px'; o.style.width = Math.max(3, (r.b - r.a) * z()) + 'px'; const b = o.querySelector('.off'); if (b) b.textContent = offLabel(l.clip); } }
  }
  for (const c of store.project.timeline.audio) {
    const e = els.audio.get(c.id);
    if (e) { e.style.left = X(c.start) + 'px'; e.style.width = Math.max(4, (c.out - c.in) * z()) + 'px'; positionWave(e, c); }
  }
}

function movePlayhead(t) {
  const x = X(t);
  playheadEl.style.transform = `translateX(${x}px)`;
  tcEl.textContent = fmtTime(t, store.output().fps);
  if (follow && player.playing) {
    const sl = scroller.scrollLeft, w = scroller.clientWidth;
    if (x > sl + w - 60 || x < sl) scroller.scrollLeft = x - 80;
  }
}

// ---------- video clips ----------
function filmstrip(l, m) {
  const strip = h('div', { class: 'strip' });
  const tileH = LANE.video - 8;
  const tileW = Math.round(tileH * (m.width && m.height ? m.width / m.height : 16 / 9));
  const w = l.len * z();
  const n = Math.min(120, Math.max(1, Math.ceil(w / tileW)));
  const q = Math.max(0.5, m.duration / 80);
  for (let i = 0; i < n; i++) {
    const t = clamp(l.clip.in + ((i + 0.5) * tileW) / z(), 0, Math.max(0, m.duration - 0.05));
    const tq = Math.min(Math.round(t / q) * q, Math.max(0, m.duration - 0.1));
    const img = h('img', { class: 'tile', draggable: 'false', style: { width: tileW + 'px' }, dataset: { key: m.path + '|' + tq.toFixed(2), path: m.path, t: tq } });
    strip.append(img);
    tileObserver.observe(img);
  }
  return strip;
}
const tileObserver = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    const img = e.target; tileObserver.unobserve(img);
    const key = img.dataset.key;
    let pr = thumbCache.get(key);
    if (!pr) { pr = window.api.thumb(img.dataset.path, +img.dataset.t, 64).catch(() => null); thumbCache.set(key, pr); }
    pr.then((f) => { if (f) { img.src = mediaUrl(f); img.classList.add('loaded'); } });
  }
}, { root: null, rootMargin: '0px 400px' });

function videoClipEl(l) {
  const m = store.video(l.clip.mediaId);
  const sel = store.ui.selectedClips.has(l.clip.id);
  const el = h('div', {
    class: 'clip video' + (sel ? ' selected' : ''),
    style: { left: X(l.start) + 'px', width: Math.max(4, l.len * z()) + 'px', height: LANE.video - 8 + 'px' },
    title: `${m?.name}\n${fmtTime(l.clip.in)} – ${fmtTime(l.clip.out)}`,
  },
  m ? filmstrip(l, m) : null,
  h('div', { class: 'clip-label' }, h('span', { class: 'cl-name' }, m?.name || 'missing'), h('span', { class: 'cl-dur' }, fmtDur(l.len))),
  h('div', { class: 'trim trim-l', title: 'Drag to trim the start' }),
  h('div', { class: 'trim trim-r', title: 'Drag to trim the end' }));
  els.video.set(l.clip.id, el);
  el.addEventListener('pointerdown', (e) => onVideoPointer(e, l, el));
  el.addEventListener('dblclick', () => player.seek(l.start));
  el.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('application/x-osd-file')) { e.preventDefault(); el.classList.add('drop-target'); } });
  el.addEventListener('dragleave', () => el.classList.remove('drop-target'));
  el.addEventListener('drop', (e) => {
    const id = e.dataTransfer.getData('application/x-osd-file');
    if (!id) return;
    e.preventDefault(); e.stopPropagation(); el.classList.remove('drop-target');
    store.mutate('Attach OSD', () => { l.clip.osdId = id; l.clip.osdOffset = 0; });
    toast('OSD attached to ' + (m?.name || 'clip'), { kind: 'ok' });
  });
  return el;
}

function onVideoPointer(e, l, el) {
  if (e.button !== 0) return;
  e.stopPropagation();
  store.ui.focus = 'timeline';
  const S = store.ui.selectedClips;
  if (e.ctrlKey || e.metaKey) { S.has(l.clip.id) ? S.delete(l.clip.id) : S.add(l.clip.id); }
  else if (e.shiftKey && S.size) {
    const lay = store.layout(); const idx = lay.filter((x) => S.has(x.clip.id)).map((x) => x.index);
    const a = Math.min(...idx, l.index), b = Math.max(...idx, l.index);
    for (let i = a; i <= b; i++) S.add(lay[i].clip.id);
  } else if (!S.has(l.clip.id)) { S.clear(); S.add(l.clip.id); }
  store.ui.selectedAudio.clear();
  for (const [id, x] of els.video) x.classList.toggle('selected', S.has(id));
  for (const [, x] of els.audio) x.classList.remove('selected');
  store.emit('project', 'selection');
  if (locked('video')) return;

  const isL = e.target.classList.contains('trim-l'), isR = e.target.classList.contains('trim-r');
  const m = store.video(l.clip.mediaId);
  const clip = l.clip;
  if (isL || isR) {
    const sIn = clip.in, sOut = clip.out;
    let started = false;
    dragging = true;
    if (player.playing) player.pause();
    dragPointer(e, (dx) => {
      if (!started) { store.checkpoint('Trim clip'); started = true; }
      const d = dx / z();
      if (isL) clip.in = clamp(sIn + d, 0, sOut - 0.1);
      else clip.out = clamp(sOut + d, sIn + 0.1, m?.duration || sOut);
      store.changed('timeline-live');
      const lay = store.layout().find((x) => x.clip.id === clip.id);
      if (lay) player.seek(isL ? lay.start : Math.max(lay.start, lay.end - 0.001));
    }, () => { dragging = false; if (started) store.changed('timeline'); render(); });
    return;
  }
  // reorder by dragging
  const startX = e.clientX;
  let moving = false, marker = null, target = l.index;
  dragging = true;
  dragPointer(e, (dx, dy, ev) => {
    if (!moving && Math.abs(dx) < 5) return;
    moving = true;
    el.classList.add('dragging');
    el.style.transform = `translateX(${dx}px)`;
    const x = X(0) + (ev.clientX - lanes.video.getBoundingClientRect().left) - 8;
    const lay = store.layout();
    target = lay.length;
    for (const o of lay) if (x < X(o.start + o.len / 2)) { target = o.index; break; }
    if (!marker) { marker = h('div', { class: 'insert-marker' }); lanes.video.append(marker); }
    const mx = target < lay.length ? X(lay[target].start) : X(store.videoDuration());
    marker.style.left = mx - 2 + 'px';
  }, () => {
    dragging = false;
    marker?.remove();
    if (moving) {
      let to = target;
      const from = l.index;
      if (to > from) to--;
      if (to !== from) store.mutate('Move clip', (p) => { const [c] = p.timeline.video.splice(from, 1); p.timeline.video.splice(to, 0, c); });
      else render();
    } else {
      // plain click: move playhead into the clip
      const r = el.getBoundingClientRect();
      player.seek(l.start + (startX - r.left) / z());
    }
  });
}

// ---------- flight suggestions (ghost clips) ----------
function ghosts(sug, lay, vfrag, ofrag) {
  const S = (n) => `${n} part${n > 1 ? 's' : ''}`;
  // earlier parts: a small button at the start of the first clip of this flight
  if (sug.before.length && sug.beforeIndex >= 0) {
    const l = lay[sug.beforeIndex];
    vfrag.append(h('button', {
      class: 'ghost-chip before', style: { left: X(l.start) + 6 + 'px' },
      title: sug.before.map((v) => v.name).join('\n'),
      onclick: (e) => { e.stopPropagation(); acceptSuggestion(sug, { before: true }); },
    }, icon('plus', 12), `${S(sug.before.length)} before`));
  }
  if (!sug.after.length) return;
  if (!sug.atEnd) {
    // something else follows on the timeline: just offer a button on the clip's end
    const l = lay[sug.afterIndex];
    vfrag.append(h('button', {
      class: 'ghost-chip after', style: { left: X(l.end) - 6 + 'px' },
      title: sug.after.map((v) => v.name + (v.loose ? ' (next file, maybe another flight)' : '')).join('\n'),
      onclick: (e) => { e.stopPropagation(); acceptSuggestion(sug, { count: sug.sure || sug.after.length }); },
    }, icon('plus', 12), sug.sure ? `${S(sug.sure)} of this flight` + (sug.after.length > sug.sure ? ' + next file' : '') : 'Next file'));
    return;
  }
  let t = store.videoDuration();
  const t0 = t;
  sug.after.forEach((v, k) => {
    const fake = { clip: { in: 0, out: v.duration }, start: t, end: t + v.duration, len: v.duration };
    const el = h('div', {
      class: 'clip video ghost' + (v.loose ? ' loose' : ''),
      style: { left: X(t) + 'px', width: Math.max(4, v.duration * z()) + 'px', height: LANE.video - 8 + 'px' },
      title: (v.loose ? `${v.name} is the next file in the folder. It may be a different flight (e.g. after a battery swap).` : `${v.name} is the next part of this flight.`) + `\nClick to add ${k ? 'it and the parts before it' : 'it'}.`,
      onpointerdown: (e) => e.stopPropagation(),
      onclick: () => acceptSuggestion(sug, { count: k + 1 }),
    }, filmstrip(fake, v), h('div', { class: 'clip-label' }, h('span', { class: 'cl-name' }, icon('plus', 11), v.name), h('span', { class: 'cl-dur' }, fmtDur(v.duration))));
    vfrag.append(el);
    const o = v.osdId && store.osd(v.osdId);
    if (o) ofrag.append(h('div', { class: 'clip osd ghost', style: { left: X(t) + 'px', width: Math.max(3, Math.min(v.duration, o.durationMs / 1000) * z()) + 'px', height: LANE.osd - 8 + 'px' } },
      h('div', { class: 'clip-label' }, h('span', { class: 'cl-name' }, o.name))));
    t += v.duration;
  });
  const total = t - t0;
  vfrag.append(h('div', { class: 'ghost-bar', style: { left: X(t0) + 8 + 'px' } },
    h('span', {}, sug.sure ? `Rest of this flight · ${S(sug.sure)}` + (sug.after.length > sug.sure ? ' + next file' : '') + ` · ${fmtDur(total)}` : `Next file · maybe another flight · ${fmtDur(total)}`),
    h('button', { class: 'btn xs primary', onpointerdown: (e) => e.stopPropagation(), onclick: () => acceptSuggestion(sug, { count: sug.sure || sug.after.length }) }, sug.sure && sug.after.length > sug.sure ? 'Add flight' : 'Add'),
    h('button', { class: 'icon-btn sm', title: "Don't suggest these parts", onpointerdown: (e) => e.stopPropagation(), onclick: () => dismissSuggestion(sug) }, icon('x', 13))));
}

// ---------- OSD bars ----------
function osdRange(l) {
  if (!l.clip.osdId) return null;
  const o = store.osd(l.clip.osdId); if (!o) return null;
  const off = l.clip.osdOffset || 0;
  const a = Math.max(l.start, l.start + (off - l.clip.in));
  const b = Math.min(l.end, l.start + (off + o.durationMs / 1000 - l.clip.in));
  return b > a ? { a, b, o } : null;
}
const offLabel = (c) => (c.osdOffset ? (c.osdOffset > 0 ? '+' : '') + c.osdOffset.toFixed(2) + 's' : '');

function osdClipEl(l) {
  const r = osdRange(l);
  if (!r) return null;
  const el = h('div', {
    class: 'clip osd' + (store.ui.selectedClips.has(l.clip.id) ? ' linked' : ''),
    style: { left: X(r.a) + 'px', width: Math.max(3, (r.b - r.a) * z()) + 'px', height: LANE.osd - 8 + 'px' },
    title: `${r.o.name}\nDrag left/right to fix OSD timing`,
  }, h('div', { class: 'clip-label' }, h('span', { class: 'cl-name' }, r.o.name), h('span', { class: 'off' }, offLabel(l.clip))));
  els.osd.set(l.clip.id, el);
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    store.ui.selectedClips = new Set([l.clip.id]);
    store.emit('project', 'selection');
    if (locked('osd')) return toast('The OSD layer is locked');
    const s0 = l.clip.osdOffset || 0;
    let started = false;
    dragging = true;
    dragPointer(e, (dx) => {
      if (!started && Math.abs(dx) < 3) return;
      if (!started) { store.checkpoint('OSD timing'); started = true; }
      const f = store.output().fps;
      l.clip.osdOffset = Math.round((s0 + dx / z()) * f) / f;
      store.changed('timeline-live');
    }, () => { dragging = false; if (started) store.changed('timeline'); else player.seek(l.start + (e.clientX - lanes.osd.getBoundingClientRect().left - 8) / z() - 0); render(); });
  });
  return el;
}

// ---------- audio clips ----------
const waveCache = new Map();
function positionWave(el, c) {
  const a = store.audio(c.audioId);
  const w = el.querySelector('.wave'); if (!w || !a) return;
  w.style.width = a.duration * z() + 'px';
  w.style.left = -c.in * z() + 'px';
}
function audioClipEl(c) {
  const a = store.audio(c.audioId);
  const wave = h('img', { class: 'wave', draggable: 'false' });
  if (a) {
    let pr = waveCache.get(a.path);
    if (!pr) { pr = window.api.waveform(a.path).catch(() => null); waveCache.set(a.path, pr); }
    pr.then((f) => { if (f) wave.src = mediaUrl(f); });
  }
  const el = h('div', {
    class: 'clip sound' + (store.ui.selectedAudio.has(c.id) ? ' selected' : ''),
    style: { left: X(c.start) + 'px', width: Math.max(4, (c.out - c.in) * z()) + 'px', height: LANE.sound - 8 + 'px' },
    title: a?.name,
  }, h('div', { class: 'wave-box' }, wave), h('div', { class: 'clip-label' }, h('span', { class: 'cl-name' }, a?.name || 'missing')),
  h('div', { class: 'trim trim-l' }), h('div', { class: 'trim trim-r' }));
  els.audio.set(c.id, el);
  requestAnimationFrame(() => positionWave(el, c));
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    store.ui.focus = 'timeline';
    store.ui.selectedAudio = new Set([c.id]); store.ui.selectedClips.clear();
    for (const [id, x] of els.audio) x.classList.toggle('selected', id === c.id);
    for (const [, x] of els.video) x.classList.remove('selected');
    if (locked('sound')) return;
    const isL = e.target.classList.contains('trim-l'), isR = e.target.classList.contains('trim-r');
    const s = { start: c.start, in: c.in, out: c.out };
    let started = false;
    dragging = true;
    dragPointer(e, (dx) => {
      if (!started && Math.abs(dx) < 3) return;
      if (!started) { store.checkpoint(isL || isR ? 'Trim sound' : 'Move sound'); started = true; }
      const d = dx / z();
      if (isL) { const nd = clamp(d, -s.in, s.out - s.in - 0.1); c.in = s.in + nd; c.start = Math.max(0, s.start + nd); }
      else if (isR) c.out = clamp(s.out + d, s.in + 0.1, a?.duration || s.out);
      else c.start = Math.max(0, s.start + d);
      store.changed('timeline-live');
    }, () => { dragging = false; if (started) store.changed('timeline'); render(); });
  });
  return el;
}

// ---------- scrubbing ----------
function scrub(e) {
  if (e.button !== 0) return;
  e.preventDefault();
  if (player.playing) player.pause();
  const rect = content.getBoundingClientRect();
  const at = (cx) => Math.max(0, (cx - rect.left - 8) / z());
  player.seek(at(e.clientX));
  dragPointer(e, (dx, dy, ev) => player.seek(at(ev.clientX)));
}

// ---------- drag & drop ----------
function onDragOver(e) {
  const t = e.dataTransfer.types;
  if (t.includes('application/x-osd-videos') || t.includes('application/x-osd-audio') || t.includes('text/x-path') || t.includes('Files') || t.includes('application/x-osd-file')) {
    e.preventDefault();
    e.currentTarget.classList.add('drop');
  }
}
function dropTime(e) { return Math.max(0, (e.clientX - content.getBoundingClientRect().left - 8) / z()); }
function indexAt(t) {
  for (const l of store.layout()) if (t < l.start + l.len / 2) return l.index;
  return store.project.timeline.video.length;
}
async function onDrop(e) {
  const lane = e.currentTarget.dataset.lane;
  e.currentTarget.classList.remove('drop');
  e.preventDefault();
  const t = dropTime(e);
  const vids = e.dataTransfer.getData('application/x-osd-videos');
  const aud = e.dataTransfer.getData('application/x-osd-audio');
  const osdId = e.dataTransfer.getData('application/x-osd-file');
  if (vids) return addVideosToTimeline(JSON.parse(vids), { index: indexAt(t) });
  if (aud) { const { addAudioToTimeline } = await import('./media.js'); return addAudioToTimeline(aud, t); }
  if (osdId) {
    const l = store.clipAt(t);
    if (!l) return toast('Drop the OSD onto a video clip');
    return store.mutate('Attach OSD', () => { l.clip.osdId = osdId; l.clip.osdOffset = 0; });
  }
  const paths = droppedPaths(e);
  if (!paths.length) return;
  const added = await importPaths(paths);
  if (!added) return;
  if (lane === 'sound' && added.audios.length) {
    const { addAudioToTimeline } = await import('./media.js');
    added.audios.forEach((a) => addAudioToTimeline(a.id, t));
  } else if (added.videos.length) {
    addVideosToTimeline(added.videos.filter((v) => !v.empty).map((v) => v.id), { index: indexAt(t) });
  }
}

// ---------- commands ----------
export function splitAtPlayhead() {
  const t = store.ui.playhead;
  const l = store.clipAt(t);
  if (!l || locked('video')) return;
  if (t <= l.start + 0.05 || t >= l.end - 0.05) return toast('Move the playhead inside a clip to split it');
  const cut = l.clip.in + (t - l.start);
  store.mutate('Split clip', (p) => {
    const a = p.timeline.video[l.index];
    const b = { ...a, id: uid('clip'), in: cut };
    a.out = cut;
    p.timeline.video.splice(l.index + 1, 0, b);
    store.ui.selectedClips = new Set([b.id]);
  });
}

export function deleteSelected() {
  const S = store.ui.selectedClips, A = store.ui.selectedAudio;
  if (!S.size && !A.size) return false;
  if ((S.size && locked('video')) || (A.size && locked('sound'))) { toast('That layer is locked'); return true; }
  store.mutate('Delete clips', (p) => {
    p.timeline.video = p.timeline.video.filter((c) => !S.has(c.id));
    p.timeline.audio = p.timeline.audio.filter((c) => !A.has(c.id));
  });
  S.clear(); A.clear();
  player.seek(Math.min(store.ui.playhead, store.duration()));
  return true;
}

export function selectAllClips() {
  store.ui.selectedClips = new Set(store.project.timeline.video.map((c) => c.id));
  render();
}
export { fitZoom };
