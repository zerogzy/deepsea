// 开发脚本的完整日志放在 .dev/tmp/ 下（.dev/ 不进仓库），输出里只给路径（fix/dev-scripts）。
import { mkdirSync } from 'node:fs';
import path from 'node:path';

export interface DevLog {
  /** 绝对路径。 */
  abs: string;
  /** 相对仓库根、/ 分隔的路径，用于打印。 */
  rel: string;
}

function stamp(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 在 <repoRoot>/.dev/tmp/ 下定一个日志文件名 `<前缀>-<时间>-<pid>.log`，目录不存在就建。不创建文件本身。 */
export function devLogPath(repoRoot: string, prefix: string, now = new Date()): DevLog {
  const dir = path.join(repoRoot, '.dev', 'tmp');
  mkdirSync(dir, { recursive: true });
  const name = `${prefix}-${stamp(now)}-${process.pid}.log`;
  return { abs: path.join(dir, name), rel: `.dev/tmp/${name}` };
}
