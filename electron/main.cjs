// Electron main process: window, app:// protocol for the built UI, file dialogs and backups.
const { app, BrowserWindow, protocol, ipcMain, dialog, shell, net, Menu } = require('electron');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const { pathToFileURL } = require('node:url');

const DIST = path.join(__dirname, '..', 'dist');
const MAX_BACKUPS_PER_PROJECT = 50;

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

function backupsDir() {
  return path.join(app.getPath('userData'), 'backups');
}

function safeName(s) {
  return String(s).replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 60) || 'render';
}

let mainWindow = null;
function isOpenable(a) {
  if (/\.(rpsproj|exr|cxr)$/i.test(a)) return true;
  try {
    return path.isAbsolute(a) && fsSync.statSync(a).isDirectory();
  } catch {
    return false;
  }
}

let initialFile = process.argv.slice(app.isPackaged ? 1 : 2).find(isOpenable) || null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1600,
    height: 1000,
    minWidth: 1000,
    minHeight: 640,
    backgroundColor: '#1b1c1f',
    title: 'Render Pass Studio',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow.loadURL(process.env.RPS_DEV_URL || 'app://bundle/index.html');
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  // Native confirm on close is handled by the page's beforeunload handler.
  mainWindow.webContents.on('will-prevent-unload', (event) => {
    const ru = app.getLocale().startsWith('ru');
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'question',
      buttons: ru ? ['Выйти', 'Отмена'] : ['Quit', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      message: ru ? 'Есть несохранённые изменения. Они сохранены в резервной копии. Выйти?' : 'There are unsaved changes. They are kept in a backup. Quit?',
    });
    if (choice === 0) event.preventDefault();
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    const file = argv.slice(1).find(isOpenable);
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
      if (file) mainWindow.webContents.send('open-file', file);
    }
  });

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    protocol.handle('app', (req) => {
      const { pathname } = new URL(req.url);
      const file = path.normalize(path.join(DIST, decodeURIComponent(pathname)));
      if (!file.startsWith(DIST)) return new Response('forbidden', { status: 403 });
      return net.fetch(pathToFileURL(file).toString()).then((r) => {
        // cross-origin isolation enables SharedArrayBuffer: the EXR is decoded by several workers at once
        const headers = new Headers(r.headers);
        headers.set('Cross-Origin-Opener-Policy', 'same-origin');
        headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
        return new Response(r.body, { status: r.status, headers });
      });
    });
    createWindow();
  });

  app.on('window-all-closed', () => app.quit());
}

// ---- IPC ---------------------------------------------------------------------

ipcMain.handle('read-file', async (_e, p) => {
  const buf = await fs.readFile(p);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
});

ipcMain.handle('save-file', async (_e, defaultName, data, filters) => {
  const res = await dialog.showSaveDialog(mainWindow, { defaultPath: defaultName, filters });
  if (res.canceled || !res.filePath) return null;
  await fs.writeFile(res.filePath, typeof data === 'string' ? data : Buffer.from(data));
  return res.filePath;
});

ipcMain.handle('write-file', async (_e, p, data) => {
  const tmp = p + '.tmp';
  await fs.writeFile(tmp, typeof data === 'string' ? data : Buffer.from(data));
  await fs.rename(tmp, p);
});

ipcMain.handle('write-backup', async (_e, project, json) => {
  const dir = path.join(backupsDir(), safeName(project));
  await fs.mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  await fs.writeFile(path.join(dir, `${stamp}.rpsproj`), json, 'utf-8');
  const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.rpsproj')).sort();
  for (const f of files.slice(0, Math.max(0, files.length - MAX_BACKUPS_PER_PROJECT))) {
    await fs.unlink(path.join(dir, f)).catch(() => {});
  }
});

ipcMain.handle('list-backups', async () => {
  const root = backupsDir();
  const out = [];
  let projects = [];
  try {
    projects = await fs.readdir(root);
  } catch {
    return out;
  }
  for (const p of projects) {
    const dir = path.join(root, p);
    let files = [];
    try {
      files = (await fs.readdir(dir)).filter((f) => f.endsWith('.rpsproj'));
    } catch {
      continue;
    }
    for (const f of files) {
      const st = await fs.stat(path.join(dir, f));
      out.push({ id: `${p}/${f}`, project: p, time: st.mtimeMs, size: st.size });
    }
  }
  return out.sort((a, b) => b.time - a.time);
});

ipcMain.handle('read-backup', async (_e, id) => {
  const file = path.normalize(path.join(backupsDir(), id));
  if (!file.startsWith(backupsDir())) throw new Error('bad id');
  return fs.readFile(file, 'utf-8');
});

ipcMain.handle('open-backups-folder', async () => {
  await fs.mkdir(backupsDir(), { recursive: true });
  await shell.openPath(backupsDir());
});

// Render files in a folder (e.g. saved by the 3ds Max RPS button), or null if the path is not a folder.
ipcMain.handle('list-render-files', async (_e, p) => {
  let st;
  try {
    st = await fs.stat(p);
  } catch {
    return null;
  }
  if (!st.isDirectory()) return null;
  const names = await fs.readdir(p);
  return names.filter((n) => /\.(exr|cxr|png|jpe?g)$/i.test(n)).map((n) => path.join(p, n));
});

ipcMain.handle('newest-render', async (_e, dir) => {
  let names;
  try {
    names = await fs.readdir(dir);
  } catch {
    return null;
  }
  let best = null;
  for (const n of names) {
    if (!/\.(cxr|exr)$/i.test(n)) continue;
    const p = path.join(dir, n);
    try {
      const st = await fs.stat(p);
      if (st.isFile() && (!best || st.mtimeMs > best.time)) best = { path: p, time: st.mtimeMs };
    } catch {}
  }
  return best;
});

// ---- in-app updater: the newest build is the rolling GitHub release "dev-latest" ----
const REPO = 'maestro20455-beep/render-pass-studio';
const isPortable = () => !!process.env.PORTABLE_EXECUTABLE_FILE;

function buildSha() {
  try {
    return require('./build-info.json').sha || 'dev';
  } catch {
    return 'dev';
  }
}

ipcMain.handle('update-check', async () => {
  const current = buildSha();
  if (!app.isPackaged || current === 'dev') return { ok: false, reason: 'dev', current };
  try {
    const r = await net.fetch(`https://api.github.com/repos/${REPO}/releases/tags/dev-latest`, {
      headers: { 'User-Agent': 'RenderPassStudio', Accept: 'application/vnd.github+json' },
    });
    if (r.status === 404) return { ok: false, reason: 'notfound', current };
    if (!r.ok) return { ok: false, reason: `http${r.status}`, current };
    const rel = await r.json();
    const m = /build:([0-9a-f]{7,40})/.exec(rel.body || '');
    const latest = m ? m[1] : '';
    const asset = (rel.assets || []).find((a) => (isPortable() ? /Portable/i.test(a.name) : /Setup/i.test(a.name)));
    if (!latest || !asset) return { ok: false, reason: 'noasset', current };
    return {
      ok: true,
      current: current.slice(0, 7),
      latest: latest.slice(0, 7),
      newer: latest !== current,
      asset: { name: asset.name, url: asset.browser_download_url, size: asset.size },
    };
  } catch (err) {
    return { ok: false, reason: 'network', current, message: String(err && err.message) };
  }
});

ipcMain.handle('update-install', async (_e, url, name) => {
  if (!String(url).startsWith(`https://github.com/${REPO}/releases/download/`) || !/^RenderPassStudio-(Setup|Portable)-[\w.-]+\.exe$/.test(String(name))) {
    throw new Error('BAD_UPDATE');
  }
  const portable = isPortable();
  const dir = portable ? app.getPath('downloads') : path.join(app.getPath('temp'), 'rps-update');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, name);
  const res = await net.fetch(url);
  if (!res.ok || !res.body) throw new Error(`DOWNLOAD_${res.status}`);
  const total = Number(res.headers.get('content-length')) || 0;
  let got = 0;
  const out = fsSync.createWriteStream(file);
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    got += value.length;
    if (!out.write(value)) await new Promise((ok) => out.once('drain', ok));
    if (mainWindow && total) mainWindow.webContents.send('update-progress', got / total);
  }
  await new Promise((ok, fail) => out.end((e) => (e ? fail(e) : ok())));
  if (portable) {
    spawn(file, [], { detached: true, stdio: 'ignore' }).unref();
  } else {
    // the installer's own update mode: waits for this program to close, keeps shortcuts, starts the new version
    const args = ['--updated', '/S', '--force-run'];
    const forAll = /^[a-z]:\\program files/i.test(app.getPath('exe'));
    if (forAll) {
      // installed for all users: Windows has to ask for administrator rights
      const ps = `Start-Process -FilePath '${file.replace(/'/g, "''")}' -ArgumentList ${args.map((a) => `'${a}'`).join(',')} -Verb RunAs`;
      await new Promise((ok, fail) => {
        const c = spawn('powershell.exe', ['-NoProfile', '-Command', ps], { stdio: 'ignore', windowsHide: true });
        c.once('error', fail);
        c.once('exit', (code) => (code ? fail(new Error('UPDATE_DENIED')) : ok()));
      });
    } else {
      await new Promise((ok, fail) => {
        const c = spawn(file, args, { detached: true, stdio: 'ignore' });
        c.once('error', fail);
        c.once('spawn', () => (c.unref(), ok()));
      });
    }
  }
  // exit, not quit: unsaved edits would cancel quitting and leave the files locked (a backup was made before)
  setTimeout(() => app.exit(0), 300);
});

ipcMain.handle('get-initial-file', () => {
  const f = initialFile;
  initialFile = null;
  return f;
});
