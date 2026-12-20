// pnpm test:related 的参数解析和目录展开，单独成模块以便单元测试。
//
// 用法：pnpm test:related <改动的文件或目录...> [-- <vitest 选项...>]
// - `--` 之前只能是路径；以 - 开头的会被拒绝，免得 `--reporter verbose` 这种带独立取值的选项把文件路径吞掉。
// - 目录展开成其中的 .ts 文件，不进入 node_modules、.dev、.git 和仓库根下的 reference/，不跟随符号链接（pnpm 在 Windows 上用 junction）。
// - 路径不存在时，只有 HEAD 里有它（确实是删掉的文件）才原样交给 vitest；否则多半是写错了，报错。
//   否则一个拼错的场景测试目录会让单项测试"没有找到测试"而照样通过。
import { lstatSync, readdirSync } from 'node:fs';
import path from 'node:path';

const SKIP_DIRS = new Set(['node_modules', '.dev', '.git']);
// 仓库根下的 reference/ 是参考代码，有几百 MB，遍历会超时（见 docs/lessons.md），也没有本项目的测试。
// 只跳过这一个；包里叫 reference 的子目录照常展开，免得漏掉里面的测试。
const REFERENCE_DIR = 'reference';

function isReference(rel: string): boolean {
  return rel === REFERENCE_DIR || rel.startsWith(`${REFERENCE_DIR}/`);
}

export class UsageError extends Error {}

export interface ParsedRelatedArgs {
  /** 相对仓库根、用 / 分隔的文件路径。 */
  files: string[];
  /** 原样交给 vitest 的选项。 */
  options: string[];
}

export interface ParseOptions {
  root: string;
  /** 路径（相对仓库根，/ 分隔）是否存在于 HEAD。 */
  existsInHead: (relPath: string) => boolean;
}

function walk(root: string, dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name) && !isReference(toRel(root, full))) walk(root, full, out);
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
}

function toRel(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join('/');
}

function expand(target: string, opts: ParseOptions): string[] {
  const abs = path.resolve(opts.root, target);
  const rel = toRel(opts.root, abs);
  if (rel.startsWith('../') || rel === '..' || path.isAbsolute(rel)) {
    throw new UsageError(`路径不在仓库里：${target}`);
  }
  if (isReference(rel)) throw new UsageError(`reference/ 是参考代码，不属于本项目：${target}`);
  const st = lstatSync(abs, { throwIfNoEntry: false });
  if (!st) {
    if (opts.existsInHead(rel)) return [rel];
    throw new UsageError(`路径不存在，HEAD 里也没有：${target}`);
  }
  if (!st.isDirectory()) return [rel];
  const out: string[] = [];
  walk(opts.root, abs, out);
  if (out.length === 0) throw new UsageError(`目录里没有 .ts 文件：${target}`);
  return out.map((f) => toRel(opts.root, f));
}

export function parseRelatedArgs(argv: readonly string[], opts: ParseOptions): ParsedRelatedArgs {
  const sep = argv.indexOf('--');
  const targets = sep === -1 ? [...argv] : argv.slice(0, sep);
  const options = sep === -1 ? [] : argv.slice(sep + 1);
  const misplaced = targets.find((t) => t.startsWith('-'));
  if (misplaced !== undefined) {
    throw new UsageError(`vitest 选项要放在 -- 之后：${misplaced}`);
  }
  if (targets.length === 0) throw new UsageError('至少要给一个改动的文件或目录');
  return { files: targets.flatMap((t) => expand(t, opts)), options };
}
