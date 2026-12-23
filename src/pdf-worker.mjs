import { readFileSync, writeFileSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import * as mupdf from 'mupdf';
import { createEngine } from './ocr.mjs';

// 在独立线程里读 PDF 和识别文字：不卡住网页服务，用完整个线程结束，内存随之释放。
const OCR_SIDE = 2200, COVER_SIDE = 640;
let doc, opened, engine;

function load(file) {
  let d;
  try { d = mupdf.Document.openDocument(readFileSync(file), 'application/pdf'); } catch { throw new Error('PDF 文件已损坏，无法打开'); }
  if (d.needsPassword()) throw new Error('这个 PDF 有打开密码，请先去掉密码再上传');
  let pages;
  try { pages = d.countPages(); } catch { pages = 0; }
  if (!pages) throw new Error('PDF 里没有可以读取的页面');
  return { d, pages };
}

/** 文件自带的目录，取最高两级。每页都有一条的多半是页码书签，不用。 */
function outline(d, pages) {
  const out = [];
  const walk = (items, level) => {
    for (const i of items ?? []) {
      const title = i.title?.replace(/\s+/g, ' ').trim();
      if (title && i.page >= 0) out.push({ page: i.page + 1, title: title.slice(0, 100) });
      if (level < 2) walk(i.down, level + 1);
    }
  };
  try { walk(d.loadOutline(), 1); } catch { return []; }
  return out.length > 10 && out.length > pages * 0.8 ? [] : out.sort((a, b) => a.page - b.page);
}

function pixels(page, side) {
  const [x0, y0, x1, y1] = page.getBounds();
  const k = side / Math.max(x1 - x0, y1 - y0, 1);
  return page.toPixmap([k, 0, 0, k, 0, 0], mupdf.ColorSpace.DeviceRGB, false, true);
}

/** 空白页：几乎所有像素都和底色一样。 */
function blank(px) {
  const w = px.getWidth(), h = px.getHeight(), stride = px.getStride(), p = px.getPixels(), count = new Uint32Array(16);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) count[p[y * stride + x * 3 + 1] >> 4]++;
  const top = count.indexOf(Math.max(...count));
  let far = 0;
  for (let i = 0; i < 16; i++) if (Math.abs(i - top) > 2) far += count[i];
  return far < w * h * 0.002;
}

/** 读取 PDF 自带的文字。没有、太少或是乱码时返回 null，改用 OCR。 */
function embedded(page, box) {
  const st = page.toStructuredText('preserve-images');
  const { blocks } = JSON.parse(st.asJSON());
  st.destroy();
  const lines = blocks.filter((b) => b.type === 'text').flatMap((b) => b.lines).filter((l) => l.text.trim())
    .map((l) => ({ x0: l.bbox.x - box[0], y0: l.bbox.y - box[1], x1: l.bbox.x + l.bbox.w - box[0], y1: l.bbox.y + l.bbox.h - box[1], text: l.text.trim(), size: l.font?.size || l.bbox.h, ...(l.wmode ? { vertical: true } : {}) }));
  const text = lines.map((l) => l.text).join('').replace(/\s/g, '');
  const bad = (text.match(/[\p{Co}\p{Cc}�]/gu) ?? []).length;
  if (bad > text.length * 0.1) return null;
  const image = blocks.filter((b) => b.type === 'image').reduce((a, b) => Math.max(a, b.bbox.w * b.bbox.h), 0) / ((box[2] - box[0]) * (box[3] - box[1]));
  if (text.length < 10 || (text.length < 50 && image > 0.3)) return null;
  return lines;
}

const PUNCT = { '’': '，', '‘': '，', "'": '，', '`': '、', '°': '。' }; // 竖排标点在格子角上，常被认成这些

const actions = {
  open({ file }) {
    const { d, pages } = load(file);
    doc?.destroy();
    doc = d;
    opened = file;
    return { pages, marks: outline(d, pages) };
  },

  async page({ n, force }) {
    const page = doc.loadPage(n - 1);
    try {
      const box = page.getBounds();
      if (!force) {
        const lines = embedded(page, box);
        if (lines) return { kind: 'text', lines, h: box[3] - box[1], score: 1 };
      }
      const px = pixels(page, OCR_SIDE), w = px.getWidth(), h = px.getHeight(), stride = px.getStride(), src = px.getPixels();
      const data = new Uint8Array(w * h * 3);
      for (let y = 0; y < h; y++) data.set(src.subarray(y * stride, y * stride + w * 3), y * w * 3);
      px.destroy();
      engine ??= await createEngine({ threads: workerData.threads });
      const lines = await engine.recognize({ data, w, h });
      for (const l of lines) if (l.vertical) l.text = l.text.replace(/[’‘'`°]/g, (c) => PUNCT[c]);
      const round = (v) => Math.round(v * 10) / 10;
      const chars = lines.reduce((a, l) => a + l.text.length, 0);
      return {
        kind: 'ocr', h, score: chars ? lines.reduce((a, l) => a + l.score * l.text.length, 0) / chars : 1,
        lines: lines.map((l) => ({ ...l, x0: round(l.x0), y0: round(l.y0), x1: round(l.x1), y1: round(l.y1), score: Math.round(l.score * 100) / 100 })),
      };
    } finally { page.destroy(); }
  },

  image({ n, side }) {
    const page = doc.loadPage(n - 1);
    const px = pixels(page, side);
    const out = px.asJPEG(80);
    px.destroy(); page.destroy();
    return out;
  },

  card({ text }) {
    const d = mupdf.Document.openDocument(Buffer.from(`<html><body><p style="font-size:60pt;text-align:center;margin-top:40pt">${text}</p></body></html>`), 'text/html');
    const page = d.loadPage(0), [x0, y0, x1] = page.getBounds();
    const px = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, Math.round(x1 - x0), 220], false);
    px.clear(255);
    const dev = new mupdf.DrawDevice(mupdf.Matrix.identity, px);
    page.run(dev, [1, 0, 0, 1, -x0, -y0]);
    dev.close();
    const out = px.asJPEG(90);
    dev.destroy(); px.destroy(); page.destroy(); d.destroy();
    return out;
  },

  /** 几段 HTML 依次排成 A4 的 PDF，每段从新的一页开始，加页码和目录书签。marks：[{ title, part, level }]，part 是第几段。 */
  htmlPdf({ parts, marks, title }) {
    const W = 595, H = 842, M = 56, buf = new mupdf.Buffer(), w = new mupdf.DocumentWriter(buf, 'pdf', 'compress'), first = [];
    let page = 0;
    for (const html of parts) {
      const src = mupdf.Document.openDocument(Buffer.from(html), 'text/html');
      src.layout(W - 2 * M, H - 2 * M, 10.5);
      first.push(page);
      for (let i = 0; i < src.countPages(); i++, page++) {
        const p = src.loadPage(i), dev = w.beginPage([0, 0, W, H]);
        p.run(dev, [1, 0, 0, 1, M, M]);
        if (page > 0) { // 页码，封面不放
          const no = mupdf.Document.openDocument(Buffer.from(`<html><body style="margin:0"><p style="margin:0;text-align:center;font-size:9pt;color:#888;font-family:sans-serif">${page + 1}</p></body></html>`), 'text/html');
          no.layout(W - 2 * M, 40, 9);
          const q = no.loadPage(0);
          q.run(dev, [1, 0, 0, 1, M, H - 40]);
          q.destroy(); no.destroy();
        }
        w.endPage();
        p.destroy();
      }
      src.destroy();
    }
    w.close();
    const pdf = mupdf.Document.openDocument(buf.asUint8Array(), 'application/pdf').asPDF();
    pdf.setMetaData('info:Title', title);
    // 书签分两级：先放上一级，有下一级的再进去放
    const it = pdf.outlineIterator(), item = (m) => ({ title: m.title, uri: pdf.formatLinkURI({ page: first[m.part], type: 'Fit' }), open: false });
    for (let i = 0; i < marks.length; i++) {
      if (marks[i].level) continue;
      it.insert(item(marks[i]));
      const kids = [];
      for (let k = i + 1; k < marks.length && marks[k].level; k++) kids.push(marks[k]);
      if (!kids.length) continue;
      it.prev(); it.down();
      for (const k of kids) it.insert(item(k));
      it.up(); it.next();
    }
    pdf.subsetFonts();
    const out = pdf.saveToBuffer('garbage,compress');
    const bytes = out.asUint8Array().slice();
    out.destroy(); pdf.destroy(); buf.destroy();
    return bytes;
  },
  /** 从页面截一块。box 是占页面宽高的千分比，rotate 是顺时针角度。 */
  figure({ n, box: [l, t, r, b], rotate }) {
    const page = doc.loadPage(n - 1);
    try {
      const [x0, y0, x1, y1] = page.getBounds(), W = x1 - x0, H = y1 - y0;
      const rect = [x0 + W * l / 1000, y0 + H * t / 1000, x0 + W * r / 1000, y0 + H * b / 1000];
      const k = Math.min(1600 / Math.max(rect[2] - rect[0], rect[3] - rect[1]), 4000 / Math.max(W, H));
      const c = [k, 0, -k, 0][rotate / 90], s = [0, k, 0, -k][rotate / 90];
      const m = [c, s, -s, c, 0, 0];
      const at = (x, y) => [c * x - s * y, s * x + c * y], a = at(rect[0], rect[1]), z = at(rect[2], rect[3]);
      const px = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [Math.floor(Math.min(a[0], z[0])), Math.floor(Math.min(a[1], z[1])), Math.ceil(Math.max(a[0], z[0])), Math.ceil(Math.max(a[1], z[1]))], false);
      px.clear(255);
      const dev = new mupdf.DrawDevice(mupdf.Matrix.identity, px);
      page.run(dev, m);
      dev.close();
      const out = px.asJPEG(85);
      dev.destroy(); px.destroy();
      return out;
    } finally { page.destroy(); }
  },

  cover({ n }) {
    for (const i of n ? [n] : [1, 2, 3]) {
      if (i > doc.countPages()) break;
      const page = doc.loadPage(i - 1), px = pixels(page, COVER_SIDE);
      const out = n || !blank(px) ? px.asJPEG(85) : null;
      px.destroy(); page.destroy();
      if (out) return out;
    }
    return null;
  },

  thumb({ data }) {
    const img = new mupdf.Image(data), w = img.getWidth(), h = img.getHeight(), k = Math.min(1, COVER_SIDE / Math.max(w, h));
    const W = Math.max(1, Math.round(w * k)), H = Math.max(1, Math.round(h * k));
    const px = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, W, H], false);
    px.clear(255);
    const dev = new mupdf.DrawDevice(mupdf.Matrix.identity, px);
    dev.fillImage(img, [W, 0, 0, H, 0, 0], 1);
    dev.close();
    const out = px.asJPEG(85);
    dev.destroy(); px.destroy(); img.destroy();
    return out;
  },

  /** 把图片和 PDF 按顺序合成一个 PDF。title 会成为所在页的章节标题。 */
  combine({ items, out }) {
    const pdf = new mupdf.PDFDocument();
    const marks = [];
    let count = 0;
    for (const it of items) {
      if (it.title) marks.push({ page: count + 1, title: it.title });
      if (it.type === 'pdf') {
        const { d, pages } = load(it.file);
        const map = pdf.newGraftMap();
        for (let i = 0; i < pages; i++) map.graftPage(-1, d, i);
        marks.push(...outline(d, pages).map((m) => ({ ...m, page: m.page + count })));
        count += pages;
        d.destroy();
        continue;
      }
      let img;
      try { img = new mupdf.Image(readFileSync(it.file)); } catch { throw new Error(`图片《${it.name}》已损坏或格式不支持`); }
      const w = img.getWidth(), h = img.getHeight(), k = 842 / Math.max(w, h), W = w * k, H = h * k;
      const res = pdf.newDictionary(), xo = pdf.newDictionary();
      xo.put('I', pdf.addImage(img));
      res.put('XObject', xo);
      pdf.insertPage(-1, pdf.addPage([0, 0, W, H], 0, res, `q ${W} 0 0 ${H} 0 0 cm /I Do Q`));
      img.destroy();
      count++;
    }
    if (!count) throw new Error('没有可以合并的页面');
    const buf = pdf.saveToBuffer('garbage');
    writeFileSync(out, buf.asUint8Array());
    buf.destroy(); pdf.destroy();
    return { pages: count, marks };
  },
};

let chain = Promise.resolve();
parentPort.on('message', ({ id, action, args }) => {
  chain = chain.then(async () => {
    try {
      if (args.file && action !== 'open' && args.file !== opened) actions.open(args);
      parentPort.postMessage({ id, result: await actions[action](args) });
    } catch (e) { parentPort.postMessage({ id, error: e.message }); }
  });
});
