// 端到端测试用的开发 VM 工具（tasks 10.2），在宿主机上运行。只给 *.e2e.test.ts 用：会经 ssh 操作开发 VM，
// startVmAgent 启动的中转端用 VM 里真实的 claude 登录，开会话、发消息会消耗订阅额度。
//
// 拓扑：管理端（startTestGateway，监听宿主机 127.0.0.1 的随机端口）和 CLI 在宿主机；中转端在开发 VM。
// 中转端经 `ssh -R 127.0.0.1:0:127.0.0.1:<网关端口>` 的反向隧道连到网关：VM 里的端口由 sshd 随机分配，宿主机不开新端口，
// 不改防火墙。中转端连的是 wss://localhost:<VM 里的端口>/agent，测试 CA 的证书含 localhost。
//
//   await syncToVm();                         // 把工作区同步到 VM 的 ~/deepsea-e2e/work 并装依赖（每个测试文件一次）
//   const gw = await startTestGateway();
//   const agent = await startVmAgent(gw);     // 等到网关记下 agent_online
//   ... 用 gw.connectClient 或 CLI（packages/cli/src/main.ts）测试 ...
//   const r = await vmExec(`ss -ltnup`);      // 在 VM 里执行一条固定命令
//   await agent.stop();                       // 结束 VM 里的中转端（连同它的 claude）和隧道
//
// 凭据：接入 token 和 CA 经 ssh 的标准输入交给 VM 里的 scripts/lib/e2e-vm-agent.ts，不出现在任何命令行里；
// VM 里写到 /tmp/deepsea-test-<运行编号>-e2eagent-*（0600），中转端退出后删除。token 是测试网关现生成的假凭据。
// 进程：宿主机上的 ssh 经 spawnTracked 启动、按 PID 清理；VM 里只结束 e2e-vm-agent.ts 自己启动的中转端。
// claude 的登录：默认用开发 VM 原有的登录；isolatedClaudeConfig 时用临时目录里新建的空配置目录（p2-manager 19.1）。
// 管理端数据库模式下"建 VM 就起一个中转端"的接口见 dev-vm-provider.ts。
import { spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  finalOutcome,
  parseGitFileList,
  pipeTarToSsh,
  readRemoteScript,
  remoteCommand,
  SSH_OPTIONS,
  tarCommand,
  VM_HOST,
} from '../../../scripts/lib/vm-sync.ts';
import type { TestGateway } from './gateway.ts';
import { spawnTracked } from './processes.ts';
import { getRunId } from './run.ts';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** 端到端测试在 VM 里用的目录，和 test:vm 的 ~/deepsea-vm/<slug>（每个 worktree 一个）分开，免得互相删文件、抢锁。 */
export const E2E_VM_WORK = '$HOME/deepsea-e2e/work';

/**
 * 同步（test-vm-remote.sh）对这个文件拿排他锁；VM 里的辅助脚本运行期间由 flock 进程持有共享锁（见 vmAgentCommand）。
 * 这样另一次运行的 syncToVm 不会改写正在用的代码和依赖，而是以 75 失败。
 */
const E2E_VM_LOCK = '$HOME/deepsea-e2e/lock';
const LOCK_BUSY = 75;

function listFiles(): string[] {
  const r = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ls-files 失败：${r.stderr}`);
  const files = parseGitFileList(r.stdout, (p) => existsSync(path.join(REPO_ROOT, p)));
  if (files.length === 0) throw new Error('git ls-files 没有列出任何文件');
  return files;
}

/** 把工作区（已跟踪的和新增未忽略的文件）同步到 VM 的 ~/deepsea-e2e/work，依赖清单变了才重装依赖。失败时抛错。 */
export async function syncToVm(): Promise<void> {
  const script = `export DEEPSEA_VM_ROOT="$HOME/deepsea-e2e" DEEPSEA_VM_SYNC_ONLY=1\n${readRemoteScript()}`;
  const { tarCode, sshCode } = await pipeTarToSsh({
    files: listFiles(),
    cwd: REPO_ROOT,
    tar: { command: tarCommand(), args: ['-c', '-f', '-', '--null', '-T', '-'] },
    ssh: { command: 'ssh', args: [...SSH_OPTIONS, VM_HOST, remoteCommand(script)] },
    spawnFn: (command, args, options) => spawnTracked(command, args, options),
  });
  const outcome = finalOutcome(tarCode, sshCode);
  if (outcome.code === LOCK_BUSY) {
    throw new Error(
      '同步到开发 VM 失败：VM 的 ~/deepsea-e2e 正被另一次端到端测试使用（正在同步，或中转端还在运行），等它结束再跑；' +
        '在 VM 里 fuser -v ~/deepsea-e2e/lock 可以看是哪个进程持有锁',
    );
  }
  if (outcome.code !== 0) throw new Error(`同步到开发 VM 失败（退出码 ${outcome.code}）${outcome.message === undefined ? '' : `：${outcome.message}`}`);
}

export interface VmExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * 在 VM 里用 bash 执行一条命令（经 base64 编码传过去，不经宿主机的 shell）。只传测试里写死的命令，
 * 不要把外部输入拼进去。超时（默认 60 秒）时结束 ssh 并抛错。
 */
export function vmExec(command: string, timeoutMs = 60_000): Promise<VmExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawnTracked('ssh', [...SSH_OPTIONS, VM_HOST, remoteCommand(command)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout!.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr!.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`vmExec 超时（${timeoutMs} ms）`));
    }, timeoutMs);
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/**
 * 在 VM 里启动辅助脚本的 shell 命令。共享锁由 flock 进程自己持有（-o：拿锁的 fd 不传给辅助脚本、中转端和
 * claude），锁的生命周期就是辅助脚本的生命周期；中转端的子孙进程留在后台也不会一直占着锁。
 * work、lock 原样放进双引号，只传本文件的常量（测试里传自己的临时目录）。
 */
export function vmAgentCommand(work: string, lock: string): string {
  return (
    `cd "${work}" && { flock -s -n -o -E ${LOCK_BUSY} "${lock}" node scripts/lib/e2e-vm-agent.ts; rc=$?; ` +
    `if [ "$rc" = ${LOCK_BUSY} ]; then echo "~/deepsea-e2e 正在被同步，拿不到共享锁" >&2; fi; exit "$rc"; }`
  );
}

/**
 * `ss -ltnH 'sport = :<port>'` 的输出里，该端口的监听全部在回环地址（127.0.0.0/8、::1）上，并且至少有一条。
 * 输出每行形如 `LISTEN 0 128 127.0.0.1:41234 0.0.0.0:*`，第 4 列是本地地址。
 */
export function isLoopbackOnlyListen(ssOutput: string, port: number): boolean {
  const lines = ssOutput.split('\n').map((l) => l.trim()).filter((l) => l !== '');
  if (lines.length === 0) return false;
  return lines.every((line) => {
    const local = line.split(/\s+/)[3];
    if (local === undefined || !local.endsWith(`:${port}`)) return false;
    const host = local.slice(0, -`:${port}`.length);
    return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) || host === '[::1]';
  });
}

export interface VmAgent {
  /** VM 里中转端进程的 PID。 */
  readonly pid: number;
  /** VM 里分配的隧道端口（中转端连 wss://localhost:<它>/agent）。 */
  readonly tunnelPort: number;
  /** ssh 标准错误的每一行：中转端的 JSON 日志，以及 ssh 自己的提示。 */
  readonly logLines: string[];
  /**
   * VM 里的辅助脚本报告中转端已经退出（{"event":"exited"}）时为 true。ssh 意外断开时辅助脚本仍会结束中转端，
   * 但这条报告送不回来，exited 保持 false：false 不保证中转端还活着，要确认时用 vmExec 查 pid。
   */
  readonly exited: boolean;
  /** 辅助脚本报告的中转端退出码和信号（{"event":"exited"}）；还没收到这条报告时为 undefined。 */
  readonly exit: { code: number | null; signal: string | null } | undefined;
  /** VM 里辅助脚本的临时目录（/tmp/deepsea-test-<运行编号>-e2eagent-*），中转端退出后由辅助脚本删除。 */
  readonly dir: string;
  /** 独立的 claude 配置目录（options.isolatedClaudeConfig），在 dir 里面；用开发 VM 原有的登录时为 null。 */
  readonly claudeConfigDir: string | null;
  /**
   * 结束 VM 里的中转端（SIGTERM，5 秒后按进程组 SIGKILL；退出后再清它的进程组，最多 2 秒，见 e2e-vm-agent.ts）
   * 和隧道，等它们退出。可重复调用。
   */
  stop(): Promise<void>;
}

export interface VmAgentOptions {
  /** 以哪台中转端的身份连接，默认 'agent-a'。 */
  agentId?: string;
  /** 等隧道建立、中转端上线的总时长，默认 60 秒。 */
  timeoutMs?: number;
  /** 中转端配置的空闲回收时长（p1a design.md 决策 9），省略时用中转端的默认值。 */
  reclaim?: { idleMs?: number; unattendedMs?: number };
  /**
   * 为 true 时中转端用一个新建的空 claude 配置目录（claudeConfigDir，在辅助脚本的临时目录里，随它删除；p2-manager 19.1），
   * 不碰开发 VM 原有的登录。默认 false：用开发 VM 原有的登录。
   */
  isolatedClaudeConfig?: boolean;
  /** 中转端的授权期限（毫秒），省略时用中转端的默认值。给了时 VM 里改用 scripts/lib/e2e-agent-main.ts 启动中转端。 */
  signInLoginMs?: number;
}

/**
 * 在开发 VM 里启动真实中转端，经反向隧道连到 gw，等到网关记下这台中转端的 agent_online。
 * 先调 syncToVm()。失败时结束已经启动的部分再抛错。
 * gw 也可以是测试管理端改出的目标：{ port: 中转端入口的端口, ca, agentToken: () => 接入凭据, waitForLog }，
 * 这时 options.agentId 传 vmId（管理端的 agent_online 日志里 agentId 是 vmId）。
 */
export async function startVmAgent(gw: Pick<TestGateway, 'port' | 'ca' | 'agentToken' | 'waitForLog'>, options: VmAgentOptions = {}): Promise<VmAgent> {
  const agentId = options.agentId ?? 'agent-a';
  const timeoutMs = options.timeoutMs ?? 60_000;
  const deadline = Date.now() + timeoutMs;
  const child: ChildProcess = spawnTracked(
    'ssh',
    [
      ...SSH_OPTIONS,
      '-o',
      'ExitOnForwardFailure=yes',
      '-R',
      `127.0.0.1:0:127.0.0.1:${gw.port}`,
      VM_HOST,
      remoteCommand(vmAgentCommand(E2E_VM_WORK, E2E_VM_LOCK)),
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const logLines: string[] = [];
  let tunnelPort: number | undefined;
  let pid: number | undefined;
  let dir: string | undefined;
  let claudeConfigDir: string | null = null;
  let exit: { code: number | null; signal: string | null } | undefined;
  let agentExited = false;
  let sshExited = false;
  const waiters = new Set<() => void>();
  const notify = (): void => {
    for (const w of [...waiters]) w();
  };
  const lines = (stream: NodeJS.ReadableStream, onLine: (line: string) => void): void => {
    let buf = '';
    stream.setEncoding('utf8');
    stream.on('data', (d: string) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        onLine(buf.slice(0, i).replace(/\r$/, ''));
        buf = buf.slice(i + 1);
      }
    });
  };
  lines(child.stderr!, (line) => {
    logLines.push(line);
    const m = /^Allocated port (\d+) for remote forward/.exec(line);
    if (m !== null && tunnelPort === undefined) tunnelPort = Number(m[1]);
    notify();
  });
  lines(child.stdout!, (line) => {
    try {
      const ev = JSON.parse(line) as { event?: string; pid?: unknown; dir?: unknown; claudeConfigDir?: unknown; code?: unknown; signal?: unknown };
      if (ev.event === 'started' && typeof ev.pid === 'number') {
        if (typeof ev.dir === 'string') dir = ev.dir;
        if (typeof ev.claudeConfigDir === 'string') claudeConfigDir = ev.claudeConfigDir;
        pid = ev.pid;
      }
      if (ev.event === 'exited') {
        exit = { code: typeof ev.code === 'number' ? ev.code : null, signal: typeof ev.signal === 'string' ? ev.signal : null };
        agentExited = true;
      }
    } catch {
      // 不是本脚本的输出，忽略
    }
    notify();
  });
  child.stdin!.on('error', () => {});
  // 等 'close' 而不是 'exit'：要等 ssh 的标准输出读完（最后一行可能就是 exited 事件）。这里的管道没有转交给
  // 别的进程，不会出现 docs/lessons.md 里 'close' 挂住的情况。
  const sshDone = new Promise<void>((resolve) =>
    child.once('close', () => {
      sshExited = true;
      notify();
      resolve();
    }),
  );

  const waitFor = (cond: () => boolean, what: string): Promise<void> =>
    new Promise((resolve, reject) => {
      const check = (): void => {
        if (cond()) {
          done();
          resolve();
        } else if (sshExited) {
          done();
          reject(new Error(`ssh 在${what}之前退出\n${logLines.join('\n')}`));
        }
      };
      const timer = setTimeout(() => {
        done();
        reject(new Error(`${what}超时\n${logLines.join('\n')}`));
      }, Math.max(0, deadline - Date.now()));
      const done = (): void => {
        clearTimeout(timer);
        waiters.delete(check);
      };
      waiters.add(check);
      check();
    });

  let stopped: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    stopped ??= (async () => {
      child.stdin!.end();
      const timer = setTimeout(() => child.kill(), 15_000);
      await sshDone;
      clearTimeout(timer);
    })();
    return stopped;
  };

  try {
    await waitFor(() => tunnelPort !== undefined, '反向隧道建立');
    // sshd 设了 GatewayPorts yes 时会无视上面的绑定地址监听所有网卡，VM 外的主机就能经隧道连到宿主机的网关：核对后再继续
    const listen = await vmExec(`ss -ltnH 'sport = :${tunnelPort}'`, Math.max(1, deadline - Date.now()));
    if (listen.code !== 0 || !isLoopbackOnlyListen(listen.stdout, tunnelPort!)) {
      throw new Error(`反向隧道没有只监听在回环地址上（检查 VM 的 sshd 是否设了 GatewayPorts）：\n${listen.stdout}${listen.stderr}`);
    }
    const input = {
      runId: getRunId(),
      port: tunnelPort,
      ca: gw.ca,
      token: gw.agentToken(agentId),
      ...(options.reclaim === undefined ? {} : { reclaim: options.reclaim }),
      ...(options.isolatedClaudeConfig === true ? { isolatedClaudeConfig: true } : {}),
      ...(options.signInLoginMs === undefined ? {} : { signInLoginMs: options.signInLoginMs }),
    };
    child.stdin!.write(`${JSON.stringify(input)}\n`);
    await waitFor(() => pid !== undefined, '中转端启动');
    if (dir === undefined) throw new Error('辅助脚本的 started 事件里没有临时目录');
    if (options.isolatedClaudeConfig === true && claudeConfigDir === null) throw new Error('要求独立的 claude 配置目录，但辅助脚本没有报告它');
    const online = gw.waitForLog('agent_online', (e) => e['agentId'] === agentId, Math.max(1, deadline - Date.now()));
    await Promise.race([online, waitFor(() => agentExited, '中转端上线').then(() => Promise.reject(new Error(`中转端在上线前退出\n${logLines.join('\n')}`)))]);
  } catch (err) {
    await stop();
    throw err;
  }
  return {
    pid: pid!,
    tunnelPort: tunnelPort!,
    logLines,
    get exited() {
      return agentExited;
    },
    get exit() {
      return exit;
    },
    dir: dir!,
    claudeConfigDir,
    stop,
  };
}
