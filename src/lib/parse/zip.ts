// 最小 ZIP 读取器：只依赖 node:zlib，用于解包 MinerU 返回的结果压缩包（full.md + images/）。
// 以中央目录为准读取条目（避免依赖数据描述符），支持 Stored(0) 与 Deflate(8) 两种压缩方式；
// 不支持 ZIP64 与加密条目——MinerU 单文档结果远小于 4GB，遇到时直接报错而非静默出错。

import { inflateRawSync } from "node:zlib";

export interface ZipEntry {
  name: string;
  data: Uint8Array;
}

const SIG_EOCD = 0x06054b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;
const EOCD_MIN_LEN = 22;
const MAX_COMMENT_LEN = 0xffff;

export function readZip(bytes: Uint8Array): ZipEntry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = findEocd(view);
  const totalEntries = view.getUint16(eocd + 10, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (cdOffset === 0xffffffff || totalEntries === 0xffff) throw new Error("ZIP64 归档不受支持");

  const entries: ZipEntry[] = [];
  let p = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (view.getUint32(p, true) !== SIG_CENTRAL) throw new Error("ZIP 中央目录损坏");
    const flags = view.getUint16(p + 8, true);
    const method = view.getUint16(p + 10, true);
    const compSize = view.getUint32(p + 20, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const localOffset = view.getUint32(p + 42, true);
    const name = new TextDecoder("utf-8").decode(bytes.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/")) continue;
    if (flags & 0x1) throw new Error(`ZIP 条目已加密，无法读取：${name}`);

    if (view.getUint32(localOffset, true) !== SIG_LOCAL) throw new Error(`ZIP 本地文件头损坏：${name}`);
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compressed = bytes.subarray(dataStart, dataStart + compSize);

    let data: Uint8Array;
    if (method === 0) data = compressed;
    else if (method === 8) data = new Uint8Array(inflateRawSync(compressed));
    else throw new Error(`ZIP 压缩方式不受支持（method=${method}）：${name}`);
    entries.push({ name, data });
  }
  return entries;
}

/** 从尾部向前扫描 End Of Central Directory 记录（末尾可能带注释）。 */
function findEocd(view: DataView): number {
  const minStart = Math.max(0, view.byteLength - EOCD_MIN_LEN - MAX_COMMENT_LEN);
  for (let i = view.byteLength - EOCD_MIN_LEN; i >= minStart; i--) {
    if (view.getUint32(i, true) === SIG_EOCD) return i;
  }
  throw new Error("不是有效的 ZIP 文件（未找到中央目录结束记录）");
}
