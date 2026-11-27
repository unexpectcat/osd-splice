// Imported files panel (Videos / OSD / Sound tabs) and import logic.
import { store } from './store.js';
import { h, icon, iconBtn, $, fmtDur, fmtSize, basename, stripExt, dirname, fileKind, mediaUrl, uid, toast, extOf } from './util.js';
import { parseOSD, FC_NAMES } from './osd.js';

const EMPTY_SEC = 1.0;

// ---------------- import ----------------
function siblings(p) {
  const base = p.replace(/\.[^.\\/]+$/, '');
  return { osd: [base + '.osd', base + '.OSD'], srt: [base + '.srt', base + '.SRT'] };
}
async function firstExisting(list) { for (const p of list) if (await window.api.exists(p)) return p; return null; }

async function importOSD(path) {
  const existing = store.project.osds.find((o) => o.path === path);
  if (existing) return existing;
  const bytes = await window.api.read(path);
  const parsed = parseOSD(bytes);
  const meta = { id: uid('osd'), path, name: basename(path), fc: parsed.fc, cols: parsed.cols, rows: parsed.rows,
    frames: parsed.count, durationMs: parsed.durationMs };
  store.project.osds.push(meta);
  store.osdData.set(meta.id, parsed);
  // link to a video with the same name
  const stem = stripExt(path);
  for (const v of store.project.videos) if (stripExt(v.path) === stem && !v.osdId) v.osdId = meta.id;
  return meta;
}

async function importVideo(path) {
  const existing = store.project.videos.find((v) => v.path === path);
  if (existing) return existing;
  const info = await window.api.probe(path);
  if (!info.hasVideo) throw new Error('No video stream in ' + basename(path));
  const sib = siblings(path);
  const v = { id: uid('vid'), path, name: basename(path), ...info, osdId: null, srtPath: await firstExisting(sib.srt),
    empty: info.duration < EMPTY_SEC };
  store.project.videos.push(v);
  const osdPath = await firstExisting(sib.osd);
  if (osdPath) {
    try { v.osdId = (await importOSD(osdPath)).id; } catch (e) { console.warn(e); }
  }
  return v;
}

async function importAudio(path) {
  const existing = store.project.audios.find((a) => a.path === path);
  if (existing) return existing;
  const info = await window.api.probe(path);
  if (!info.hasAudio) throw new Error('No sound in ' + basename(path));
  const a = { id: uid('aud'), path, name: basename(path), duration: info.duration };
  store.project.audios.push(a);
  return a;
}

// Import any mix of files/folders. Returns { videos, osds, audios } that were added.
export async function importPaths(paths, { quiet = false } = {}) {
  const files = [];
  for (const p of paths) {
    const st = await window.api.stat(p);
    if (!st.exists) continue;
    if (st.isDir) {
      for (const e of await window.api.list(p)) if (!e.isDir) files.push(e.path);
    } else files.push(p);
  }
  const kinds = { video: [], osd: [], audio: [], font: [], project: [] };
  for (const f of files) {
    const k = fileKind(f);
    if (k === 'video') kinds.video.push(f);
    else if (k === 'osd') kinds.osd.push(f);
    else if (k === 'audio') kinds.audio.push(f);
    else if (k === 'font' || (k === 'image' && /(^|[\\/])(ws_|user_|font)/i.test(f))) kinds.font.push(f);
    else if (k === 'project') kinds.project.push(f);
  }
  // open a project only when that file itself was chosen (not when it just sits in an imported folder)
  if (paths.length === 1 && fileKind(paths[0]) === 'project') { store.emit('open-project', paths[0]); return; }
  const total = kinds.video.length + kinds.osd.length + kinds.audio.length;
  if (!total && !kinds.font.length) { if (!quiet) toast('Nothing to import here (looking for videos, .osd and sound files)', { kind: 'warn' }); return; }

  store.checkpoint('Import');
  const t = total > 3 ? toast(`Importing 0 / ${total}…`, { timeout: 0 }) : null;
  const added = { videos: [], osds: [], audios: [] };
  let done = 0, failed = 0;
  const step = () => { done++; t?.set(`Importing ${done} / ${total}…`); };
  const queue = [...kinds.video.map((p) => ['video', p]), ...kinds.osd.map((p) => ['osd', p]), ...kinds.audio.map((p) => ['audio', p])];
  const worker = async () => {
    while (queue.length) {
      const [k, p] = queue.shift();
      try {
        if (k === 'video') added.videos.push(await importVideo(p));
        else if (k === 'osd') added.osds.push(await importOSD(p));
        else added.audios.push(await importAudio(p));
      } catch (e) { failed++; console.warn(e); }
      step();
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  t?.close();
  sortMedia();
  if (kinds.font.length) store.emit('import-font', kinds.font[0]);
  store.changed('media');
  if (!quiet) {
    const parts = [];
    if (added.videos.length) parts.push(`${added.videos.length} video${added.videos.length > 1 ? 's' : ''}`);
    if (added.osds.length) parts.push(`${added.osds.length} OSD`);
    if (added.audios.length) parts.push(`${added.audios.length} sound`);
    if (parts.length) toast('Imported ' + parts.join(', ') + (failed ? ` · ${failed} failed` : ''), { kind: failed ? 'warn' : 'ok' });
    else if (failed) toast(`${failed} file(s) could not be imported`, { kind: 'error' });
  }
  if (added.videos.length) setTab('videos');
  else if (added.osds.length) setTab('osd');
  else if (added.audios.length) setTab('sound');
  return added;
}

const byName = (a, b) => a.path.localeCompare(b.path, undefined, { numeric: true });
function sortMedia() {
  store.project.videos.sort(byName); store.project.osds.sort(byName); store.project.audios.sort(byName);
}

// ---------------- timeline helpers ----------------
export function makeClip(v) {
  return { id: uid('clip'), mediaId: v.id, in: 0, out: v.duration, osdId: v.osdId || null, osdOffset: 0 };
}
export function addVideosToTimeline(ids, { replace = false, index = null, quiet = false } = {}) {
  const vids = ids.map((id) => store.video(id)).filter(Boolean);
  if (!vids.length) return;
  store.mutate(replace ? 'Replace timeline' : 'Add to timeline', (p) => {
    const clips = vids.map(makeClip);
    if (replace) { p.timeline.video = clips; store.ui.playhead = 0; }
    else if (index == null) p.timeline.video.push(...clips);
    else p.timeline.video.splice(index, 0, ...clips);
    store.ui.selectedClips = new Set(clips.map((c) => c.id));
  });
  store.emit('seek', store.ui.playhead);
  if (replace) store.emit('fit-timeline');
  if (quiet) return;
  // tell the user once the folder scan finds the rest of the flight
  if (!replace && vids.length === 1) {
    const path = vids[0].path;
    const off = store.on('project', (k) => {
      if (k !== 'suggestions') return;
      off();
      const sug = suggestions().find((x) => x.paths.has(path));
      if (sug && sug.total > 1) {
        const n = sug.sure + sug.before.length;
        toast(`${vids[0].name} is part of a ${sug.total}-part flight. The other ${n} part${n > 1 ? 's are' : ' is'} shown faded on the timeline: click to add.`, { timeout: 7000 });
      }
    });
    setTimeout(off, 20000);
  }
  toast(`${vids.length} part${vids.length > 1 ? 's' : ''} ${replace ? 'joined into a new timeline' : 'added to the timeline'}`, { kind: 'ok' });
}
export function addAudioToTimeline(id, start = store.ui.playhead) {
  const a = store.audio(id); if (!a) return;
  store.mutate('Add sound', (p) => {
    p.timeline.audio.push({ id: uid('aclip'), audioId: id, start, in: 0, out: a.duration, volume: 1 });
    if (!p.layers.sound.enabled) { p.layers.sound.enabled = true; toast('Sound layer turned on', { kind: 'info' }); }
  });
}

// Group consecutive parts that the camera split (each full part ≈ 5 min).
export function flights(videos) {
  const num = (v) => { const m = /(\d+)\D*$/.exec(stripExt(v.name)); return m ? { n: +m[1], pre: stripExt(v.name).slice(0, m.index) } : null; };
  const groups = [];
  let cur = null, prev = null;
  for (const v of videos) {
    if (v.empty) { groups.push({ items: [v] }); cur = null; prev = null; continue; }
    const a = prev && num(prev), b = num(v);
    // file times: the next part starts when the previous one was closed (ignored if files were copied with new times)
    const gap = prev ? Math.abs((v.mtime - v.duration * 1000) - prev.mtime) : 0;
    const copied = prev ? Math.abs(v.mtime - prev.mtime) < 5000 : false;
    const continues = cur && a && b && a.pre === b.pre && b.n === a.n + 1 && dirname(prev.path) === dirname(v.path)
      && prev.duration >= 280 && (copied || gap < 120000);
    if (continues) cur.items.push(v);
    else { cur = { items: [v] }; groups.push(cur); }
    prev = v;
  }
  return groups;
}

// ---------------- flight suggestions ----------------
// When a part is on the timeline, look at the neighbouring file numbers on disk
// (…0079 → …0080, …0081) and offer the ones that continue the same flight as faded "ghost" clips.
// A part continues the previous one when: the number is +1, the previous part is a full split
// (≈5 min) and the new part started when the previous file was last written (± 2 min).
// After the flight's last part, the next real recording (skipping 1-frame clips) is always offered
// too, marked "loose" — just in case the rules above missed it (battery swap, odd file times…).
const probeCache = new Map();   // path -> probe info (or null)
const chainCache = new Map();   // path -> { before: [info], after: [info] }
const scanning = new Set();

function partName(path) {
  const name = basename(path);
  const m = /^(.*?)(\d+)(\.[^.]+)$/.exec(name);
  return m ? { dir: dirname(path), pre: m[1], n: +m[2], digits: m[2].length, ext: m[3] } : null;
}
function siblingPath(path, delta) {
  const p = partName(path); if (!p) return null;
  const n = p.n + delta; if (n < 0) return null;
  const sep = path.includes('\\') && !path.includes('/') ? '\\' : '/';
  return p.dir + sep + p.pre + String(n).padStart(p.digits, '0') + p.ext;
}
async function probeCached(path) {
  if (probeCache.has(path)) return probeCache.get(path);
  let info = null;
  if (await window.api.exists(path)) {
    try {
      const r = await window.api.probe(path);
      if (r.hasVideo) info = { path, name: basename(path), ...r, empty: r.duration < EMPTY_SEC };
    } catch {}
  }
  probeCache.set(path, info);
  return info;
}
function continuesFlight(prev, next) {
  if (!prev || !next || prev.empty || next.empty) return false;
  if (prev.duration < 280) return false;                    // previous part wasn't cut by the camera
  const copied = Math.abs(next.mtime - prev.mtime) < 5000;  // files copied with fresh dates
  const gap = Math.abs((next.mtime - next.duration * 1000) - prev.mtime);
  return copied || gap < 120000;
}
async function scanFlight(path) {
  const self = await probeCached(path);
  const after = [], before = [];
  let cur = self;
  for (let i = 1; i < 60; i++) {
    const next = await probeCached(siblingPath(path, i));
    if (!continuesFlight(cur, next)) break;
    after.push(next); cur = next;
  }
  // the next file after the flight, even if it fails every rule above
  let extra = null;
  const lastPath = after.length ? after[after.length - 1].path : path;
  for (let i = 1, misses = 0; i < 100 && misses < 20; i++) {
    const v = await probeCached(siblingPath(lastPath, i));
    if (!v) { misses++; continue; }
    if (v.empty) continue;
    extra = v; break;
  }
  cur = self;
  for (let i = 1; i < 60; i++) {
    const sp = siblingPath(path, -i); if (!sp) break;
    const prev = await probeCached(sp);
    if (!continuesFlight(prev, cur)) break;
    before.unshift(prev); cur = prev;
  }
  return { before, after, extra };
}
// Scan folders for timeline parts we haven't looked at yet; redraw when done.
export function refreshSuggestions() {
  const paths = [...new Set(store.project.timeline.video.map((c) => store.video(c.mediaId)?.path).filter(Boolean))];
  const todo = paths.filter((p) => !chainCache.has(p) && !scanning.has(p));
  if (!todo.length) return;
  todo.forEach((p) => scanning.add(p));
  Promise.all(todo.map(async (p) => { chainCache.set(p, await scanFlight(p)); scanning.delete(p); }))
    .then(() => store.emit('project', 'suggestions'));
}

// Parts of flights on the timeline that aren't on it yet.
export function suggestions() {
  const p = store.project;
  const tl = p.timeline.video;
  if (!tl.length) return [];
  const dismissed = new Set(p.dismissedSuggestions || []);
  const usedPaths = tl.map((c) => store.video(c.mediaId)?.path);
  const used = new Set(usedPaths);
  const out = [], seen = new Set();
  for (const path of usedPaths) {
    const ch = path && chainCache.get(path);
    if (!ch) continue;
    const self = probeCache.get(path) || store.project.videos.find((v) => v.path === path);
    const flight = [...ch.before, self, ...ch.after].filter(Boolean);
    const extra = ch.extra && !used.has(ch.extra.path) && !dismissed.has(ch.extra.path) ? { ...ch.extra, loose: true } : null;
    if ((flight.length < 2 && !extra) || seen.has(flight[0].path)) continue;
    seen.add(flight[0].path);
    const idx = flight.map((v, i) => (used.has(v.path) ? i : -1)).filter((i) => i >= 0);
    const first = Math.min(...idx), last = Math.max(...idx);
    const after = flight.slice(last + 1).filter((v) => !dismissed.has(v.path));
    if (extra && !after.some((v) => v.path === extra.path)) after.push(extra);
    const before = flight.slice(0, first).filter((v) => !dismissed.has(v.path));
    if (!after.length && !before.length) continue;
    let afterIndex = -1;
    usedPaths.forEach((q, i) => { if (q === flight[last].path) afterIndex = i; });
    const beforeIndex = usedPaths.indexOf(flight[first].path);
    out.push({ key: flight[0].path, after, before, sure: after.filter((v) => !v.loose).length, afterIndex, beforeIndex, atEnd: afterIndex === tl.length - 1, total: flight.length,
      paths: new Set(flight.map((v) => v.path)) });
  }
  return out;
}

// Import the suggested files if needed, then put them on the timeline.
export async function acceptSuggestion(sug, { count = sug.after.length, before = false } = {}) {
  const parts = before ? sug.before : sug.after.slice(0, count);
  const missing = parts.filter((v) => !store.project.videos.some((x) => x.path === v.path)).map((v) => v.path);
  if (missing.length) await importPaths(missing, { quiet: true });
  const ids = parts.map((v) => store.project.videos.find((x) => x.path === v.path)?.id).filter(Boolean);
  addVideosToTimeline(ids, { index: before ? sug.beforeIndex : sug.afterIndex + 1, quiet: true });
}

export function dismissSuggestion(sug) {
  store.mutate('Hide suggestion', (p) => {
    p.dismissedSuggestions = [...new Set([...(p.dismissedSuggestions || []), ...sug.after.map((v) => v.path), ...sug.before.map((v) => v.path)])];
  });
}
store.on('project', (k) => { if (k !== 'osd-live' && k !== 'inspector' && k !== 'suggestions' && k !== 'timeline-live') refreshSuggestions(); });

// ---------------- UI ----------------
let root, body, tabsEl, toolbarEl;
let hideEmpty = localStorage.getItem('hideEmpty') !== '0';
const sel = { videos: new Set(), osd: new Set(), sound: new Set() };
let lastClicked = null;

export function setTab(tab) { store.ui.mediaTab = tab; render(); }

export function initMedia(el) {
  root = el;
  tabsEl = h('div', { class: 'tabs' });
  toolbarEl = h('div', { class: 'panel-toolbar' });
  body = h('div', { class: 'panel-body media-list' });
  root.append(h('div', { class: 'panel-head' }, tabsEl,
    h('div', { class: 'head-actions' }, iconBtn('download', 'Import files…', importDialog))), toolbarEl, body);
  body.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('Files') || e.dataTransfer.types.includes('text/x-path')) { e.preventDefault(); root.classList.add('drop'); } });
  body.addEventListener('dragleave', () => root.classList.remove('drop'));
  body.addEventListener('drop', (e) => {
    root.classList.remove('drop');
    const paths = droppedPaths(e);
    if (paths.length) { e.preventDefault(); importPaths(paths); }
  });
  body.addEventListener('click', (e) => { if (e.target === body) { sel[store.ui.mediaTab].clear(); render(); } });
  store.on('project', render);
  render();
}

export function droppedPaths(e) {
  const out = [];
  const p = e.dataTransfer.getData('text/x-path');
  if (p) out.push(...p.split('\n').filter(Boolean));
  for (const f of e.dataTransfer.files || []) { const fp = window.api.pathForFile(f); if (fp) out.push(fp); }
  return out;
}

export async function importDialog() {
  const r = await window.api.openDialog({ properties: ['openFile', 'multiSelections'], title: 'Import files',
    filters: [{ name: 'Recordings', extensions: ['mp4', 'mov', 'mkv', 'osd', 'mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac'] }, { name: 'All files', extensions: ['*'] }] });
  if (r) importPaths(r);
}

function tabBtn(id, label, count) {
  return h('button', { class: 'tab' + (store.ui.mediaTab === id ? ' active' : ''), onclick: () => setTab(id) },
    label, h('span', { class: 'count' }, count));
}

function render() {
  if (!root) return;
  const p = store.project;
  const tab = store.ui.mediaTab;
  tabsEl.replaceChildren(
    tabBtn('videos', 'Videos', p.videos.filter((v) => !hideEmpty || !v.empty).length),
    tabBtn('osd', 'OSD', p.osds.length),
    tabBtn('sound', 'Sound', p.audios.length));
  // drop stale selections
  for (const [k, list] of [['videos', p.videos], ['osd', p.osds], ['sound', p.audios]]) {
    const ids = new Set(list.map((x) => x.id)); for (const id of [...sel[k]]) if (!ids.has(id)) sel[k].delete(id);
  }
  if (tab === 'videos') renderVideos(); else if (tab === 'osd') renderOSDs(); else renderSound();
}

function emptyState(text, sub) {
  return h('div', { class: 'empty-state' }, icon('download', 28), h('div', { class: 'es-title' }, text), h('div', { class: 'es-sub' }, sub),
    h('button', { class: 'btn', onclick: importDialog }, 'Import files…'));
}

function selectRow(kind, list, item, e) {
  const s = sel[kind];
  if (e.shiftKey && lastClicked) {
    const a = list.indexOf(lastClicked), b = list.indexOf(item);
    if (a >= 0 && b >= 0) { const [x, y] = a < b ? [a, b] : [b, a]; for (let i = x; i <= y; i++) s.add(list[i].id); }
  } else if (e.ctrlKey || e.metaKey) {
    s.has(item.id) ? s.delete(item.id) : s.add(item.id);
    lastClicked = item;
  } else { s.clear(); s.add(item.id); lastClicked = item; }
  render();
}

function usedInTimeline(id) { return store.project.timeline.video.some((c) => c.mediaId === id); }

function renderVideos() {
  const p = store.project;
  const vids = p.videos.filter((v) => !hideEmpty || !v.empty);
  const s = sel.videos;
  const picked = vids.filter((v) => s.has(v.id));
  toolbarEl.replaceChildren(
    h('label', { class: 'check', title: 'Walksnail often saves tiny clips with one frame when you arm/disarm' },
      h('input', { type: 'checkbox', checked: hideEmpty, onchange: (e) => { hideEmpty = e.target.checked; localStorage.setItem('hideEmpty', hideEmpty ? '1' : '0'); render(); } }),
      'Hide empty clips'),
    h('div', { class: 'spacer' }),
    picked.length ? h('span', { class: 'muted small' }, `${picked.length} selected · ${fmtDur(picked.reduce((a, v) => a + v.duration, 0))}`) : null,
    h('button', { class: 'btn sm', disabled: !picked.length, title: 'Add the selected parts to the end of the timeline', onclick: () => addVideosToTimeline(picked.map((v) => v.id)) }, icon('plus', 14), 'Add'),
    h('button', { class: 'btn sm primary', disabled: !picked.length, title: 'Start a new timeline from the selected parts (joined in order)', onclick: () => joinSelected(picked) }, icon('join', 14), 'Join'),
  );
  if (!p.videos.length) { body.replaceChildren(emptyState('No videos yet', 'Double-click a file in the folder browser below, or drop files here.')); return; }
  const groups = flights(p.videos).map((g) => ({ items: g.items.filter((v) => !hideEmpty || !v.empty) })).filter((g) => g.items.length);
  const frag = document.createDocumentFragment();
  for (const g of groups) {
    if (g.items.length > 1) {
      const dur = g.items.reduce((a, v) => a + v.duration, 0);
      frag.append(h('div', { class: 'flight-head' },
        h('span', { class: 'fh-title' }, icon('link', 13), `Flight · ${g.items.length} parts · ${fmtDur(dur)}`),
        h('button', { class: 'link-btn', onclick: () => { s.clear(); g.items.forEach((v) => s.add(v.id)); render(); } }, 'Select'),
        h('button', { class: 'link-btn', onclick: () => joinSelected(g.items) }, 'Join')));
    }
    const wrap = h('div', { class: 'flight' + (g.items.length > 1 ? ' grouped' : '') });
    for (const v of g.items) wrap.append(videoRow(v, vids));
    frag.append(wrap);
  }
  body.replaceChildren(frag);
}

function joinSelected(list) {
  addVideosToTimeline([...list].sort(byName).map((v) => v.id), { replace: true });
}

const thumbObserver = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    const img = e.target; thumbObserver.unobserve(img);
    const v = store.video(img.dataset.id); if (!v) continue;
    window.api.thumb(v.path, Math.min(v.duration * 0.3, 8), 90).then((f) => { if (f) img.src = mediaUrl(f); img.classList.add('loaded'); });
  }
}, { rootMargin: '200px' });

function videoRow(v, list) {
  const osd = v.osdId && store.osd(v.osdId);
  const img = h('img', { class: 'thumb', dataset: { id: v.id }, draggable: 'false', alt: '' });
  thumbObserver.observe(img);
  const row = h('div', {
    class: 'media-row' + (sel.videos.has(v.id) ? ' selected' : '') + (v.empty ? ' empty' : ''),
    draggable: 'true',
    title: v.path,
    onclick: (e) => selectRow('videos', list, v, e),
    ondblclick: () => addVideosToTimeline([v.id]),
    ondragstart: (e) => {
      if (!sel.videos.has(v.id)) { sel.videos.clear(); sel.videos.add(v.id); }
      const ids = list.filter((x) => sel.videos.has(x.id)).map((x) => x.id);
      e.dataTransfer.setData('application/x-osd-videos', JSON.stringify(ids));
      e.dataTransfer.effectAllowed = 'copy';
    },
  },
  h('div', { class: 'thumb-wrap' }, img, h('span', { class: 'dur' }, fmtDur(v.duration))),
  h('div', { class: 'mr-main' },
    h('div', { class: 'mr-name' }, v.name),
    h('div', { class: 'mr-meta' }, `${v.width}×${v.height} · ${Math.round(v.fps)}fps · ${fmtSize(v.size)}`),
    h('div', { class: 'badges' },
      osd ? h('span', { class: 'badge osd', title: osd.name }, 'OSD') : h('span', { class: 'badge off' }, 'no OSD'),
      v.hasAudio ? h('span', { class: 'badge' }, 'sound') : null,
      usedInTimeline(v.id) ? h('span', { class: 'badge used' }, 'in timeline') : null,
      v.empty ? h('span', { class: 'badge off' }, 'empty') : null)),
  );
  return row;
}

function renderOSDs() {
  const p = store.project;
  toolbarEl.replaceChildren(h('span', { class: 'muted small' }, 'Drag an OSD onto a video clip in the timeline to attach it.'));
  if (!p.osds.length) { body.replaceChildren(emptyState('No OSD files yet', '.osd files are imported automatically with their video.')); return; }
  const frag = document.createDocumentFragment();
  for (const o of p.osds) {
    if (hideEmpty && o.frames <= 1) continue;
    const linked = p.videos.find((v) => v.osdId === o.id);
    frag.append(h('div', {
      class: 'media-row' + (sel.osd.has(o.id) ? ' selected' : ''), draggable: 'true', title: o.path,
      onclick: (e) => selectRow('osd', p.osds, o, e),
      ondragstart: (e) => { e.dataTransfer.setData('application/x-osd-file', o.id); e.dataTransfer.effectAllowed = 'link'; },
    },
    h('div', { class: 'thumb-wrap osd-thumb' }, icon('osd', 22), h('span', { class: 'dur' }, fmtDur(o.durationMs / 1000))),
    h('div', { class: 'mr-main' },
      h('div', { class: 'mr-name' }, o.name),
      h('div', { class: 'mr-meta' }, `${FC_NAMES[o.fc] || o.fc || 'Unknown'} · ${o.cols}×${o.rows} grid · ${o.frames} frames`),
      h('div', { class: 'badges' }, linked ? h('span', { class: 'badge used' }, '↔ ' + linked.name) : h('span', { class: 'badge off' }, 'not linked')))));
  }
  body.replaceChildren(frag);
}

function renderSound() {
  const p = store.project;
  toolbarEl.replaceChildren(
    h('span', { class: 'muted small' }, p.layers.sound.enabled ? 'Sound layer is on' : 'Sound layer is off (turn it on in Layers)'),
    h('div', { class: 'spacer' }),
    h('button', { class: 'btn sm', disabled: !sel.sound.size, onclick: () => { for (const id of sel.sound) addAudioToTimeline(id); } }, icon('plus', 14), 'Add at playhead'));
  if (!p.audios.length) { body.replaceChildren(emptyState('No sound files', 'Import music or voice (mp3, wav, m4a…) to put on the Sound layer.')); return; }
  const frag = document.createDocumentFragment();
  for (const a of p.audios) {
    frag.append(h('div', {
      class: 'media-row' + (sel.sound.has(a.id) ? ' selected' : ''), draggable: 'true', title: a.path,
      onclick: (e) => selectRow('sound', p.audios, a, e),
      ondblclick: () => addAudioToTimeline(a.id),
      ondragstart: (e) => { e.dataTransfer.setData('application/x-osd-audio', a.id); e.dataTransfer.effectAllowed = 'copy'; },
    },
    h('div', { class: 'thumb-wrap osd-thumb sound' }, icon('music', 20), h('span', { class: 'dur' }, fmtDur(a.duration))),
    h('div', { class: 'mr-main' }, h('div', { class: 'mr-name' }, a.name), h('div', { class: 'mr-meta' }, extOf(a.path).slice(1).toUpperCase()))));
  }
  body.replaceChildren(frag);
}

export function removeSelectedMedia() {
  const tab = store.ui.mediaTab;
  const s = sel[tab]; if (!s.size) return false;
  store.mutate('Remove from project', (p) => {
    if (tab === 'videos') {
      p.videos = p.videos.filter((v) => !s.has(v.id));
      p.timeline.video = p.timeline.video.filter((c) => !s.has(c.mediaId));
    } else if (tab === 'osd') {
      p.osds = p.osds.filter((o) => !s.has(o.id));
      for (const v of p.videos) if (s.has(v.osdId)) v.osdId = null;
      for (const c of p.timeline.video) if (s.has(c.osdId)) c.osdId = null;
    } else {
      p.audios = p.audios.filter((a) => !s.has(a.id));
      p.timeline.audio = p.timeline.audio.filter((c) => !s.has(c.audioId));
    }
  });
  s.clear();
  return true;
}
export const mediaHasFocus = () => root && root.contains(document.activeElement) || root?.matches(':hover');
