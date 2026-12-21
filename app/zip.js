'use strict';
// 最小的 ZIP 读取器，只支持本项目部署包用到的 store / deflate。
const zlib = require('zlib');

const MAX_FILE = 300 * 1024 * 1024;

function readZip(buf) {
  let end = buf.length - 22;
  while (end >= 0 && buf.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error('更新包不是有效的 zip 文件');
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  const files = new Map();
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(at) !== 0x02014b50) throw new Error('更新包目录已损坏');
    const method = buf.readUInt16LE(at + 10);
    const packed = buf.readUInt32LE(at + 20);
    const size = buf.readUInt32LE(at + 24);
    const nameLen = buf.readUInt16LE(at + 28);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString('utf8', at + 46, at + 46 + nameLen);
    at += 46 + nameLen + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
    if (name.endsWith('/')) continue;
    if (/^\/|\\|:|(^|\/)\.\.?(\/|$)/.test(name)) throw new Error(`更新包内的路径不安全：${name}`);
    if (size > MAX_FILE) throw new Error(`更新包内的文件过大：${name}`);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + packed);
    let data;
    if (method === 0) data = raw;
    else if (method === 8) data = zlib.inflateRawSync(raw, { maxOutputLength: Math.max(size, 1) });
    else throw new Error(`更新包使用了不支持的压缩方式：${name}`);
    if (data.length !== size) throw new Error(`更新包内的文件不完整：${name}`);
    files.set(name, data);
  }
  return files;
}

module.exports = { readZip };
