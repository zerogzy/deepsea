// 测试用的 shell（design.md 决策 3）：和平台无关的 exec 测试在宿主机用 Git Bash，Linux 上用 /bin/bash。
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

export interface TestShell {
  /** bash 可执行文件的绝对路径。 */
  path: string;
  /**
   * 执行命令时放在命令前面的参数。Linux 上是 ['-lc']，和中转端默认一致；
   * Git Bash 的登录 shell 会读 /etc/profile 并切到 HOME，测试里用 ['-c']。
   */
  args: string[];
}

let cached: TestShell | undefined;

/** 找到本机的 bash。环境变量 DEEPSEA_TEST_BASH 可以指定路径。找不到时抛错。 */
export function testShell(): TestShell {
  if (cached !== undefined) return cached;
  const override = process.env.DEEPSEA_TEST_BASH;
  if (override !== undefined && override !== '') {
    cached = { path: override, args: process.platform === 'win32' ? ['-c'] : ['-lc'] };
    return cached;
  }
  if (process.platform !== 'win32') {
    cached = { path: '/bin/bash', args: ['-lc'] };
    return cached;
  }
  // Git for Windows：git --exec-path 是 <安装目录>/mingw64/libexec/git-core，bash 在 <安装目录>/bin/bash.exe
  const execPath = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
  const bash = path.resolve(execPath, '..', '..', '..', 'bin', 'bash.exe');
  if (!existsSync(bash)) throw new Error('找不到 Git Bash，可以用 DEEPSEA_TEST_BASH 指定 bash 的路径');
  cached = { path: bash, args: ['-c'] };
  return cached;
}
