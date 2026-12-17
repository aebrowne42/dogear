// Read-only ZIP access for Office Open XML files (xlsx, docx, pptx). Nothing is ever written to disk, so entry names
// cannot escape anywhere; the real risks are decompression bombs and corrupt directories, so every size is bounded and
// anything unexpected is a clean 422 rather than a crash. No dependencies (node:zlib does the inflating).
import { inflateRawSync } from "node:zlib";
import { HttpError } from "../schemas.js";

const bad = (msg) => new HttpError(422, msg);
const MB = 1024 * 1024;

/**
 * @returns {{names: string[], has(name): boolean, read(name): Buffer, text(name): string|null}}
 *   `read` throws if the part is missing; `text` returns null instead. Names use "/" and are matched exactly.
 */
export function openZip(buf, { maxEntries = 10_000, maxEntryBytes = 60 * MB, maxTotalBytes = 250 * MB } = {}) {
  let eocd = -1;
  for (let i = buf.length - 22, stop = Math.max(0, buf.length - 22 - 0xffff); i >= stop; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw bad("This is not a valid Office file (no zip directory found)");
  const count = buf.readUInt16LE(eocd + 10), dirOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || dirOffset === 0xffffffff) throw bad("Zip64 archives are not supported");
  if (count > maxEntries) throw bad("This file has too many parts to be a normal Office document");

  const entries = new Map();
  let p = dirOffset;
  for (let k = 0; k < count; k++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw bad("This Office file is damaged (bad zip directory)");
    const flags = buf.readUInt16LE(p + 8), method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28), elen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    if (p + 46 + nlen > buf.length) throw bad("This Office file is damaged (bad zip directory)");
    const name = buf.toString("utf8", p + 46, p + 46 + nlen).replace(/\\/g, "/");
    entries.set(name, { flags, method, csize, usize, local });
    p += 46 + nlen + elen + clen;
  }

  let total = 0;
  const read = (name) => {
    const e = entries.get(name);
    if (!e) throw bad(`This is not the expected kind of Office file (missing ${name})`);
    if (e.flags & 1) throw bad("This file is encrypted or password-protected; remove the password and upload it again");
    if (e.usize > maxEntryBytes) throw new HttpError(413, `${name} is too large once unpacked`);
    if (e.local + 30 > buf.length || buf.readUInt32LE(e.local) !== 0x04034b50) throw bad("This Office file is damaged (bad zip entry)");
    const start = e.local + 30 + buf.readUInt16LE(e.local + 26) + buf.readUInt16LE(e.local + 28);
    const raw = buf.subarray(start, start + e.csize);
    if (raw.length < e.csize) throw bad("This Office file is damaged (truncated)");
    let out;
    if (e.method === 0) out = raw;
    else if (e.method === 8) {
      try { out = inflateRawSync(raw, { maxOutputLength: maxEntryBytes }); }
      catch (err) {
        if (err.code === "ERR_BUFFER_TOO_LARGE") throw new HttpError(413, `${name} is too large once unpacked`);
        throw bad("This Office file is damaged (could not decompress a part)");
      }
    } else throw bad(`Unsupported compression in ${name}`);
    total += out.length;
    if (total > maxTotalBytes) throw new HttpError(413, "This file is too large once unpacked");
    return out;
  };
  return {
    names: [...entries.keys()],
    has: (name) => entries.has(name),
    read,
    text: (name) => (entries.has(name) ? read(name).toString("utf8").replace(/^﻿/, "") : null),
  };
}
