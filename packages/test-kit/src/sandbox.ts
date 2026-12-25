// 沙箱 shell（p1c design.md 决策 14）：给中转端 exec 用的 shell 和 shellArgs，命令跑在一个假的家目录里。
//
//   env HOME=<沙箱> USERPROFILE=<沙箱> CLAUDE_CONFIG_DIR=<沙箱>/.claude PATH=<沙箱>/bin:<原 PATH> <bash> -c <命令>
//
// - 不改中转端代码：exec 照常是 `<shell> <shellArgs...> <命令>`，这里的 shell 是 env，shellArgs 以 `<bash> -c` 结尾；
// - Windows 上 env 用 Git 自带的 env.exe，bash 用 testShell() 找到的 Git Bash；PATH 写成 Git Bash 认的 `/c/...` 形式；
// - USERPROFILE 也指向沙箱：宿主机上 Python 的 expanduser 看它，不设会读到真实的 ~/.claude；
// - `<沙箱>/bin` 由调用方放假的 claude、python3 等（client/test/ui-kit）。这里先放一个占位的 claude：
//   以 2 退出并说明，免得忘了放假的 claude 时命中 PATH 里真实的 claude、用掉订阅额度。
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { testShell } from './shell.ts';

export interface SandboxShell {
  /** 交给中转端的 shell 选项。 */
  shell: string;
  /** 交给中转端的 shellArgs 选项，以 `<bash> -c` 结尾。 */
  shellArgs: string[];
  /** 沙箱目录（HOME、USERPROFILE），绝对路径。 */
  home: string;
  /** `<沙箱>/bin`，排在 PATH 最前面。 */
  bin: string;
  /** `<沙箱>/.claude`（CLAUDE_CONFIG_DIR）。 */
  claudeConfigDir: string;
}

/** Windows 路径转成 Git Bash 的形式：`C:\a\b` → `/c/a/b`。其他平台原样返回。 */
export function toPosixPath(p: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return p;
  const m = /^([A-Za-z]):[\\/]*(.*)$/.exec(p);
  if (m === null) throw new Error(`not an absolute Windows path: ${p}`);
  const rest = m[2]!.replace(/\\/g, '/').replace(/\/+$/, '');
  return `/${m[1]!.toLowerCase()}${rest === '' ? '' : `/${rest}`}`;
}

/** 把 Windows 的 PATH（分号分隔）转成 Git Bash 的形式（冒号分隔）；不是绝对路径的项丢掉。 */
function posixPathList(value: string): string[] {
  return value
    .split(';')
    .filter((p) => /^[A-Za-z]:[\\/]/.test(p))
    .map((p) => toPosixPath(p, 'win32'));
}

/** 沙箱里默认的 claude：不调用真实的 claude。 */
export const PLACEHOLDER_CLAUDE = '#!/bin/sh\necho "deepsea-test sandbox: no fake claude installed (args: $*)" >&2\nexit 2\n';

/** 建 `<dir>/bin`、`<dir>/.claude`，返回在 dir 里跑命令的 shell 和 shellArgs。 */
export function sandboxShell(dir: string): SandboxShell {
  const home = path.resolve(dir);
  const bin = path.join(home, 'bin');
  const claudeConfigDir = path.join(home, '.claude');
  mkdirSync(bin, { recursive: true });
  mkdirSync(claudeConfigDir, { recursive: true });
  const claude = path.join(bin, 'claude');
  if (!existsSync(claude)) {
    writeFileSync(claude, PLACEHOLDER_CLAUDE);
    chmodSync(claude, 0o755);
  }
  const bash = testShell().path;
  if (process.platform === 'win32') {
    // testShell 的 bash 在 <Git 安装目录>/bin/bash.exe，env.exe 在 <Git 安装目录>/usr/bin/env.exe
    const env = path.resolve(bash, '..', '..', 'usr', 'bin', 'env.exe');
    if (!existsSync(env)) throw new Error(`找不到 Git 自带的 env.exe：${env}`);
    const pathList = [toPosixPath(bin), ...posixPathList(process.env.PATH ?? process.env.Path ?? '')];
    return {
      shell: env,
      // Windows 程序能认的正斜杠路径：bash 和 Python 都能用
      shellArgs: [
        `HOME=${home.replace(/\\/g, '/')}`,
        `USERPROFILE=${home}`,
        `CLAUDE_CONFIG_DIR=${claudeConfigDir.replace(/\\/g, '/')}`,
        `PATH=${pathList.join(':')}`,
        bash,
        '-c',
      ],
      home,
      bin,
      claudeConfigDir,
    };
  }
  return {
    shell: '/usr/bin/env',
    shellArgs: [`HOME=${home}`, `USERPROFILE=${home}`, `CLAUDE_CONFIG_DIR=${claudeConfigDir}`, `PATH=${bin}:${process.env.PATH ?? ''}`, bash, '-c'],
    home,
    bin,
    claudeConfigDir,
  };
}
