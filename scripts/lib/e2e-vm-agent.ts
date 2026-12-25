// 端到端测试在开发 VM 里启动真实中转端的辅助脚本（tasks 10.2；宿主机一侧见 packages/test-kit/src/vm.ts）。
// 由宿主机经 ssh 在 VM 的同步目录里运行：node scripts/lib/e2e-vm-agent.ts
//
// - 标准输入第一行是一条 JSON：{ runId, port, ca, token, reclaim?, isolatedClaudeConfig?, signInLoginMs? }；有 reclaim 时原样写进
//   中转端配置（p1a 任务 9.1）。isolatedClaudeConfig 为 true 时在临时目录里建空的 claude-config 子目录（0700），写进配置的
//   claudeConfigDir（p2-manager 19.1），随临时目录一起删；有 signInLoginMs 时改用 e2e-agent-main.ts 启动中转端，
//   把它作为授权期限传过去（中转端配置文件没有这一项）。token 和 CA 经标准输入传，不出现在命令行
//   （ps 看得到命令行）。port 是 ssh -R 在 VM 里分配的端口，转发到宿主机上测试网关的随机端口。
// - 先按 test-kit 的规则清理 /tmp 下的残留（pid 文件里的进程已经不在的 deepsea-test-* 目录），再用 makeTempDir 建
//   deepsea-test-<runId>-e2eagent-* 临时目录（0700，pid 文件记本脚本的 PID），写 CA、token（0600）和中转端配置，
//   managerUrl 为 wss://localhost:<port>/agent，claude 用 ~/.npm-global/bin/claude（docs/dev-vm.md）。
// - 启动 node agent/src/main.ts --config <配置>，中转端的日志（stderr）原样转发到本脚本的 stderr。
//   启动后在标准输出写一行 {"event":"started","pid":<中转端 PID>,"dir":<临时目录>,"claudeConfigDir":<目录或 null>}，
//   中转端退出时写 {"event":"exited","code":...,"signal":...}。
// - 标准输入结束（宿主机结束测试、或 ssh 断开）或收到 SIGTERM、SIGHUP 时，向中转端发 SIGTERM（它会关闭会话、
//   结束 claude），5 秒后还在就向它的进程组发 SIGKILL（中转端以 detached 启动、自成一组，组里是它和它启动的
//   claude 等），然后删掉临时目录、退出。中转端无论因为什么退出，都再清一次这个组：先 SIGTERM，每 100 毫秒看一次
//   组空了没有，空了就收尾，2 秒后还有进程再 SIGKILL（不直接 SIGKILL，免得 claude 写 VM 里的登录状态写到一半）。
//   只结束自己启动的那组进程。
//   管不到的：另开进程组或会话的后代，包括中转端 exec 起的 shell（Linux 上 exec 的命令自成进程组）；中转端退出时
//   还没跑完的 exec 命令会留到它自己结束。
// - 宿主机的 ssh 被强杀后标准输出成了断开的管道，写入出错（EPIPE）时忽略，照常走上面的收尾。
// - DEEPSEA_E2E_VM_AGENT_MAIN 只供本脚本自己的测试换掉中转端入口。
//   写文件或启动中转端失败时同样删掉临时目录再退出；本脚本被 SIGKILL 时留下的目录由下一次启动时清理。
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseE2eVmInput } from './e2e-vm-input.ts';
import type { E2eVmInput } from './e2e-vm-input.ts';
import { cleanupStaleTempDirs, makeTempDir } from '../../packages/test-kit/src/temp.ts';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

function out(obj: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function main(): void {
  process.exitCode = 1;
  process.stdout.on('error', () => {});
  process.stderr.on('error', () => {});
  const rl = createInterface({ input: process.stdin });
  let agent: ChildProcess | undefined;
  let dir: string | undefined;
  let stopping = false;

  const cleanup = (): void => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  };
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    rl.close();
    if (agent === undefined || agent.exitCode !== null || agent.signalCode !== null) {
      cleanup();
      return;
    }
    agent.kill('SIGTERM');
    const pid = agent.pid;
    const timer = setTimeout(() => {
      // 中转端还没退出（exit 时会清掉这个定时器），它的进程组一定还在，按组强杀
      try {
        if (pid !== undefined) process.kill(-pid, 'SIGKILL');
      } catch {
        agent?.kill('SIGKILL');
      }
    }, 5000);
    agent.once('exit', () => clearTimeout(timer));
  };
  process.on('SIGTERM', stop);
  process.on('SIGHUP', stop);

  let first = true;
  rl.on('line', (line) => {
    if (!first) return;
    first = false;
    let input: E2eVmInput;
    try {
      input = parseE2eVmInput(line);
    } catch (err) {
      // 不回显输入（里面有 token）：parseE2eVmInput 只抛固定文案
      process.stderr.write(`e2e-vm-agent: ${err instanceof Error ? err.message : 'bad input'}\n`);
      process.exitCode = 2;
      stop();
      return;
    }
    let claudeConfigDir: string | undefined;
    const fail = (what: string, err: unknown): void => {
      // 文件系统和 spawn 的错误信息只含路径和错误码，不含 token
      process.stderr.write(`e2e-vm-agent: ${what}: ${err instanceof Error ? err.message : String(err)}\n`);
      cleanup();
      process.exitCode = 1;
      stopping = true;
      rl.close();
      process.stdin.destroy();
    };
    try {
      cleanupStaleTempDirs();
      dir = makeTempDir('e2e-agent', { runId: input.runId, pid: process.pid });
      const caFile = path.join(dir, 'ca.crt');
      const tokenFile = path.join(dir, 'agent.token');
      const configFile = path.join(dir, 'agent.json');
      writeFileSync(caFile, input.ca, { mode: 0o600 });
      writeFileSync(tokenFile, `${input.token}\n`, { mode: 0o600 });
      if (input.isolatedClaudeConfig === true) {
        claudeConfigDir = path.join(dir, 'claude-config');
        mkdirSync(claudeConfigDir, { mode: 0o700 });
        chmodSync(claudeConfigDir, 0o700);
      }
      writeFileSync(
        configFile,
        JSON.stringify({
          managerUrl: `wss://localhost:${input.port}/agent`,
          ca: caFile,
          tokenFile,
          claudePath: path.join(os.homedir(), '.npm-global', 'bin', 'claude'),
          ...(input.reclaim === undefined ? {} : { reclaim: input.reclaim }),
          ...(claudeConfigDir === undefined ? {} : { claudeConfigDir }),
        }),
        { mode: 0o600 },
      );
      const defaultMain = path.join(REPO_ROOT, input.signInLoginMs === undefined ? 'agent/src/main.ts' : 'scripts/lib/e2e-agent-main.ts');
      const agentMain = process.env.DEEPSEA_E2E_VM_AGENT_MAIN ?? defaultMain;
      const extraArgs = input.signInLoginMs === undefined ? [] : ['--sign-in-login-ms', String(input.signInLoginMs)];
      agent = spawn(process.execPath, [agentMain, '--config', configFile, ...extraArgs], {
        cwd: os.homedir(),
        detached: true,
        stdio: ['ignore', 'ignore', 'inherit'],
      });
    } catch (err) {
      fail('start failed', err);
      return;
    }
    const child = agent;
    const startedDir = dir;
    child.once('error', (err) => {
      // 没能启动（spawn 失败）时不会有 exit 事件
      if (child.pid === undefined) fail('spawn failed', err);
    });
    child.once('spawn', () => out({ event: 'started', pid: child.pid, dir: startedDir, claudeConfigDir: claudeConfigDir ?? null }));
    child.once('exit', (code, signal) => {
      // 在这一刻定结果：清组的这段时间里收到 stop，不能把中转端的意外退出算成正常结束
      const unexpected = !stopping;
      const finish = (): void => {
        out({ event: 'exited', code, signal });
        cleanup();
        process.exitCode = unexpected ? 1 : 0;
        rl.close();
        process.stdin.destroy();
      };
      // 组长已退出，但组里还有进程时组 ID 不会被复用；组已经空了就是 ESRCH。组在两次探测之间清空、组 ID 又被
      // 复用的窗口不超过 100 毫秒（要在这期间 PID 回卷），可以忽略
      const signalGroup = (sig: NodeJS.Signals | 0): boolean => {
        try {
          if (child.pid === undefined) return false;
          process.kill(-child.pid, sig);
          return true;
        } catch {
          return false;
        }
      };
      if (!signalGroup('SIGTERM')) {
        finish();
        return;
      }
      const deadline = Date.now() + 2000;
      const poll = setInterval(() => {
        if (!signalGroup(0)) {
          clearInterval(poll);
          finish();
        } else if (Date.now() >= deadline) {
          clearInterval(poll);
          signalGroup('SIGKILL');
          finish();
        }
      }, 100);
    });
  });
  rl.on('close', stop);
}

setImmediate(main);
