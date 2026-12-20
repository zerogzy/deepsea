// 在开发 VM 里跑 Linux 专有测试（design.md 决策 3）：
//   pnpm test:vm
// 把工作区里的文件（已跟踪的和新增未忽略的）用 tar 打包，经 ssh 传到开发 VM（别名 moor-dev，见 docs/dev-vm.md），
// 在 VM 里按需装依赖，再跑 `pnpm test:linux`。VM 里执行的部分见 scripts/lib/test-vm-remote.sh。
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from './lib/run-vitest.ts';
import {
  parseGitFileList,
  readRemoteScript,
  remoteCommand,
  SSH_CONNECT_FAILED,
  SSH_OPTIONS,
  VM_HOST,
} from './lib/vm-sync.ts';

function listFiles(): string[] {
  const r = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ls-files 失败：${r.stderr}`);
  return parseGitFileList(r.stdout, (p) => existsSync(path.join(REPO_ROOT, p)));
}

/** Windows 上用系统自带的 bsdtar，不用 PATH 里可能先找到的 Git Bash 的 GNU tar（不认 C:\ 路径）。 */
function tarCommand(): string {
  if (process.platform !== 'win32') return 'tar';
  return path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
}

/**
 * 等子进程退出。用 'exit' 不用 'close'：tar 的 stdout 交给了 ssh，父进程这边的流不会关闭，
 * 等 'close' 会一直挂着，事件循环空了以后 Node 以退出码 0 结束，测试失败也报成功。
 */
function exitCode(child: ChildProcess, name: string): Promise<number> {
  return new Promise((resolve, reject) => {
    child.on('error', (err) => reject(new Error(`${name} 启动失败：${err.message}`)));
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

async function main(): Promise<number> {
  const files = listFiles();
  if (files.length === 0) throw new Error('git ls-files 没有列出任何文件');

  // 文件清单经标准输入交给 tar（以 \0 分隔），不经过命令行，文件名里有空格也不会出错。
  const tar = spawn(tarCommand(), ['-c', '-f', '-', '--null', '-T', '-'], {
    cwd: REPO_ROOT,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const tarDone = exitCode(tar, 'tar');
  tar.stdin!.end(files.join('\0') + '\0');

  const ssh = spawn('ssh', [...SSH_OPTIONS, VM_HOST, remoteCommand(readRemoteScript())], {
    stdio: [tar.stdout!, 'inherit', 'inherit'],
  });
  const [tarCode, sshCode] = await Promise.all([tarDone, exitCode(ssh, 'ssh')]);

  // 先看 ssh：它提前退出时 tar 会因为管道断开而失败，那时 tar 的退出码不说明问题。
  if (sshCode === SSH_CONNECT_FAILED) {
    console.error(`test:vm: 连不上开发 VM（ssh ${VM_HOST}），检查 VM 是否开机，以及 docs/dev-vm.md 第 3 节的 ssh 配置。`);
  }
  if (sshCode !== 0) return sshCode;
  if (tarCode !== 0) {
    // 测试跑完了，但传过去的文件可能不全，结果不能算数。
    console.error(`test:vm: 打包工作区失败（tar 退出码 ${tarCode}），本次结果不算数`);
    return 1;
  }
  return 0;
}

// 万一哪里挂住、事件循环提前空了，进程按失败退出，不报成功。
process.exitCode = 1;
main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`test:vm: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  },
);
