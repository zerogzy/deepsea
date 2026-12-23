// 场景测试：sub-accounts / 连接票据（换票据的 HTTP 接口部分）
// 依据：openspec/changes/p2-manager/specs/sub-accounts/spec.md「连接票据」，design.md 决策 4（moor_tk_，60 秒，只在内存里）、
// 决策 6（ticket 接口），tickets.ts 文件头，tasks.md 6.1 的安全项（票据只在内存里，数据目录下没有 moor_tk_ 原文）。
//
// 本文件只有"还没有 VM"。其余场景放在后面的组：
// - "换到票据"要先分配 VM，放第 7 组；
// - "票据只能用一次""票据过期""管理端重启后旧票据作废"要 WSS 握手，放第 8 组。
import { afterEach, expect, test } from 'vitest';
import { login, ticket } from '../../../../packages/client-core/src/account-api.ts';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { clientRaw, ep, expectNotInDataDir, jsonOf, TICKET_RE } from './helpers.ts';

const PASSWORD = 'moor-test-pass-1';

let mgr: TestManager | undefined;
afterEach(async () => {
  await mgr?.stop();
  mgr = undefined;
});

test('sub-accounts / 连接票据 / 还没有 VM', async () => {
  mgr = await startTestManager();
  await mgr.createSubAccount('alice', PASSWORD);
  const r = await login(ep(mgr), { username: 'alice', password: PASSWORD });
  expect(r.ok).toBe(true);
  if (!r.ok) return;

  const t = await ticket(ep(mgr), r.refreshToken);
  expect(t.ok).toBe(true);
  if (!t.ok) return;
  expect(t.ticket).toMatch(TICKET_RE);
  expect(t.expiresInMs).toBe(60_000);
  expect(t.vm).toBeNull();

  // 原始响应：200，三个字段，vm 为 null，带 Cache-Control: no-store
  const raw = await clientRaw(mgr, '/client/api/ticket', { bearer: r.refreshToken });
  expect(raw.status).toBe(200);
  expect(raw.headers['cache-control']).toBe('no-store');
  const body = jsonOf(raw);
  expect(Object.keys(body ?? {}).sort()).toEqual(['expiresInMs', 'ticket', 'vm']);
  expect(body.vm).toBeNull();
  expect(body.ticket).toMatch(TICKET_RE);
  // 每次换到的票据都不同
  expect(body.ticket).not.toBe(t.ticket);

  // 票据只在内存里：数据目录下找不到原文
  for (const tk of [t.ticket, body.ticket as string]) {
    expectNotInDataDir(mgr, tk, '票据整串');
    expectNotInDataDir(mgr, tk.slice('moor_tk_'.length), '票据去掉前缀的随机部分');
  }
});

test('sub-accounts / 连接票据 / 还没有 VM（请求体可以为空，也可以是 JSON 对象）', async () => {
  // client-api.ts 文件头：没有请求体的接口请求体可以为空，也可以是 JSON 对象
  mgr = await startTestManager();
  await mgr.createSubAccount('alice', PASSWORD);
  const r = await login(ep(mgr), { username: 'alice', password: PASSWORD });
  if (!r.ok) throw new Error(`alice 登录失败：${r.status}`);

  for (const body of [undefined, '{}']) {
    const res = await clientRaw(mgr, '/client/api/ticket', { bearer: r.refreshToken, ...(body === undefined ? {} : { body }) });
    expect(res.status, `请求体 ${body ?? '（空）'}`).toBe(200);
    expect(jsonOf(res)?.vm, `请求体 ${body ?? '（空）'}`).toBeNull();
  }
});
