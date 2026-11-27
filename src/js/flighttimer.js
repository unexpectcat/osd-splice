// Flight timer: Liftoff / Land markers and finding where the OSD shows its timer.
import { store } from './store.js';
import { osdStateAt, findTimer, frameGlyphs, ensureOSD, fmtTimer } from './osd.js';
import { toast, fmtTime } from './util.js';

// Find the OSD's timer position by looking at frames across the timeline.
export async function locateTimer({ quiet = false } = {}) {
  await Promise.all(store.project.timeline.video.map((c) => c.osdId && ensureOSD(c.osdId)));
  const D = store.videoDuration();
  const times = [store.ui.playhead, ...Array.from({ length: 16 }, (_, i) => (D * (i + 0.5)) / 16)];
  const votes = new Map();
  let dims = null;
  for (const t of times) {
    const st = osdStateAt(t);
    if (!st || st.pending) continue;
    dims = { cols: st.cols, rows: st.rows };
    const f = findTimer(frameGlyphs(st.osd, st.frame), st.cols, st.rows); // original glyphs, not our drawing
    if (!f) continue;
    const k = `${f.col},${f.row},${f.w}`;
    votes.set(k, (votes.get(k) || 0) + 1 + f.score / 100);
  }
  const ft = store.project.flightTimer;
  if (votes.size) {
    const [k] = [...votes.entries()].sort((a, b) => b[1] - a[1])[0];
    const [col, row, w] = k.split(',').map(Number);
    Object.assign(ft, { col, row, w });
    if (!quiet) toast(`Found the OSD timer (column ${col}, row ${row})`, { kind: 'ok' });
    return true;
  }
  if (dims) Object.assign(ft, { col: dims.cols - 6, row: dims.rows - 2, w: 4 });
  if (!quiet) toast("Couldn't find a timer on the OSD — put it where you like in the Timer tab", { kind: 'warn', timeout: 6000 });
  return false;
}

export async function setMarker(kind, t = store.ui.playhead) {
  if (!store.project.timeline.video.length) return toast('Add videos to the timeline first');
  store.mutate(kind === 'liftoff' ? 'Set liftoff' : 'Set landing', (p) => {
    const ft = p.flightTimer;
    ft[kind] = t;
    ft.enabled = true;
    if (ft.liftoff != null && ft.land != null && ft.land < ft.liftoff) [ft.liftoff, ft.land] = [ft.land, ft.liftoff];
  });
  const ft = store.project.flightTimer;
  if (ft.col == null) { await locateTimer({ quiet: true }); store.changed('timer'); }
  toast(`${kind === 'liftoff' ? 'Liftoff' : 'Landing'} set at ${fmtTime(t)}` +
    (ft.liftoff != null && ft.land != null ? ` · flight time ${fmtTimer(ft.land - ft.liftoff)}` : ''), { kind: 'ok' });
}

export function clearMarker(kind) {
  store.mutate('Remove marker', (p) => { p.flightTimer[kind] = null; if (p.flightTimer.liftoff == null) p.flightTimer.enabled = false; });
}
