// 中转端配置（tasks 5.2）：一个 JSON 文件。
//
// 示例（开发 VM 上 ~/deepsea-agent/agent.json，不进仓库）：
//   {
//     "managerUrl": "wss://<宿主机>.mshome.net:8443/agent",
//     "ca": "ca.crt",
//     "tokenFile": "agent.token",
//     "claudePath": "/home/deepsea/.local/bin/claude",
//     "shell": "/bin/bash"
//   }
// 相对路径相对配置文件所在目录。claudePath 可省略（用 SDK 自带的查找）；shell 默认 /bin/bash；
// claudeConfigDir 可省略，给了必须是绝对路径（p2-manager 决策 15，见 child-env.ts）；
// heartbeat、eventBufferSize、reclaim 可省略。reclaim 是空闲回收的时长（p1a-session-interaction design.md 决策 9）：
// {"idleMs": 1800000, "unattendedMs": 86400000}，两项都可省略，取值为 0 到 2^31−1 的整数，0 表示永不。token 文件的内容去掉首尾空白后就是 token。
// 校验失败抛 AgentConfigError，信息只写字段路径或文件的角色，不回显 token。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export interface AgentConfig {
  /** wss://.../agent */
  managerUrl: string;
  /** 信任的 CA 证书 PEM 文本。 */
  ca: string;
  /** 接入 token 明文。 */
  token: string;
  /** claude 可执行文件的绝对路径；未配置时为 undefined。 */
  claudePath: string | undefined;
  /** claude 的配置目录，绝对路径（p2-manager 决策 15）；未配置时为 undefined。 */
  claudeConfigDir: string | undefined;
  /** exec 用的 shell，绝对路径。 */
  shell: string;
  heartbeat: { intervalMs: number; timeoutMs: number };
  /** 每个会话的事件缓冲条数，默认 10000。 */
  eventBufferSize: number;
  /** 空闲回收的时长，毫秒，0 表示永不。 */
  reclaim: { idleMs: number; unattendedMs: number };
}

export class AgentConfigError extends Error {
  override name = 'AgentConfigError';
}

const positive = z.number().finite().positive();
/** 计时器时长：再大 setTimeout 会退化成 1 毫秒。 */
const timerMs = z.number().int().min(0).max(2 ** 31 - 1);

const fileSchema = z.strictObject({
  managerUrl: z.string().min(1),
  ca: z.string().min(1),
  tokenFile: z.string().min(1),
  claudePath: z.string().min(1).optional(),
  claudeConfigDir: z.string().min(1).optional(),
  shell: z.string().min(1).optional(),
  heartbeat: z.strictObject({ intervalMs: positive, timeoutMs: positive }).optional(),
  eventBufferSize: z.number().int().positive().optional(),
  reclaim: z.strictObject({ idleMs: timerMs.optional(), unattendedMs: timerMs.optional() }).optional(),
});

/** 只接受 wss:// 地址，路径必须是 /agent。 */
function checkUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new AgentConfigError('managerUrl is not a valid URL');
  }
  if (u.protocol !== 'wss:') throw new AgentConfigError('managerUrl must use wss://');
  if (u.pathname !== '/agent') throw new AgentConfigError('managerUrl path must be /agent');
  if (u.username !== '' || u.password !== '') throw new AgentConfigError('managerUrl must not contain credentials');
  return u.toString();
}

/**
 * 心跳（design.md 决策 13）：超时只在发 ping 的定时器里检查，timeoutMs 必须大于 intervalMs；
 * intervalMs 不超过 2^31−1（再大 setInterval 会退化成 1 毫秒）。
 */
function checkHeartbeat(hb: { intervalMs: number; timeoutMs: number }): { intervalMs: number; timeoutMs: number } {
  if (hb.intervalMs > 2 ** 31 - 1) throw new AgentConfigError('heartbeat.intervalMs is out of range');
  if (!(hb.timeoutMs > hb.intervalMs)) throw new AgentConfigError('heartbeat.timeoutMs must be greater than heartbeat.intervalMs');
  return hb;
}

/** 必须是绝对路径（p2-manager 决策 15：claudeConfigDir 是绝对路径），信息不回显路径。 */
function checkAbsolute(p: string, field: string): string {
  if (!path.isAbsolute(p)) throw new AgentConfigError(`${field} must be an absolute path`);
  return path.normalize(p);
}

function readText(file: string, role: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    throw new AgentConfigError(`cannot read ${role} file`);
  }
}

export function parseAgentConfig(value: unknown, baseDir: string): AgentConfig {
  const r = fileSchema.safeParse(value);
  if (!r.success) {
    const paths = [...new Set(r.error.issues.map((i) => i.path.map(String).join('.') || '(root)'))].slice(0, 5);
    throw new AgentConfigError(`invalid agent config: ${paths.join(', ')}`);
  }
  const c = r.data;
  const ca = readText(path.resolve(baseDir, c.ca), 'ca');
  if (!ca.includes('-----BEGIN CERTIFICATE-----')) throw new AgentConfigError('ca file is not a PEM certificate');
  const token = readText(path.resolve(baseDir, c.tokenFile), 'token').trim();
  if (token.length === 0 || /\s/.test(token)) throw new AgentConfigError('token file must contain a single token');
  return {
    managerUrl: checkUrl(c.managerUrl),
    ca,
    token,
    claudePath: c.claudePath === undefined ? undefined : path.resolve(baseDir, c.claudePath),
    claudeConfigDir: c.claudeConfigDir === undefined ? undefined : checkAbsolute(c.claudeConfigDir, 'claudeConfigDir'),
    shell: path.resolve(baseDir, c.shell ?? '/bin/bash'),
    heartbeat: checkHeartbeat(c.heartbeat ?? { intervalMs: 15_000, timeoutMs: 30_000 }),
    eventBufferSize: c.eventBufferSize ?? 10_000,
    reclaim: { idleMs: c.reclaim?.idleMs ?? 1_800_000, unattendedMs: c.reclaim?.unattendedMs ?? 86_400_000 },
  };
}

export function loadAgentConfig(file: string): AgentConfig {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new AgentConfigError('cannot read agent config as JSON');
  }
  return parseAgentConfig(value, path.dirname(path.resolve(file)));
}
