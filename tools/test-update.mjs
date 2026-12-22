// Windows only (CI): installs the fresh build, opens it with unsaved edits, runs the in-app update to the published
// build and checks that the program is still there, has its shortcuts and is running again.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const REL = 'https://github.com/maestro20455-beep/render-pass-studio/releases/download/dev-latest/';
const NAME = 'RenderPassStudio-Setup-0.1.0.exe';
const APP = 'Render Pass Studio';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const ps = (c) => execFileSync('powershell.exe', ['-NoProfile', '-Command', c]).toString().trim();
const until = async (what, f, s = 90) => {
  for (let i = 0; i < s; i++) {
    const v = await f();
    if (v) return v;
    await wait(1000);
  }
  throw new Error(`timed out: ${what}`);
};
const die = (m) => {
  console.error('FAIL', m);
  process.exit(1);
};

const setup = path.resolve('release', readdirSync('release').find((f) => /Setup.*\.exe$/.test(f)));
execFileSync(setup, ['/S']);
const exe = await until('installed exe', () => [process.env.LOCALAPPDATA + '\\Programs', process.env.ProgramFiles]
  .flatMap((d) => [`${d}\\${APP}\\${APP}.exe`, `${d}\\render-pass-studio\\${APP}.exe`]).find(existsSync));
const links = () => ['Desktop', 'Programs'].map((d) => path.join(ps(`[Environment]::GetFolderPath('${d}')`), APP + '.lnk')).map((f) => [f, existsSync(f)]);
const pids = () => ps(`(Get-Process '${APP}' -ErrorAction SilentlyContinue | % Id) -join ' '`).split(' ').filter(Boolean);
await wait(3000);
console.log('installed', exe, links());

spawn(exe, ['--remote-debugging-port=9333'], { detached: true, stdio: 'ignore' }).unref();
const page = await until('app window', async () => {
  try {
    return (await (await fetch('http://127.0.0.1:9333/json')).json()).find((t) => t.type === 'page');
  } catch {
    return null;
  }
});
await wait(3000);
const before = pids();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((ok, no) => ((ws.onopen = ok), (ws.onerror = no)));
let failed = '';
ws.onmessage = (m) => {
  const r = JSON.parse(m.data);
  if (r.result?.exceptionDetails) failed = JSON.stringify(r.result.exceptionDetails);
};
const expression = `addEventListener('beforeunload', (e) => e.preventDefault()); window.rps.installUpdate(${JSON.stringify(REL + NAME)}, ${JSON.stringify(NAME)})`;
ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, userGesture: true } }));

await until('old program closed', () => failed || !pids().some((p) => before.includes(p)), 120);
if (failed) die(failed);
await until('new program started', () => pids().length > 0, 90);
await wait(3000);
const l = links();
console.log('after update', { exe: existsSync(exe) && statSync(exe).size, running: pids().length, links: l });
if (!existsSync(exe) || !pids().length || l.some(([, ok]) => !ok)) die('the update left a broken installation');
console.log('OK');
process.exit(0);
