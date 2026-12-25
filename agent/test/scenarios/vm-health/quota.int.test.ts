// 场景测试：vm-health（中转端这一侧）/ 额度
// 依据：openspec/changes/p2-manager/specs/vm-health/spec.md「额度」的"查到额度""额度接口失败"。
// design.md 决策 13（额度由后台计时器维护：启动时先查一次；从 <配置目录>/.credentials.json 读 claudeAiOauth.accessToken，
// 请求 https://api.anthropic.com/api/oauth/usage；five_hour、seven_day 映射成 {percent, resetsAt}；失败原因 401/403 →
// unauthorized，没有凭据 → no_credentials，网络错误 → network，响应不对 → bad_response；token 只在内存里组请求头，
// 不进日志和错误信息；请求函数可以注入，测试用录制的回应）；tasks.md 12.1 清单第 1、2、3 项。
//
// 录制 fixtures/claude-cli/manager/quota.json 是开发 VM 上真实请求一次额度接口的回应（脱敏后）。按 P0 的用户决定
// （archive/2026-12-21-p0-relay-poc/design.md，用量百分比换成 0），里面键名含 utilization、percent 的数值都是 0。
// 规格要的 42%、10% 由 quotaBody42And10() 从它派生，"先取 utilization_precise"用的两字段不同的回应由
// quotaBodyPreciseDiffers() 派生，见那里的注释。
// 测试一律注入请求函数，不连外网。claudeConfigDir 是测试自己的 deepsea-test- 临时目录，里面写假的 .credentials.json。
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { AgentHealth } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { createCliReplay, loadCliRecording, makeTempDir, MANAGER_CLI_FIXTURES_DIR } from '../../../../packages/test-kit/src/index.ts';
import type { QuotaFetch, QuotaResponse } from '../../../src/quota.ts';
import { Cleanups } from '../agent-connection/helpers.ts';
import { expectDiskAndMemory, recordedVersion, setupHealth, versionScript, waitChecked } from './helpers.ts';
import type { HealthEnv } from './helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

/** 注入的假 access token（tasks 12.1 第 1 项）。 */
const FAKE_TOKEN = 'deepsea-test-oauth-token';
const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';

/** 录制 quota.json 的回应正文。 */
function recordedQuotaBody(): Record<string, any> {
  const rec = JSON.parse(readFileSync(path.join(MANAGER_CLI_FIXTURES_DIR, 'quota.json'), 'utf8')) as { status: number; body: Record<string, any> };
  expect(rec.status).toBe(200);
  return rec.body;
}

/**
 * 规格「查到额度」的回应：在录制 quota.json 上改，只把 five_hour、seven_day 两个窗口的已用百分比换成 42 和 10
 * （utilization 和 utilization_precise 两个字段一起换，免得取哪一个都对得上），重置时间和其余字段原样保留。
 */
function quotaBody42And10(): Record<string, any> {
  const body = structuredClone(recordedQuotaBody());
  body.five_hour = { ...body.five_hour, utilization: 42, utilization_precise: 42 };
  body.seven_day = { ...body.seven_day, utilization: 10, utilization_precise: 10 };
  return body;
}

/**
 * 决策 13"先取 utilization_precise"的回应：在录制 quota.json 上改，five_hour、seven_day 的 utilization 为 0，
 * utilization_precise 为 12.5 和 25.5（两字段不同，取错字段就对不上），重置时间和其余字段原样保留。
 */
function quotaBodyPreciseDiffers(): Record<string, any> {
  const body = structuredClone(recordedQuotaBody());
  body.five_hour = { ...body.five_hour, utilization: 0, utilization_precise: 12.5 };
  body.seven_day = { ...body.seven_day, utilization: 0, utilization_precise: 25.5 };
  return body;
}

function jsonResponse(status: number, body: unknown): QuotaResponse {
  return { status, json: () => Promise.resolve(structuredClone(body)) };
}

interface FetchCall {
  url: string;
  headers: Record<string, string>;
}

/** 记下每次调用的请求函数。 */
function recordingFetch(answer: () => Promise<QuotaResponse>): { fetch: QuotaFetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  return {
    calls,
    fetch: (url, init) => {
      calls.push({ url, headers: { ...init.headers } });
      return answer();
    },
  };
}

/** 一个 deepsea-test- 临时的 claude 配置目录，里面写给定内容的 .credentials.json（undefined 时不写）。 */
function configDirWith(credentials: string | undefined): string {
  const dir = makeTempDir('claude-config');
  if (credentials !== undefined) writeFileSync(path.join(dir, '.credentials.json'), credentials);
  return dir;
}

const GOOD_CREDENTIALS = JSON.stringify({ claudeAiOauth: { accessToken: FAKE_TOKEN } });

async function setupQuota(fetchQuota: QuotaFetch, claudeConfigDir: string): Promise<HealthEnv> {
  return setupHealth(cleanups, createCliReplay([versionScript(), loadCliRecording('auth-status')]), {
    claudeConfigDir,
    // 后台检查里的 mcp list 没有录制：回放以 1 退出，connectors 为 null，不影响额度
    health: { background: true, fetchQuota },
  });
}

function quotaChecked(e: HealthEnv): Promise<AgentHealth> {
  return waitChecked(e, (h) => h.quotaCheckedAt, 'quota');
}

/** 请求函数收到的地址和 Authorization 头（tasks 12.1 第 3 项）。 */
function expectRequestedWithToken(calls: FetchCall[]): void {
  expect(calls.length).toBeGreaterThanOrEqual(1);
  for (const c of calls) {
    expect(c.url).toBe(USAGE_URL);
    const auth = Object.entries(c.headers).find(([k]) => k.toLowerCase() === 'authorization')?.[1];
    expect(auth).toBe(`Bearer ${FAKE_TOKEN}`);
  }
}

/** agent.health 的结果、中转端日志、中转端发给管理端的所有帧里都找不到 token 和凭据文件的路径（tasks 12.1 第 1、2 项）。 */
function expectNoToken(e: HealthEnv, h: AgentHealth, configDir: string): void {
  // 前提：中转端确实写了日志，记下了这次额度检查
  expect(e.agent.logs.length).toBeGreaterThan(0);
  const places: Array<[string, string]> = [
    ['agent.health 的结果', JSON.stringify(h)],
    ['中转端日志', JSON.stringify(e.agent.logs)],
    ['中转端发出的帧', JSON.stringify(e.link.conn.frames)],
  ];
  for (const [where, text] of places) {
    expect(text.includes(FAKE_TOKEN), `token 出现在${where}里`).toBe(false);
    expect(text.includes('.credentials.json'), `凭据文件名出现在${where}里`).toBe(false);
    expect(text.includes(JSON.stringify(configDir).slice(1, -1)), `配置目录出现在${where}里`).toBe(false);
  }
}

describe('vm-health / 额度 / 查到额度', () => {
  test('额度接口（录制派生）返回 5 小时 42%、每周 10%：quota.fiveHour.percent 为 42，sevenDay.percent 为 10，各带重置时间；请求发往 oauth/usage，带 Bearer token', async () => {
    const body = quotaBody42And10();
    const { fetch, calls } = recordingFetch(() => Promise.resolve(jsonResponse(200, body)));
    const dir = configDirWith(GOOD_CREDENTIALS);
    const e = await setupQuota(fetch, dir);
    const h = await quotaChecked(e);

    expect(h.quotaError).toBeNull();
    expect(h.quota).not.toBeNull();
    expect(h.quota!.fiveHour.percent).toBe(42);
    expect(h.quota!.sevenDay.percent).toBe(10);
    // 重置时间是录制里的时刻（格式可以规范化，时刻不变）
    expect(h.quota!.fiveHour.resetsAt).not.toBeNull();
    expect(h.quota!.sevenDay.resetsAt).not.toBeNull();
    expect(Date.parse(h.quota!.fiveHour.resetsAt!)).toBe(Date.parse(body.five_hour.resets_at));
    expect(Date.parse(h.quota!.sevenDay.resetsAt!)).toBe(Date.parse(body.seven_day.resets_at));
    expect(Number.isNaN(Date.parse(h.quotaCheckedAt!))).toBe(false);

    expectRequestedWithToken(calls);
    expectNoToken(e, h, dir);
  });

  test('补充（决策 13）：录制派生的回应（utilization 为 0、utilization_precise 为 12.5 和 25.5）：百分比取 utilization_precise', async () => {
    const body = quotaBodyPreciseDiffers();
    // 前提：两个窗口的两个字段确实不同
    expect(body.five_hour.utilization).toBe(0);
    expect(body.five_hour.utilization_precise).toBe(12.5);
    expect(body.seven_day.utilization).toBe(0);
    expect(body.seven_day.utilization_precise).toBe(25.5);
    const { fetch } = recordingFetch(() => Promise.resolve(jsonResponse(200, body)));
    const e = await setupQuota(fetch, configDirWith(GOOD_CREDENTIALS));
    const h = await quotaChecked(e);
    expect(h.quotaError).toBeNull();
    expect(h.quota!.fiveHour.percent).toBe(12.5);
    expect(h.quota!.sevenDay.percent).toBe(25.5);
  });
});

describe('vm-health / 额度 / 额度接口失败', () => {
  test('额度接口返回 401：quota 为 null，quotaError 为 unauthorized；claudeVersion、auth、disk、memory 照常', async () => {
    const { fetch, calls } = recordingFetch(() =>
      Promise.resolve(jsonResponse(401, { type: 'error', error: { type: 'authentication_error', message: 'Invalid bearer token' } })),
    );
    const dir = configDirWith(GOOD_CREDENTIALS);
    const e = await setupQuota(fetch, dir);
    const h = await quotaChecked(e);

    expect(h.quota).toBeNull();
    expect(h.quotaError).toBe('unauthorized');
    expect(h.claudeVersion).toBe(recordedVersion());
    expect(h.auth?.loggedIn).toBe(true);
    expectDiskAndMemory(h);

    expectRequestedWithToken(calls);
    expectNoToken(e, h, dir);
  });
});

describe('vm-health / 额度 / access token 不在日志和错误信息里（tasks 12.1 第 1、2 项）', () => {
  // 每种情况：注入的回应、期望的 quotaError。网络错误和格式不对的那两种，异常信息、正文里故意带上 token，
  // 确认中转端不把它们原样带出来。
  const CASES: Array<{ label: string; answer: () => Promise<QuotaResponse>; quotaError: string | null }> = [
    { label: '成功', answer: () => Promise.resolve(jsonResponse(200, quotaBody42And10())), quotaError: null },
    { label: '401', answer: () => Promise.resolve(jsonResponse(401, { error: { message: `bad token ${FAKE_TOKEN}` } })), quotaError: 'unauthorized' },
    { label: '403', answer: () => Promise.resolve(jsonResponse(403, { error: { message: `forbidden ${FAKE_TOKEN}` } })), quotaError: 'unauthorized' },
    {
      label: '网络错误（异常信息里带着 token）',
      answer: () => Promise.reject(new Error(`connect ECONNREFUSED Authorization: Bearer ${FAKE_TOKEN}`)),
      quotaError: 'network',
    },
    {
      label: '格式不对（窗口是字符串）',
      answer: () => Promise.resolve(jsonResponse(200, { five_hour: FAKE_TOKEN, seven_day: FAKE_TOKEN })),
      quotaError: 'bad_response',
    },
    {
      label: '格式不对（正文不是 JSON，解析异常里带着 token）',
      answer: () => Promise.resolve({ status: 200, json: () => Promise.reject(new SyntaxError(`Unexpected token in ${FAKE_TOKEN}`)) }),
      quotaError: 'bad_response',
    },
    { label: '500', answer: () => Promise.resolve(jsonResponse(500, { error: FAKE_TOKEN })), quotaError: 'bad_response' },
  ];

  for (const c of CASES) {
    test(`${c.label}：quotaError 为 ${String(c.quotaError)}；结果、日志、发出的帧里都找不到 token；凭据文件没被改`, async () => {
      const { fetch, calls } = recordingFetch(c.answer);
      const dir = configDirWith(GOOD_CREDENTIALS);
      const e = await setupQuota(fetch, dir);
      const h = await quotaChecked(e);
      expect(h.quotaError).toBe(c.quotaError);
      expect(h.quota === null).toBe(c.quotaError !== null);
      expectRequestedWithToken(calls);
      expectNoToken(e, h, dir);
      // 凭据文件只读不写（tasks 12.1 第 2 项）
      expect(readFileSync(path.join(dir, '.credentials.json'), 'utf8')).toBe(GOOD_CREDENTIALS);
    });
  }

  test('凭据文件损坏（截断的 JSON，里面有 token 的原文）：quotaError 为 no_credentials，没有发请求；结果、日志里找不到 token；文件没被改', async () => {
    const broken = GOOD_CREDENTIALS.slice(0, -2);
    expect(broken.includes(FAKE_TOKEN)).toBe(true);
    const { fetch, calls } = recordingFetch(() => Promise.resolve(jsonResponse(200, quotaBody42And10())));
    const dir = configDirWith(broken);
    const e = await setupQuota(fetch, dir);
    const h = await quotaChecked(e);
    expect(h.quota).toBeNull();
    expect(h.quotaError).toBe('no_credentials');
    expect(calls).toEqual([]);
    expectNoToken(e, h, dir);
    expect(readFileSync(path.join(dir, '.credentials.json'), 'utf8')).toBe(broken);
  });

  test('没有凭据文件：quotaError 为 no_credentials，没有发请求', async () => {
    const { fetch, calls } = recordingFetch(() => Promise.resolve(jsonResponse(200, quotaBody42And10())));
    const e = await setupQuota(fetch, configDirWith(undefined));
    const h = await quotaChecked(e);
    expect(h.quota).toBeNull();
    expect(h.quotaError).toBe('no_credentials');
    expect(calls).toEqual([]);
  });
});
