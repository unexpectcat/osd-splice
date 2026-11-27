// Export dialog: joins clips, burns in the OSD, adds sound — via ffmpeg in the main process.
import { store } from './store.js';
import { h, icon, modal, toast, fmtTime, fmtDur, stripExt, joinPath, dirname, basename } from './util.js';
import { osdStateAt, drawOSD, resolveFontId, loadFontAsync } from './osd.js';
import { player } from './preview.js';

let info;
let running = null;
export function initExport(appInfo) {
  info = appInfo;
  window.api.onExportProgress((d) => running?.onProgress(d.time));
}

function defaultOutput() {
  const first = store.project.timeline.video[0];
  const m = first && store.video(first.mediaId);
  const last = store.project.timeline.video.at(-1);
  const lm = last && store.video(last.mediaId);
  let name = m ? stripExt(m.name) : 'video';
  if (lm && lm !== m) name += '-' + (stripExt(lm.name).match(/\d+$/)?.[0] || stripExt(lm.name));
  if (store.filePath) name = stripExt(basename(store.filePath));
  const folder = store.project.exportSettings.folder || (m ? dirname(m.path) : info.videos);
  return joinPath(folder, name + '_osd.mp4', info.sep);
}

export async function openExport() {
  if (running) return running.show();
  if (!store.project.timeline.video.length) return toast('Add videos to the timeline first');
  if (player.playing) player.pause();
  const es = store.project.exportSettings;
  const encList = await window.api.encoders();
  if (!encList.length) return toast('ffmpeg was not found. Install ffmpeg and restart.', { kind: 'error', timeout: 8000 });
  const out = h('input', { type: 'text', value: defaultOutput(), spellcheck: 'false' });
  const browse = h('button', { class: 'btn sm', onclick: async () => {
    const r = await window.api.saveDialog({ title: 'Save video as', defaultPath: out.value, filters: [{ name: 'MP4 video', extensions: ['mp4'] }] });
    if (r) out.value = r.endsWith('.mp4') ? r : r + '.mp4';
  } }, 'Browse…');
  const src = store.output.call({ ...store, project: { ...store.project, exportSettings: { ...es, resolution: 'source' } } });
  const res = h('select', {},
    h('option', { value: 'source' }, `Same as video (${src.width}×${src.height})`),
    h('option', { value: '720' }, '720p'), h('option', { value: '1080' }, '1080p (upscale, sharper OSD)'),
    h('option', { value: '1440' }, '1440p'), h('option', { value: '2160' }, '4K'));
  res.value = es.resolution;
  const enc = h('select', {});
  for (const e of encList) enc.append(h('option', { value: e.id }, e.label));
  enc.value = encList.find((e) => e.id === es.encoder) ? es.encoder : encList[0].id;
  const qual = h('select', {},
    h('option', { value: 'high' }, 'High (bigger file)'), h('option', { value: 'balanced' }, 'Balanced'), h('option', { value: 'small' }, 'Small file'));
  qual.value = es.quality;
  const withOsd = h('input', { type: 'checkbox', checked: store.project.layers.osd.visible });
  const s = store.project.layers.sound;
  const hasCam = store.project.timeline.video.some((c) => store.video(c.mediaId)?.hasAudio);
  const soundNote = !s.enabled ? 'Sound layer is off — the video will be silent.'
    : `Sound: ${[s.camera && hasCam ? 'camera sound' : null, store.project.timeline.audio.length ? `${store.project.timeline.audio.length} sound clip(s)` : null].filter(Boolean).join(' + ') || 'nothing on the Sound layer'}.`;
  const D = store.videoDuration();
  const parts = store.project.timeline.video.length;
  const form = h('div', { class: 'export-form' },
    h('div', { class: 'summary' }, icon('film', 16), `${parts} part${parts > 1 ? 's' : ''} → one video · ${fmtDur(D)}`),
    h('div', { class: 'field' }, h('label', {}, 'Save to'), h('div', { class: 'row gap' }, out, browse)),
    h('div', { class: 'grid2' },
      h('div', { class: 'field' }, h('label', {}, 'Size'), res),
      h('div', { class: 'field' }, h('label', {}, 'Quality'), qual)),
    h('div', { class: 'field' }, h('label', {}, 'Encoder'), enc),
    h('label', { class: 'check' }, withOsd, 'Burn in the OSD'),
    h('p', { class: 'hint' }, soundNote));
  const m = modal('Export video', form, [
    { label: 'Cancel', run: (close) => close() },
    { label: 'Export', primary: true, run: (close) => {
      es.resolution = res.value; es.encoder = enc.value; es.quality = qual.value; es.folder = dirname(out.value);
      store.changed('settings');
      close();
      runExport({ output: out.value, osd: withOsd.checked });
    } },
  ]);
  out.focus();
  return m;
}

async function runExport({ output, osd }) {
  const p = store.project;
  const { width: W, height: H, fps: F } = store.output();
  const duration = store.duration();
  const plan = {
    output, width: W, height: H, fps: F, duration,
    encoder: p.exportSettings.encoder, quality: p.exportSettings.quality,
    clips: p.timeline.video.map((c) => { const m = store.video(c.mediaId); return { path: m.path, in: c.in, out: c.out, hasAudio: !!m.hasAudio }; }),
    osd: osd ? { fps: Math.min(30, Math.round(F)) } : null,
    audio: {
      camera: p.layers.sound.enabled && p.layers.sound.camera && p.timeline.video.some((c) => store.video(c.mediaId)?.hasAudio),
      volume: p.layers.sound.volume ?? 1,
      clips: p.layers.sound.enabled ? p.timeline.audio.map((c) => ({ path: store.audio(c.audioId)?.path, start: c.start, in: c.in, out: c.out, volume: c.volume ?? 1 })).filter((c) => c.path) : [],
    },
  };
  // overwrite?
  if (await window.api.exists(output)) {
    const r = await window.api.message({ type: 'question', buttons: ['Replace', 'Cancel'], defaultId: 1, message: `${basename(output)} already exists. Replace it?` });
    if (r !== 0) return;
  }
  const bar = h('div', { class: 'bar-fill' });
  const status = h('div', { class: 'muted small' }, 'Starting…');
  const pctEl = h('div', { class: 'pct' }, '0%');
  const body = h('div', { class: 'export-progress' }, h('div', { class: 'ep-name' }, basename(output)), h('div', { class: 'bar' }, bar), h('div', { class: 'row' }, pctEl, h('div', { class: 'spacer' }), status));
  let cancelled = false;
  const dlg = modal('Exporting…', body, [{ label: 'Cancel', run: async () => { cancelled = true; await window.api.exportCancel(); } }]);
  dlg.box.dataset.busy = '1';
  dlg.box.querySelector('.modal-head .icon-btn').style.display = 'none';
  const t0 = performance.now();
  let encoded = 0, osdSent = 0;
  const update = () => {
    const f = duration ? Math.min(1, Math.max(encoded, 0) / duration) : 0;
    bar.style.width = (f * 100).toFixed(1) + '%';
    pctEl.textContent = Math.floor(f * 100) + '%';
    const el = (performance.now() - t0) / 1000;
    const speed = el > 0 ? encoded / el : 0;
    const eta = speed > 0 ? (duration - encoded) / speed : 0;
    status.textContent = encoded > 0 ? `${fmtTime(encoded)} of ${fmtTime(duration)} · ${speed.toFixed(1)}× speed · ${fmtTime(eta)} left` : 'Preparing…';
  };
  running = { onProgress: (t) => { encoded = t; update(); }, show: () => {} };
  const tm = setInterval(update, 500);
  try {
    await window.api.exportStart(plan);
    if (osd) {
      // the font must be loaded before frames are drawn
      const first = store.layout().find((l) => l.clip.osdId);
      if (first) await loadFontAsync(resolveFontId(store.osd(first.clip.osdId)?.fc));
      const { ensureOSD } = await import('./osd.js');
      await Promise.all([...new Set(p.timeline.video.map((c) => c.osdId).filter(Boolean))].map(ensureOSD));
      const c = new OffscreenCanvas(W, H);
      const cx = c.getContext('2d', { willReadFrequently: true });
      const ofps = plan.osd.fps;
      const total = Math.ceil(duration * ofps);
      let lastKey = null;
      for (let i = 0; i < total; i++) {
        if (cancelled) break;
        const st = osdStateAt(i / ofps);
        const key = st && !st.pending ? st.key : 'none';
        let data = null;
        if (key !== lastKey) {
          cx.clearRect(0, 0, W, H);
          if (st && !st.pending) drawOSD(cx, W, H, st);
          data = new Uint8Array(cx.getImageData(0, 0, W, H).data.buffer);
          lastKey = key;
        }
        const ok = await window.api.exportFrame(data);
        if (!ok) break;
        osdSent = i;
      }
    }
    const r = await window.api.exportFinish();
    clearInterval(tm);
    dlg.close();
    if (cancelled || r.cancelled) { toast('Export cancelled'); return; }
    if (r.code !== 0) {
      console.error(r.error);
      modal('Export failed', h('pre', { class: 'err' }, (r.error || 'Unknown error').slice(-2000)), [{ label: 'Close', run: (c) => c() }]);
      return;
    }
    const secs = (performance.now() - t0) / 1000;
    toast(`Exported ${basename(output)} in ${fmtTime(secs)}`, { kind: 'ok', timeout: 10000, action: { label: 'Show', run: () => window.api.showInFolder(output) } });
  } catch (e) {
    clearInterval(tm);
    dlg.close();
    await window.api.exportCancel();
    await window.api.exportFinish().catch(() => {});
    toast('Export failed: ' + (e.message || e), { kind: 'error', timeout: 10000 });
  } finally {
    running = null;
  }
}
