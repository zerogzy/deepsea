// 管理端专用的方法（p2-manager design.md 决策 9、13、14、15，规格 wire-protocol「管理端专用的方法和保留的 cid」）。
// 只由管理端以保留的 cid 'mgr' 发给中转端；使用端发来的 agent.* 请求，管理端回 UNKNOWN_METHOD、不转发；
// 中转端收到 cid 不是 'mgr' 的这类请求，也回 UNKNOWN_METHOD、不执行。和使用端能调的 METHODS 分开。

import * as z from 'zod';
import { failFastArray } from './schemas.ts';

/** 管理端自己的请求和审计订阅用的 cid。管理端分配给使用端连接的 cid 不能是它。 */
export const RESERVED_CID = 'mgr';

export const MANAGER_METHODS = [
  'agent.signIn.start',
  'agent.signIn.submit',
  'agent.signIn.cancel',
  'agent.logout',
  'agent.health',
  'agent.usage',
  'agent.setReclaim',
  // P3b：中转端升级（p3b-vm-access design.md 决策 9）
  'agent.upgrade.begin',
  'agent.upgrade.chunk',
  'agent.upgrade.commit',
  'agent.upgrade.abort',
] as const;

export type ManagerMethod = (typeof MANAGER_METHODS)[number];

export function isManagerMethod(value: unknown): value is ManagerMethod {
  return typeof value === 'string' && (MANAGER_METHODS as readonly string[]).includes(value);
}

/** 管理端专用方法的前缀：使用端发来的以它开头的方法名，管理端在 METHODS 校验之前就回 UNKNOWN_METHOD。 */
export const MANAGER_METHOD_PREFIX = 'agent.';

/** agent.signIn.submit 的 code 最长多少个字符。 */
export const MAX_SIGN_IN_CODE_LENGTH = 4096;
/** agent.signIn.start 返回的授权链接最长多少个字符。 */
export const MAX_SIGN_IN_URL_LENGTH = 8192;
/** agent.setReclaim 两个时长的上限（毫秒），0 表示永不（和中转端配置的 idleMs、unattendedMs 相同）。 */
export const MAX_RECLAIM_MS = 2147483647;
/** agent.health 里文本字段（版本、账号各项、时间）最长多少个字符（中转端也按它截取）。 */
export const MAX_HEALTH_TEXT_LENGTH = 1024;
/** agent.health 的连接器名字最长多少个字符、最多几个。 */
export const MAX_CONNECTOR_NAME_LENGTH = 256;
export const MAX_CONNECTORS = 100;
/** agent.usage 的模型名最长多少个字符（中转端超过的记在 unknown 上）。 */
export const MAX_USAGE_MODEL_LENGTH = 128;
/**
 * agent.usage 最多多少行：中转端报最近 400 天，再加上可能早于本机时钟的"明天"（中转端只滤掉晚于今天加 1 天的），
 * 共 401 天；每天最多 50 个模型加一行 unknown。
 */
export const MAX_USAGE_ROWS = 401 * 51;

/** SIGN_IN_FAILED 错误 data.reason 的取值（规格 claude-sign-in）。 */
export const SIGN_IN_FAIL_REASONS = ['no_link', 'code_rejected', 'incomplete_code', 'timeout', 'not_started', 'cancelled'] as const;
export type SignInFailReason = (typeof SIGN_IN_FAIL_REASONS)[number];

/** SIGN_IN_FAILED 错误的 data。 */
export interface SignInFailedData {
  reason: SignInFailReason;
}

/** 额度失败的原因（决策 13）。 */
export const QUOTA_ERRORS = ['unauthorized', 'no_credentials', 'network', 'bad_response'] as const;
export type QuotaError = (typeof QUOTA_ERRORS)[number];

/** 一个额度窗口：percent 是已用的百分比（不小于 0，可能超过 100），resetsAt 是 ISO 时间。 */
export interface QuotaWindow {
  percent: number;
  resetsAt: string | null;
}

/**
 * `claude auth status --json` 里取的几项（规格 vm-health）。没登录时 claude 不给账号字段，对应项为 null。
 * loginExpiresAt 是 ISO 时间。
 */
export interface HealthAuth {
  loggedIn: boolean;
  authMethod: string | null;
  email: string | null;
  orgId: string | null;
  orgName: string | null;
  subscriptionType: string | null;
  planTier: string | null;
  loginExpiresAt: string | null;
}

/** agent.health 的结果（决策 13）。某一项取不到时为 null，其余照常；时间都是 ISO 字符串。 */
export interface AgentHealth {
  claudeVersion: string | null;
  auth: HealthAuth | null;
  disk: { totalBytes: number; freeBytes: number } | null;
  memory: { totalBytes: number; availableBytes: number } | null;
  /** claude.ai 连接器的名字；检查超时或失败时为 null。 */
  connectors: string[] | null;
  connectorsCheckedAt: string | null;
  quota: { fiveHour: QuotaWindow; sevenDay: QuotaWindow } | null;
  quotaError: QuotaError | null;
  quotaCheckedAt: string | null;
  /**
   * 中转端的版本（p3b-vm-access design.md 决策 9）：安装目录里 VERSION 文件的内容，16 个小写十六进制字符；
   * 没有版本文件（从源码目录运行）或内容不合规时为 null。只用来显示和决定要不要升级，不参与安全判断。
   */
  agentVersion: string | null;
  /** 最近一次升级的结果（VM 里升级脚本写的 last.json）；没有升级过、文件读不懂时为 null。 */
  lastUpgrade: LastUpgrade | null;
}

/** 中转端版本的格式：16 个小写十六进制字符（中转端包 tar 的 SHA-256 前 16 位）。 */
export const AGENT_VERSION_PATTERN = /^[0-9a-f]{16}$/;

/** 升级脚本记下的一次升级结果。reason 是脚本给的原因码（install_failed、no_connect 等），成功时为 null；at 是 ISO 时间。 */
export interface LastUpgrade {
  version: string;
  ok: boolean;
  reason: string | null;
  at: string;
}

/** agent.usage 的一行：按（UTC 日期、模型）汇总。day 是 YYYY-MM-DD；价格表里没有的模型 costUsd 为 null。 */
export interface AgentUsageDay {
  day: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number | null;
}

/**
 * 各方法的参数和结果（决策 9 的表）。参数和结果里多余的字段都不通过（和 METHODS 去掉多余字段不同：
 * 这些帧只在管理端和中转端之间走，两边同一版本发布，多出来的字段说明对端不对）。
 * - signIn.submit 的 code 非空、不含控制字符、最长 MAX_SIGN_IN_CODE_LENGTH；
 * - setReclaim 的两个时长是 0 到 MAX_RECLAIM_MS 的整数；
 * - health、usage 的结果来自 VM（谁都能改那里的文件），字段有大小上限：文本 MAX_HEALTH_TEXT_LENGTH，连接器名字
 *   MAX_CONNECTOR_NAME_LENGTH、最多 MAX_CONNECTORS 个，模型名 MAX_USAGE_MODEL_LENGTH，最多 MAX_USAGE_ROWS 行，
 *   day 必须是真实存在的日期。
 */
export interface ManagerMethodSpec {
  'agent.signIn.start': { params: Record<string, never>; result: { url: string } };
  'agent.signIn.submit': { params: { code: string }; result: Record<string, never> };
  'agent.signIn.cancel': { params: Record<string, never>; result: Record<string, never> };
  'agent.logout': { params: Record<string, never>; result: Record<string, never> };
  'agent.health': { params: Record<string, never>; result: AgentHealth };
  'agent.usage': { params: Record<string, never>; result: { days: AgentUsageDay[] } };
  'agent.setReclaim': { params: { idleMs: number; unattendedMs: number }; result: Record<string, never> };
  'agent.upgrade.begin': { params: UpgradeBeginParams; result: Record<string, never> };
  'agent.upgrade.chunk': { params: UpgradeChunkParams; result: { received: number } };
  'agent.upgrade.commit': { params: Record<string, never>; result: Record<string, never> };
  'agent.upgrade.abort': { params: Record<string, never>; result: Record<string, never> };
}

/** agent.upgrade.begin 的参数：version 16 个小写十六进制字符，size 1 到 MAX_UPGRADE_PACKAGE_BYTES，sha256 64 个小写十六进制字符。 */
export interface UpgradeBeginParams {
  version: string;
  size: number;
  sha256: string;
}

/** agent.upgrade.chunk 的参数：offset 非负整数；data 是 base64，解出来 1 到 MAX_UPGRADE_CHUNK_BYTES 字节。 */
export interface UpgradeChunkParams {
  offset: number;
  data: string;
}

/** 升级包的大小上限：64 MiB。 */
export const MAX_UPGRADE_PACKAGE_BYTES = 64 * 1024 * 1024;
/** 一块解出来的大小上限：1 MiB。 */
export const MAX_UPGRADE_CHUNK_BYTES = 1024 * 1024;

/** UPGRADE_FAILED 错误 data.reason 的取值（规格 agent-upgrade、wire-protocol「P3b 新增的错误码」）。 */
export const UPGRADE_FAIL_REASONS = ['unsupported', 'busy', 'bad_offset', 'too_large', 'bad_package', 'not_started', 'script_failed'] as const;
export type UpgradeFailReason = (typeof UPGRADE_FAIL_REASONS)[number];

/** UPGRADE_FAILED 错误的 data。 */
export interface UpgradeFailedData {
  reason: UpgradeFailReason;
}

export type ManagerParamsOf<M extends ManagerMethod> = ManagerMethodSpec[M]['params'];
export type ManagerResultOf<M extends ManagerMethod> = ManagerMethodSpec[M]['result'];

/** 管理端等各方法的响应多久（毫秒，决策 9 的表）。 */
export const MANAGER_METHOD_TIMEOUT_MS: { readonly [M in ManagerMethod]: number } = {
  'agent.signIn.start': 75_000,
  'agent.signIn.submit': 90_000,
  'agent.signIn.cancel': 10_000,
  'agent.logout': 30_000,
  'agent.health': 30_000,
  'agent.usage': 120_000,
  'agent.setReclaim': 10_000,
  'agent.upgrade.begin': 10_000,
  'agent.upgrade.chunk': 30_000,
  'agent.upgrade.commit': 60_000,
  'agent.upgrade.abort': 10_000,
};

// ---------- schema ----------
// 全部用 strictObject：多余的字段不通过（见 ManagerMethodSpec 的注释）。数组用 failFastArray，遇到第一个不合格的元素就停。

const empty = z.strictObject({}) as unknown as z.ZodType<Record<string, never>>;

/** 非空、不含控制字符（C0 和 DEL）的字符串：写进 claude 的 stdin 时，换行会把一个 code 拆成两行。 */
const signInCodeSchema = z
  .string()
  .min(1)
  .max(MAX_SIGN_IN_CODE_LENGTH)
  .refine((v) => !/[\u0000-\u001f\u007f]/.test(v));

const reclaimMsSchema = z.number().int().min(0).max(MAX_RECLAIM_MS);

/** 字节数、token 数：不小于 0 的整数。 */
const countSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const nullableText = z.string().max(MAX_HEALTH_TEXT_LENGTH).nullable();

// ---------- 升级（p3b-vm-access design.md 决策 9；wire-protocol「升级方法的参数」）----------
/** 1 MiB 解出来对应的 base64 长度（带填充）。 */
const MAX_CHUNK_BASE64_LENGTH = Math.ceil(MAX_UPGRADE_CHUNK_BYTES / 3) * 4;
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * 标准 base64（带填充）解出来的字节数；不是合法的 base64 时为 -1。先按长度挡掉超长的，正则只在长度合格时跑（线性）。
 */
export function base64DecodedLength(data: string): number {
  if (data.length === 0 || data.length % 4 !== 0 || data.length > MAX_CHUNK_BASE64_LENGTH) return -1;
  if (!BASE64_PATTERN.test(data)) return -1;
  const pad = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return (data.length / 4) * 3 - pad;
}

const upgradeBeginSchema = z.strictObject({
  version: z.string().regex(AGENT_VERSION_PATTERN),
  size: z.number().int().min(1).max(MAX_UPGRADE_PACKAGE_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
const upgradeChunkSchema = z.strictObject({
  offset: z.number().int().min(0).max(MAX_UPGRADE_PACKAGE_BYTES),
  data: z.string().refine((d) => {
    const n = base64DecodedLength(d);
    return n >= 1 && n <= MAX_UPGRADE_CHUNK_BYTES;
  }),
});

/** YYYY-MM-DD 且是真实存在的日期（2026-02-30 这类不通过）。 */
const dayStringSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((v) => {
    const t = Date.parse(`${v}T00:00:00.000Z`);
    return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === v;
  });

const quotaWindowSchema = z.strictObject({ percent: z.number().min(0), resetsAt: nullableText });

const healthAuthSchema = z.strictObject({
  loggedIn: z.boolean(),
  authMethod: nullableText,
  email: nullableText,
  orgId: nullableText,
  orgName: nullableText,
  subscriptionType: nullableText,
  planTier: nullableText,
  loginExpiresAt: nullableText,
});

const agentHealthSchema = z.strictObject({
  claudeVersion: nullableText,
  auth: healthAuthSchema.nullable(),
  disk: z.strictObject({ totalBytes: countSchema, freeBytes: countSchema }).nullable(),
  memory: z.strictObject({ totalBytes: countSchema, availableBytes: countSchema }).nullable(),
  connectors: failFastArray(z.string().max(MAX_CONNECTOR_NAME_LENGTH), MAX_CONNECTORS).nullable(),
  connectorsCheckedAt: nullableText,
  quota: z.strictObject({ fiveHour: quotaWindowSchema, sevenDay: quotaWindowSchema }).nullable(),
  quotaError: z.enum(QUOTA_ERRORS).nullable(),
  quotaCheckedAt: nullableText,
  agentVersion: z.string().regex(AGENT_VERSION_PATTERN).nullable(),
  lastUpgrade: z
    .strictObject({
      version: z.string().regex(AGENT_VERSION_PATTERN),
      ok: z.boolean(),
      reason: z.string().regex(/^[a-z_]{1,64}$/).nullable(),
      at: z.string().max(64),
    })
    .nullable(),
});

const usageDaySchema = z.strictObject({
  day: dayStringSchema,
  model: z.string().min(1).max(MAX_USAGE_MODEL_LENGTH),
  inputTokens: countSchema,
  outputTokens: countSchema,
  cacheReadTokens: countSchema,
  cacheWriteTokens: countSchema,
  costUsd: z.number().min(0).nullable(),
});

export const managerParamSchemas: { [M in ManagerMethod]: z.ZodType<ManagerParamsOf<M>> } = {
  'agent.signIn.start': empty,
  'agent.signIn.submit': z.strictObject({ code: signInCodeSchema }),
  'agent.signIn.cancel': empty,
  'agent.logout': empty,
  'agent.health': empty,
  'agent.usage': empty,
  'agent.setReclaim': z.strictObject({ idleMs: reclaimMsSchema, unattendedMs: reclaimMsSchema }),
  'agent.upgrade.begin': upgradeBeginSchema,
  'agent.upgrade.chunk': upgradeChunkSchema,
  'agent.upgrade.commit': empty,
  'agent.upgrade.abort': empty,
};

export const managerResultSchemas: { [M in ManagerMethod]: z.ZodType<ManagerResultOf<M>> } = {
  'agent.signIn.start': z.strictObject({ url: z.string().min(1).max(MAX_SIGN_IN_URL_LENGTH) }),
  'agent.signIn.submit': empty,
  'agent.signIn.cancel': empty,
  'agent.logout': empty,
  'agent.health': agentHealthSchema,
  'agent.usage': z.strictObject({ days: failFastArray(usageDaySchema, MAX_USAGE_ROWS) }),
  'agent.setReclaim': empty,
  'agent.upgrade.begin': empty,
  'agent.upgrade.chunk': z.strictObject({ received: z.number().int().min(0).max(MAX_UPGRADE_PACKAGE_BYTES) }),
  'agent.upgrade.commit': empty,
  'agent.upgrade.abort': empty,
};

const signInFailedDataSchema = z.object({ reason: z.enum(SIGN_IN_FAIL_REASONS) });

/** 按方法校验参数；params 为 undefined 时按 {} 处理。不回显收到的值。 */
export function parseManagerParams<M extends ManagerMethod>(
  method: M,
  params: unknown,
): { ok: true; params: ManagerParamsOf<M> } | { ok: false } {
  const schema = managerParamSchemas[method] as z.ZodType<ManagerParamsOf<M>>;
  const r = schema.safeParse(params === undefined ? {} : params);
  return r.success ? { ok: true, params: r.data } : { ok: false };
}

/** 按方法校验结果（管理端收到中转端的响应后用）。 */
export function parseManagerResult<M extends ManagerMethod>(
  method: M,
  result: unknown,
): { ok: true; result: ManagerResultOf<M> } | { ok: false } {
  const schema = managerResultSchemas[method] as z.ZodType<ManagerResultOf<M>>;
  const r = schema.safeParse(result);
  return r.success ? { ok: true, result: r.data } : { ok: false };
}

/**
 * 读 SIGN_IN_FAILED 错误的 data。reason 不在 SIGN_IN_FAIL_REASONS 里、data 不是 {reason: 字符串} 时，
 * 原因按 'unknown' 处理（规格 wire-protocol「原因不在列表里」）。
 */
/**
 * 读 UPGRADE_FAILED 错误的 data。reason 不在 UPGRADE_FAIL_REASONS 里、data 不是 {reason: 字符串} 时，原因按 'unknown' 处理
 * （规格 wire-protocol「原因不在列表里」）。
 */
export function parseUpgradeFailedData(data: unknown): { reason: UpgradeFailReason | 'unknown' } {
  const r = upgradeFailedDataSchema.safeParse(data);
  return { reason: r.success ? r.data.reason : 'unknown' };
}

const upgradeFailedDataSchema = z.object({ reason: z.enum(UPGRADE_FAIL_REASONS) });

export function parseSignInFailedData(data: unknown): { reason: SignInFailReason | 'unknown' } {
  const r = signInFailedDataSchema.safeParse(data);
  return { reason: r.success ? r.data.reason : 'unknown' };
}
