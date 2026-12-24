// e2e-vm-agent.ts 标准输入第一行的解析和校验。输入里有接入 token：任何失败都只抛固定文案，
// 不转发 JSON.parse 等的原始错误信息（Node 的 JSON 解析错误会带上一段输入原文）。
// 另有 e2e-agent-main.ts 的参数解析（parseE2eAgentArgs）。
import { RUN_ID_PATTERN } from '../../packages/test-kit/src/run.ts';

export interface E2eVmInput {
  runId: string;
  port: number;
  ca: string;
  token: string;
  /** 中转端配置的 reclaim（p1a design.md 决策 9），省略时不写进配置。 */
  reclaim?: { idleMs?: number; unattendedMs?: number };
  /**
   * 为 true 时在临时目录里新建一个空的 claude 配置目录，写进中转端配置的 claudeConfigDir（p2-manager design.md 决策 15、
   * 决策 18「端到端」）；省略或 false 时不写，中转端用开发 VM 原有的登录。
   */
  isolatedClaudeConfig?: boolean;
  /** 中转端的授权期限（毫秒，SignInTimeouts.loginMs），省略时用中转端的默认值（10 分钟）。见 e2e-agent-main.ts。 */
  signInLoginMs?: number;
}

const isTimerMs = (v: unknown): boolean => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 2 ** 31 - 1;

function parseReclaim(v: unknown): E2eVmInput['reclaim'] {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('bad reclaim');
  const r = v as Record<string, unknown>;
  for (const k of Object.keys(r)) if (k !== 'idleMs' && k !== 'unattendedMs') throw new Error('bad reclaim');
  const out: { idleMs?: number; unattendedMs?: number } = {};
  for (const k of ['idleMs', 'unattendedMs'] as const) {
    if (r[k] === undefined) continue;
    if (!isTimerMs(r[k])) throw new Error('bad reclaim');
    out[k] = r[k] as number;
  }
  return out;
}

/**
 * e2e-agent-main.ts 的参数：`--config <文件> --sign-in-login-ms <毫秒>`，毫秒是 1 到 2147483647 的十进制整数。
 * 不合格时返回 null。
 */
export function parseE2eAgentArgs(args: string[]): { config: string; loginMs: number } | null {
  if (args.length !== 4 || args[0] !== '--config' || args[2] !== '--sign-in-login-ms') return null;
  const config = args[1]!;
  const raw = args[3]!;
  if (config.length === 0 || !/^[1-9]\d{0,9}$/.test(raw)) return null;
  const loginMs = Number(raw);
  return isTimerMs(loginMs) ? { config, loginMs } : null;
}

export function parseE2eVmInput(line: string): E2eVmInput {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new Error('input is not valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('input is not a JSON object');
  const v = parsed as Partial<E2eVmInput>;
  if (typeof v.runId !== 'string' || !RUN_ID_PATTERN.test(v.runId)) throw new Error('bad runId');
  if (typeof v.port !== 'number' || !Number.isInteger(v.port) || v.port <= 0 || v.port > 65535) throw new Error('bad port');
  if (typeof v.ca !== 'string' || !v.ca.includes('-----BEGIN CERTIFICATE-----')) throw new Error('bad ca');
  if (typeof v.token !== 'string' || v.token.length === 0 || /\s/.test(v.token)) throw new Error('bad token');
  if (v.isolatedClaudeConfig !== undefined && typeof v.isolatedClaudeConfig !== 'boolean') throw new Error('bad isolatedClaudeConfig');
  // 0 会让授权一开始就超时，不收
  if (v.signInLoginMs !== undefined && (!isTimerMs(v.signInLoginMs) || v.signInLoginMs === 0)) throw new Error('bad signInLoginMs');
  return {
    runId: v.runId,
    port: v.port,
    ca: v.ca,
    token: v.token,
    ...(v.reclaim === undefined ? {} : { reclaim: parseReclaim(v.reclaim) }),
    ...(v.isolatedClaudeConfig === undefined ? {} : { isolatedClaudeConfig: v.isolatedClaudeConfig }),
    ...(v.signInLoginMs === undefined ? {} : { signInLoginMs: v.signInLoginMs }),
  };
}
