// 管理端配置（design.md 决策 11）：一个 JSON 文件，P0 没有数据库。
//
// 示例（.dev/manager.json，由 scripts/dev-init.ts 生成，不进仓库）：
//   {
//     "listen": { "host": "0.0.0.0", "port": 8443 },
//     "tls": { "cert": "server.crt", "key": "server.key" },
//     "agents": [{ "id": "dev-vm", "tokenSha256": "<哈希>" }],
//     "clients": [{ "name": "cli", "tokenSha256": "<哈希>", "agentId": "dev-vm" }]
//   }
// tls 里的相对路径相对配置文件所在目录。limits、heartbeat 可省略，省略时用默认值。
// 校验失败抛 ConfigError，错误信息只写字段路径，不回显字段的值。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ID_PATTERN, MAX_FRAME_BYTES, MAX_ID_LENGTH } from '@deepsea/protocol';
import { z } from 'zod';
import { TOKEN_HASH_PATTERN } from './tokens.ts';

/** 一个方向的令牌桶参数：每秒补充量和最大积累量。 */
export interface RateLimit {
  bytesPerSec: number;
  bytesBurst: number;
  framesPerSec: number;
  framesBurst: number;
}

/** 使用端：令牌桶参数，加上每个使用端（每个 token）同时保持的连接数上限。 */
export interface ClientLimits extends RateLimit {
  /** 默认 8，至少为 1。达到上限后新连接的握手回 HTTP 429。 */
  maxConnections: number;
}

export interface Limits {
  client: ClientLimits;
  agent: RateLimit;
}

export interface Heartbeat {
  /** 发 ping 的间隔，默认 15000。 */
  intervalMs: number;
  /** 这么久没收到对方任何数据（含 pong）就关闭连接，默认 30000。 */
  timeoutMs: number;
}

export interface AgentEntry {
  id: string;
  tokenSha256: string;
}

export interface ClientEntry {
  name: string;
  tokenSha256: string;
  agentId: string;
}

export interface ManagerConfig {
  listen: { host: string; port: number };
  /** 证书和私钥文件的绝对路径。 */
  tls: { cert: string; key: string };
  agents: AgentEntry[];
  clients: ClientEntry[];
  limits: Limits;
  heartbeat: Heartbeat;
}

/** p0 design.md 决策 11 的默认值；使用端的改自 p1b design.md 决策 8 第 1 条。 */
export const DEFAULT_LIMITS: Limits = {
  client: { bytesPerSec: 4 * 1024 * 1024, bytesBurst: 32 * 1024 * 1024, framesPerSec: 200, framesBurst: 1000, maxConnections: 8 },
  agent: { bytesPerSec: 4 * 1024 * 1024, bytesBurst: 64 * 1024 * 1024, framesPerSec: 1000, framesBurst: 20000 },
};

export const DEFAULT_HEARTBEAT: Heartbeat = { intervalMs: 15_000, timeoutMs: 30_000 };

export class ConfigError extends Error {
  override name = 'ConfigError';
}

const id = z.string().max(MAX_ID_LENGTH).regex(ID_PATTERN);
const hash = z.string().regex(TOKEN_HASH_PATTERN);
const positive = z.number().finite().positive();

const rateLimitSchema = z.strictObject({
  bytesPerSec: positive,
  bytesBurst: positive,
  framesPerSec: positive,
  framesBurst: positive,
});

const fileSchema = z.strictObject({
  listen: z.strictObject({ host: z.string().min(1), port: z.number().int().min(0).max(65535) }),
  tls: z.strictObject({ cert: z.string().min(1), key: z.string().min(1) }),
  agents: z.array(z.strictObject({ id, tokenSha256: hash })),
  clients: z.array(z.strictObject({ name: id, tokenSha256: hash, agentId: id })),
  limits: z
    .strictObject({
      client: rateLimitSchema.extend({ maxConnections: z.number().int().min(1).optional() }),
      agent: rateLimitSchema,
    })
    .optional(),
  heartbeat: z.strictObject({ intervalMs: positive, timeoutMs: positive }).optional(),
});

/**
 * 校验令牌桶参数（design.md 决策 11）：补充量大于 0，帧数的最大积累量至少为 1，
 * 字节的最大积累量不小于 MAX_FRAME_BYTES（保证一条合法的最大帧总能通过）。不满足抛 ConfigError。
 */
export function validateLimits(limits: Limits): void {
  for (const side of ['client', 'agent'] as const) {
    const l = limits[side];
    const where = `limits.${side}`;
    for (const k of ['bytesPerSec', 'bytesBurst', 'framesPerSec', 'framesBurst'] as const) {
      if (typeof l[k] !== 'number' || !Number.isFinite(l[k]) || l[k] <= 0) {
        throw new ConfigError(`${where}.${k} must be a positive number`);
      }
    }
    if (l.framesBurst < 1) throw new ConfigError(`${where}.framesBurst must be at least 1`);
    if (l.bytesBurst < MAX_FRAME_BYTES) throw new ConfigError(`${where}.bytesBurst must be at least MAX_FRAME_BYTES`);
  }
  const max = limits.client.maxConnections;
  if (!Number.isSafeInteger(max) || max < 1) throw new ConfigError('limits.client.maxConnections must be a positive integer');
}

/** setInterval 能接受的最大间隔；再大会退化成 1 毫秒。 */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * 校验心跳（design.md 决策 13）：超时只在发 ping 的定时器里检查，所以 timeoutMs 必须大于 intervalMs，
 * 否则正常回 pong 的连接也会被判超时；intervalMs 不超过 MAX_TIMER_MS。不满足抛 ConfigError。
 */
export function validateHeartbeat(hb: Heartbeat): void {
  if (!(hb.intervalMs > 0) || hb.intervalMs > MAX_TIMER_MS) throw new ConfigError('heartbeat.intervalMs is out of range');
  if (!(hb.timeoutMs > hb.intervalMs)) throw new ConfigError('heartbeat.timeoutMs must be greater than heartbeat.intervalMs');
}

/** 校验并补全配置对象。baseDir 用来解析 tls 里的相对路径。 */
export function parseConfig(value: unknown, baseDir: string): ManagerConfig {
  const r = fileSchema.safeParse(value);
  if (!r.success) {
    const paths = [...new Set(r.error.issues.map((i) => i.path.map(String).join('.') || '(root)'))].slice(0, 5);
    throw new ConfigError(`invalid manager config: ${paths.join(', ')}`);
  }
  const c = r.data;
  const agentIds = new Set<string>();
  for (const a of c.agents) {
    if (agentIds.has(a.id)) throw new ConfigError('duplicate agent id');
    agentIds.add(a.id);
  }
  const names = new Set<string>();
  for (const cl of c.clients) {
    if (names.has(cl.name)) throw new ConfigError('duplicate client name');
    names.add(cl.name);
    if (!agentIds.has(cl.agentId)) throw new ConfigError('client bound to unknown agent');
  }
  // 同一个哈希出现两次，一个 token 就能当两个身份用，或者同时能连两个接入地址
  const hashes = new Set<string>();
  for (const h of [...c.agents, ...c.clients].map((e) => e.tokenSha256)) {
    if (hashes.has(h)) throw new ConfigError('duplicate token hash');
    hashes.add(h);
  }
  const limits: Limits =
    c.limits === undefined
      ? structuredClone(DEFAULT_LIMITS)
      : {
          client: { ...c.limits.client, maxConnections: c.limits.client.maxConnections ?? DEFAULT_LIMITS.client.maxConnections },
          agent: c.limits.agent,
        };
  validateLimits(limits);
  const heartbeat = c.heartbeat ?? { ...DEFAULT_HEARTBEAT };
  validateHeartbeat(heartbeat);
  return {
    listen: c.listen,
    tls: { cert: path.resolve(baseDir, c.tls.cert), key: path.resolve(baseDir, c.tls.key) },
    agents: c.agents,
    clients: c.clients,
    limits,
    heartbeat,
  };
}

/** 读取并校验配置文件。 */
export function loadConfig(file: string): ManagerConfig {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new ConfigError('cannot read manager config as JSON');
  }
  return parseConfig(value, path.dirname(path.resolve(file)));
}
