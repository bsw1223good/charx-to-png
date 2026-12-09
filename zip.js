// Hardened ZIP reader (reused from the reviewed unroll-musicxml tool). Built-in DecompressionStream only; no libraries.
export const MAX_UNZIPPED = 50 * 1024 * 1024;
import { CharxError } from "./errors.js";
const bad = (m) => {
  throw new CharxError(m);
};

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
export function crc32(bytes, crc = 0) {
  crc = ~crc >>> 0;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return ~crc >>> 0;
}

export function listEntries(buf) {
  const size = buf.byteLength,
    v = new DataView(buf);
  const need = (off, len, what) => {
    if (off < 0 || len < 0 || off + len > size) bad(`Damaged CHARX file (${what} is outside the file).`);
  };
  if (size < 22) bad("This CHARX file is not a valid ZIP archive.");
  let eocd = -1;
  for (let i = size - 22; i >= Math.max(0, size - 65557); i--)
    if (v.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  if (eocd < 0) bad("This CHARX file is not a valid ZIP archive.");
  const disk = v.getUint16(eocd + 4, true),
    cdDisk = v.getUint16(eocd + 6, true);
  const countDisk = v.getUint16(eocd + 8, true),
    count = v.getUint16(eocd + 10, true);
  const cdSize = v.getUint32(eocd + 12, true),
    cdOff = v.getUint32(eocd + 16, true),
    commentLen = v.getUint16(eocd + 20, true);
  if (eocd + 22 + commentLen !== size) bad("Damaged CHARX file (unexpected data after the archive end).");
  if (disk !== 0 || cdDisk !== 0 || countDisk !== count) bad("Multi-disk ZIP archives are not supported.");
  if (count === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff)
    bad("ZIP64 archives are not supported.");
  need(cdOff, cdSize, "central directory");
  if (cdOff + cdSize > eocd) bad("Damaged CHARX file (central directory overlaps its end record).");
  const out = [],
    names = new Set(),
    dec = new TextDecoder("utf-8", { fatal: true });
  let p = cdOff;
  for (let k = 0; k < count; k++) {
    need(p, 46, "directory entry");
    if (v.getUint32(p, true) !== 0x02014b50) bad("Damaged CHARX file (bad directory entry).");
    const flags = v.getUint16(p + 8, true),
      method = v.getUint16(p + 10, true),
      crc = v.getUint32(p + 16, true);
    const csize = v.getUint32(p + 20, true),
      usize = v.getUint32(p + 24, true);
    const nlen = v.getUint16(p + 28, true),
      elen = v.getUint16(p + 30, true),
      clen = v.getUint16(p + 32, true);
    const diskStart = v.getUint16(p + 34, true),
      lho = v.getUint32(p + 42, true);
    need(p + 46, nlen + elen + clen, "directory entry name");
    if (p + 46 + nlen + elen + clen > cdOff + cdSize)
      bad("Damaged CHARX file (directory entry overruns the directory).");
    if (csize === 0xffffffff || usize === 0xffffffff || lho === 0xffffffff)
      bad("ZIP64 archives are not supported.");
    if (diskStart !== 0) bad("Multi-disk ZIP archives are not supported.");
    let name;
    try {
      name = dec.decode(new Uint8Array(buf, p + 46, nlen));
    } catch {
      bad("Damaged CHARX file (invalid file name).");
    }
    if (names.has(name)) bad(`The CHARX file contains "${name}" twice.`);
    names.add(name);
    out.push({ name, flags, method, crc, csize, usize, lho });
    p += 46 + nlen + elen + clen;
  }
  if (p !== cdOff + cdSize) bad("Damaged CHARX file (directory size mismatch).");
  // entry data must not overlap each other or the directory
  const sorted = [...out].sort((a, b) => a.lho - b.lho);
  for (let i = 0; i < sorted.length; i++) {
    const e = sorted[i];
    need(e.lho, 30, "entry header");
    const end = e.lho + 30 + v.getUint16(e.lho + 26, true) + v.getUint16(e.lho + 28, true) + e.csize;
    const limit = i + 1 < sorted.length ? sorted[i + 1].lho : cdOff;
    if (end > limit) bad("Damaged CHARX file (entries overlap).");
  }
  return out;
}

async function inflateCapped(data, cap) {
  const reader = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    let r;
    try {
      r = await reader.read();
    } catch {
      bad("Damaged CHARX file (compressed data is invalid).");
    }
    if (r.done) break;
    total += r.value.byteLength;
    if (total > cap) {
      try {
        await reader.cancel();
      } catch {}
      bad("An entry inside the CHARX file is too large.");
    }
    chunks.push(r.value);
  }
  const outb = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    outb.set(c, o);
    o += c.byteLength;
  }
  return outb;
}

export async function readEntryBytes(buf, e, cap = MAX_UNZIPPED) {
  const size = buf.byteLength,
    v = new DataView(buf);
  if (e.flags & 1) bad("Encrypted CHARX files are not supported.");
  if (e.usize > cap) bad("An entry inside the CHARX file is too large.");
  if (e.lho + 30 > size) bad("Damaged CHARX file (entry header is outside the file).");
  if (v.getUint32(e.lho, true) !== 0x04034b50) bad("Damaged CHARX file (bad entry header).");
  const lflags = v.getUint16(e.lho + 6, true),
    lmethod = v.getUint16(e.lho + 8, true);
  if ((lflags & 1) !== (e.flags & 1)) bad("Damaged CHARX file (encryption flags disagree).");
  if (lmethod !== e.method) bad("Damaged CHARX file (compression method disagrees).");
  const lnlen = v.getUint16(e.lho + 26, true);
  if (e.lho + 30 + lnlen > size) bad("Damaged CHARX file (entry header is outside the file).");
  let lname;
  try {
    lname = new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(buf, e.lho + 30, lnlen));
  } catch {
    bad("Damaged CHARX file (invalid file name).");
  }
  if (lname !== e.name) bad("Damaged CHARX file (file names disagree).");
  const start = e.lho + 30 + v.getUint16(e.lho + 26, true) + v.getUint16(e.lho + 28, true);
  if (start + e.csize > size) bad("Damaged CHARX file (entry data is outside the file).");
  const data = new Uint8Array(buf, start, e.csize);
  let bytes;
  if (e.method === 0) {
    if (e.csize !== e.usize) bad("Damaged CHARX file (stored size mismatch).");
    bytes = data;
  } else if (e.method === 8) bytes = await inflateCapped(data, cap);
  else bad(`Unsupported compression method ${e.method} in CHARX file.`);
  if (bytes.byteLength !== e.usize) bad("Damaged CHARX file (unpacked size mismatch).");
  if (crc32(bytes) !== e.crc) bad("Damaged CHARX file (checksum mismatch).");
  return bytes;
}
