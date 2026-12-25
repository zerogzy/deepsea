// e2e-vm-agent.ts 的临时目录清理和进程收尾（10.4 审查）：在 Linux 上直接跑辅助脚本，TMPDIR 指向测试自己的目录。
// 中转端连的端口上没有网关，它会一直重连；测试关掉标准输入让辅助脚本结束它。
// 收尾的测试把中转端换成假的（DEEPSEA_E2E_VM_AGENT_MAIN），假中转端把自己和子进程的 PID 写进文件。
import { spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { getRunId, isProcessAlive, makeTempDir, spawnTracked, vmAgentCommand } from '../../packages/test-kit/src/index.ts';

const SCRIPT = fileURLToPath(new URL('./e2e-vm-agent.ts', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const FAKE_TOKEN = 'deepsea-fake-e2e-token-5c1f0a9d7e3b';
const FAKE_CA = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n';

interface Run {
  child: ChildProcess;
  stdout: () => string;
  stderr: () => string;
  exited: Promise<number | null>;
}

/** 默认直接跑辅助脚本；command 给定时用 bash -c 跑这条命令（startVmAgent 在 VM 里用的那条）。 */
function run(tmpdir: string, extraEnv: Record<string, string> = {}, command?: string, extraInput: Record<string, unknown> = {}): Run {
  const [file, args] = command === undefined ? [process.execPath, [SCRIPT]] : ['bash', ['-c', command]];
  const child = spawnTracked(file, args, {
    env: { ...process.env, TMPDIR: tmpdir, ...extraEnv },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout!.setEncoding('utf8').on('data', (d: string) => (out += d));
  child.stderr!.setEncoding('utf8').on('data', (d: string) => (err += d));
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  child.stdin!.write(`${JSON.stringify({ runId: getRunId(), port: 1, ca: FAKE_CA, token: FAKE_TOKEN, ...extraInput })}\n`);
  return { child, stdout: () => out, stderr: () => err, exited };
}

async function deadPid(): Promise<number> {
  const c = spawnTracked('true', [], { stdio: 'ignore' });
  await new Promise((resolve) => c.once('exit', resolve));
  return c.pid!;
}

test('启动时清掉进程已不在的残留目录，留下进程还在的；结束后自己的目录也删掉', async () => {
  const root = makeTempDir('e2evmroot');
  const stale = path.join(root, 'deepsea-test-old-e2eagent-x');
  const live = path.join(root, 'deepsea-test-other-e2eagent-y');
  mkdirSync(stale);
  mkdirSync(live);
  writeFileSync(path.join(stale, 'deepsea-test.pid'), String(await deadPid()));
  writeFileSync(path.join(live, 'deepsea-test.pid'), String(process.pid));

  const r = run(root);
  await expect.poll(() => r.stdout(), { timeout: 10_000 }).toContain('"event":"started"');
  expect(existsSync(stale)).toBe(false);
  expect(existsSync(live)).toBe(true);
  r.child.stdin!.end();
  await r.exited;
  expect(readdirSync(root).filter((n) => n.includes('e2eagent')).sort()).toEqual(['deepsea-test-other-e2eagent-y']);
}, 30_000);

test('临时目录建不起来时报错退出，不启动中转端，错误信息里没有 token', async () => {
  const root = makeTempDir('e2evmro');
  chmodSync(root, 0o500);
  try {
    const r = run(root);
    const code = await r.exited;
    expect(code).toBe(1);
    expect(r.stderr()).toContain('start failed');
    expect(r.stderr()).not.toContain(FAKE_TOKEN);
    expect(r.stdout()).not.toContain('"event":"started"');
    expect(readdirSync(root).filter((n) => n.includes('e2eagent'))).toEqual([]);
  } finally {
    chmodSync(root, 0o700);
  }
}, 30_000);

/**
 * 写一个假中转端：记下自己的 PID，按 childArgs 启动一个 sleep（detached 时另开会话，模拟 claude 的工具留下的后台进程），
 * 记下它的 PID，然后一直运行。ignoreTerm 时不响应 SIGTERM。
 */
function fakeAgent(
  dir: string,
  opts: { ignoreTerm: boolean; detachedChild: boolean; child?: [string, string[]] },
): { main: string; pids: () => number[] } {
  const pidFile = path.join(dir, 'fake.pids');
  const main = path.join(dir, 'fake-agent.mjs');
  writeFileSync(
    main,
    [
      "import { spawn } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      opts.ignoreTerm ? "process.on('SIGTERM', () => {});" : '',
      `const [cmd, args] = ${JSON.stringify(opts.child ?? ['sleep', ['300']])};`,
      `const c = spawn(cmd, args, { stdio: 'ignore', detached: ${opts.detachedChild} });`,
      `writeFileSync(${JSON.stringify(pidFile)}, process.pid + ' ' + c.pid);`,
      'setInterval(() => {}, 1000);',
    ].join('\n'),
  );
  return {
    main,
    pids: () => (existsSync(pidFile) ? readFileSync(pidFile, 'utf8').split(' ').map(Number) : []),
  };
}

/** 收尾：只结束假中转端启动的、还活着的进程（测试失败时才会有）。 */
function killLeftovers(pids: number[]): void {
  for (const pid of pids) {
    if (!isProcessAlive(pid)) continue;
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // 刚好退出了
    }
  }
}

// 10.4 第 1 轮功能审查 F4：中转端不响应 SIGTERM 时，强杀要连同它进程组里的子进程（claude 等）一起结束
test('中转端 5 秒内不退出时，按进程组强杀，它的子进程也不留下', async () => {
  const root = makeTempDir('e2evmgrp');
  const fake = fakeAgent(root, { ignoreTerm: true, detachedChild: false });
  const r = run(root, { DEEPSEA_E2E_VM_AGENT_MAIN: fake.main });
  try {
    await expect.poll(() => r.stdout(), { timeout: 10_000 }).toContain('"event":"started"');
    await expect.poll(() => fake.pids().length, { timeout: 10_000 }).toBe(2);
    const [agentPid, child] = fake.pids();
    r.child.stdin!.end();
    await r.exited;
    expect(r.stdout()).toContain('"event":"exited"');
    expect(isProcessAlive(agentPid!)).toBe(false);
    await expect.poll(() => isProcessAlive(child!), { timeout: 2000 }).toBe(false);
  } finally {
    killLeftovers(fake.pids());
  }
}, 30_000);

// 10.4 第 2 轮安全审查 S2：中转端按时退出了，但它的子进程没跟着结束
test('中转端响应 SIGTERM 退出、留下子进程时，子进程也被结束', async () => {
  const root = makeTempDir('e2evmorph');
  const fake = fakeAgent(root, { ignoreTerm: false, detachedChild: false });
  const r = run(root, { DEEPSEA_E2E_VM_AGENT_MAIN: fake.main });
  try {
    await expect.poll(() => fake.pids().length, { timeout: 10_000 }).toBe(2);
    const [, child] = fake.pids();
    r.child.stdin!.end();
    await r.exited;
    await expect.poll(() => isProcessAlive(child!), { timeout: 2000 }).toBe(false);
  } finally {
    killLeftovers(fake.pids());
  }
}, 30_000);

// 10.4 第 3 轮安全审查 S2：清组时先给 SIGTERM，让 claude 有机会把登录状态写完
test('中转端退出后清组时，留下的子进程先收到 SIGTERM；组一空就收尾，不等满 2 秒', async () => {
  const root = makeTempDir('e2evmterm');
  const marker = path.join(root, 'got-term');
  const script = `trap 'echo term > "${marker}"; exit 0' TERM; while :; do sleep 0.1; done`;
  const fake = fakeAgent(root, { ignoreTerm: false, detachedChild: false, child: ['bash', ['-c', script]] });
  const r = run(root, { DEEPSEA_E2E_VM_AGENT_MAIN: fake.main });
  try {
    await expect.poll(() => fake.pids().length, { timeout: 10_000 }).toBe(2);
    const [, child] = fake.pids();
    const t0 = Date.now();
    r.child.stdin!.end();
    await r.exited;
    // 假中转端和子进程收到 SIGTERM 都立即退出，正常是几百毫秒；等满 2 秒说明没有在组空时提前收尾
    expect(Date.now() - t0).toBeLessThan(1800);
    await expect.poll(() => isProcessAlive(child!), { timeout: 2000 }).toBe(false);
    expect(existsSync(marker)).toBe(true);
  } finally {
    killLeftovers(fake.pids());
  }
}, 30_000);

// 10.4 第 4 轮 R1：清组时子进程不响应 SIGTERM，2 秒后补 SIGKILL
test('中转端退出后留下的子进程不响应 SIGTERM 时，2 秒后被 SIGKILL', async () => {
  const root = makeTempDir('e2evmkill');
  const script = `trap '' TERM; while :; do sleep 0.1; done`;
  const fake = fakeAgent(root, { ignoreTerm: false, detachedChild: false, child: ['bash', ['-c', script]] });
  const r = run(root, { DEEPSEA_E2E_VM_AGENT_MAIN: fake.main });
  try {
    await expect.poll(() => fake.pids().length, { timeout: 10_000 }).toBe(2);
    const [, child] = fake.pids();
    r.child.stdin!.end();
    expect(await r.exited).toBe(0);
    await expect.poll(() => isProcessAlive(child!), { timeout: 2000 }).toBe(false);
  } finally {
    killLeftovers(fake.pids());
  }
}, 30_000);

// 10.4 第 4 轮 R3：清组期间收到 stop，中转端的意外退出仍以 1 结束
test('中转端自己意外退出后，清组期间再收到 stop，辅助脚本仍以 1 退出', async () => {
  const root = makeTempDir('e2evmcrash');
  const script = `trap '' TERM; while :; do sleep 0.1; done`;
  const fake = fakeAgent(root, { ignoreTerm: false, detachedChild: false, child: ['bash', ['-c', script]] });
  const r = run(root, { DEEPSEA_E2E_VM_AGENT_MAIN: fake.main });
  try {
    await expect.poll(() => fake.pids().length, { timeout: 10_000 }).toBe(2);
    const [agentPid] = fake.pids();
    process.kill(agentPid!, 'SIGKILL'); // 模拟中转端崩溃；子进程忽略 SIGTERM，清组要等满 2 秒
    // 前提：辅助脚本已经处理了中转端的 exit。中转端只有辅助脚本会回收，kill(pid, 0) 不再成功就说明已经回收，
    // libuv 在回收的同一轮里发 exit 事件，早于之后才到的标准输入结束
    await expect.poll(() => isProcessAlive(agentPid!), { timeout: 5000 }).toBe(false);
    r.child.stdin!.end();
    expect(await r.exited).toBe(1);
  } finally {
    killLeftovers(fake.pids());
  }
}, 30_000);

// 10.4 第 2 轮安全审查 S1：锁只由 flock 进程持有，中转端另开会话留下的后台进程不占着锁。
// 注意：这条测试守的是"运行期间持有、结束后释放"，不守 flock 的 -o：Node 的 spawn 本来就不把额外的 fd 传给子进程，
// 去掉 -o 这条仍会通过，-o 只是多一层保险。
test('startVmAgent 的远程命令：运行期间持有共享锁；结束后留下的后台进程不占着锁', async () => {
  const root = makeTempDir('e2evmlock');
  const lock = path.join(root, 'lock');
  const fake = fakeAgent(root, { ignoreTerm: false, detachedChild: true });
  const r = run(root, { DEEPSEA_E2E_VM_AGENT_MAIN: fake.main }, vmAgentCommand(REPO_ROOT, lock));
  const tryExclusive = (): number | null => {
    const c = spawnSync('flock', ['-x', '-n', lock, 'true']);
    return c.status;
  };
  try {
    await expect.poll(() => fake.pids().length, { timeout: 10_000 }).toBe(2);
    expect(tryExclusive()).not.toBe(0);
    r.child.stdin!.end();
    expect(await r.exited).toBe(0);
    const [, background] = fake.pids();
    expect(isProcessAlive(background!)).toBe(true); // 前提：另开会话的后台进程确实还在
    expect(tryExclusive()).toBe(0);
  } finally {
    killLeftovers(fake.pids());
  }
}, 30_000);

// p1a 任务 9.1：输入里的 reclaim 写进中转端配置；没给时配置里没有这一项（用中转端的默认值）
test.each([
  ['给了 reclaim', { reclaim: { idleMs: 15000 } }, { idleMs: 15000 }],
  ['没给 reclaim', {}, undefined],
])('%s：中转端配置的 reclaim 和输入一致', async (_n, extraInput, expected) => {
  const root = makeTempDir('e2evmcfg');
  const copy = path.join(root, 'agent-config.json');
  const main = path.join(root, 'fake-agent.mjs');
  // 假中转端：把 --config 指向的配置文件拷出来，然后一直运行。
  // 先拷到临时文件再改名：copyFileSync 先建出目标再写内容，测试等到文件出现就读，负载高时会读到空文件
  // （p1b-followups 任务 3.3 两个 test:vm 同时跑时实际出现过 Unexpected end of JSON input）。
  writeFileSync(
    main,
    [
      "import { copyFileSync, renameSync } from 'node:fs';",
      "const i = process.argv.indexOf('--config');",
      `copyFileSync(process.argv[i + 1], ${JSON.stringify(copy + '.tmp')});`,
      `renameSync(${JSON.stringify(copy + '.tmp')}, ${JSON.stringify(copy)});`,
      'setInterval(() => {}, 1000);',
    ].join('\n'),
  );
  const r = run(root, { DEEPSEA_E2E_VM_AGENT_MAIN: main }, undefined, extraInput);
  try {
    await expect.poll(() => existsSync(copy), { timeout: 10_000 }).toBe(true);
    const config = JSON.parse(readFileSync(copy, 'utf8')) as Record<string, unknown>;
    expect(config['reclaim']).toEqual(expected);
    expect(JSON.stringify(config)).not.toContain(FAKE_TOKEN);
  } finally {
    r.child.stdin!.end();
    await r.exited;
  }
}, 30_000);

/** 假中转端：把配置文件和自己的参数拷出来（先写临时文件再改名），然后一直运行。 */
function argsRecordingAgent(root: string): { main: string; config: string; args: string } {
  const config = path.join(root, 'agent-config.json');
  const args = path.join(root, 'agent-args.json');
  const main = path.join(root, 'fake-agent.mjs');
  writeFileSync(
    main,
    [
      "import { copyFileSync, renameSync, writeFileSync } from 'node:fs';",
      "const i = process.argv.indexOf('--config');",
      `writeFileSync(${JSON.stringify(args + '.tmp')}, JSON.stringify(process.argv.slice(2)));`,
      `renameSync(${JSON.stringify(args + '.tmp')}, ${JSON.stringify(args)});`,
      `copyFileSync(process.argv[i + 1], ${JSON.stringify(config + '.tmp')});`,
      `renameSync(${JSON.stringify(config + '.tmp')}, ${JSON.stringify(config)});`,
      'setInterval(() => {}, 1000);',
    ].join('\n'),
  );
  return { main, config, args };
}

// p2-manager 19.1：isolatedClaudeConfig 在临时目录里建空的 claude 配置目录（0700）写进配置，started 事件报告目录，结束后一并删掉
test('isolatedClaudeConfig：配置的 claudeConfigDir 是临时目录里新建的 0700 空目录，started 报告它，结束后删掉', async () => {
  const root = makeTempDir('e2evmiso');
  const fake = argsRecordingAgent(root);
  const r = run(root, { DEEPSEA_E2E_VM_AGENT_MAIN: fake.main }, undefined, { isolatedClaudeConfig: true });
  let configDir = '';
  try {
    await expect.poll(() => existsSync(fake.config), { timeout: 10_000 }).toBe(true);
    const config = JSON.parse(readFileSync(fake.config, 'utf8')) as Record<string, unknown>;
    configDir = String(config['claudeConfigDir']);
    expect(path.dirname(configDir).startsWith(path.join(root, `deepsea-test-${getRunId()}-e2eagent-`))).toBe(true);
    expect(path.basename(configDir)).toBe('claude-config');
    expect(statSync(configDir).mode & 0o777).toBe(0o700);
    expect(readdirSync(configDir)).toEqual([]);
    await expect.poll(() => r.stdout(), { timeout: 10_000 }).toContain('"event":"started"');
    const started = JSON.parse(r.stdout().split('\n').find((l) => l.includes('"event":"started"'))!) as Record<string, unknown>;
    expect(started['claudeConfigDir']).toBe(configDir);
    expect(started['dir']).toBe(path.dirname(configDir));
  } finally {
    r.child.stdin!.end();
    await r.exited;
  }
  expect(existsSync(path.dirname(configDir))).toBe(false);
}, 30_000);

test('不给 isolatedClaudeConfig：配置里没有 claudeConfigDir，started 的 claudeConfigDir 为 null', async () => {
  const root = makeTempDir('e2evmnoiso');
  const fake = argsRecordingAgent(root);
  const r = run(root, { DEEPSEA_E2E_VM_AGENT_MAIN: fake.main });
  try {
    await expect.poll(() => existsSync(fake.config), { timeout: 10_000 }).toBe(true);
    const config = JSON.parse(readFileSync(fake.config, 'utf8')) as Record<string, unknown>;
    expect('claudeConfigDir' in config).toBe(false);
    await expect.poll(() => r.stdout(), { timeout: 10_000 }).toContain('"event":"started"');
    expect(r.stdout()).toContain('"claudeConfigDir":null');
  } finally {
    r.child.stdin!.end();
    await r.exited;
  }
}, 30_000);

// p2-manager 19.1：授权期限经参数交给 e2e-agent-main.ts（配置文件里没有这一项）
test.each([
  ['给了 signInLoginMs', { signInLoginMs: 30_000 }, ['--sign-in-login-ms', '30000']],
  ['没给 signInLoginMs', {}, []],
])('%s：中转端的参数和输入一致', async (_n, extraInput, extraArgs) => {
  const root = makeTempDir('e2evmargs');
  const fake = argsRecordingAgent(root);
  const r = run(root, { DEEPSEA_E2E_VM_AGENT_MAIN: fake.main }, undefined, extraInput);
  try {
    await expect.poll(() => existsSync(fake.args), { timeout: 10_000 }).toBe(true);
    const args = JSON.parse(readFileSync(fake.args, 'utf8')) as string[];
    expect(args[0]).toBe('--config');
    expect(args.slice(2)).toEqual(extraArgs);
    const config = JSON.parse(readFileSync(fake.config, 'utf8')) as Record<string, unknown>;
    expect(JSON.stringify(config)).not.toContain('signIn');
  } finally {
    r.child.stdin!.end();
    await r.exited;
  }
}, 30_000);
