// 场景测试：admin-console / 后台登录不被子账号登录挤占
// 依据：openspec/changes/p3b-vm-access/specs/admin-console/spec.md「后台登录不被子账号登录挤占」；design.md 决策 8「scrypt 并发分开」
// （后台登录和子账号登录各用一个限流器）。
//
// 不靠真的并发压：startTestManager 的 scryptGates 把一边的限流器设成同时 1 个、不排队，再给它一个测试控制的 hold
// （拿到名额以后、算 scrypt 之前等它）。第一个登录请求挂在 hold 里占住名额，第二个就回 503 busy；另一边的限流器不给 hold，照常校验。
// hold 只在 arm() 之后挡住请求：准备阶段（建子账号要登录后台）照常走。用例结束前放行 hold，等第一个请求回 200。
import { afterEach, describe, expect, test } from 'vitest';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { AdminHttpResponse, TestManager } from '../../../../packages/test-kit/src/index.ts';
import { ADDR_A, ADDR_B, ADDR_HOME, loginFrom } from '../sub-accounts/ip-helpers.ts';

const PASSWORD = 'deepsea-test-pass-1';
/** 等第一个请求进到 hold 的期限。 */
const ENTER_WAIT_MS = 3_000;

let mgr: TestManager | undefined;
let releaseAll: (() => void) | undefined;
afterEach(async () => {
  // 断言失败时也放行，免得挂着的请求拖住 stop
  releaseAll?.();
  releaseAll = undefined;
  await mgr?.stop();
  mgr = undefined;
});

/** 测试控制的 hold：arm() 之后进来的请求等 release()；entered 在第一个这样的请求进来时完成。 */
function controlledHold(): { hold: () => Promise<void>; arm: () => void; release: () => void; entered: Promise<void> } {
  let armed = false;
  let onEnter!: () => void;
  const entered = new Promise<void>((r) => (onEnter = r));
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  return {
    hold: () => {
      if (!armed) return Promise.resolve();
      onEnter();
      return gate;
    },
    arm: () => {
      armed = true;
    },
    release,
    entered,
  };
}

async function withDeadline<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${what}：${ms} 毫秒内没等到`)), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

function adminLogin(m: TestManager): Promise<AdminHttpResponse> {
  return m.adminRequest('POST', '/admin/api/login', { body: m.admin });
}

function expectSessionIssued(res: AdminHttpResponse, label: string): void {
  expect(res.status, `${label}：${res.text}`).toBe(200);
  const cookie = res.headers['set-cookie'];
  expect(Array.isArray(cookie) ? cookie.join('\n') : String(cookie ?? ''), `${label}：应签发会话`).not.toBe('');
}

// 用例期限：准备（建子账号要登录后台）、hold 的等待期限和两三次 scrypt 加起来，宿主机有负载时超过默认的 5 秒
describe('admin-console / 后台登录不被子账号登录挤占', { timeout: 15_000 }, () => {
  test('子账号登录排满时管理员照样能登录', async () => {
    const h = controlledHold();
    releaseAll = h.release;
    mgr = await startTestManager({ scryptGates: { sub: { maxConcurrent: 1, maxQueue: 0, hold: h.hold } } });
    await mgr.createSubAccount('alice', PASSWORD);
    h.arm();

    // 第一个子账号登录占住唯一的名额
    const first = loginFrom(mgr, ADDR_HOME, 'alice', PASSWORD);
    await withDeadline(h.entered, ENTER_WAIT_MS, '第一个子账号登录进到 hold');
    // 前提：新的子账号登录回 503 busy
    const busy = await loginFrom(mgr, ADDR_A, 'alice', PASSWORD);
    expect(busy.status, busy.text).toBe(503);
    expect(busy.json?.error).toBe('busy');

    const res = await adminLogin(mgr);
    expectSessionIssued(res, '后台登录');
    // 会话能用
    const cookie = String((res.headers['set-cookie'] as string[] | undefined)?.[0] ?? '').split(';')[0]!;
    expect((await mgr.adminRequest('GET', '/admin/api/me', { cookie })).status).toBe(200);

    h.release();
    const r1 = await first;
    expect(r1.status, r1.text).toBe(200);
  });

  test('后台登录排满时子账号照样能登录', async () => {
    const h = controlledHold();
    releaseAll = h.release;
    mgr = await startTestManager({ scryptGates: { admin: { maxConcurrent: 1, maxQueue: 0, hold: h.hold } } });
    await mgr.createSubAccount('alice', PASSWORD);
    h.arm();

    const first = adminLogin(mgr);
    await withDeadline(h.entered, ENTER_WAIT_MS, '第一个后台登录进到 hold');
    // 前提：新的后台登录回 503 busy
    const busy = await adminLogin(mgr);
    expect(busy.status, busy.text).toBe(503);
    expect(busy.body?.error).toBe('busy');

    const sub = await loginFrom(mgr, ADDR_B, 'alice', PASSWORD);
    expect(sub.status, sub.text).toBe(200);
    expect(typeof sub.json?.refreshToken).toBe('string');

    h.release();
    expectSessionIssued(await first, '第一个后台登录');
  });
});
