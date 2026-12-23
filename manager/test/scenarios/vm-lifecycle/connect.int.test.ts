// 场景测试：vm-lifecycle / 中转端第一次连上、在线状态
// 依据：openspec/changes/p2-manager/specs/vm-lifecycle/spec.md「中转端第一次连上」「在线状态」，design.md 决策 8
// （"中转端连上时"：creating 且没标 createFailed 的转为 awaiting_auth；seed_ejected 为 0 时调 ejectSeed，成功后置 1，失败记
// eject_seed_failed、下次连上再试。"在线状态"：连上时置 online，断开时清掉；last_seen_at 在内存里随收到的帧更新，每 60 秒和
// 断开时写回数据库）。lifecycle.ts 的 agentConnected / agentDisconnected / agentSeen 的注释：ejectSeed 排进 VM 的队列调。
//
// 中转端用原始连接模拟（tm.connectAgent），不起真的中转端。ejectSeed 是异步排队调的，用有期限的轮询等它。
import { afterEach, describe, expect, test } from 'vitest';
import { createFakeClock, startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { AdminClient, TestConnection, TestManager } from '../../../../packages/test-kit/src/index.ts';
import { mustConnectAgent, sleep, waitLogCount } from '../helpers.ts';
import { fakeOf, getVm } from './helpers.ts';

/** 等状态变化（排队的 ejectSeed、断开后的在线状态）的期限。 */
const STATE_DEADLINE_MS = 1500;
/** 断言"没有再调用"时多等的时间：足够让排进队列的调用开始。 */
const NO_CALL_GRACE_MS = 300;

let mgr: TestManager | undefined;
afterEach(async () => {
  await mgr?.stop();
  mgr = undefined;
});

/** 轮询直到 check 为真，超过期限报错。 */
async function until(what: string, check: () => boolean | Promise<boolean>, timeoutMs = STATE_DEADLINE_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`${what} did not happen within ${timeoutMs} ms`);
    await sleep(10);
  }
}

/** 断开中转端，等管理端处理完（agent_offline）。 */
async function dropAgent(m: TestManager, conn: TestConnection): Promise<void> {
  const before = m.logs().filter((e) => e.event === 'agent_offline').length;
  await conn.close();
  await waitLogCount(m, 'agent_offline', before + 1);
}

describe('vm-lifecycle / 中转端第一次连上 / 连上后弹出 seed', () => {
  test('creating 的 VM 的中转端连上：转为 awaiting_auth，ejectSeed 调一次；断开再连上不再调用', async () => {
    mgr = await startTestManager();
    const fake = fakeOf(mgr);
    const s: AdminClient = await mgr.adminSession();
    const { vmId, agentToken } = await mgr.createVm('vm-a');
    // 前提：连上之前是 creating，没调过 ejectSeed
    expect((await getVm(s, vmId)).state).toBe('creating');
    expect(fake.count('ejectSeed', vmId)).toBe(0);

    const first = await mustConnectAgent(mgr, agentToken);
    await until('ejectSeed called', () => fake.count('ejectSeed', vmId) === 1);
    await until('seedEjected', () => mgr!.store.vms.get(vmId)?.seedEjected === true);
    expect((await getVm(s, vmId)).state).toBe('awaiting_auth');

    await dropAgent(mgr, first);
    const second = await mustConnectAgent(mgr, agentToken);
    await until('online again', async () => (await getVm(s, vmId)).online === true);
    await sleep(NO_CALL_GRACE_MS);
    expect(fake.count('ejectSeed', vmId)).toBe(1);
    expect((await getVm(s, vmId)).state).toBe('awaiting_auth');
    expect(second.isOpen).toBe(true);
  });
});

describe('vm-lifecycle / 中转端第一次连上 / 弹出失败', () => {
  test('第一次连上时 ejectSeed 报错：状态已是 awaiting_auth；断开再连上时 ejectSeed 再被调用一次', async () => {
    mgr = await startTestManager();
    const fake = fakeOf(mgr);
    const s = await mgr.adminSession();
    const { vmId, agentToken } = await mgr.createVm('vm-a');
    fake.failNext('ejectSeed');

    const first = await mustConnectAgent(mgr, agentToken);
    await mgr.waitForLog('eject_seed_failed', () => true, STATE_DEADLINE_MS);
    expect(fake.count('ejectSeed', vmId)).toBe(1);
    expect((await getVm(s, vmId)).state).toBe('awaiting_auth');
    expect(mgr.store.vms.get(vmId)?.seedEjected).toBe(false);

    await dropAgent(mgr, first);
    await mustConnectAgent(mgr, agentToken);
    await until('ejectSeed called again', () => fake.count('ejectSeed', vmId) === 2);
    await until('seedEjected', () => mgr!.store.vms.get(vmId)?.seedEjected === true);
    expect((await getVm(s, vmId)).state).toBe('awaiting_auth');
    // 日志不含接入凭据
    expect(mgr.logLines.join('\n')).not.toContain(agentToken);
  });
});

describe('vm-lifecycle / 在线状态 / 中转端断开', () => {
  test('中转端断开后 online 为 false，lastSeenAt 不早于断开前最后一次收到它数据的时间（管理端时钟）', async () => {
    const clock = createFakeClock();
    mgr = await startTestManager({ clock });
    const s = await mgr.adminSession();
    const { vmId, agentToken } = await mgr.createVm('vm-a');

    const conn = await mustConnectAgent(mgr, agentToken);
    await until('online', async () => (await getVm(s, vmId)).online === true);

    // 管理端时钟往前走一段，中转端再发一帧数据（一个没人等的响应，管理端丢弃）。advance 不超过心跳间隔
    clock.advance(5_000);
    const lastDataAt = clock.now();
    conn.send({ ch: 'rpc', id: 'nobody-waits', result: {} });

    await dropAgent(mgr, conn);
    let view: any;
    await until('offline', async () => {
      view = await getVm(s, vmId);
      return view.online === false;
    });
    expect(view.lastSeenAt).not.toBeNull();
    const lastSeen = Date.parse(view.lastSeenAt as string);
    expect(lastSeen).toBeGreaterThanOrEqual(lastDataAt);
    expect(lastSeen).toBeLessThanOrEqual(clock.now());
    // 断开时写回了数据库
    expect(mgr.store.vms.get(vmId)?.lastSeenAt).toBe(lastSeen);
  });
});
