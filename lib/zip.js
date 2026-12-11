// A small streaming ZIP writer: each file is added whole (receipts, workbooks), written
// straight to the response, and only the directory is kept in memory. No dependencies.
import zlib from 'node:zlib';

const STORED = /\.(jpe?g|png|gif|webp|heic|pdf|zip|xlsx|docx|pptx|mp4|mov)$/i; // already compressed

function dosTime(d) {
  const t = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const day = ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return [t, day];
}

export function zipStream(out) {
  const dir = [];
  const used = new Set();
  let offset = 0;
  const write = buf => new Promise((resolve, reject) => {
    offset += buf.length;
    if (out.write(buf)) resolve(); else out.once('drain', resolve);
    out.once?.('error', reject);
  });
  // A name that isn't taken yet: "x.pdf", then "x (2).pdf".
  const unique = name => {
    let n = name, i = 2;
    const dot = name.lastIndexOf('.') > name.lastIndexOf('/') ? name.lastIndexOf('.') : name.length;
    while (used.has(n.toLowerCase())) n = `${name.slice(0, dot)} (${i++})${name.slice(dot)}`;
    used.add(n.toLowerCase());
    return n;
  };
  return {
    async add(name, data, date = new Date()) {
      name = unique(name);
      const raw = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
      const store = STORED.test(name) || raw.length < 64;
      const body = store ? raw : zlib.deflateRawSync(raw, { level: 6 });
      const crc = zlib.crc32(raw) >>> 0;
      const fname = Buffer.from(name, 'utf8');
      const [time, day] = dosTime(date);
      const head = Buffer.alloc(30);
      head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(0x0800, 6); // UTF-8 names
      head.writeUInt16LE(store ? 0 : 8, 8); head.writeUInt16LE(time, 10); head.writeUInt16LE(day, 12);
      head.writeUInt32LE(crc, 14); head.writeUInt32LE(body.length, 18); head.writeUInt32LE(raw.length, 22);
      head.writeUInt16LE(fname.length, 26); head.writeUInt16LE(0, 28);
      dir.push({ fname, crc, size: body.length, raw: raw.length, store, time, day, offset });
      await write(Buffer.concat([head, fname]));
      await write(body);
      return name;
    },
    async end() {
      const start = offset;
      for (const e of dir) {
        const c = Buffer.alloc(46);
        c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8);
        c.writeUInt16LE(e.store ? 0 : 8, 10); c.writeUInt16LE(e.time, 12); c.writeUInt16LE(e.day, 14);
        c.writeUInt32LE(e.crc, 16); c.writeUInt32LE(e.size, 20); c.writeUInt32LE(e.raw, 24);
        c.writeUInt16LE(e.fname.length, 28); c.writeUInt32LE(e.offset, 42);
        await write(Buffer.concat([c, e.fname]));
      }
      const endRec = Buffer.alloc(22);
      endRec.writeUInt32LE(0x06054b50, 0); endRec.writeUInt16LE(dir.length, 8); endRec.writeUInt16LE(dir.length, 10);
      endRec.writeUInt32LE(offset - start, 12); endRec.writeUInt32LE(start, 16);
      await write(endRec);
      out.end();
    },
  };
}

// Safe for a file name inside the ZIP on Windows and Mac.
export const safeName = s => String(s).replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 90) || 'file';
