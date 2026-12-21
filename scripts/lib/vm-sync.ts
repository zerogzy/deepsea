// pnpm test:vm 的逻辑部分（打包、经 ssh 传输、判定结果），单独成模块以便测试（design.md 决策 3）。
import { spawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 开发 VM 的 ssh 别名，见 docs/dev-vm.md。 */
export const VM_HOST = 'moor-dev';

/**
 * ssh 的选项：不交互（没有密钥时直接失败，不卡在输入密码），连不上时 10 秒内放弃，
 * 长时间跑测试时保持连接。
 */
export const SSH_OPTIONS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=30'];

/** ssh 连不上、认证失败时的退出码。 */
export const SSH_CONNECT_FAILED = 255;

/**
 * 解析 `git ls-files -z --cached --others --exclude-standard` 的输出，得到要同步的文件。
 * 已跟踪但在工作区里删掉的文件（还没提交删除）不同步。
 */
export function parseGitFileList(output: string, exists: (relPath: string) => boolean): string[] {
  return output.split('\0').filter((p) => p !== '' && exists(p));
}

/** VM 里执行的脚本，见 test-vm-remote.sh。 */
export function readRemoteScript(): string {
  return readFileSync(fileURLToPath(new URL('./test-vm-remote.sh', import.meta.url)), 'utf8');
}

/**
 * 把脚本包成一条远程命令。ssh 会把命令交给 VM 上用户的登录 shell 解释，脚本里的引号、
 * `$` 和换行经过 Windows 命令行和远程 shell 两道转义容易出错；编码成 base64 后命令里
 * 只剩 [A-Za-z0-9+/=]，在 VM 里解码后交给 bash。标准输入留给 tar。
 */
export function remoteCommand(script: string): string {
  const b64 = Buffer.from(script, 'utf8').toString('base64');
  return `bash -c "$(printf %s ${b64} | base64 -d)"`;
}

/** Windows 上用系统自带的 bsdtar，不用 PATH 里可能先找到的 Git Bash 的 GNU tar（不认 C:\ 路径）。 */
export function tarCommand(): string {
  if (process.platform !== 'win32') return 'tar';
  return path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
}

export interface Command {
  command: string;
  args: string[];
}

export interface PipeOptions {
  /** 要打包的文件（相对 cwd），经标准输入以 \0 分隔交给 tar，不经过命令行。 */
  files: string[];
  cwd: string;
  tar: Command;
  ssh: Command;
  /** 启动子进程的函数，测试里换成 test-kit 的 spawnTracked。 */
  spawnFn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
}

/**
 * 等子进程退出。用 'exit' 不用 'close'：tar 的 stdout 交给了 ssh，等 'close' 会一直挂着，
 * 事件循环空了以后 Node 以退出码 0 结束，测试失败也报成功。
 */
function exitCode(child: ChildProcess, name: string): Promise<number> {
  return new Promise((resolve, reject) => {
    child.on('error', (err) => reject(new Error(`${name} 启动失败：${err.message}`)));
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

/** 把文件打成 tar 流，作为 ssh 的标准输入。返回两边的退出码。 */
export async function pipeTarToSsh(options: PipeOptions): Promise<{ tarCode: number; sshCode: number }> {
  const spawnFn = options.spawnFn ?? spawn;
  const tar = spawnFn(options.tar.command, options.tar.args, { cwd: options.cwd, stdio: ['pipe', 'pipe', 'inherit'] });
  const tarDone = exitCode(tar, 'tar');
  tar.stdin!.end(options.files.join('\0') + '\0');

  const ssh = spawnFn(options.ssh.command, options.ssh.args, { stdio: [tar.stdout!, 'inherit', 'inherit'] });
  // 管道的读端已经交给 ssh，父进程这边要关掉：否则 ssh 提前退出后，父进程仍持有读端，
  // tar 写满管道缓冲就一直阻塞，收不到 EPIPE，test:vm 永远不退出。
  tar.stdout!.destroy();
  const sshDone = exitCode(ssh, 'ssh').then((code) => {
    // ssh 失败退出时，tar 还在写也没有意义了。ssh 成功时不动 tar：它可能已经关了输出、正在退出，
    // 这时结束它会把正常的一次运行误报成"打包失败"。
    if (code !== 0 && tar.exitCode === null && tar.signalCode === null) tar.kill();
    return code;
  });
  const [tarCode, sshCode] = await Promise.all([tarDone, sshDone]);
  return { tarCode, sshCode };
}

export interface Outcome {
  code: number;
  message?: string;
}

/** 按 tar 和 ssh 的退出码决定 test:vm 的结果。先看 ssh：它提前退出时 tar 会因为管道断开而失败，那时 tar 的退出码不说明问题。 */
export function finalOutcome(tarCode: number, sshCode: number): Outcome {
  if (sshCode === SSH_CONNECT_FAILED) {
    return {
      code: sshCode,
      message: `连不上开发 VM（ssh ${VM_HOST}），检查 VM 是否开机，以及 docs/dev-vm.md 第 3 节的 ssh 配置。`,
    };
  }
  if (sshCode !== 0) return { code: sshCode };
  // 测试跑完了，但传过去的文件可能不全，结果不能算数。
  if (tarCode !== 0) return { code: 1, message: `打包工作区失败（tar 退出码 ${tarCode}），本次结果不算数` };
  return { code: 0 };
}
