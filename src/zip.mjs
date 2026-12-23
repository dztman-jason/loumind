import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

/** 只读 ZIP 解析（EPUB 用）。返回 Map<路径, () => Buffer>。 */
export function readZip(buf) {
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) throw new Error('不是有效的 EPUB/ZIP 文件');
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const files = new Map();
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('ZIP 目录损坏');
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const skip = buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    files.set(name, () => {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + size);
      if (method === 0) return data;
      if (method === 8) return inflateRawSync(data, { maxOutputLength: 64 * 1024 * 1024 });
      throw new Error(`不支持的 ZIP 压缩方式 ${method}: ${name}`);
    });
    p += 46 + nameLen + skip;
  }
  return files;
}

/** 写 ZIP。files：[[路径, 内容, 不压缩?]]。EPUB 要求第一个文件 mimetype 不压缩。 */
export function writeZip(files) {
  const locals = [], central = [];
  let off = 0;
  for (const [name, content, store] of files) {
    const n = Buffer.from(name), raw = Buffer.from(content), data = store ? raw : deflateRawSync(raw), crc = crc32(raw);
    const head = (size) => { const b = Buffer.alloc(size); b.writeUInt16LE(20, size === 30 ? 4 : 6); b.writeUInt16LE(0x0800, size === 30 ? 6 : 8); b.writeUInt16LE(store ? 0 : 8, size === 30 ? 8 : 10); return b; };
    const l = head(30);
    l.writeUInt32LE(0x04034b50, 0); l.writeUInt32LE(crc, 14); l.writeUInt32LE(data.length, 18); l.writeUInt32LE(raw.length, 22); l.writeUInt16LE(n.length, 26);
    const c = head(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt32LE(crc, 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(raw.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(off, 42);
    locals.push(l, n, data); central.push(c, n);
    off += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(central), e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(files.length, 8); e.writeUInt16LE(files.length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, e]);
}
