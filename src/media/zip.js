// src/media/zip.js —— 最小零依赖 zip 读取器（store=0 / deflate=8）

import { inflateRawSync } from 'node:zlib';

/**
 * 读取 zip 里的全部条目，返回 Map<name, Buffer>。
 * 只支持 store(0) 与 deflate(8) 两种压缩方式；不支持加密与 zip64。
 */
export function readZipEntries(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const eocd = findEndOfCentralDirectory(buf);
  if (eocd < 0) throw new Error('Not a valid zip archive: end of central directory record not found.');

  const entryCount = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (entryCount === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    throw new Error('Zip64 archives are not supported by the minimal zip reader.');
  }

  const entries = new Map();
  let p = cdOffset;
  for (let i = 0; i < entryCount; i += 1) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) {
      throw new Error('Corrupt zip archive: bad central directory entry.');
    }
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen).replaceAll('\\', '/');
    p += 46 + nameLen + extraLen + commentLen;

    if (flags & 0x0001) continue; // 加密条目，跳过
    if (name.endsWith('/')) continue; // 目录条目
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Corrupt zip archive: bad local header for "${name}".`);
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const raw = buf.subarray(dataStart, Math.min(buf.length, dataStart + compSize));
    let data;
    if (method === 0) {
      data = Buffer.from(raw);
    } else if (method === 8) {
      try {
        data = inflateRawSync(raw);
      } catch (err) {
        throw new Error(`Failed to inflate zip entry "${name}": ${err?.message || err}`);
      }
    } else {
      throw new Error(`Unsupported zip compression method ${method} for entry "${name}".`);
    }
    entries.set(name, data);
  }
  return entries;
}

/** 从尾部往前找 EOCD 签名（注释最长 65535 字节）。 */
function findEndOfCentralDirectory(buf) {
  const minPos = Math.max(0, buf.length - 0xffff - 22);
  for (let i = buf.length - 22; i >= minPos; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i;
  }
  return -1;
}

/**
 * 规范化查找 zip 条目：精确路径优先，其次去前导斜杠 / 大小写不敏感匹配。
 */
export function getZipEntry(entries, targetPath) {
  const norm = String(targetPath ?? '').replaceAll('\\', '/').replace(/^\/+/, '');
  if (entries.has(norm)) return entries.get(norm);
  const lower = norm.toLowerCase();
  for (const [key, value] of entries) {
    if (key.replace(/^\/+/, '').toLowerCase() === lower) return value;
  }
  return null;
}

export default { readZipEntries, getZipEntry };
