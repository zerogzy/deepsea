// 测试用的最小 ISO9660 + Joliet 读取器。
// 依据：ECMA-119（ISO9660）第 2 版的卷描述符和目录记录格式；Joliet 规范（补充卷描述符的转义序列、UCS-2 大端名字）。
// 这是对规范的独立解读，不参考 manager/src/hyperv/iso9660.ts 的实现，用来检查写入器的产物。
//
// 只支持本项目要的范围：根目录一层、普通文件、单区段。遇到子目录、多区段文件、不合规的字段一律抛错，不宽松容忍。

/** 卷描述符固定从第 16 个 2048 字节扇区开始（ECMA-119 6.2.1、8.1）。 */
const VD_SECTOR_SIZE = 2048;
const VD_START_SECTOR = 16;

const VD_TYPE_PRIMARY = 1;
const VD_TYPE_SUPPLEMENTARY = 2;
const VD_TYPE_TERMINATOR = 255;

/** Joliet 的三种转义序列：%/@（UCS-2 第 1 级）、%/C（第 2 级）、%/E（第 3 级）。 */
const JOLIET_ESCAPES = ['%/@', '%/C', '%/E'];

/** 目录记录的文件标志位（ECMA-119 9.1.6）。 */
const FLAG_DIRECTORY = 0x02;
const FLAG_MULTI_EXTENT = 0x80;

export interface IsoEntry {
  /** 名字：Joliet 树里是 UCS-2 解码后的原名，主树里是 d-字符名字；都去掉了 `;版本号` 后缀。 */
  name: string;
  /** 区段的起始逻辑块号。 */
  lba: number;
  /** 数据长度（字节）。 */
  size: number;
}

export interface IsoFileEntry extends IsoEntry {
  data: Buffer;
}

export interface IsoImage {
  /** 主卷描述符的卷标，去掉尾部空格。 */
  volumeId: string;
  /** 主卷描述符里的逻辑块大小。 */
  blockSize: number;
  /** 主卷描述符里的卷空间大小（逻辑块数）。 */
  volumeSpaceSize: number;
  /** 找到的 Joliet 转义序列，例如 `%/E`。 */
  jolietEscape: string;
  /** Joliet 树根目录里的文件，按目录记录的顺序，带内容。 */
  files: IsoFileEntry[];
  /** 主卷描述符那棵树根目录里的文件（不带内容）。 */
  primary: IsoEntry[];
  /** primary 的名字，方便断言。 */
  primaryNames: string[];
}

function fail(msg: string): never {
  throw new Error(`ISO 解析失败：${msg}`);
}

/** 读双字节序 32 位字段（ECMA-119 7.3.3）：小端在前、大端在后，两半必须一致。 */
function readBoth32(buf: Buffer, off: number, what: string): number {
  if (off + 8 > buf.length) fail(`${what} 越界`);
  const le = buf.readUInt32LE(off);
  const be = buf.readUInt32BE(off + 4);
  if (le !== be) fail(`${what} 的小端 ${le} 和大端 ${be} 不一致`);
  return le;
}

/** 读双字节序 16 位字段（ECMA-119 7.2.3）。 */
function readBoth16(buf: Buffer, off: number, what: string): number {
  if (off + 4 > buf.length) fail(`${what} 越界`);
  const le = buf.readUInt16LE(off);
  const be = buf.readUInt16BE(off + 2);
  if (le !== be) fail(`${what} 的小端 ${le} 和大端 ${be} 不一致`);
  return le;
}

/** UCS-2 大端解码。 */
function decodeUcs2be(bytes: Buffer, what: string): string {
  if (bytes.length % 2 !== 0) fail(`${what} 的 UCS-2 长度 ${bytes.length} 不是偶数`);
  const swapped = Buffer.from(bytes);
  swapped.swap16();
  return swapped.toString('utf16le');
}

/** 去掉 `;版本号` 后缀（ECMA-119 7.5.1：文件标识符末尾是 SEPARATOR 2 加版本号）。 */
function stripVersion(name: string): string {
  const m = /^(.*);(\d+)$/.exec(name);
  return m ? m[1]! : name;
}

interface DirRecord {
  lba: number;
  size: number;
  flags: number;
  ident: Buffer;
}

/** 解析一条目录记录（ECMA-119 9.1），off 处的长度字节已知不为 0。 */
function parseDirRecord(buf: Buffer, off: number, limit: number, what: string): DirRecord {
  const len = buf[off]!;
  if (len < 34) fail(`${what}：目录记录长度 ${len} 小于 34`);
  if (off + len > limit) fail(`${what}：目录记录越过了扇区或目录末尾`);
  const extAttrLen = buf[off + 1]!;
  if (extAttrLen !== 0) fail(`${what}：不支持扩展属性记录（长度 ${extAttrLen}）`);
  const lba = readBoth32(buf, off + 2, `${what} 的区段位置`);
  const size = readBoth32(buf, off + 10, `${what} 的数据长度`);
  const flags = buf[off + 25]!;
  const unitSize = buf[off + 26]!;
  const gap = buf[off + 27]!;
  if (unitSize !== 0 || gap !== 0) fail(`${what}：不支持交错存放`);
  readBoth16(buf, off + 28, `${what} 的卷序号`);
  const identLen = buf[off + 32]!;
  if (identLen === 0) fail(`${what}：标识符长度为 0`);
  if (33 + identLen > len) fail(`${what}：标识符长度 ${identLen} 超出记录长度 ${len}`);
  return { lba, size, flags, ident: buf.subarray(off + 33, off + 33 + identLen) };
}

/**
 * 读一个目录的全部记录（跳过 `.` 和 `..`）。
 * 目录记录不跨逻辑扇区：遇到长度字节为 0 就跳到下一个扇区开头。
 */
function readDirectory(buf: Buffer, blockSize: number, dir: { lba: number; size: number }, what: string): DirRecord[] {
  const start = dir.lba * blockSize;
  const end = start + dir.size;
  if (dir.size === 0) fail(`${what}：目录长度为 0`);
  if (dir.size % blockSize !== 0) fail(`${what}：目录长度 ${dir.size} 不是逻辑块大小的整数倍`);
  if (end > buf.length) fail(`${what}：目录区段越过镜像末尾`);
  const out: DirRecord[] = [];
  let index = 0;
  let off = start;
  while (off < end) {
    const sectorEnd = start + (Math.floor((off - start) / blockSize) + 1) * blockSize;
    if (buf[off] === 0) {
      off = sectorEnd;
      continue;
    }
    const rec = parseDirRecord(buf, off, sectorEnd, `${what} 第 ${index} 条`);
    off += buf[off]!;
    const isSelf = rec.ident.length === 1 && rec.ident[0] === 0x00;
    const isParent = rec.ident.length === 1 && rec.ident[0] === 0x01;
    if (index === 0 && !isSelf) fail(`${what}：第一条记录不是 "."`);
    if (index === 1 && !isParent) fail(`${what}：第二条记录不是 ".."`);
    if (index >= 2) {
      if (isSelf || isParent) fail(`${what}：第 ${index} 条又出现了 "." 或 ".."`);
      out.push(rec);
    }
    index++;
  }
  if (index < 2) fail(`${what}：缺少 "." 或 ".."`);
  return out;
}

function checkFileRecord(rec: DirRecord, name: string, buf: Buffer, blockSize: number, what: string): void {
  if (rec.flags & FLAG_DIRECTORY) fail(`${what}：${name} 是子目录，读取器只支持一层`);
  if (rec.flags & FLAG_MULTI_EXTENT) fail(`${what}：${name} 是多区段文件，不支持`);
  if (rec.lba * blockSize + rec.size > buf.length) fail(`${what}：${name} 的数据越过镜像末尾`);
}

/** 解析整个 ISO 镜像。不合规的输入抛 Error。 */
export function readIso(buf: Buffer): IsoImage {
  let pvd: Buffer | undefined;
  let svd: Buffer | undefined;
  let jolietEscape: string | undefined;
  let terminated = false;

  for (let sector = VD_START_SECTOR; !terminated; sector++) {
    const off = sector * VD_SECTOR_SIZE;
    if (off + VD_SECTOR_SIZE > buf.length) fail(`第 ${sector} 扇区越过镜像末尾，没有遇到卷描述符结束符`);
    const vd = buf.subarray(off, off + VD_SECTOR_SIZE);
    const id = vd.toString('latin1', 1, 6);
    if (id !== 'CD001') fail(`第 ${sector} 扇区的标准标识符是 ${JSON.stringify(id)}，不是 "CD001"`);
    if (vd[6] !== 1) fail(`第 ${sector} 扇区的卷描述符版本是 ${vd[6]}，不是 1`);
    const type = vd[0]!;
    if (type === VD_TYPE_PRIMARY) {
      if (pvd) fail('有多个主卷描述符');
      pvd = vd;
    } else if (type === VD_TYPE_SUPPLEMENTARY) {
      const esc = vd.toString('latin1', 88, 91);
      if (JOLIET_ESCAPES.includes(esc)) {
        if (svd) fail('有多个 Joliet 补充卷描述符');
        svd = vd;
        jolietEscape = esc;
      }
    } else if (type === VD_TYPE_TERMINATOR) {
      terminated = true;
    }
  }

  if (!pvd) fail('找不到主卷描述符');
  if (!svd || !jolietEscape) fail('找不到 Joliet 补充卷描述符');

  // 主卷描述符（ECMA-119 8.4）：卷标 40–71，卷空间大小 80，逻辑块大小 128，根目录记录 156。
  const volumeId = pvd.toString('latin1', 40, 72).replace(/ +$/, '');
  const volumeSpaceSize = readBoth32(pvd, 80, '主卷描述符的卷空间大小');
  const blockSize = readBoth16(pvd, 128, '主卷描述符的逻辑块大小');
  if (blockSize < 512 || (blockSize & (blockSize - 1)) !== 0) fail(`逻辑块大小 ${blockSize} 不是不小于 512 的 2 的幂`);
  if (volumeSpaceSize * blockSize > buf.length) fail(`卷空间大小 ${volumeSpaceSize} 块超出镜像长度 ${buf.length}`);
  const svdBlockSize = readBoth16(svd, 128, 'Joliet 描述符的逻辑块大小');
  if (svdBlockSize !== blockSize) fail(`Joliet 描述符的逻辑块大小 ${svdBlockSize} 和主卷描述符的 ${blockSize} 不同`);

  const pRoot = parseDirRecord(pvd, 156, 156 + 34, '主卷描述符的根目录记录');
  const jRoot = parseDirRecord(svd, 156, 156 + 34, 'Joliet 描述符的根目录记录');
  if (!(pRoot.flags & FLAG_DIRECTORY)) fail('主卷描述符的根目录记录没有目录标志');
  if (!(jRoot.flags & FLAG_DIRECTORY)) fail('Joliet 描述符的根目录记录没有目录标志');

  const primary: IsoEntry[] = readDirectory(buf, blockSize, pRoot, '主树根目录').map((rec) => {
    const name = stripVersion(rec.ident.toString('latin1'));
    checkFileRecord(rec, name, buf, blockSize, '主树根目录');
    return { name, lba: rec.lba, size: rec.size };
  });

  const files: IsoFileEntry[] = readDirectory(buf, blockSize, jRoot, 'Joliet 根目录').map((rec) => {
    const name = stripVersion(decodeUcs2be(rec.ident, 'Joliet 文件名'));
    checkFileRecord(rec, name, buf, blockSize, 'Joliet 根目录');
    const start = rec.lba * blockSize;
    return { name, lba: rec.lba, size: rec.size, data: buf.subarray(start, start + rec.size) };
  });

  return {
    volumeId,
    blockSize,
    volumeSpaceSize,
    jolietEscape,
    files,
    primary,
    primaryNames: primary.map((e) => e.name),
  };
}
