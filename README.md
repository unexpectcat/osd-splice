# OSD Splice

Desktop editor for Walksnail / Caddx Avatar recordings (`.mp4` + `.osd`).

- **Join** the parts the goggles split a flight into (they're auto-grouped as "Flight · N parts").
- **Move / resize** the whole OSD, or single **items** (battery, GPS, altitude…).
- **Hide** items, **replace** them with text, or **edit characters** on one frame or a whole clip.
- **Fonts**: ArduPilot, Betaflight and INAV fonts are bundled; load your own Walksnail `.png` or `.mcm`.
- **Layers**: Video, OSD, Sound (off by default — add music or keep camera sound).
- **Export** one MP4 with the OSD burned in (NVIDIA / Intel / AMD GPU or CPU), or a **single frame** as PNG.
- Projects save as `.osdproj` — your original files are never changed.

## Run

```
npm install
npm start
```

Needs `ffmpeg` (uses the one on PATH, otherwise the bundled `ffmpeg-static`).
On Ubuntu `npm start` passes `--no-sandbox` because AppArmor blocks Electron's sandbox helper in dev builds.

Build: `npm run dist:linux` (AppImage) or `npm run dist:win` (portable .exe).

## Shortcuts

| Key | Action |
| --- | --- |
| Space | Play / pause |
| ← / → or , / . (Shift = 1 s) | Step one frame back / forward |
| J / L | −10 s / +10 s |
| S | Split clip at playhead |
| Delete | Delete selected clips / item |
| V / M / T | Items / Move OSD / Characters tool |
| F | Quick export current frame (PNG) |
| Ctrl+E | Export video |
| Ctrl+S / O / N | Save / open / new project |
| Ctrl+Z / Ctrl+Shift+Z | Undo / redo |
| [ / ] | Mark liftoff / landing (flight timer) |
| Ctrl + wheel | Zoom timeline |

Fonts in `fonts/` come from the ArduPilot, Betaflight and INAV projects (GPL-3.0).
