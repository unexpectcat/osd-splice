const { contextBridge, ipcRenderer, webUtils } = require('electron');

const inv = (ch) => (...a) => ipcRenderer.invoke(ch, ...a);

contextBridge.exposeInMainWorld('api', {
  info: inv('app:info'),
  confirmClose: inv('app:confirm-close'),
  setTitle: inv('app:set-title'),
  onCloseRequest: (fn) => ipcRenderer.on('app:close-request', () => fn()),

  roots: inv('fs:roots'),
  list: inv('fs:list'),
  stat: inv('fs:stat'),
  read: inv('fs:read'),
  readText: inv('fs:readText'),
  writeText: inv('fs:writeText'),
  write: inv('fs:write'),
  exists: inv('fs:exists'),
  showInFolder: inv('shell:show'),
  openPath: inv('shell:open'),

  openDialog: inv('dialog:open'),
  saveDialog: inv('dialog:save'),
  message: inv('dialog:message'),

  probe: inv('media:probe'),
  thumb: inv('media:thumb'),
  waveform: inv('media:waveform'),
  proxy: inv('media:proxy'),

  encoders: inv('export:encoders'),
  exportStart: inv('export:start'),
  exportFrame: inv('export:frame'),
  exportFinish: inv('export:finish'),
  exportCancel: inv('export:cancel'),
  onExportProgress: (fn) => ipcRenderer.on('export:progress', (_e, d) => fn(d)),

  pathForFile: (file) => { try { return webUtils.getPathForFile(file); } catch { return null; } },
});
