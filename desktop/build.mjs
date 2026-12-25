// 生成 Windows 安装程序：node build.mjs（加 --dir 只生成程序文件夹，不做安装包）
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { build, Platform } from 'electron-builder';
import brand from '../public/brand.js';

const here = import.meta.dirname, root = path.join(here, '..'), out = path.join(here, 'build'), server = path.join(out, 'server');
const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
for (const n of [brand.zh, brand.en]) if (!n?.trim() || /[\\/:*?"<>|]|\.$/.test(n)) throw new Error(`名字不能用在 Windows 上：${n}`);

rmSync(out, { recursive: true, force: true });
mkdirSync(path.join(server, 'node_modules'), { recursive: true });
// 语音模型太大，不放进安装程序，用户可以在菜单“帮助 → 安装朗读语音”里自己下载
for (const d of ['src', 'public', 'models/ocr']) cpSync(path.join(root, d), path.join(server, d), { recursive: true });
for (const f of ['package.json', 'LICENSE', 'THIRD-PARTY.md']) cpSync(path.join(root, f), path.join(server, f));
cpSync(path.join(here, 'app', 'server.mjs'), path.join(server, 'desktop', 'server.mjs'));
// 只带运行时用到的库
const ORT = ['ort.node.min.mjs', 'ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm'];
const lock = JSON.parse(readFileSync(path.join(root, 'package-lock.json'), 'utf8')).packages;
for (const [p, x] of Object.entries(lock)) {
  if (!p || x.dev || (x.os && !x.os.includes('win32')) || (x.cpu && !x.cpu.includes('x64'))) continue;
  const ort = path.join('onnxruntime-web', 'dist');
  cpSync(path.join(root, p), path.join(server, p), { recursive: true, filter: (s) => !s.includes(ort + path.sep) || ORT.includes(path.basename(s)) });
}

const app = path.join(out, 'app');
mkdirSync(app);
cpSync(path.join(here, 'app', 'main.mjs'), path.join(app, 'main.mjs'));
cpSync(path.join(root, 'public', 'brand.js'), path.join(app, 'brand.mjs'));
writeFileSync(path.join(app, 'package.json'), JSON.stringify({ name: 'book-to-knowledge', version, description: brand.zh, author: brand.en, type: 'module', main: 'main.mjs' }));
execFileSync(createRequire(import.meta.url)('electron'), [path.join(here, 'icon.cjs'), ...[brand.logoSmall, brand.logo, brand.logoBig].map((f) => path.join(root, 'public', f ?? brand.logo)), path.join(app, 'icon.ico')], { stdio: 'inherit' });

const dist = path.join(here, 'dist');
rmSync(dist, { recursive: true, force: true });
await build({
  projectDir: here, targets: Platform.WINDOWS.createTarget(process.argv.includes('--dir') ? 'dir' : 'nsis'), publish: 'never',
  config: {
    appId: 'local.book-to-knowledge', // 改名后不要改它，否则升级会变成另装一份
    productName: brand.zh, electronVersion: JSON.parse(readFileSync(path.join(here, 'package.json'), 'utf8')).devDependencies.electron,
    directories: { app, output: dist }, asar: false, npmRebuild: false, files: ['**/*'],
    extraResources: [{ from: server, to: 'server', filter: ['**/*'] }, { from: path.join(server, 'node_modules'), to: 'server/node_modules', filter: ['**/*'] }],
    electronLanguages: ['zh-CN', 'zh-TW', 'en-US'],
    win: { icon: path.join(app, 'icon.ico') },
    nsis: { oneClick: false, perMachine: false, allowToChangeInstallationDirectory: true, deleteAppDataOnUninstall: false, shortcutName: brand.zh, installerLanguages: ['zh_CN', 'en_US'], artifactName: 'LOUMIND-Setup-${version}.exe', differentialPackage: false },
  },
});
console.log(readdirSync(dist).filter((f) => f.endsWith('.exe')).map((f) => path.join(dist, f)).join('\n') || dist);
