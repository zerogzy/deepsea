// vm-health（中转端这一侧）场景测试共用的小工具和在真实录制上改出的回放（不是测试文件）。
// 只依赖接口定义、测试脚手架和协议包，不依赖中转端实现。
//
// 中转端用 startTestAgent 整体起来，连一个测试自己写的最小"管理端"（session-idle-reclaim/helpers.ts 的 setupDirect），
// 测试站在管理端的位置以 cid mgr 发 agent.health（design.md 决策 9：agent.* 只以 cid mgr 调）。
//
// 依据（故障脚本必须注明它基于哪份真实录制、改了什么、为什么）：各函数的注释。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { RESERVED_CID } from '@deepsea/protocol';
import type { AgentHealth } from '@deepsea/protocol';
import { expect } from 'vitest';
import { loadCliRecording, loadRecording, MANAGER_CLI_FIXTURES_DIR, parseRecording } from '../../../../packages/test-kit/src/index.ts';
import type { CliReplay, ReplayScript, TestAgent, TestAgentOptions } from '../../../../packages/test-kit/src/index.ts';
import type { Cleanups } from '../agent-connection/helpers.ts';
import { rpc, setupDirect } from '../session-idle-reclaim/helpers.ts';
import type { AgentLink } from '../session-idle-reclaim/helpers.ts';

/** 等后台第一轮检查（连接器、额度）跑完的期限。 */
export const BACKGROUND_DEADLINE_MS = 3000;
/** 轮询 agent.health 的间隔。 */
const POLL_INTERVAL_MS = 20;

/**
 * `claude --version` 的真实录制。它不在 fixtures/claude-cli/manager 下（loadCliRecording 只读那个目录），
 * 在上一层 fixtures/claude-cli/version.jsonl，这里按同样的格式直接解析。
 */
export function versionScript(): ReplayScript {
  return parseRecording(readFileSync(path.join(MANAGER_CLI_FIXTURES_DIR, '..', 'version.jsonl'), 'utf8'), 'version');
}

/** 录制 version.jsonl 里打出的版本（第一条 out 行）。 */
export function recordedVersion(): string {
  const l = versionScript().lines.find((x) => x.dir === 'out');
  if (l === undefined) throw new Error('version.jsonl has no output line');
  return l.line;
}

/** 一份命令行录制的 stdout（out 行按换行拼起来）。 */
export function stdoutOf(script: ReplayScript): string {
  return script.lines
    .filter((l) => l.dir === 'out')
    .map((l) => l.line)
    .join('\n');
}

/** auth-status（已登录，以 0 退出）的真实录制解析出的 JSON。 */
export function recordedAuthStatus(): Record<string, unknown> {
  return JSON.parse(stdoutOf(loadCliRecording('auth-status'))) as Record<string, unknown>;
}

/**
 * `claude auth status --json` 失败：基于 auth-status，去掉全部输出，换成 stderr 上的一行错误，以 1 退出。
 * 真实的 claude 在配置损坏、网络不通等情况下会这样报错退出；开发 VM 上录不到稳定的失败，所以在真实录制上改。
 */
export function authStatusErrorScript(): ReplayScript {
  const base = loadCliRecording('auth-status');
  const first = base.lines.find((l) => l.dir === 'out')!;
  return {
    ...base,
    name: 'auth-status-error（基于 auth-status）',
    lines: [{ fileLine: 2, t: first.t, dir: 'err', line: 'Error: deepsea-test simulated failure' }],
    exit: { code: 1, signal: null },
  };
}

/**
 * 输出了 loggedIn 为 true 的 JSON、却以非 0 退出：基于 auth-status，输出不变，退出码改成 1。
 * 决策 13 / health.ts 的规则：退出码非 0 时只接受 loggedIn 为 false 的输出，其余算命令失败。
 */
export function authStatusExit1Script(): ReplayScript {
  const base = loadCliRecording('auth-status');
  return { ...base, name: 'auth-status-exit-1（基于 auth-status）', exit: { code: 1, signal: null } };
}

/**
 * `claude mcp list` 一直不结束：基于 mcp-list-vm，打出 "Checking MCP server health…" 和空行之后，在第一条连接器那一行
 * （文件第 4 行）之前 hold，直到测试放行（真的 claude 在某个 MCP 服务器连不上时会卡在检查这一步）。
 */
export function mcpListHangScript(until: Promise<void>): ReplayScript {
  const base = loadCliRecording('mcp-list-vm');
  const l4 = base.lines.find((l) => l.fileLine === 4);
  if (l4 === undefined || !l4.line.startsWith('claude.ai ')) throw new Error('mcp-list-vm line 4 is not the claude.ai connector');
  return { ...base, name: 'mcp-list-hang（基于 mcp-list-vm）', faults: [{ kind: 'hold', beforeLine: 4, until }] };
}

export interface HealthEnv {
  agent: TestAgent;
  link: AgentLink;
  cli: CliReplay;
}

/** 起中转端（claude 会话用 single 录制，命令行用给定回放），连到测试自己的最小管理端。 */
export async function setupHealth(cleanups: Cleanups, cli: CliReplay, options: Omit<TestAgentOptions, 'claude' | 'cli'> = {}): Promise<HealthEnv> {
  const { agent, link } = await setupDirect(cleanups, { claude: loadRecording('single'), cli, ...options });
  return { agent, link, cli };
}

/** 以 cid mgr 调一次 agent.health，断言成功，返回结果。 */
export async function health(e: HealthEnv): Promise<AgentHealth> {
  const res = await rpc(e.link, RESERVED_CID, 'agent.health', {});
  expect(res.error, `agent.health failed: ${JSON.stringify(res.error)}`).toBeUndefined();
  return res.result as AgentHealth;
}

/** 轮询 agent.health，直到 pick 给出的检查时间非 null（后台第一轮跑完），返回那次的结果。 */
export async function waitChecked(e: HealthEnv, pick: (h: AgentHealth) => string | null, what: string, timeoutMs = BACKGROUND_DEADLINE_MS): Promise<AgentHealth> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const h = await health(e);
    if (pick(h) !== null) return h;
    if (Date.now() > deadline) throw new Error(`${what} not checked within ${timeoutMs} ms: ${JSON.stringify(h)}`);
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
}

/** disk、memory 的形状：总量是正整数，剩余/可用是不大于总量的非负整数（规格「取健康信息」）。 */
export function expectDiskAndMemory(h: AgentHealth): void {
  expect(h.disk).not.toBeNull();
  expect(h.memory).not.toBeNull();
  const { totalBytes: dt, freeBytes: df } = h.disk!;
  const { totalBytes: mt, availableBytes: ma } = h.memory!;
  for (const [label, v] of [
    ['disk.totalBytes', dt],
    ['memory.totalBytes', mt],
  ] as const) {
    expect(Number.isSafeInteger(v), `${label} 是整数`).toBe(true);
    expect(v, label).toBeGreaterThan(0);
  }
  for (const [label, v, total] of [
    ['disk.freeBytes', df, dt],
    ['memory.availableBytes', ma, mt],
  ] as const) {
    expect(Number.isSafeInteger(v), `${label} 是整数`).toBe(true);
    expect(v, label).toBeGreaterThanOrEqual(0);
    expect(v, `${label} 不大于总量`).toBeLessThanOrEqual(total);
  }
}
