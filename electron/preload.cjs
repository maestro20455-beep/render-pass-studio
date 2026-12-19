// Exposes a small, explicit API to the page.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('rps', {
  version: process.env.npm_package_version || '',
  getPathForFile: (file) => webUtils.getPathForFile(file),
  readFile: (p) => ipcRenderer.invoke('read-file', p),
  saveFile: (name, data, filters) => ipcRenderer.invoke('save-file', name, data, filters),
  writeFile: (p, data) => ipcRenderer.invoke('write-file', p, data),
  writeBackup: (project, json) => ipcRenderer.invoke('write-backup', project, json),
  listBackups: () => ipcRenderer.invoke('list-backups'),
  readBackup: (id) => ipcRenderer.invoke('read-backup', id),
  openBackupsFolder: () => ipcRenderer.invoke('open-backups-folder'),
  getInitialFile: () => ipcRenderer.invoke('get-initial-file'),
  listRenderFiles: (p) => ipcRenderer.invoke('list-render-files', p),
  newestRender: (dir) => ipcRenderer.invoke('newest-render', dir),
  checkUpdate: () => ipcRenderer.invoke('update-check'),
  installUpdate: (url, name) => ipcRenderer.invoke('update-install', url, name),
  onUpdateProgress: (cb) => ipcRenderer.on('update-progress', (_e, f) => cb(f)),
  onOpenFile: (cb) => ipcRenderer.on('open-file', (_e, p) => cb(p)),
});
