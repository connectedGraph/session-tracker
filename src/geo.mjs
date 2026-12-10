// ip2region v3 xdb 读取器（IPv4）。按公开的 xdb 结构独立实现，不依赖上游 JS 绑定。
// 数据文件格式：256 字节头部 + 256×256 项向量索引 + 14 字节段的索引区 + 数据区。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const BUNDLED_XDB = fileURLToPath(new URL('../data/ip2region_v4.xdb', import.meta.url));

const HEADER_LENGTH = 256;
const VECTOR_ROWS = 256;
const VECTOR_COLS = 256;
const VECTOR_SIZE = 8;
const SEGMENT_INDEX_SIZE = 14; // startIp(4) + endIp(4) + dataLen(2) + dataPtr(4)
const MAX_CACHE = 20_000;

const PRIVATE_PREFIXES = [
  [0, 0, 0, 0],
  [10],
  [127],
  [169, 254],
  [172, 16], [172, 17], [172, 18], [172, 19], [172, 20], [172, 21], [172, 22], [172, 23],
  [172, 24], [172, 25], [172, 26], [172, 27], [172, 28], [172, 29], [172, 30], [172, 31],
  [192, 168],
  [100, 64], [100, 65], [100, 66], [100, 67], [100, 68], [100, 69], [100, 70], [100, 71],
  [100, 72], [100, 73], [100, 74], [100, 75], [100, 76], [100, 77], [100, 78], [100, 79],
  [100, 80], [100, 81], [100, 82], [100, 83], [100, 84], [100, 85], [100, 86], [100, 87],
  [100, 88], [100, 89], [100, 90], [100, 91], [100, 92], [100, 93], [100, 94], [100, 95],
  [100, 96], [100, 97], [100, 98], [100, 99], [100, 100], [100, 101], [100, 102], [100, 103],
  [100, 104], [100, 105], [100, 106], [100, 107], [100, 108], [100, 109], [100, 110], [100, 111],
  [100, 112], [100, 113], [100, 114], [100, 115], [100, 116], [100, 117], [100, 118], [100, 119],
  [100, 120], [100, 121], [100, 122], [100, 123], [100, 124], [100, 125], [100, 126], [100, 127],
  [198, 18], [198, 19],
  [203, 0, 113],
];

/**
 * 打开 xdb 文件，返回查询器。省略路径时使用包内附带的数据文件。
 * @param {string} [xdbPath]
 * @returns {{ lookup(ip: string): object|null, meta: object, close(): void }}
 */
export function openIp2Region(xdbPath = BUNDLED_XDB) {
  const file = resolve(xdbPath);
  const buf = readFileSync(file);

  if (buf.length < HEADER_LENGTH + VECTOR_ROWS * VECTOR_COLS * VECTOR_SIZE) {
    throw new Error(`ip2region: 文件过小或结构不符: ${file}`);
  }

  const version = buf.readUInt16LE(0);
  const createdAt = new Date(buf.readUInt32LE(4) * 1000);
  const ipVersion = buf.readUInt16LE(16);

  if (version < 2) {
    throw new Error(`ip2region: 不支持的 xdb 版本 ${version}`);
  }
  if (ipVersion && ipVersion !== 4) {
    throw new Error(`ip2region: 仅支持 IPv4 数据文件，当前为 ${ipVersion}`);
  }

  const cache = new Map();

  function lookup(rawIp) {
    const ip = normalizeIp(rawIp);
    if (!ip) return null;

    const cached = cache.get(ip);
    if (cached !== undefined) return cached;

    const result = search(ip);
    if (cache.size >= MAX_CACHE) cache.clear();
    cache.set(ip, result);
    return result;
  }

  function search(ip) {
    const octets = ip.split('.').map(Number);
    const needle = Buffer.from(octets);

    const vectorIndex = HEADER_LENGTH + (octets[0] * VECTOR_COLS + octets[1]) * VECTOR_SIZE;
    const startPtr = buf.readUInt32LE(vectorIndex);
    const endPtr = buf.readUInt32LE(vectorIndex + 4);
    if (startPtr === 0 || endPtr === 0) return null;

    let low = 0;
    let high = Math.floor((endPtr - startPtr) / SEGMENT_INDEX_SIZE);
    while (low <= high) {
      const mid = (low + high) >> 1;
      const ptr = startPtr + mid * SEGMENT_INDEX_SIZE;

      const cmpStart = needle.compare(buf, ptr, ptr + 4);
      const cmpEnd = needle.compare(buf, ptr + 4, ptr + 8);

      if (cmpStart < 0) {
        high = mid - 1;
      } else if (cmpEnd > 0) {
        low = mid + 1;
      } else {
        const dataLen = buf.readUInt16LE(ptr + 8);
        if (dataLen === 0) return null;
        const dataPtr = buf.readUInt32LE(ptr + 10);
        return parseRegion(buf.toString('utf8', dataPtr, dataPtr + dataLen), ip);
      }
    }
    return null;
  }

  return {
    lookup,
    meta: { file, version, ipVersion: ipVersion || 4, createdAt },
    close() {
      cache.clear();
    },
  };
}

function parseRegion(region, ip) {
  if (!region || region.startsWith('Reserved')) return null;
  const parts = region.split('|');
  if (parts.length < 3) return null;

  const country = clean(parts[0]);
  const province = clean(parts[1]);
  const city = clean(parts[2]);
  const isp = clean(parts[3]);
  let countryCode = clean(parts[4]);

  if (!countryCode || !/^[A-Z]{2}$/.test(countryCode)) {
    countryCode = country === '中国' ? 'CN' : null;
  }

  return { ip, country, province, city, isp, countryCode, raw: region };
}

function clean(value) {
  if (!value || value === '0') return null;
  return value;
}

function normalizeIp(value) {
  if (typeof value !== 'string') return null;
  let ip = value.trim();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return null;

  const octets = ip.split('.').map(Number);
  if (octets.some((n) => n < 0 || n > 255)) return null;
  if (isPrivate(octets)) return null;
  return octets.join('.');
}

function isPrivate(octets) {
  if (octets[0] === 0 || octets[0] >= 224) return true;
  for (const prefix of PRIVATE_PREFIXES) {
    if (prefix.every((n, i) => octets[i] === n)) return true;
  }
  return false;
}
