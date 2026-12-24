// 场景测试（集成层，只在 Windows 上收集）：public-entry / 公网入口的状态和原因。
// 依据：openspec/changes/p3b-vm-access/specs/public-entry/spec.md「公网入口的状态和原因」（frps 不在、frps 恢复、token 不对）；
//       design.md 决策 7「状态」（每 10 秒读 frpc 的状态接口；disconnected 时原因取 frpc 最近一条 [W]/[E] 日志；
//       frpc 配置 loginFailExit = false，frps 恢复后自己重连）；tasks.md 15.3。
//
// 「frps 恢复」用默认的读状态间隔（不注入 statusIntervalMs），按规格的 30 秒从起 frps 那一刻算；另两个注入 FAST_STATUS_MS。
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { STATUS_POLL_MS } from '../../../src/frp/status.ts';
import {
  assertVendorBinaries,
  CONNECT_DEADLINE_MS,
  enableBody,
  FRP_TOKEN,
  freePort,
  FINAL_SWEEP_MS,
  frpcPidsOf,
  killLeftoverFrpc,
  killLeftoverKnownFrpc,
  mustPut,
  OTHER_FRP_TOKEN,
  startFrps,
  startPeManager,
  stillAlive,
  stopAllFrps,
  waitFrpcProcess,
  waitView,
} from './frp-helpers.ts';

/** 规格：frps 恢复后状态在 30 秒内变为 connected。 */
const RECOVER_DEADLINE_MS = 30_000;
/** 用默认间隔时等到 disconnected 的期限：两个读状态周期，再加起 frpc 的时间。 */
const DEFAULT_DISCONNECTED_DEADLINE_MS = 2 * STATUS_POLL_MS + 10_000;
const TEST_TIMEOUT_MS = 120_000;

let tm: TestManager | undefined;
afterEach(async () => {
  const frpcPids = frpcPidsOf(tm);
  try {
    await tm?.stop();
  } finally {
    tm = undefined;
    await stopAllFrps();
  }
  const leftover = await killLeftoverKnownFrpc(frpcPids);
  expect(leftover, '管理端关闭后不应还有它起的 frpc（已按 PID 结束）').toBe(0);
});

afterAll(async () => {
  const leftover = await killLeftoverFrpc();
  expect(leftover, '整个文件跑完后不应还有本进程起的 frpc（已按 PID 结束）').toBe(0);
}, FINAL_SWEEP_MS);

beforeAll(async () => {
  await assertVendorBinaries();
});

describe('public-entry / 公网入口的状态和原因 / frps 不在', () => {
  test('启用公网入口时 frps 没有在跑：状态为 disconnected，带一条不为空的原因，frpc 进程还在', async () => {
    const frpsPort = await freePort(); // 要来的端口上没有人监听
    const remotePort = await freePort();
    const { m, s } = await startPeManager();
    tm = m;
    await mustPut(s, enableBody(frpsPort, remotePort));
    const p = await waitFrpcProcess(m, CONNECT_DEADLINE_MS);
    const v = await waitView(s, (x) => x.status === 'disconnected' && typeof x.reason === 'string' && x.reason.trim() !== '', 'disconnected 且带原因', CONNECT_DEADLINE_MS);
    expect(v.reason!.length).toBeGreaterThan(0);
    expect(await stillAlive(p), 'frps 不在时 frpc 不退出（loginFailExit = false）').toBe(true);
  }, TEST_TIMEOUT_MS);
});

describe('public-entry / 公网入口的状态和原因 / frps 恢复', () => {
  test('状态是 disconnected，这时把 frps 启动起来：不做任何操作，状态在 30 秒内变为 connected（默认读状态间隔）', async () => {
    const frpsPort = await freePort();
    const remotePort = await freePort();
    const { m, s } = await startPeManager({ statusIntervalMs: null });
    tm = m;
    await mustPut(s, enableBody(frpsPort, remotePort));
    const p = await waitFrpcProcess(m, CONNECT_DEADLINE_MS);
    await waitView(s, (x) => x.status === 'disconnected', '前提：disconnected', DEFAULT_DISCONNECTED_DEADLINE_MS);

    const started = Date.now();
    await startFrps({ token: FRP_TOKEN, bindPort: frpsPort });
    await waitView(s, (x) => x.status === 'connected', 'frps 恢复后 connected', RECOVER_DEADLINE_MS - (Date.now() - started));
    expect(Date.now() - started).toBeLessThanOrEqual(RECOVER_DEADLINE_MS);
    // frpc 自己重连，管理端没有重启它
    expect(await stillAlive(p)).toBe(true);
  }, TEST_TIMEOUT_MS);
});

describe('public-entry / 公网入口的状态和原因 / token 不对', () => {
  test('管理员填的 token 和 frps 的不一样：状态为 disconnected，原因里没有任何一方的 token', async () => {
    const frps = await startFrps({ token: FRP_TOKEN });
    const remotePort = await freePort();
    const { m, s } = await startPeManager();
    tm = m;
    await mustPut(s, enableBody(frps.bindPort, remotePort, OTHER_FRP_TOKEN));
    await waitFrpcProcess(m, CONNECT_DEADLINE_MS);
    const v = await waitView(s, (x) => x.status === 'disconnected' && typeof x.reason === 'string' && x.reason.trim() !== '', 'disconnected 且带原因', CONNECT_DEADLINE_MS);
    expect(v.reason).not.toContain(FRP_TOKEN);
    expect(v.reason).not.toContain(OTHER_FRP_TOKEN);
    expect(JSON.stringify(v)).not.toContain(FRP_TOKEN);
    expect(JSON.stringify(v)).not.toContain(OTHER_FRP_TOKEN);
  }, TEST_TIMEOUT_MS);
});
