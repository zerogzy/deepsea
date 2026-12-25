// 摘自 orca src/main/rate-limits/providers/claude/claude-oauth-credentials.ts、claude-oauth-usage-request.ts、
// claude-usage-window.ts @ cb8c17e9（MIT）
// 改动：只留从 <配置目录>/.credentials.json 读 claudeAiOauth.accessToken（去掉 macOS 钥匙串、刷新 token、套餐信息），
// 请求 oauth/usage 的地址和请求头（去掉代理、重试、Electron 的 HTTP 客户端），five_hour、seven_day 两个窗口的映射
// （百分比、重置时间）。请求函数可以注入（测试用录制的回应），失败归成四种原因（p2-manager design.md 决策 13）。
// 百分比先取 utilization_precise（有就更精确），没有时取 utilization（orca 取的就是它）、再取 used_percentage。
// 注意录制 quota.json 里 utilization 为 0 是脱敏规则换出来的，不是 claude 的真实回应，不能据此认为真实回应的 utilization 不可用。
//
// access token 只在内存里组请求头：不进日志、错误信息和返回值。失败原因：
//   401、403 → unauthorized；没有凭据文件或 token → no_credentials；网络错误、超时 → network；
//   其他状态码、不是 JSON、缺窗口 → bad_response。
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { QuotaError, QuotaWindow } from '@deepsea/protocol';

export const QUOTA_URL = 'https://api.anthropic.com/api/oauth/usage';
/** 额度请求的期限。 */
export const QUOTA_TIMEOUT_MS = 15_000;
// orca 的请求头
const BETA_HEADER = 'oauth-2025-04-20';
const USER_AGENT = 'claude-code/2.1.0';

/** 额度请求的响应：只用到状态码和 JSON 正文。 */
export interface QuotaResponse {
  status: number;
  json(): Promise<unknown>;
}

/** 发额度请求（默认用全局 fetch）。测试注入录制的回应。 */
export type QuotaFetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<QuotaResponse>;

export type QuotaResult =
  | { quota: { fiveHour: QuotaWindow; sevenDay: QuotaWindow }; quotaError: null }
  | { quota: null; quotaError: QuotaError };

const realFetch: QuotaFetch = (url, init) => fetch(url, { method: 'GET', headers: init.headers, signal: init.signal });

/** 读 access token；文件没有、不是 JSON、没有 token 时返回 null。 */
export async function readAccessToken(configDir: string): Promise<string | null> {
  let raw: string;
  try {
    raw = await readFile(path.join(configDir, '.credentials.json'), 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw.replace(/^﻿/, ''));
    const oauth = (parsed as { claudeAiOauth?: { accessToken?: unknown } } | null)?.claudeAiOauth;
    const token = oauth?.accessToken;
    return typeof token === 'string' && token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

/** orca parseClaudeUsageResetTimestamp：数字按秒或毫秒（1e10 为界），字符串按数字或日期解析；返回 ISO 时间或 null。 */
function resetsAtOf(value: unknown): string | null {
  let ms: number | null = null;
  if (typeof value === 'number' && Number.isFinite(value)) ms = value > 10_000_000_000 ? value : value * 1000;
  else if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) ms = n > 10_000_000_000 ? n : n * 1000;
    else {
      const t = new Date(value).getTime();
      ms = Number.isNaN(t) ? null : t;
    }
  }
  if (ms === null) return null;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** 一个窗口：百分比依次取 utilization_precise、utilization、used_percentage，都不是有限的非负数时返回 null。 */
export function mapWindow(raw: unknown): QuotaWindow | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const w = raw as Record<string, unknown>;
  const candidates = [w.utilization_precise, w.utilization, w.used_percentage];
  const percent = candidates.find((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0);
  if (percent === undefined) return null;
  return { percent, resetsAt: resetsAtOf(w.resets_at) };
}

/** 查一次额度（见文件头）。 */
export async function checkQuota(configDir: string, fetchQuota: QuotaFetch = realFetch, timeoutMs = QUOTA_TIMEOUT_MS): Promise<QuotaResult> {
  const token = await readAccessToken(configDir);
  if (token === null) return { quota: null, quotaError: 'no_credentials' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  let res: QuotaResponse;
  try {
    res = await fetchQuota(QUOTA_URL, {
      headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': BETA_HEADER, 'User-Agent': USER_AGENT },
      signal: controller.signal,
    });
  } catch {
    clearTimeout(timer);
    return { quota: null, quotaError: 'network' };
  }
  try {
    if (res.status === 401 || res.status === 403) return { quota: null, quotaError: 'unauthorized' };
    if (res.status < 200 || res.status >= 300) return { quota: null, quotaError: 'bad_response' };
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      return { quota: null, quotaError: controller.signal.aborted ? 'network' : 'bad_response' };
    }
    const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
    const fiveHour = mapWindow(b.five_hour);
    const sevenDay = mapWindow(b.seven_day);
    if (fiveHour === null || sevenDay === null) return { quota: null, quotaError: 'bad_response' };
    return { quota: { fiveHour, sevenDay }, quotaError: null };
  } finally {
    clearTimeout(timer);
  }
}
