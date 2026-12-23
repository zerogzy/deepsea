// 读 VHDX 文件的虚拟大小（建 VM 时校验"磁盘不小于黄金镜像的虚拟大小"，在调用任何 PowerShell 之前）。
//
// 按 MS-VHDX 规范只读需要的部分：
// - 偏移 0：文件标识 "vhdxfile"；
// - 偏移 192 KiB：区域表（签名 "regi"），找元数据区域（GUID 8B7CA206-4790-4B9A-B8FE-575F050F886E）；
// - 元数据区域开头是元数据表（签名 "metadata"），找 Virtual Disk Size 项（GUID 2FA54224-CD1B-4876-B211-5DBED83BF4B8），
//   它的值是 8 字节小端无符号整数。
// 偏移 256 KiB 处是区域表的备份，主表签名不对时用它。不校验 CRC：这里只读一个大小，读错了 Hyper-V 自己会报错。
import { closeSync, openSync, readSync } from 'node:fs';

const KiB = 1024;
const REGION_TABLE_OFFSETS = [192 * KiB, 256 * KiB];
const METADATA_REGION_GUID = '8B7CA206-4790-4B9A-B8FE-575F050F886E';
const VIRTUAL_DISK_SIZE_GUID = '2FA54224-CD1B-4876-B211-5DBED83BF4B8';
/** 区域表最多 2047 项，元数据表最多 2047 项。 */
const MAX_ENTRIES = 2047;

/** 按 MS-VHDX 的写法（前三段小端）把 16 字节转成 GUID 字符串，大写。 */
export function guidAt(buf: Buffer, off: number): string {
  const hex = (b: Buffer): string => b.toString('hex').toUpperCase();
  const d1 = hex(Buffer.from(buf.subarray(off, off + 4)).reverse());
  const d2 = hex(Buffer.from(buf.subarray(off + 4, off + 6)).reverse());
  const d3 = hex(Buffer.from(buf.subarray(off + 6, off + 8)).reverse());
  const d4 = hex(buf.subarray(off + 8, off + 10));
  const d5 = hex(buf.subarray(off + 10, off + 16));
  return `${d1}-${d2}-${d3}-${d4}-${d5}`;
}

function readAt(fd: number, position: number, length: number): Buffer {
  const buf = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const n = readSync(fd, buf, done, length - done, position + done);
    if (n === 0) break;
    done += n;
  }
  if (done < length) throw new Error('vhdx file is truncated');
  return buf;
}

/** 在区域表里找元数据区域，返回它的文件偏移。 */
function metadataRegionOffset(fd: number): number {
  for (const off of REGION_TABLE_OFFSETS) {
    const head = readAt(fd, off, 16);
    if (head.toString('latin1', 0, 4) !== 'regi') continue;
    const count = head.readUInt32LE(8);
    if (count > MAX_ENTRIES) throw new Error('vhdx region table has too many entries');
    const entries = readAt(fd, off + 16, count * 32);
    for (let i = 0; i < count; i++) {
      if (guidAt(entries, i * 32) === METADATA_REGION_GUID) {
        return Number(entries.readBigUInt64LE(i * 32 + 16));
      }
    }
    throw new Error('vhdx has no metadata region');
  }
  throw new Error('vhdx region table not found');
}

/** 读 VHDX 的虚拟大小，字节。不是 VHDX 或格式不对时抛 Error。 */
export function readVhdxVirtualSize(file: string): number {
  const fd = openSync(file, 'r');
  try {
    if (readAt(fd, 0, 8).toString('latin1') !== 'vhdxfile') throw new Error('not a vhdx file');
    const meta = metadataRegionOffset(fd);
    const head = readAt(fd, meta, 32);
    if (head.toString('latin1', 0, 8) !== 'metadata') throw new Error('vhdx metadata table not found');
    const count = head.readUInt16LE(10);
    if (count > MAX_ENTRIES) throw new Error('vhdx metadata table has too many entries');
    const entries = readAt(fd, meta + 32, count * 32);
    for (let i = 0; i < count; i++) {
      if (guidAt(entries, i * 32) === VIRTUAL_DISK_SIZE_GUID) {
        const itemOffset = entries.readUInt32LE(i * 32 + 16);
        const size = readAt(fd, meta + itemOffset, 8).readBigUInt64LE(0);
        if (size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('vhdx virtual size is out of range');
        return Number(size);
      }
    }
    throw new Error('vhdx has no virtual disk size');
  } finally {
    closeSync(fd);
  }
}
