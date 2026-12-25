// 检测 claude.ai 连接器（p2-manager design.md 决策 13，规格 vm-health「检测 claude.ai 连接器」）：在去掉
// ENABLE_CLAUDEAI_MCP_SERVERS 的环境里跑 `claude mcp list`，最多 CONNECTORS_TIMEOUT_MS；以 `claude.ai ` 开头的行，
// 取到第一个 `:` 之前作为名字。超时（整个进程组被结束）、退出码非 0 或没能启动时返回 null。
import { MAX_CONNECTOR_NAME_LENGTH, MAX_CONNECTORS } from '@deepsea/protocol';
import { runClaudeCli } from './claude-cli.ts';
import type { CliProcess, SpawnClaudeCli } from './claude-cli.ts';
import { withoutConnectorSwitch } from './child-env.ts';
import type { ChildEnv } from './child-env.ts';

export const CONNECTORS_TIMEOUT_MS = 60_000;
const PREFIX = 'claude.ai ';

/**
 * 从 `claude mcp list` 的输出里取 claude.ai 连接器的名字（按出现顺序，去重）。结果要过得了管理端的校验：
 * 名字超过 MAX_CONNECTOR_NAME_LENGTH 的跳过，最多取 MAX_CONNECTORS 个。
 */
export function parseConnectors(stdout: string): string[] {
  const names: string[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    if (names.length >= MAX_CONNECTORS) break;
    const line = raw.trimEnd();
    if (!line.startsWith(PREFIX)) continue;
    const colon = line.indexOf(':');
    const name = (colon < 0 ? line : line.slice(0, colon)).trim();
    if (name.length > PREFIX.length - 1 && name.length <= MAX_CONNECTOR_NAME_LENGTH && !names.includes(name)) names.push(name);
  }
  return names;
}

export interface CheckConnectorsOptions {
  spawnCli: SpawnClaudeCli;
  /** 中转端的子进程环境；这里去掉 ENABLE_CLAUDEAI_MCP_SERVERS 再用。 */
  env: ChildEnv;
  timeoutMs?: number;
  onSpawn?: (proc: CliProcess) => void;
}

/** 跑一次检测（见文件头）。 */
export async function checkConnectors(opts: CheckConnectorsOptions): Promise<string[] | null> {
  const r = await runClaudeCli(opts.spawnCli, ['mcp', 'list'], {
    timeoutMs: opts.timeoutMs ?? CONNECTORS_TIMEOUT_MS,
    env: withoutConnectorSwitch(opts.env),
    // mcp list 会拉起各个 MCP 服务器：超时时连它们一起结束
    processGroup: true,
    ...(opts.onSpawn === undefined ? {} : { onSpawn: opts.onSpawn }),
  });
  if (r.timedOut || r.code !== 0) return null;
  return parseConnectors(r.stdout);
}
