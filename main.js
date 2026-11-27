// OSD Splice — main process: windows, file access, ffmpeg (probe, thumbnails, export).
const { app, BrowserWindow, ipcMain, dialog, protocol, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Readable } = require('stream');

protocol.registerSchemesAsPrivileged([
  { scheme: 'media', privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true, bypassCSP: true } },
]);

// ---------- binaries ----------
function findOnPath(name) {
  const exe = process.platform === 'win32' ? name + '.exe' : name;
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const f = path.join(dir, exe);
    try { if (fs.statSync(f).isFile()) return f; } catch {}
  }
  return null;
}
function unpacked(p) { return p ? p.replace('app.asar' + path.sep, 'app.asar.unpacked' + path.sep) : p; }
function staticBin(name) {
  try {
    if (name === 'ffmpeg') return unpacked(require('ffmpeg-static'));
    return unpacked(require('ffprobe-static').path);
  } catch { return null; }
}
const BIN = {
  ffmpeg: findOnPath('ffmpeg') || staticBin('ffmpeg'),
  ffprobe: findOnPath('ffprobe') || staticBin('ffprobe'),
};

function run(bin, args, { input } = {}) {
  return new Promise((resolve) => {
    const p = spawn(bin, args, { windowsHide: true });
    const out = []; const err = [];
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => err.push(d));
    p.on('error', (e) => resolve({ code: -1, stdout: Buffer.alloc(0), stderr: String(e) }));
    p.on('close', (code) => resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString() }));
    if (input) p.stdin.end(input);
  });
}

// Small concurrency limiter so thumbnail requests don't spawn 200 ffmpegs at once.
function limiter(n) {
  let active = 0; const q = [];
  const next = () => {
    if (active >= n || !q.length) return;
    active++;
    const { fn, res, rej } = q.shift();
    fn().then(res, rej).finally(() => { active--; next(); });
  };
  return (fn) => new Promise((res, rej) => { q.push({ fn, res, rej }); next(); });
}
const thumbLimit = limiter(Math.max(2, Math.min(4, os.cpus().length >> 1)));

const cacheDir = () => path.join(app.getPath('userData'), 'cache');
const hash = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 20);

const MIME = { '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.webm': 'video/webm',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
  '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.flac': 'audio/flac', '.opus': 'audio/ogg' };

// ---------- window ----------
let win;
function createWindow() {
  win = new BrowserWindow({
    width: 1600, height: 960, minWidth: 1100, minHeight: 680,
    backgroundColor: '#0e0f11',
    title: 'OSD Splice',
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: false },
  });
  win.removeMenu();
  win.loadFile(path.join(__dirname, 'src', 'index.html'));
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i'))) {
      win.webContents.toggleDevTools();
    }
  });
  win.on('close', (e) => {
    if (win.__forceClose) return;
    e.preventDefault();
    win.webContents.send('app:close-request');
  });
}

app.whenReady().then(() => {
  protocol.handle('media', async (req) => {
    const u = new URL(req.url);
    const p = decodeURIComponent(u.pathname.slice(1));
    let st;
    try { st = await fsp.stat(p); } catch { return new Response('not found', { status: 404 }); }
    const size = st.size;
    const headers = { 'Content-Type': MIME[path.extname(p).toLowerCase()] || 'application/octet-stream',
      'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-cache' };
    const range = req.headers.get('range');
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      let start = m && m[1] ? +m[1] : 0;
      let end = m && m[2] ? +m[2] : size - 1;
      if (m && !m[1] && m[2]) { start = Math.max(0, size - +m[2]); end = size - 1; }
      end = Math.min(end, size - 1);
      if (start > end || start >= size) return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${size}` } });
      const stream = fs.createReadStream(p, { start, end });
      return new Response(Readable.toWeb(stream), { status: 206, headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1) } });
    }
    return new Response(Readable.toWeb(fs.createReadStream(p)), { status: 200, headers: { ...headers, 'Content-Length': String(size) } });
  });
  createWindow();
});
app.on('window-all-closed', () => app.quit());

// ---------- IPC: app ----------
ipcMain.handle('app:info', () => ({
  appPath: __dirname, home: os.homedir(), platform: process.platform,
  pictures: safePath('pictures'), videos: safePath('videos'), documents: safePath('documents'),
  ffmpeg: BIN.ffmpeg, ffprobe: BIN.ffprobe, sep: path.sep,
}));
function safePath(n) { try { return app.getPath(n); } catch { return os.homedir(); } }
ipcMain.handle('app:confirm-close', () => { if (win) { win.__forceClose = true; win.close(); } });
ipcMain.handle('app:set-title', (_e, t) => { if (win) win.setTitle(t); });

// ---------- IPC: filesystem ----------
ipcMain.handle('fs:roots', async () => {
  const roots = [{ name: 'Home', path: os.homedir(), kind: 'home' }];
  if (process.platform === 'win32') {
    for (const l of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
      const p = l + ':\\';
      try { await fsp.access(p); roots.push({ name: l + ':', path: p, kind: 'drive' }); } catch {}
    }
  } else {
    roots.push({ name: 'Computer', path: '/', kind: 'drive' });
    for (const base of ['/media/' + os.userInfo().username, '/run/media/' + os.userInfo().username, '/mnt']) {
      try {
        for (const d of await fsp.readdir(base, { withFileTypes: true })) {
          if (d.isDirectory()) roots.push({ name: d.name, path: path.join(base, d.name), kind: 'drive' });
        }
      } catch {}
    }
  }
  return roots;
});

ipcMain.handle('fs:list', async (_e, dir) => {
  const ents = await fsp.readdir(dir, { withFileTypes: true });
  const out = [];
  await Promise.all(ents.map(async (d) => {
    if (d.name.startsWith('.')) return;
    const full = path.join(dir, d.name);
    let isDir = d.isDirectory();
    let size = 0, mtime = 0;
    try {
      const st = await fsp.stat(full);
      isDir = st.isDirectory(); size = st.size; mtime = st.mtimeMs;
    } catch { if (!isDir) return; }
    out.push({ name: d.name, path: full, isDir, size, mtime, ext: isDir ? '' : path.extname(d.name).toLowerCase() });
  }));
  out.sort((a, b) => (b.isDir - a.isDir) || a.name.localeCompare(b.name, undefined, { numeric: true }));
  return out;
});

ipcMain.handle('fs:stat', async (_e, p) => {
  try { const st = await fsp.stat(p); return { exists: true, size: st.size, mtime: st.mtimeMs, isDir: st.isDirectory() }; }
  catch { return { exists: false }; }
});
ipcMain.handle('fs:read', async (_e, p) => { const b = await fsp.readFile(p); return new Uint8Array(b.buffer, b.byteOffset, b.byteLength); });
ipcMain.handle('fs:readText', (_e, p) => fsp.readFile(p, 'utf8'));
ipcMain.handle('fs:writeText', async (_e, p, text) => { await fsp.writeFile(p, text, 'utf8'); return true; });
ipcMain.handle('fs:write', async (_e, p, data) => {
  await fsp.mkdir(path.dirname(p), { recursive: true });
  await fsp.writeFile(p, Buffer.from(data));
  return true;
});
ipcMain.handle('fs:exists', async (_e, p) => { try { await fsp.access(p); return true; } catch { return false; } });
ipcMain.handle('shell:show', (_e, p) => shell.showItemInFolder(p));
ipcMain.handle('shell:open', (_e, p) => shell.openPath(p));

ipcMain.handle('dialog:open', async (_e, opts) => {
  const r = await dialog.showOpenDialog(win, opts);
  return r.canceled ? null : r.filePaths;
});
ipcMain.handle('dialog:save', async (_e, opts) => {
  const r = await dialog.showSaveDialog(win, opts);
  return r.canceled ? null : r.filePath;
});
ipcMain.handle('dialog:message', async (_e, opts) => (await dialog.showMessageBox(win, opts)).response);

// ---------- IPC: media ----------
ipcMain.handle('media:probe', async (_e, p) => {
  if (!BIN.ffprobe) throw new Error('ffprobe not found');
  const r = await run(BIN.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', p]);
  if (r.code !== 0) throw new Error(r.stderr || 'ffprobe failed');
  const j = JSON.parse(r.stdout.toString());
  const v = (j.streams || []).find((s) => s.codec_type === 'video');
  const a = (j.streams || []).find((s) => s.codec_type === 'audio');
  const rate = (s) => { if (!s) return 0; const [n, d] = String(s).split('/').map(Number); return d ? n / d : n; };
  const st = await fsp.stat(p);
  return {
    duration: parseFloat(j.format?.duration || v?.duration || a?.duration || 0) || 0,
    width: v?.width || 0, height: v?.height || 0,
    fps: (rate(v?.r_frame_rate) > 0 && rate(v?.r_frame_rate) <= 240 ? rate(v?.r_frame_rate) : rate(v?.avg_frame_rate)) || 30, // nominal rate (Walksnail is variable)
    vcodec: v?.codec_name || null, hasVideo: !!v, hasAudio: !!a, acodec: a?.codec_name || null,
    frames: v?.nb_frames ? +v.nb_frames : 0,
    size: st.size, mtime: st.mtimeMs,
  };
});

// Single thumbnail at time t, cached on disk.
ipcMain.handle('media:thumb', (_e, p, t, h) => thumbLimit(async () => {
  const st = await fsp.stat(p);
  const key = hash(`${p}|${st.mtimeMs}|${t.toFixed(2)}|${h}`);
  const out = path.join(cacheDir(), 'thumbs', key + '.jpg');
  try { await fsp.access(out); return out; } catch {}
  await fsp.mkdir(path.dirname(out), { recursive: true });
  const r = await run(BIN.ffmpeg, ['-v', 'error', '-ss', String(Math.max(0, t)), '-i', p, '-frames:v', '1',
    '-vf', `scale=-2:${h}`, '-q:v', '5', '-y', out]);
  if (r.code !== 0) {
    // fall back to first frame (very short clips)
    const r2 = await run(BIN.ffmpeg, ['-v', 'error', '-i', p, '-frames:v', '1', '-vf', `scale=-2:${h}`, '-q:v', '5', '-y', out]);
    if (r2.code !== 0) return null;
  }
  return out;
}));

ipcMain.handle('media:waveform', (_e, p) => thumbLimit(async () => {
  const st = await fsp.stat(p);
  const out = path.join(cacheDir(), 'waves', hash(`${p}|${st.mtimeMs}`) + '.png');
  try { await fsp.access(out); return out; } catch {}
  await fsp.mkdir(path.dirname(out), { recursive: true });
  const r = await run(BIN.ffmpeg, ['-v', 'error', '-i', p, '-filter_complex',
    'aformat=channel_layouts=mono,showwavespic=s=2000x80:colors=#c9cad3:scale=sqrt', '-frames:v', '1', '-y', out]);
  return r.code === 0 ? out : null;
}));

// Preview copy for codecs the built-in player can't decode (e.g. some H.265 files).
const proxyJobs = new Map();
ipcMain.handle('media:proxy', async (e, p) => {
  const st = await fsp.stat(p);
  const out = path.join(cacheDir(), 'proxy', hash(`${p}|${st.mtimeMs}`) + '.mp4');
  try { await fsp.access(out); return out; } catch {}
  if (proxyJobs.has(out)) return proxyJobs.get(out);
  const job = (async () => {
    await fsp.mkdir(path.dirname(out), { recursive: true });
    const tmp = out + '.part.mp4';
    const r = await run(BIN.ffmpeg, ['-v', 'error', '-y', '-i', p, '-vf', 'scale=-2:min(720\\,ih)', '-c:v', 'libx264',
      '-preset', 'veryfast', '-crf', '26', '-g', '30', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', tmp]);
    if (r.code !== 0) throw new Error('Could not create preview copy: ' + r.stderr.slice(-300));
    await fsp.rename(tmp, out);
    return out;
  })();
  proxyJobs.set(out, job);
  try { return await job; } finally { proxyJobs.delete(out); }
});

// ---------- IPC: export ----------
const ENCODERS = [
  { id: 'h264_nvenc', label: 'H.264 · NVIDIA GPU', codec: 'h264' },
  { id: 'hevc_nvenc', label: 'H.265 · NVIDIA GPU', codec: 'hevc' },
  { id: 'h264_qsv', label: 'H.264 · Intel GPU', codec: 'h264' },
  { id: 'h264_amf', label: 'H.264 · AMD GPU', codec: 'h264' },
  { id: 'hevc_amf', label: 'H.265 · AMD GPU', codec: 'hevc' },
  { id: 'h264_vaapi', label: 'H.264 · VA-API GPU', codec: 'h264' },
  { id: 'libx264', label: 'H.264 · CPU (compatible)', codec: 'h264' },
  { id: 'libx265', label: 'H.265 · CPU (smaller files)', codec: 'hevc' },
];
let encoderCache = null;
function vaapiDevice() {
  for (const d of ['/dev/dri/renderD128', '/dev/dri/renderD129']) if (fs.existsSync(d)) return d;
  return null;
}
ipcMain.handle('export:encoders', async () => {
  if (encoderCache) return encoderCache;
  if (!BIN.ffmpeg) return [];
  const list = (await run(BIN.ffmpeg, ['-hide_banner', '-encoders'])).stdout.toString();
  const avail = ENCODERS.filter((e) => new RegExp('\\s' + e.id + '\\s').test(list));
  const ok = await Promise.all(avail.map(async (e) => {
    if (e.id.startsWith('lib')) return e;
    const args = ['-hide_banner', '-v', 'error'];
    let vf = 'format=yuv420p';
    if (e.id.endsWith('vaapi')) {
      const dev = vaapiDevice(); if (!dev) return null;
      args.push('-vaapi_device', dev); vf = 'format=nv12,hwupload';
    }
    args.push('-f', 'lavfi', '-i', 'color=black:s=320x240:d=0.2', '-vf', vf, '-frames:v', '3', '-c:v', e.id, '-f', 'null', '-');
    const r = await run(BIN.ffmpeg, args);
    return r.code === 0 ? e : null;
  }));
  encoderCache = ok.filter(Boolean);
  return encoderCache;
});

function encoderArgs(id, quality) {
  // quality: 'high' | 'balanced' | 'small'
  const q = { high: 18, balanced: 23, small: 28 }[quality] ?? 23;
  switch (id) {
    case 'libx264': return ['-c:v', 'libx264', '-preset', 'medium', '-crf', String(q), '-pix_fmt', 'yuv420p'];
    case 'libx265': return ['-c:v', 'libx265', '-preset', 'medium', '-crf', String(q + 4), '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1'];
    case 'h264_nvenc': return ['-c:v', 'h264_nvenc', '-preset', 'p5', '-rc', 'vbr', '-cq', String(q + 1), '-b:v', '0', '-pix_fmt', 'yuv420p'];
    case 'hevc_nvenc': return ['-c:v', 'hevc_nvenc', '-preset', 'p5', '-rc', 'vbr', '-cq', String(q + 3), '-b:v', '0', '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1'];
    case 'h264_qsv': return ['-c:v', 'h264_qsv', '-global_quality', String(q + 2), '-pix_fmt', 'nv12'];
    case 'h264_amf': return ['-c:v', 'h264_amf', '-rc', 'cqp', '-qp_i', String(q), '-qp_p', String(q + 2)];
    case 'hevc_amf': return ['-c:v', 'hevc_amf', '-rc', 'cqp', '-qp_i', String(q + 2), '-qp_p', String(q + 4), '-tag:v', 'hvc1'];
    case 'h264_vaapi': return ['-c:v', 'h264_vaapi', '-qp', String(q + 2)];
    default: return ['-c:v', 'libx264', '-crf', String(q), '-pix_fmt', 'yuv420p'];
  }
}

let job = null; // current export

function buildExportArgs(plan) {
  const { width: W, height: H, fps: F } = plan;
  const args = ['-hide_banner', '-v', 'error', '-y', '-progress', 'pipe:1', '-nostats'];
  const isVaapi = plan.encoder.endsWith('vaapi');
  if (isVaapi) args.push('-vaapi_device', vaapiDevice());
  const filters = [];
  let idx = 0;
  const vLabels = []; const aLabels = [];
  for (const c of plan.clips) {
    const dur = Math.max(0.001, c.out - c.in);
    args.push('-ss', c.in.toFixed(4), '-t', dur.toFixed(4), '-i', c.path);
    filters.push(`[${idx}:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${F},format=yuv420p,trim=duration=${dur.toFixed(4)},setpts=PTS-STARTPTS[v${idx}]`);
    vLabels.push(`[v${idx}]`);
    if (plan.audio.camera) {
      if (c.hasAudio) filters.push(`[${idx}:a]aresample=48000,aformat=channel_layouts=stereo,atrim=duration=${dur.toFixed(4)},asetpts=PTS-STARTPTS[ca${idx}]`);
      else filters.push(`aevalsrc=0:c=stereo:s=48000:d=${dur.toFixed(4)}[ca${idx}]`);
    }
    idx++;
  }
  const n = plan.clips.length;
  if (plan.audio.camera) {
    filters.push(plan.clips.map((_, i) => `[v${i}][ca${i}]`).join('') + `concat=n=${n}:v=1:a=1[base][cam]`);
    aLabels.push('[cam]');
  } else {
    filters.push(vLabels.join('') + `concat=n=${n}:v=1:a=0[base]`);
  }
  let vOut = '[base]';
  if (plan.osd) {
    args.push('-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${W}x${H}`, '-framerate', String(plan.osd.fps), '-i', 'pipe:0');
    filters.push(`[${idx}:v]format=rgba[osd]`);
    filters.push(`[base][osd]overlay=0:0:eof_action=pass:format=auto[ov]`);
    vOut = '[ov]';
    idx++;
  }
  for (const a of plan.audio.clips) {
    const dur = Math.max(0.001, a.out - a.in);
    args.push('-ss', a.in.toFixed(4), '-t', dur.toFixed(4), '-i', a.path);
    const delay = Math.max(0, Math.round(a.start * 1000));
    filters.push(`[${idx}:a]aresample=48000,aformat=channel_layouts=stereo,volume=${(a.volume ?? 1).toFixed(3)},adelay=${delay}:all=1[ea${idx}]`);
    aLabels.push(`[ea${idx}]`);
    idx++;
  }
  const finalV = isVaapi ? 'format=nv12,hwupload' : 'format=yuv420p';
  filters.push(`${vOut}${finalV}[vout]`);
  let mapA = null;
  if (aLabels.length) {
    const vol = (plan.audio.volume ?? 1).toFixed(3);
    if (aLabels.length === 1) filters.push(`${aLabels[0]}volume=${vol},atrim=duration=${plan.duration.toFixed(4)}[aout]`);
    else filters.push(`${aLabels.join('')}amix=inputs=${aLabels.length}:normalize=0:duration=longest,volume=${vol},atrim=duration=${plan.duration.toFixed(4)}[aout]`);
    mapA = '[aout]';
  }
  args.push('-filter_complex', filters.join(';'), '-map', '[vout]');
  if (mapA) args.push('-map', mapA, '-c:a', 'aac', '-b:a', '192k');
  args.push(...encoderArgs(plan.encoder, plan.quality));
  args.push('-r', String(F), '-t', plan.duration.toFixed(4), '-movflags', '+faststart', plan.output);
  return args;
}

ipcMain.handle('export:start', async (e, plan) => {
  if (job) throw new Error('An export is already running');
  if (!BIN.ffmpeg) throw new Error('ffmpeg not found');
  await fsp.mkdir(path.dirname(plan.output), { recursive: true });
  const args = buildExportArgs(plan);
  const p = spawn(BIN.ffmpeg, args, { windowsHide: true });
  const sender = e.sender;
  job = { p, last: null, stderr: '', done: null, cancelled: false, stdinOk: !!plan.osd };
  job.done = new Promise((resolve) => {
    p.on('close', (code) => resolve(code));
    p.on('error', (err) => { job && (job.stderr += String(err)); resolve(-1); });
  });
  p.stderr.on('data', (d) => { job && (job.stderr = (job.stderr + d.toString()).slice(-4000)); });
  let buf = '';
  p.stdout.on('data', (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      const m = /^out_time_us=(\d+)/.exec(line);
      if (m && !sender.isDestroyed()) sender.send('export:progress', { time: +m[1] / 1e6 });
    }
  });
  p.stdin.on('error', () => { if (job) job.stdinOk = false; });
  if (!plan.osd) p.stdin.end();
  return { args };
});

// Renderer sends OSD frames; null means "same as previous frame".
ipcMain.handle('export:frame', async (_e, data) => {
  if (!job || !job.stdinOk) return false;
  if (data) job.last = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (!job.last) return true;
  const ok = job.p.stdin.write(job.last);
  if (!ok) await new Promise((r) => { job.p.stdin.once('drain', r); job.p.once('close', r); });
  return !!job && job.stdinOk;
});

ipcMain.handle('export:finish', async () => {
  if (!job) return { code: -1, error: 'no export' };
  try { job.p.stdin.end(); } catch {}
  const code = await job.done;
  const res = { code, cancelled: job.cancelled, error: code === 0 ? null : job.stderr };
  job = null;
  return res;
});

ipcMain.handle('export:cancel', async () => {
  if (!job) return;
  job.cancelled = true;
  try { job.p.stdin.destroy(); } catch {}
  try { job.p.kill('SIGKILL'); } catch {}
});
