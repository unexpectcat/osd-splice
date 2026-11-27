// Project state, undo history and change notifications.
import { uid } from './util.js';

export function newProject() {
  return {
    app: 'osd-splice',
    version: 1,
    videos: [],   // imported video files
    osds: [],     // imported .osd files
    audios: [],   // imported sound files
    timeline: {
      video: [],  // { id, mediaId, in, out, osdId, osdOffset }
      audio: [],  // { id, audioId, start, in, out, volume }
    },
    layers: {
      video: { visible: true, locked: false },
      osd: { visible: true, locked: false },
      sound: { enabled: false, locked: false, volume: 1, camera: true },
    },
    osdStyle: {
      fontId: 'auto', scale: 1, offsetX: 0, offsetY: 0, opacity: 1,
      tint: '#ffffff', tintAmount: 0, smooth: true,
    },
    items: [],       // { id, name, col, row, w, h, dx, dy, hidden, text, from, to }
    frameEdits: {},  // '*video' -> {cell: glyph} for every clip; osdId -> { '*' | frameIndex : { cell: glyph } }
    // Our own flight timer, drawn over the OSD's timer (liftoff/land are timeline seconds)
    flightTimer: { enabled: false, liftoff: null, land: null, col: null, row: null, w: 4 },
    dismissedSuggestions: [], // file paths the user doesn't want suggested
    exportSettings: { resolution: 'source', encoder: 'auto', quality: 'balanced', folder: '', frameFolder: '' },
  };
}

const listeners = new Map();

export const store = {
  project: newProject(),
  filePath: null,
  dirty: false,
  ui: {
    playhead: 0,
    selectedClips: new Set(),
    selectedAudio: new Set(),
    selectedItem: null,
    tool: 'items',           // 'items' | 'move' | 'chars'
    charCursor: null,        // cell index
    charScope: 'video',      // 'video' (all clips) | 'clip' | 'frame'
    charSel: null,           // selected block of cells {c0,r0,c1,r1}
    glyphBrush: null,
    zoom: 40,                // timeline px per second
    inspectorTab: 'look',
    mediaTab: 'videos',
  },
  // runtime-only (not saved)
  osdData: new Map(),        // osdId -> parsed OSD
  undo: [],
  redo: [],

  on(evt, fn) { if (!listeners.has(evt)) listeners.set(evt, new Set()); listeners.get(evt).add(fn); return () => listeners.get(evt).delete(fn); },
  emit(evt, data) { for (const fn of listeners.get(evt) || []) { try { fn(data); } catch (e) { console.error(e); } } },

  // Save an undo point, run mutation, notify.
  mutate(label, fn) {
    this.checkpoint(label);
    fn(this.project);
    this.changed();
  },
  checkpoint(label = '') {
    this.undo.push({ label, snap: JSON.stringify(this.project) });
    if (this.undo.length > 200) this.undo.shift();
    this.redo.length = 0;
  },
  changed(kind = 'project') {
    this.dirty = true;
    this.emit('project', kind);
    this.emit('dirty');
  },
  undoStep() {
    const s = this.undo.pop(); if (!s) return false;
    this.redo.push({ label: s.label, snap: JSON.stringify(this.project) });
    this.project = JSON.parse(s.snap);
    this.sanitizeSelection();
    this.changed('undo');
    return s.label || true;
  },
  redoStep() {
    const s = this.redo.pop(); if (!s) return false;
    this.undo.push({ label: s.label, snap: JSON.stringify(this.project) });
    this.project = JSON.parse(s.snap);
    this.sanitizeSelection();
    this.changed('undo');
    return s.label || true;
  },
  sanitizeSelection() {
    const ids = new Set(this.project.timeline.video.map((c) => c.id));
    for (const id of [...this.ui.selectedClips]) if (!ids.has(id)) this.ui.selectedClips.delete(id);
    const aids = new Set(this.project.timeline.audio.map((c) => c.id));
    for (const id of [...this.ui.selectedAudio]) if (!aids.has(id)) this.ui.selectedAudio.delete(id);
    if (this.ui.selectedItem && !this.project.items.find((i) => i.id === this.ui.selectedItem)) this.ui.selectedItem = null;
  },
  load(project, filePath) {
    const base = newProject();
    this.project = { ...base, ...project,
      timeline: { ...base.timeline, ...(project.timeline || {}) },
      layers: { video: { ...base.layers.video, ...project.layers?.video }, osd: { ...base.layers.osd, ...project.layers?.osd }, sound: { ...base.layers.sound, ...project.layers?.sound } },
      osdStyle: { ...base.osdStyle, ...(project.osdStyle || {}) },
      flightTimer: { ...base.flightTimer, ...(project.flightTimer || {}) },
      exportSettings: { ...base.exportSettings, ...(project.exportSettings || {}) },
    };
    this.filePath = filePath || null;
    this.undo = []; this.redo = [];
    this.ui.selectedClips.clear(); this.ui.selectedAudio.clear(); this.ui.selectedItem = null;
    this.ui.playhead = 0;
    this.osdData.clear();
    this.dirty = false;
    this.emit('project', 'load');
    this.emit('dirty');
  },

  // ---- lookups ----
  video(id) { return this.project.videos.find((v) => v.id === id); },
  osd(id) { return this.project.osds.find((o) => o.id === id); },
  audio(id) { return this.project.audios.find((a) => a.id === id); },

  // Video clips with their computed timeline start.
  layout() {
    let t = 0;
    return this.project.timeline.video.map((c, index) => {
      const len = Math.max(0, c.out - c.in);
      const r = { clip: c, index, start: t, end: t + len, len };
      t += len;
      return r;
    });
  },
  duration() {
    const v = this.project.timeline.video.reduce((s, c) => s + Math.max(0, c.out - c.in), 0);
    let a = 0;
    if (this.project.layers.sound.enabled) for (const c of this.project.timeline.audio) a = Math.max(a, c.start + (c.out - c.in));
    return Math.max(v, 0) || a;
  },
  videoDuration() {
    return this.project.timeline.video.reduce((s, c) => s + Math.max(0, c.out - c.in), 0);
  },
  clipAt(t) {
    const lay = this.layout();
    for (const l of lay) if (t >= l.start && t < l.end) return l;
    if (lay.length && t >= lay[lay.length - 1].end - 1e-6) return lay[lay.length - 1];
    return null;
  },
  // Output resolution & fps (taken from first clip unless overridden).
  output() {
    const first = this.project.timeline.video[0];
    const m = first && this.video(first.mediaId);
    let w = m?.width || 1280, hgt = m?.height || 720;
    const fps = Math.round((m?.fps || 60) * 1000) / 1000;
    const res = this.project.exportSettings.resolution;
    const target = { '720': 720, '1080': 1080, '1440': 1440, '2160': 2160 }[res];
    if (target) { w = Math.round((w / hgt) * target / 2) * 2; hgt = target; }
    return { width: w, height: hgt, fps };
  },
  newId: uid,
};
