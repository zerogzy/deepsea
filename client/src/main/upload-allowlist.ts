// 上传白名单（p1c design.md 决策 12；规格「只上传用户选中的文件」）。
// 主进程只上传本次运行中经这三条路得到的本地路径：
//   1. files:pick 等主进程自己的选择框返回的路径；
//   2. preload 的 pathForFile：webUtils.getPathForFile 拿到的真实拖放、粘贴文件的路径；
//   3. 主进程 saveTemp 为粘贴内容建的临时文件。
// 渲染进程请求上传别的路径时拒绝，并且不 stat、不读这个路径。
//
// 判定：
// - 对 path.resolve 后的路径比较：等于某个登记的路径，或者在某个登记的文件夹之下（按路径段比较，只是前缀相同不算）；
// - 在登记的文件夹之下时，从那个文件夹往下逐段 lstat，有一段是符号链接（Windows 的目录联接也算）就拒绝：
//   链接可能指到选中范围之外；
// - Windows 上路径不分大小写，比较时统一成小写。
import fs from 'node:fs';
import path from 'node:path';

type Lstat = (p: string) => { isSymbolicLink(): boolean };
type PathImpl = typeof path.posix;

export interface UploadAllowlistOptions {
  /** 逐段检查符号链接用的 lstat；测试里换成会计数的。 */
  lstat?: Lstat;
  /** 路径操作；默认是本机的 node:path，测试可以换成 path.posix 或 path.win32。 */
  pathImpl?: PathImpl;
}

export class UploadAllowlist {
  private readonly entries = new Map<string, string>(); // 比较用的键 -> resolve 后的路径
  private readonly lstat: Lstat;
  private readonly p: PathImpl;

  constructor(opts: UploadAllowlistOptions = {}) {
    this.lstat = opts.lstat ?? ((x) => fs.lstatSync(x));
    this.p = opts.pathImpl ?? path;
  }

  private key(abs: string): string {
    return this.p.sep === '\\' ? abs.toLowerCase() : abs;
  }

  /** 登记一个路径（文件或文件夹）。空的、不是字符串的忽略。返回 resolve 后的路径，忽略时返回 null。 */
  allow(p: unknown): string | null {
    if (typeof p !== 'string' || p === '' || p.includes('\0')) return null;
    const abs = this.p.resolve(p);
    this.entries.set(this.key(abs), abs);
    return abs;
  }

  /**
   * 这个路径能不能上传。能就返回 resolve 后的路径，不能返回 null。
   * 不在登记范围里时只做字符串比较，不碰文件系统。
   */
  check(p: unknown): string | null {
    if (typeof p !== 'string' || p === '' || p.includes('\0')) return null;
    const abs = this.p.resolve(p);
    const k = this.key(abs);
    if (this.entries.has(k)) return abs;
    for (const eabs of this.entries.values()) {
      // path.win32.relative 本身不分大小写
      const rel = this.p.relative(eabs, abs);
      if (rel === '' || this.p.isAbsolute(rel)) continue;
      const segs = rel.split(this.p.sep);
      if (segs[0] === '..') continue;
      // 经过链接的不算在这个文件夹里；用户直接选中了链接本身的话，还有那一条登记可以对上
      if (this.throughLink(eabs, segs)) continue;
      return abs;
    }
    return null;
  }

  /** 从登记的文件夹 base 往下逐段看，有一段是符号链接就返回 true；读不到也当作不行。 */
  private throughLink(base: string, segs: string[]): boolean {
    let cur = base;
    for (const s of segs) {
      cur = this.p.join(cur, s);
      try {
        if (this.lstat(cur).isSymbolicLink()) return true;
      } catch {
        return true;
      }
    }
    return false;
  }
}
