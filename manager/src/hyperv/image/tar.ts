// 可复现的 tar（ustar 格式）：中转端包和进镜像的文件都用它打包，放进 provisioning seed。
//
// 同样的文件得到同样的字节：条目按路径排序，时间戳 0，属主 root(0):root(0)，用户名和组名为空。
// 只有普通文件（不写目录条目，GNU tar 解包时自动建目录）。路径用 `/` 分隔，不能是绝对路径、不能含 `..` 段，
// 长度不超过 ustar 的 255 字节（前缀 155 加名字 100）。

export interface TarEntry {
  /** 相对路径，`/` 分隔。 */
  path: string;
  data: Uint8Array;
  /** 权限位，默认 0o644。 */
  mode?: number;
}

const BLOCK = 512;

/** 把路径拆成 ustar 的 prefix 和 name；放不下时返回 undefined。 */
function splitPath(p: string): { prefix: string; name: string } | undefined {
  if (Buffer.byteLength(p) <= 100) return { prefix: '', name: p };
  // 从后往前找一个 `/`，使 prefix ≤ 155 字节、name ≤ 100 字节且非空。
  for (let i = p.length - 1; i > 0; i--) {
    if (p[i] !== '/') continue;
    const prefix = p.slice(0, i);
    const name = p.slice(i + 1);
    if (name === '' || Buffer.byteLength(name) > 100) return undefined;
    if (Buffer.byteLength(prefix) <= 155) return { prefix, name };
  }
  return undefined;
}

function writeString(buf: Buffer, offset: number, length: number, value: string): void {
  buf.write(value, offset, length, 'utf8');
}

/** 八进制数字，补前导零到 length-1 位，最后一字节为 NUL。 */
function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
  const s = value.toString(8);
  if (s.length > length - 1) throw new Error(`tar field overflow: ${value}`);
  buf.write(s.padStart(length - 1, '0'), offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function checkPath(p: string): void {
  if (p === '' || p.startsWith('/') || p.includes('\\') || p.includes('\0') || /^[A-Za-z]:/.test(p)) {
    throw new Error(`bad tar path: ${JSON.stringify(p)}`);
  }
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.' || seg === '..') throw new Error(`bad tar path: ${JSON.stringify(p)}`);
  }
}

export function buildTar(entries: readonly TarEntry[]): Buffer {
  const seen = new Set<string>();
  for (const e of entries) {
    checkPath(e.path);
    if (seen.has(e.path)) throw new Error(`duplicate tar path: ${e.path}`);
    seen.add(e.path);
  }
  const sorted = [...entries].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  const parts: Buffer[] = [];
  for (const e of sorted) {
    const split = splitPath(e.path);
    if (split === undefined) throw new Error(`tar path too long: ${e.path}`);
    const mode = e.mode ?? 0o644;
    if (!Number.isInteger(mode) || mode < 0 || mode > 0o7777) throw new Error(`bad tar mode for ${e.path}`);
    const header = Buffer.alloc(BLOCK);
    writeString(header, 0, 100, split.name);
    writeOctal(header, 100, 8, mode);
    writeOctal(header, 108, 8, 0); // uid
    writeOctal(header, 116, 8, 0); // gid
    writeOctal(header, 124, 12, e.data.length);
    writeOctal(header, 136, 12, 0); // mtime
    header.fill(0x20, 148, 156); // 算校验和时校验和字段按空格算
    header[156] = 0x30; // '0' 普通文件
    writeString(header, 257, 6, 'ustar');
    header[262] = 0;
    writeString(header, 263, 2, '00');
    writeString(header, 345, 155, split.prefix);
    let sum = 0;
    for (const b of header) sum += b;
    writeOctal(header, 148, 7, sum);
    header[155] = 0x20;
    parts.push(header, Buffer.from(e.data));
    const pad = (BLOCK - (e.data.length % BLOCK)) % BLOCK;
    if (pad > 0) parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(parts);
}
