// 中转端子进程的环境（p2-manager design.md 决策 15）：每次启动子进程时由当前的 process.env 算出 childEnv，显式传给 SDK 的 env、exec 和
// claude 命令行（lessons「想要的默认值显式传给 SDK，不靠省略」）。不改 process.env：进程内的测试中转端不会污染测试进程。
//
// - ENABLE_CLAUDEAI_MCP_SERVERS=false：关掉 claude.ai 连接器（规格 vm-health「关掉 claude.ai 连接器」）。
//   检测连接器的 `claude mcp list` 用 withoutConnectorSwitch 去掉这一个变量（「检测时不带关闭的变量」）。
// - CLAUDE_CONFIG_DIR：配置了 claudeConfigDir 时放进去；没配置时照继承来的（可能没有）。
import os from 'node:os';
import path from 'node:path';

export const CONNECTOR_SWITCH = 'ENABLE_CLAUDEAI_MCP_SERVERS';

export type ChildEnv = Record<string, string | undefined>;

/** base（一般是 process.env）的拷贝，加上 ENABLE_CLAUDEAI_MCP_SERVERS=false，配置了 claudeConfigDir 时设 CLAUDE_CONFIG_DIR。 */
export function buildChildEnv(base: NodeJS.ProcessEnv, claudeConfigDir?: string): ChildEnv {
  return {
    ...base,
    [CONNECTOR_SWITCH]: 'false',
    ...(claudeConfigDir === undefined ? {} : { CLAUDE_CONFIG_DIR: claudeConfigDir }),
  };
}

/** env 的拷贝，去掉 ENABLE_CLAUDEAI_MCP_SERVERS。 */
export function withoutConnectorSwitch(env: ChildEnv): ChildEnv {
  const copy = { ...env };
  delete copy[CONNECTOR_SWITCH];
  return copy;
}

/** claude 的配置目录：配置的 claudeConfigDir，没有时用继承来的 CLAUDE_CONFIG_DIR，再没有就用 ~/.claude。 */
export function resolveClaudeConfigDir(base: NodeJS.ProcessEnv, claudeConfigDir?: string, homeDir: string = os.homedir()): string {
  if (claudeConfigDir !== undefined) return claudeConfigDir;
  const inherited = base.CLAUDE_CONFIG_DIR;
  if (inherited !== undefined && inherited !== '') return inherited;
  return path.join(homeDir, '.claude');
}
