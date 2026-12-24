// 场景测试：vm-health（中转端这一侧）/ 关掉 claude.ai 连接器、检测 claude.ai 连接器
// 依据：openspec/changes/p2-manager/specs/vm-health/spec.md
//   「关掉 claude.ai 连接器」的"会话和 exec 的环境"；
//   「检测 claude.ai 连接器」的"接了一个连接器""检测时不带关闭的变量""检测超时"（管理端标记和告警那一半在
//   manager/test/scenarios/vm-health/connectors.int.test.ts）。
// design.md 决策 13（连接器由后台检查维护：启动时一次；在去掉 ENABLE_CLAUDEAI_MCP_SERVERS 的环境里跑 `claude mcp list`，
// 最多 60 秒，以 `claude.ai ` 开头的行取到第一个 `:` 之前；超时或失败时 connectors 为 null）、决策 15（childEnv 显式传给 SDK、
// exec 和 claude 命令行，不改 process.env）、决策 18（回放记下启动时的环境变量；mcp-list-connectors 基于 mcp-list-vm 多一条
// claude.ai Gmail）；tasks.md 12.1 清单第 6、7 项。
//
// "检测超时"用 health.timeouts.connectorsMs 配的短时长代替 60 秒，回放用 hold 停住（helpers.ts 的 mcpListHangScript）。
import { afterEach, describe, expect, test } from 'vitest';
import { createCliReplay, loadCliRecording, makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import type { CliReplay } from '../../../../packages/test-kit/src/index.ts';
import { Cleanups, waitUntil } from '../agent-connection/helpers.ts';
import { openAs, rpcOk } from '../session-idle-reclaim/helpers.ts';
import { expectDiskAndMemory, health, mcpListHangScript, recordedVersion, setupHealth, versionScript, waitChecked } from './helpers.ts';
import type { HealthEnv } from './helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

const SWITCH = 'ENABLE_CLAUDEAI_MCP_SERVERS';
/** 检测连接器的短期限（代替 60 秒）。 */
const SHORT_CONNECTORS_MS = 300;
/** 等被结束的回放进程的期限。 */
const END_DEADLINE_MS = 1500;

function cliWith(mcpList: string): CliReplay {
  return createCliReplay([versionScript(), loadCliRecording('auth-status'), loadCliRecording(mcpList)]);
}

function connectorsChecked(e: HealthEnv) {
  return waitChecked(e, (h) => h.connectorsCheckedAt, 'connectors');
}

function mcpListSpawns(e: HealthEnv) {
  return e.cli.spawns.filter((s) => s.args.join(' ') === 'mcp list');
}

describe('vm-health / 关掉 claude.ai 连接器 / 会话和 exec 的环境', () => {
  test('开一个会话：claude 进程环境里 ENABLE_CLAUDEAI_MCP_SERVERS 为 false；exec printenv 输出 false；测试进程自己的环境没被改', async () => {
    // 前提：测试进程的环境里本来没有这个变量（否则"继承到了 false"说明不了中转端设过）
    expect(process.env[SWITCH], `测试进程的环境里已有 ${SWITCH}，这个用例判断不了`).toBeUndefined();
    const home = makeTempDir('vm-health-home');
    const e = await setupHealth(cleanups, createCliReplay([]), { homeDir: home });

    await openAs(e.link, 'c1', {});
    await waitUntil(() => e.agent.claudes.length >= 1, END_DEADLINE_MS, 'claude session spawned');
    const env = e.agent.claudes[0]!.spawnOptions.env as Record<string, string | undefined> | undefined;
    expect(env?.[SWITCH]).toBe('false');

    const r = await rpcOk(e.link, 'c1', 'exec', { command: `printenv ${SWITCH}`, cwd: home });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('false\n');

    // 中转端不改自己的 process.env（决策 15，tasks 12.1 第 7 项）
    expect(process.env[SWITCH]).toBeUndefined();
  });

  test('补充（决策 15）：健康信息用的 claude --version、auth status 也带 ENABLE_CLAUDEAI_MCP_SERVERS=false', async () => {
    const e = await setupHealth(cleanups, createCliReplay([versionScript(), loadCliRecording('auth-status')]));
    await health(e);
    const healthSpawns = e.cli.spawns.filter((s) => s.args[0] === '--version' || s.args[0] === 'auth');
    expect(healthSpawns.length).toBe(2);
    for (const s of healthSpawns) expect(s.env?.[SWITCH], s.args.join(' ')).toBe('false');
  });
});

describe('vm-health / 检测 claude.ai 连接器 / 接了一个连接器', () => {
  test('mcp list（录制 mcp-list-vm）列出 claude.ai Moor Test Docs 和一堆 plugin: 条目：连接器列表只有 claude.ai Moor Test Docs', async () => {
    const e = await setupHealth(cleanups, cliWith('mcp-list-vm'), { health: { background: true } });
    const h = await connectorsChecked(e);
    // 前提：录制里确实有 plugin: 开头的条目
    const out = mcpListSpawns(e)[0]!.proc.outputs;
    expect(out.some((l) => l.startsWith('plugin:'))).toBe(true);
    expect(h.connectors).toEqual(['claude.ai Moor Test Docs']);
    expect(Number.isNaN(Date.parse(h.connectorsCheckedAt!))).toBe(false);
  });

  test('mcp list（录制 mcp-list-connectors，基于 mcp-list-vm 多一条 claude.ai Gmail）：连接器列表只有 claude.ai 开头的两个条目名', async () => {
    const e = await setupHealth(cleanups, cliWith('mcp-list-connectors'), { health: { background: true } });
    const h = await connectorsChecked(e);
    expect(h.connectors).toEqual(['claude.ai Moor Test Docs', 'claude.ai Gmail']);
    // 其余项照常
    expect(h.claudeVersion).toBe(recordedVersion());
    expect(h.auth?.loggedIn).toBe(true);
  });
});

describe('vm-health / 检测 claude.ai 连接器 / 检测时不带关闭的变量', () => {
  test('mcp list 进程的环境里没有 ENABLE_CLAUDEAI_MCP_SERVERS；其余照子进程环境（CLAUDE_CONFIG_DIR 是配置的目录）', async () => {
    const configDir = makeTempDir('claude-config');
    const e = await setupHealth(cleanups, cliWith('mcp-list-vm'), { claudeConfigDir: configDir, health: { background: true } });
    await connectorsChecked(e);
    const spawns = mcpListSpawns(e);
    expect(spawns.length).toBeGreaterThanOrEqual(1);
    for (const s of spawns) {
      expect(s.env, 'mcp list 启动时显式传了环境').toBeDefined();
      expect(Object.prototype.hasOwnProperty.call(s.env, SWITCH), `mcp list 的环境里有 ${SWITCH}=${String(s.env?.[SWITCH])}`).toBe(false);
      expect(s.env!.CLAUDE_CONFIG_DIR).toBe(configDir);
      expect(s.env!.PATH ?? s.env!.Path).toBeDefined();
    }
  });
});

describe('vm-health / 检测 claude.ai 连接器 / 检测超时', () => {
  test('mcp list 到期限（短时长配置）还没结束：这个进程被结束；connectors 为 null，其余项照常', async () => {
    let release!: () => void;
    const until = new Promise<void>((r) => (release = r));
    cleanups.add(() => release());
    const cli = createCliReplay([versionScript(), loadCliRecording('auth-status'), mcpListHangScript(until)]);
    const e = await setupHealth(cleanups, cli, { health: { background: true, timeouts: { connectorsMs: SHORT_CONNECTORS_MS } } });
    const h = await connectorsChecked(e);

    const p = mcpListSpawns(e)[0]!.proc;
    // 前提：回放确实停在了检查这一步（打出了开头两行，没打出连接器）
    expect(p.outputs.some((l) => l.startsWith('Checking MCP server health'))).toBe(true);
    expect(p.outputs.some((l) => l.startsWith('claude.ai '))).toBe(false);
    await waitUntil(() => p.killed || p.exitCode !== null || p.signalCode !== null, END_DEADLINE_MS, 'mcp list ended');
    expect(p.killed).toBe(true);

    expect(h.connectors).toBeNull();
    expect(h.connectorsCheckedAt).not.toBeNull();
    expect(h.claudeVersion).toBe(recordedVersion());
    expect(h.auth?.loggedIn).toBe(true);
    expectDiskAndMemory(h);
  });
});
