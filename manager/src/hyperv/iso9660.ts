// ISO9660 加 Joliet 写入器（p3a-vm-infra design.md 决策 4；vm-provisioning「seed 的格式」）。
//
// 只支持本项目要的：一层目录（全部文件在根目录）、普通文件、2048 字节扇区。
// 写出主卷描述符（ISO9660 第 1 级的 8.3 大写名字）、Joliet 补充卷描述符（UCS-2 大端，原名）、卷描述符结束符、
// 两套路径表（L 型和 M 型）和根目录，然后是文件数据，每个文件连续存放。不写 El Torito、子目录、Rock Ridge。
//
// 布局（扇区号）：
//   0–15   系统区，全 0
//   16     主卷描述符
//   17     Joliet 补充卷描述符（转义序列 %/E，Joliet 第 3 级）
//   18     卷描述符结束符
//   19–22  主树的 L、M 路径表，Joliet 树的 L、M 路径表（各一个扇区，只有根目录一项）
//   23…    主树的根目录，Joliet 树的根目录（各占若干扇区）
//   之后   文件数据，按给出的顺序，每个从新扇区开始，最后一个补满整个扇区
// 依据 ECMA-119（第 4 版）第 8、9 节，Joliet 规范（1995）。

export interface IsoFile {
  /**
   * 原文件名，例如 "user-data"。1–64 个字符，不含 `/`、`\`、`:`、`*`、`?`、`"`、`<`、`>`、`|`、`;` 和控制字符。
   * 名字在 Joliet 树里原样保存；主卷描述符的树里换成 8.3 大写名字（只给不认 Joliet 的读取器看）。
   */
  name: string;
  data: Uint8Array;
}

export interface BuildIsoOptions {
  /** 卷标，1–32 个字符，只含大写字母、数字和 `_`，例如 "CIDATA"。 */
  volumeId: string;
  /** 文件按给出的顺序存放。名字不能重复（不分大小写）。 */
  files: IsoFile[];
  /** 卷的创建时间，默认当前时间。 */
  date?: Date;
}

/** 单个文件的大小上限：ISO9660 单区段的上限是 2^32−1 字节，本写入器限到 4 GiB 以下。 */
export const MAX_ISO_FILE_BYTES = 0xffff_ffff;

const SECTOR = 2048;
const PVD_LBA = 16;
const PATH_TABLE_LBA = 19; // 19 主 L，20 主 M，21 Joliet L，22 Joliet M
const ROOT_LBA = 23;
const MAX_NAME_CHARS = 64;
const FORBIDDEN_NAME = /[/\\:*?"<>|;\x00-\x1f\x7f]/;

/** 一条要写进根目录的记录：标识符的字节、区段位置和长度。 */
interface DirEntry {
  id: Buffer;
  lba: number;
  size: number;
  isDir: boolean;
}

function both16(buf: Buffer, off: number, v: number): void {
  buf.writeUInt16LE(v, off);
  buf.writeUInt16BE(v, off + 2);
}

function both32(buf: Buffer, off: number, v: number): void {
  buf.writeUInt32LE(v, off);
  buf.writeUInt32BE(v, off + 4);
}

/** 目录记录里的 7 字节时间（ECMA-119 9.1.5），按 UTC 写，时区偏移 0。 */
function recordDate(d: Date): Buffer {
  return Buffer.from([d.getUTCFullYear() - 1900, d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), 0]);
}

/** 卷描述符里的 17 字节时间（ECMA-119 8.4.26.1）。date 为 null 时写"未指定"。 */
function volumeDate(d: Date | null): Buffer {
  const out = Buffer.alloc(17, 0x30);
  out[16] = 0;
  if (d === null) return out;
  const p = (n: number, w: number): string => String(n).padStart(w, '0');
  out.write(
    `${p(d.getUTCFullYear(), 4)}${p(d.getUTCMonth() + 1, 2)}${p(d.getUTCDate(), 2)}${p(d.getUTCHours(), 2)}${p(d.getUTCMinutes(), 2)}${p(d.getUTCSeconds(), 2)}${p(Math.floor(d.getUTCMilliseconds() / 10), 2)}`,
    0,
    'latin1',
  );
  return out;
}

function utf16be(s: string): Buffer {
  const le = Buffer.from(s, 'utf16le');
  for (let i = 0; i < le.length; i += 2) {
    const t = le[i]!;
    le[i] = le[i + 1]!;
    le[i + 1] = t;
  }
  return le;
}

/** 一条目录记录（ECMA-119 9.1）。长度是偶数：标识符长度为偶数时补一个 0 字节。 */
function dirRecord(e: DirEntry, date: Buffer): Buffer {
  const pad = e.id.length % 2 === 0 ? 1 : 0;
  const len = 33 + e.id.length + pad;
  const r = Buffer.alloc(len);
  r[0] = len;
  r[1] = 0;
  both32(r, 2, e.lba);
  both32(r, 10, e.size);
  date.copy(r, 18);
  r[25] = e.isDir ? 0x02 : 0x00;
  r[26] = 0;
  r[27] = 0;
  both16(r, 28, 1);
  r[32] = e.id.length;
  e.id.copy(r, 33);
  return r;
}

/** 把记录排进扇区：一条记录不跨扇区，放不下就从下一个扇区开始（ECMA-119 6.8.1.1）。 */
function layoutDirectory(records: Buffer[]): Buffer {
  const sectors: Buffer[] = [];
  let cur = Buffer.alloc(SECTOR);
  let used = 0;
  for (const r of records) {
    if (used + r.length > SECTOR) {
      sectors.push(cur);
      cur = Buffer.alloc(SECTOR);
      used = 0;
    }
    r.copy(cur, used);
    used += r.length;
  }
  sectors.push(cur);
  return Buffer.concat(sectors);
}

/** 先算出目录占几个扇区（区段位置不影响记录长度）。 */
function directorySectors(ids: Buffer[]): number {
  const fake = ids.map((id) => dirRecord({ id, lba: 0, size: 0, isDir: false }, Buffer.alloc(7)));
  return layoutDirectory(fake).length / SECTOR;
}

/** 路径表（ECMA-119 9.4），只有根目录一项。 */
function pathTable(rootLba: number, bigEndian: boolean): Buffer {
  const t = Buffer.alloc(10);
  t[0] = 1; // 标识符长度
  t[1] = 0;
  if (bigEndian) {
    t.writeUInt32BE(rootLba, 2);
    t.writeUInt16BE(1, 6);
  } else {
    t.writeUInt32LE(rootLba, 2);
    t.writeUInt16LE(1, 6);
  }
  t[8] = 0; // 根目录的标识符是一个 0 字节
  return t;
}

/** 主卷描述符（type 1）或 Joliet 补充卷描述符（type 2）。 */
function volumeDescriptor(opts: {
  joliet: boolean;
  volumeId: string;
  totalSectors: number;
  pathTableLLba: number;
  pathTableMLba: number;
  root: DirEntry;
  date: Date;
}): Buffer {
  const d = Buffer.alloc(SECTOR);
  d[0] = opts.joliet ? 2 : 1;
  d.write('CD001', 1, 'latin1');
  d[6] = 1;
  const text = (off: number, len: number, s: string): void => {
    if (opts.joliet) {
      // Joliet 的标识符字段用 UCS-2 大端，空格（0x0020）填满；奇数长度的字段最后一个字节也填 0x20 不成对，按惯例补 0x00
      const chars = Math.floor(len / 2);
      const enc = utf16be(s.padEnd(chars, ' ').slice(0, chars));
      enc.copy(d, off);
      if (len % 2 === 1) d[off + len - 1] = 0;
    } else {
      d.write(s.padEnd(len, ' ').slice(0, len), off, 'latin1');
    }
  };
  text(8, 32, ''); // 系统标识
  text(40, 32, opts.volumeId);
  both32(d, 80, opts.totalSectors);
  if (opts.joliet) d.write('%/E', 88, 'latin1');
  both16(d, 120, 1); // 卷集大小
  both16(d, 124, 1); // 卷序号
  both16(d, 128, SECTOR);
  both32(d, 132, 10); // 路径表大小
  d.writeUInt32LE(opts.pathTableLLba, 140);
  d.writeUInt32BE(opts.pathTableMLba, 148);
  dirRecord(opts.root, recordDate(opts.date)).copy(d, 156);
  text(190, 128, ''); // 卷集标识
  text(318, 128, ''); // 出版者
  text(446, 128, ''); // 数据准备者
  text(574, 128, 'DEEPSEA'); // 应用
  text(702, 37, ''); // 版权文件
  text(739, 37, ''); // 摘要文件
  text(776, 37, ''); // 书目文件
  volumeDate(opts.date).copy(d, 813);
  volumeDate(opts.date).copy(d, 830);
  volumeDate(null).copy(d, 847);
  volumeDate(null).copy(d, 864);
  d[881] = 1;
  return d;
}

function terminator(): Buffer {
  const d = Buffer.alloc(SECTOR);
  d[0] = 255;
  d.write('CD001', 1, 'latin1');
  d[6] = 1;
  return d;
}

/** ISO9660 第 1 级的名字：大写，d 字符以外换成 `_`，基名最多 8 个、扩展名最多 3 个字符，重名时把基名末尾换成 `~N`。 */
function primaryNames(names: string[]): string[] {
  const used = new Set<string>();
  return names.map((name) => {
    const clean = (s: string): string => s.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
    const dot = name.lastIndexOf('.');
    const base0 = clean(dot > 0 ? name.slice(0, dot) : name).slice(0, 8) || '_';
    const ext = clean(dot > 0 ? name.slice(dot + 1) : '').slice(0, 3);
    let base = base0;
    for (let n = 1; used.has(`${base}.${ext}`); n++) {
      const suffix = `~${n}`;
      base = `${base0.slice(0, 8 - suffix.length)}${suffix}`;
    }
    used.add(`${base}.${ext}`);
    return `${base}.${ext};1`;
  });
}

function checkOptions(options: BuildIsoOptions): void {
  if (!/^[A-Z0-9_]{1,32}$/.test(options.volumeId)) throw new Error('iso volumeId must be 1-32 characters of A-Z, 0-9, _');
  const seen = new Set<string>();
  options.files.forEach((f, i) => {
    const where = `iso file #${i}`;
    if (typeof f.name !== 'string' || f.name.length === 0) throw new Error(`${where}: name must not be empty`);
    if (f.name.length > MAX_NAME_CHARS) throw new Error(`${where}: name is longer than ${MAX_NAME_CHARS} characters`);
    if (FORBIDDEN_NAME.test(f.name)) throw new Error(`${where}: name contains a character that is not allowed`);
    if ([...f.name].some((c) => c.codePointAt(0)! > 0xffff)) throw new Error(`${where}: name must be in the Basic Multilingual Plane`);
    if (f.name === '.' || f.name === '..') throw new Error(`${where}: name must not be . or ..`);
    const key = f.name.toLowerCase();
    if (seen.has(key)) throw new Error(`${where}: duplicate name`);
    seen.add(key);
    if (f.data.length > MAX_ISO_FILE_BYTES) throw new Error(`${where}: file is too large`);
  });
}

/** 生成整个 ISO 镜像。参数不合格（卷标、文件名、重名、文件过大）抛 Error，信息里写明是哪一项。 */
export function buildIso(options: BuildIsoOptions): Buffer {
  checkOptions(options);
  const date = options.date ?? new Date();
  const files = options.files;

  const pNames = primaryNames(files.map((f) => f.name)).map((n) => Buffer.from(n, 'latin1'));
  const jNames = files.map((f) => utf16be(f.name));
  const dotIds = [Buffer.from([0]), Buffer.from([1])];

  const pRootSectors = directorySectors([...dotIds, ...pNames]);
  const jRootSectors = directorySectors([...dotIds, ...jNames]);
  const pRootLba = ROOT_LBA;
  const jRootLba = pRootLba + pRootSectors;
  let next = jRootLba + jRootSectors;
  const fileLbas = files.map((f) => {
    if (f.data.length === 0) return 0;
    const lba = next;
    next += Math.ceil(f.data.length / SECTOR);
    return lba;
  });
  const totalSectors = next;

  const recDate = recordDate(date);
  const directory = (rootLba: number, sectors: number, ids: Buffer[]): Buffer => {
    const self: DirEntry = { id: dotIds[0]!, lba: rootLba, size: sectors * SECTOR, isDir: true };
    const parent: DirEntry = { ...self, id: dotIds[1]! };
    // 目录里的文件按标识符排序（ECMA-119 9.3）；Joliet 的标识符按 UCS-2 字节比较
    const entries = files
      .map((f, i): DirEntry => ({ id: ids[i]!, lba: fileLbas[i]!, size: f.data.length, isDir: false }))
      .sort((a, b) => Buffer.compare(a.id, b.id));
    const out = layoutDirectory([self, parent, ...entries].map((e) => dirRecord(e, recDate)));
    if (out.length !== sectors * SECTOR) throw new Error('iso directory size mismatch');
    return out;
  };

  const image = Buffer.alloc(totalSectors * SECTOR);
  const pRoot: DirEntry = { id: dotIds[0]!, lba: pRootLba, size: pRootSectors * SECTOR, isDir: true };
  const jRoot: DirEntry = { id: dotIds[0]!, lba: jRootLba, size: jRootSectors * SECTOR, isDir: true };
  const common = { volumeId: options.volumeId, totalSectors, date };
  volumeDescriptor({ ...common, joliet: false, pathTableLLba: PATH_TABLE_LBA, pathTableMLba: PATH_TABLE_LBA + 1, root: pRoot }).copy(
    image,
    PVD_LBA * SECTOR,
  );
  volumeDescriptor({ ...common, joliet: true, pathTableLLba: PATH_TABLE_LBA + 2, pathTableMLba: PATH_TABLE_LBA + 3, root: jRoot }).copy(
    image,
    (PVD_LBA + 1) * SECTOR,
  );
  terminator().copy(image, (PVD_LBA + 2) * SECTOR);
  pathTable(pRootLba, false).copy(image, PATH_TABLE_LBA * SECTOR);
  pathTable(pRootLba, true).copy(image, (PATH_TABLE_LBA + 1) * SECTOR);
  pathTable(jRootLba, false).copy(image, (PATH_TABLE_LBA + 2) * SECTOR);
  pathTable(jRootLba, true).copy(image, (PATH_TABLE_LBA + 3) * SECTOR);
  directory(pRootLba, pRootSectors, pNames).copy(image, pRootLba * SECTOR);
  directory(jRootLba, jRootSectors, jNames).copy(image, jRootLba * SECTOR);
  files.forEach((f, i) => {
    if (f.data.length > 0) image.set(f.data, fileLbas[i]! * SECTOR);
  });
  return image;
}
