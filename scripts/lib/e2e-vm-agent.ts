// 端到端测试在开发 VM 里启动真实中转端的辅助脚本（tasks 10.2；宿主机一侧见 packages/test-kit/src/vm.ts）。
// 由宿主机经 ssh 在 VM 的同步目录里运行：node scripts/lib/e2e-vm-agent.ts
//
// - 标准输入第一行是一条 JSON：{ runId, port, ca, token }。token 和 CA 经标准输入传，不出现在命令行
//   （ps 看得到命令行）。port 是 ssh -R 在 VM 里分配的端口，转发到宿主机上测试网关的随机端口。
// - 在 /tmp 下建 moor-test-<runId>-e2e-agent-* 临时目录（0700），写 CA、token（0600）和中转端配置，
//   managerUrl 为 wss://localhost:<port>/agent，claude 用 ~/.npm-global/bin/claude（docs/dev-vm.md）。
// - 启动 node agent/src/main.ts --config <配置>，中转端的日志（stderr）原样转发到本脚本的 stderr。
//   启动后在标准输出写一行 {"event":"started","pid":<中转端 PID>}，中转端退出时写 {"event":"exited","code":...,"signal":...}。
// - 标准输入结束（宿主机结束测试、或 ssh 断开）或收到 SIGTERM、SIGHUP 时，向中转端发 SIGTERM（它会关闭会话、
//   结束 claude），5 秒后还在就 SIGKILL，然后删掉临时目录、退出。只结束自己启动的那个进程。
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const RUN_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;

interface Input {
  runId: string;
  port: number;
  ca: string;
  token: string;
}

function parseInput(line: string): Input {
  const v = JSON.parse(line) as Partial<Input>;
  if (typeof v.runId !== 'string' || !RUN_ID_PATTERN.test(v.runId)) throw new Error('bad runId');
  if (typeof v.port !== 'number' || !Number.isInteger(v.port) || v.port <= 0 || v.port > 65535) throw new Error('bad port');
  if (typeof v.ca !== 'string' || !v.ca.includes('-----BEGIN CERTIFICATE-----')) throw new Error('bad ca');
  if (typeof v.token !== 'string' || v.token.length === 0 || /\s/.test(v.token)) throw new Error('bad token');
  return v as Input;
}

function out(obj: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function main(): void {
  process.exitCode = 1;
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
    const timer = setTimeout(() => agent?.kill('SIGKILL'), 5000);
    agent.once('exit', () => clearTimeout(timer));
  };
  process.on('SIGTERM', stop);
  process.on('SIGHUP', stop);

  let first = true;
  rl.on('line', (line) => {
    if (!first) return;
    first = false;
    let input: Input;
    try {
      input = parseInput(line);
    } catch (err) {
      // 不回显输入（里面有 token）
      process.stderr.write(`e2e-vm-agent: ${err instanceof Error ? err.message : 'bad input'}\n`);
      process.exitCode = 2;
      stop();
      return;
    }
    dir = mkdtempSync(path.join(os.tmpdir(), `moor-test-${input.runId}-e2e-agent-`));
    const caFile = path.join(dir, 'ca.crt');
    const tokenFile = path.join(dir, 'agent.token');
    const configFile = path.join(dir, 'agent.json');
    writeFileSync(caFile, input.ca, { mode: 0o600 });
    writeFileSync(tokenFile, `${input.token}\n`, { mode: 0o600 });
    writeFileSync(
      configFile,
      JSON.stringify({
        managerUrl: `wss://localhost:${input.port}/agent`,
        ca: caFile,
        tokenFile,
        claudePath: path.join(os.homedir(), '.npm-global', 'bin', 'claude'),
      }),
      { mode: 0o600 },
    );
    agent = spawn(process.execPath, [path.join(REPO_ROOT, 'agent', 'src', 'main.ts'), '--config', configFile], {
      cwd: os.homedir(),
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    agent.once('spawn', () => out({ event: 'started', pid: agent!.pid }));
    agent.once('exit', (code, signal) => {
      out({ event: 'exited', code, signal });
      cleanup();
      process.exitCode = stopping ? 0 : 1;
      rl.close();
      process.stdin.destroy();
    });
  });
  rl.on('close', stop);
}

setImmediate(main);
