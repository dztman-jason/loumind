import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chunkBook, estimateTokens, parseBook, parseHtml, parseText } from '../src/parse.mjs';
import { makeZip, sampleText } from './helpers.mjs';

const dir = mkdtempSync(path.join(tmpdir(), 'btk-'));
const save = (name, data) => { const f = path.join(dir, name); writeFileSync(f, data); return f; };
const epub = (extra = {}) => makeZip({
  'META-INF/container.xml': '<container><rootfiles><rootfile media-type="x" full-path="OPS/a.opf"/></rootfiles></container>',
  'OPS/a.opf': '<package><metadata><dc:title>测试 &amp; 书</dc:title></metadata><manifest><item id="n" href="toc.ncx" media-type="application/x-dtbncx+xml"/><item id="b" href="t/%E4%BA%8C.xhtml" media-type="application/xhtml+xml"/><item id="a" href="t/1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>',
  'OPS/toc.ncx': '<ncx><navPoint><navLabel><text>第二章</text></navLabel><content src="t/%E4%BA%8C.xhtml"/></navPoint><navPoint><navLabel><text>第三章</text></navLabel><content src="t/%E4%BA%8C.xhtml#c3"/></navPoint></ncx>',
  'OPS/t/1.xhtml': '<html><head><title>x</title></head><body><h1>第一章\n起点</h1><p>甲<ruby>字<rt>zi</rt></ruby>&#x4E59;\n续行</p><script>bad()</script></body></html>',
  'OPS/t/二.xhtml': '<html><body><p>丙段</p>\n<p class="t" id="c3">丁段</p></body></html>',
  ...extra,
});

test('EPUB：按 spine 顺序解析，识别标题与目录锚点', () => {
  const b = parseBook(save('a.epub', epub()));
  assert.equal(b.title, '测试 & 书');
  assert.deepEqual(b.blocks.map((x) => (x.heading ? '#' : '') + x.text), ['#第一章 起点', '甲字乙 续行', '#第二章', '丙段', '#第三章', '丁段']);
});
test('EPUB：DRM 报错，仅字体混淆放行', () => {
  const enc = (u) => ({ 'META-INF/encryption.xml': `<e><CipherReference URI="${u}"/></e>` });
  assert.throws(() => parseBook(save('d.epub', epub(enc('OPS/t/1.xhtml')))), /DRM/);
  assert.ok(parseBook(save('f.epub', epub(enc('OPS/font.otf')))));
});
test('TXT：GBK 编码与章节识别', () => {
  const gbk = Buffer.from([0xb5, 0xda, 0xd2, 0xbb, 0xd5, 0xc2, 0x0a, 0xc4, 0xe3, 0xba, 0xc3]);
  assert.deepEqual(parseBook(save('g.txt', gbk)).blocks, [{ text: '第一章', heading: true }, { text: '你好' }]);
  assert.ok(!parseText('第一章里我们讲过这个道理。')[0].heading);
  assert.ok(!parseText('第三部分我们将讨论')[0].heading);
});
test('空书和不支持的格式报错', () => {
  assert.throws(() => parseBook(save('e.txt', '第一章')), /没有提取到正文/);
  assert.throws(() => parseBook(save('e.pdf', 'x')), /不支持/);
});
test('切块：不丢字、不超限、保留章节', () => {
  const long = '无标点'.repeat(1500);
  const blocks = [...parseText(sampleText()), { text: long }];
  const chunks = chunkBook(blocks, 1000);
  const strip = (s) => s.replace(/【.*?】|\n/g, '');
  assert.equal(chunks.map((c) => strip(c.text)).join(''), blocks.filter((b) => !b.heading).map((b) => b.text).join(''));
  for (const c of chunks) assert.ok(estimateTokens(c.text) <= 1020);
  for (let i = 1; i <= 6; i++) assert.ok(chunks.some((c) => c.chapters.some((x) => x.includes(`标题${i}`))));
});
test('HTML：隐藏内容不进入正文', () => {
  assert.deepEqual(parseHtml('<body><!-- no --><style>x</style><p>a</p>b<br/>c</body>').map((b) => b.text), ['a', 'b', 'c']);
});
