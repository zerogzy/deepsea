// 在开发 VM 里跑 Linux 专有测试（design.md 决策 3）：
//   pnpm test:vm
// 把工作区里的文件（已跟踪的和新增未忽略的）用 tar 打包，经 ssh 传到开发 VM（别名 moor-dev，见 docs/dev-vm.md），
// 在 VM 里按需装依赖，再跑 `pnpm test:linux`。VM 里执行的部分见 scripts/lib/test-vm-remote.sh。
//
// VM 目录（p1b-followups design.md 决策 4）：每个 worktree 用自己的 ~/deepsea-vm/<slug>，代码在 work/ 下，
// 锁和依赖标记也在这个目录里，所以不同 worktree 可以同时跑，同一个 worktree 同时跑两次时后一次以 75 退出。
// <slug> 由 worktree 的目录名和绝对路径的哈希组成（scripts/lib/vm-sync.ts 的 vmSlug），开始时打印出来。
// 端到端测试用 ~/deepsea-e2e（packages/test-kit/src/vm.ts），和这里分开。
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from './lib/run-vitest.ts';
import {
  finalOutcome,
  parseGitFileList,
  pipeTarToSsh,
  remoteCommand,
  SSH_OPTIONS,
  tarCommand,
  VM_HOST,
  vmDirLabel,
  vmScript,
  vmSlug,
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

async function main(): Promise<number> {
  const files = listFiles();
  if (files.length === 0) throw new Error('git ls-files 没有列出任何文件');
  const slug = vmSlug(REPO_ROOT);
  const script = vmScript(slug);
  console.log(`test:vm: VM 目录 ${vmDirLabel(slug)}`);
  const { tarCode, sshCode } = await pipeTarToSsh({
    files,
    cwd: REPO_ROOT,
    tar: { command: tarCommand(), args: ['-c', '-f', '-', '--null', '-T', '-'] },
    ssh: { command: 'ssh', args: [...SSH_OPTIONS, VM_HOST, remoteCommand(script)] },
  });
  const outcome = finalOutcome(tarCode, sshCode);
  if (outcome.message !== undefined) console.error(`test:vm: ${outcome.message}`);
  return outcome.code;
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
