// 用法：icon.cjs 小图标 普通图标 大图标 输出.ico。用 Electron 把 public 里的图标画成各种尺寸，合成 Windows 用的 .ico
const { app, BrowserWindow } = require('electron'), fs = require('node:fs');
const [small, normal, big, out] = process.argv.slice(-4);
app.whenReady().then(async () => {
  const w = new BrowserWindow({ show: false });
  await w.loadURL('about:blank');
  const urls = [small, normal, big].map((src) => `data:image/${src.endsWith('.png') ? 'png' : 'svg+xml'};base64,${fs.readFileSync(src).toString('base64')}`);
  const list = await w.webContents.executeJavaScript(`(async()=>{const all=await Promise.all(${JSON.stringify(urls)}.map(async u=>{const i=new Image();i.src=u;await i.decode();return i}));return [16,24,32,48,64,128,256].map(n=>{const i=all[n<24?0:n<64?1:2];const c=document.createElement('canvas');c.width=c.height=n;const x=c.getContext('2d');x.imageSmoothingQuality='high';const k=n/Math.max(i.naturalWidth||1,i.naturalHeight||1),a=(i.naturalWidth||1)*k,b=(i.naturalHeight||1)*k;x.drawImage(i,(n-a)/2,(n-b)/2,a,b);return [n,c.toDataURL('image/png').split(',')[1]]})})()`);
  const png = list.map(([n, b]) => [n, Buffer.from(b, 'base64')]), head = Buffer.alloc(6 + 16 * png.length);
  head.writeUInt16LE(1, 2); head.writeUInt16LE(png.length, 4);
  let at = head.length;
  png.forEach(([n, b], i) => { const o = 6 + 16 * i; head[o] = head[o + 1] = n % 256; head.writeUInt16LE(1, o + 4); head.writeUInt16LE(32, o + 6); head.writeUInt32LE(b.length, o + 8); head.writeUInt32LE(at, o + 12); at += b.length; });
  fs.writeFileSync(out, Buffer.concat([head, ...png.map(([, b]) => b)]));
  app.exit(0);
}).catch((e) => { console.error(e); app.exit(1); });
