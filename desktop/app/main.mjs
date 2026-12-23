import { app, BrowserWindow, dialog, Menu, nativeTheme, screen, shell, utilityProcess } from 'electron';
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import brand from './brand.mjs';

// 这个名字决定设置和数据放在哪里，改了软件名也不要改它，否则找不到原来的书
const FOLDER = 'BookToKnowledge';
const SERVER = path.join(app.isPackaged ? process.resourcesPath : path.join(import.meta.dirname, '..', 'build'), 'server');
const custom = app.commandLine.getSwitchValue('user-data-dir'); // 测试时用
const home = custom || path.join(app.getPath('appData'), FOLDER);
app.setPath('userData', home);
nativeTheme.themeSource = 'light'; // 和网页版一样，始终用浅色

const ZH = {
  file: '文件', view: '查看', help: '帮助', open: '打开数据文件夹', change: '更换数据文件夹…', quit: '退出', reload: '刷新', bigger: '放大', smaller: '缩小', normal: '原始大小', full: '全屏', back: '后退', forward: '前进', log: '打开日志文件夹', about: (v) => `版本 ${v}`, edit: '编辑', undo: '撤销', redo: '重做', cut: '剪切', copy: '复制', paste: '粘贴', all: '全选',
  busy: '后台还在读取或写课', busyMore: '关闭后会暂停，下次打开时自动接着做。', close: '关闭', cancel: '取消',
  failed: '后台程序没有启动成功', died: '后台程序意外停止', retry: '重新启动', pick: '选择存放书和课程的文件夹',
  use: '要使用这个文件夹吗？', useOld: '里面已有书和课程的数据，会直接使用。', useNew: '这是新的文件夹，打开后书架是空的。原来的书留在原来的文件夹里，不会搬过去。', ok: '使用并重新打开',
  inUse: '请先关闭正在使用这个文件夹的其他程序（例如网页版），同时使用可能损坏数据。',
};
const EN = {
  file: 'File', view: 'View', help: 'Help', open: 'Open data folder', change: 'Change data folder…', quit: 'Quit', reload: 'Reload', bigger: 'Zoom in', smaller: 'Zoom out', normal: 'Actual size', full: 'Full screen', back: 'Back', forward: 'Forward', log: 'Open log folder', about: (v) => `Version ${v}`, edit: 'Edit', undo: 'Undo', redo: 'Redo', cut: 'Cut', copy: 'Copy', paste: 'Paste', all: 'Select all',
  busy: 'Still reading or writing lessons', busyMore: 'Closing pauses the work. It continues the next time you open the app.', close: 'Close', cancel: 'Cancel',
  failed: 'The background service could not start', died: 'The background service stopped unexpectedly', retry: 'Restart', pick: 'Choose where to keep your books and lessons',
  use: 'Use this folder?', useOld: 'It already contains book data, which will be used as is.', useNew: 'This folder is new, so the bookshelf will be empty. Your current books stay in the old folder.', ok: 'Use and reopen',
  inUse: 'First close any other program using this folder, such as the web version. Using it twice at once can damage the data.',
};

let T = EN, NAME = brand.en, win, server, port, quitting = false, logFile;
const settingsFile = path.join(home, 'settings.json');
const settings = (() => { try { return JSON.parse(readFileSync(settingsFile, 'utf8')); } catch { return {}; } })();
const save = (x) => { Object.assign(settings, x); writeFileSync(settingsFile, JSON.stringify(settings, null, 2)); };
const dataDir = () => settings.dataDir || path.join(home, 'data');

function startServer() {
  return new Promise((resolve, reject) => {
    mkdirSync(dataDir(), { recursive: true });
    const log = createWriteStream(logFile, { flags: 'a' });
    log.write(`\n--- ${new Date().toISOString()} ${app.getVersion()}\n`);
    // 工作目录设为程序文件夹：语音库打不开含中文的完整路径，要用相对路径
    const env = { ...process.env, DATA_DIR: dataDir() };
    for (const k of ['APP_PASSWORD', 'LOCAL_MODEL_URL', 'NODE_OPTIONS']) delete env[k];
    const p = server = utilityProcess.fork(path.join(SERVER, 'desktop', 'server.mjs'), [], { cwd: SERVER, env, stdio: 'pipe', serviceName: 'Book service' });
    let tail = '';
    for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { log.write(d); tail = (tail + d).slice(-1500); });
    p.on('message', (m) => { if (m.port) { port = m.port; resolve(); } });
    p.on('exit', (code) => {
      log.end();
      if (server === p) server = null;
      const e = new Error(tail.trim() || `code ${code}`);
      if (port === undefined) reject(e); else if (!quitting) crashed(T.died, e);
    });
  });
}
async function crashed(title, e) {
  const { response } = await dialog.showMessageBox({ type: 'error', title: NAME, message: title, detail: e.message, buttons: [T.retry, T.log, T.quit], defaultId: 0, cancelId: 2, noLink: true });
  if (response === 1) await shell.openPath(path.dirname(logFile));
  quitting = true;
  if (response === 0) app.relaunch();
  app.exit();
}
const ask = (what) => new Promise((resolve) => {
  if (!server) return resolve(null);
  const p = server, t = setTimeout(() => resolve(null), 2000);
  p.once('message', (m) => { clearTimeout(t); resolve(m); });
  p.postMessage(what);
});
/** 让后台存好数据再结束，最多等 10 秒。 */
const stopServer = () => new Promise((resolve) => {
  if (!server) return resolve();
  const p = server, t = setTimeout(() => { p.kill(); resolve(); }, 10000);
  p.once('exit', () => { clearTimeout(t); resolve(); });
  p.postMessage('close');
});

async function changeFolder() {
  const r = await dialog.showOpenDialog(win, { title: T.pick, defaultPath: dataDir(), properties: ['openDirectory', 'createDirectory'] });
  if (r.canceled) return;
  let dir = r.filePaths[0];
  const has = (d) => existsSync(path.join(d, 'app.db'));
  if (!has(dir) && has(path.join(dir, 'data'))) dir = path.join(dir, 'data');
  else if (!has(dir) && readdirSync(dir).length) dir = path.join(dir, FOLDER); // 不和别的文件混在一起
  if (path.resolve(dir) === path.resolve(dataDir())) return;
  const { response } = await dialog.showMessageBox(win, { type: 'question', title: NAME, message: T.use, detail: `${dir}\n\n${has(dir) ? `${T.useOld}\n${T.inUse}` : T.useNew}`, buttons: [T.ok, T.cancel], defaultId: 0, cancelId: 1, noLink: true });
  if (response !== 0) return;
  save({ dataDir: dir });
  app.relaunch();
  app.quit();
}

function menu() {
  const wc = () => win?.webContents, zoom = (by) => () => wc().setZoomLevel(by === 0 ? 0 : Math.max(-3, Math.min(5, wc().getZoomLevel() + by)));
  return Menu.buildFromTemplate([
    { label: T.file, submenu: [{ label: T.open, click: () => shell.openPath(dataDir()) }, { label: T.change, click: changeFolder }, { type: 'separator' }, { label: T.quit, click: () => win?.close() }] },
    { label: T.edit, submenu: [['undo', T.undo], ['redo', T.redo], ['cut', T.cut], ['copy', T.copy], ['paste', T.paste], ['selectAll', T.all]].map(([role, label]) => ({ role, label })) },
    { label: T.view, submenu: [{ label: T.back, accelerator: 'Alt+Left', click: () => wc().navigationHistory.goBack() }, { label: T.forward, accelerator: 'Alt+Right', click: () => wc().navigationHistory.goForward() }, { role: 'reload', label: T.reload }, { type: 'separator' }, { label: T.bigger, accelerator: 'CmdOrCtrl+=', click: zoom(0.5) }, { label: T.smaller, accelerator: 'CmdOrCtrl+-', click: zoom(-0.5) }, { label: T.normal, accelerator: 'CmdOrCtrl+0', click: zoom(0) }, { type: 'separator' }, { role: 'togglefullscreen', label: T.full }] },
    { label: T.help, submenu: [{ label: T.log, click: () => shell.openPath(path.dirname(logFile)) }, { type: 'separator' }, { label: `${NAME} ${T.about(app.getVersion())}`, enabled: false }] },
  ]);
}

function openWindow() {
  const origin = `http://127.0.0.1:${port}`;
  const b = settings.bounds, seen = b && screen.getAllDisplays().some(({ workArea: a }) => b.x < a.x + a.width - 80 && b.x + b.width > a.x + 80 && b.y >= a.y - 10 && b.y < a.y + a.height - 80);
  win = new BrowserWindow({
    width: 1200, height: 860, ...(seen && b), minWidth: 380, minHeight: 480, title: NAME, icon: path.join(import.meta.dirname, 'icon.ico'), backgroundColor: '#d5defd', show: false,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, autoplayPolicy: 'no-user-gesture-required', backgroundThrottling: false, spellcheck: false },
  });
  if (settings.max) win.maximize();
  win.once('ready-to-show', () => win.show());
  const wc = win.webContents, web = (u) => { if (/^https?:/.test(u)) shell.openExternal(u); };
  wc.setWindowOpenHandler(({ url }) => { if (new URL(url).origin === origin) return { action: 'allow' }; web(url); return { action: 'deny' }; });
  wc.on('will-navigate', (e, url) => { if (new URL(url).origin !== origin) { e.preventDefault(); web(url); } });
  wc.session.setPermissionRequestHandler((w, p, cb) => cb(p === 'fullscreen' || p === 'clipboard-sanitized-write'));
  wc.on('context-menu', (e, p) => {
    const items = [p.isEditable && { role: 'cut', label: T.cut }, (p.isEditable || p.selectionText) && { role: 'copy', label: T.copy }, p.isEditable && { role: 'paste', label: T.paste }].filter(Boolean);
    if (items.length) Menu.buildFromTemplate(items).popup({ window: win });
  });
  win.on('close', async (e) => {
    if (quitting) return;
    e.preventDefault();
    const r = await ask('busy');
    if (r?.busy) {
      const { response } = await dialog.showMessageBox(win, { type: 'question', title: NAME, message: T.busy, detail: T.busyMore, buttons: [T.close, T.cancel], defaultId: 0, cancelId: 1, noLink: true });
      if (response !== 0) return;
    }
    quitting = true;
    save({ bounds: win.getNormalBounds(), max: win.isMaximized() });
    win.hide();
    await stopServer();
    app.exit();
  });
  // 不经过关闭按钮而消失的情况（如网页自己关闭），也要把后台停掉
  win.on('closed', async () => { win = null; if (quitting) return; quitting = true; await stopServer(); app.exit(); });
  win.loadURL(origin);
}

if (!app.requestSingleInstanceLock()) app.exit();
else {
  app.on('second-instance', () => { if (!win) return; if (win.isMinimized()) win.restore(); win.focus(); });
  app.on('window-all-closed', () => {});
  app.whenReady().then(async () => {
    if (app.getLocale().startsWith('zh')) { T = ZH; NAME = brand.zh; }
    mkdirSync(path.join(home, 'logs'), { recursive: true });
    logFile = path.join(home, 'logs', 'service.log');
    try { if (statSync(logFile).size > 2e6) renameSync(logFile, `${logFile}.old`); } catch { /* 第一次运行 */ }
    Menu.setApplicationMenu(menu());
    try { await startServer(); } catch (e) { await crashed(T.failed, e); return; }
    openWindow();
  });
}
