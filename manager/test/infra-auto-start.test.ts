// 单元测试：自动开机的关闭和出错（manager/src/infra/auto-start.ts；p3b-vm-access 审查意见 F12）。
// 依据：openspec/changes/p3b-vm-access/specs/hyperv-provider/spec.md「已分配的 VM 被关机后自动开机」；design.md 决策 4。
//
// 关闭管理端时可能有一次检查停在 provider.state 上：close() 要等它结束，结束后不再开机、不写库；定时触发的检查出错
// 要接住记日志。provider 是可控的假实现（state 由测试放行），库是真的，时钟是假时钟。
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { createFakeClock, makeTempDir } from '../../packages/test-kit/src/index.ts';
import { AUTO_START_CHECK_MS, AUTO_START_OFFLINE_MS, createAutoStarter } from '../src/infra/auto-start.ts';
import { createLogger } from '../src/log.ts';
import { openStore } from '../src/store/index.ts';
import type { Store } from '../src/store/index.ts';
import type { VmPowerState, VmProvider } from '../src/vm/provider.ts';

const opened: Store[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) s.close();
});

function open(): Store {
  const s = openStore(path.join(makeTempDir('autostart'), 'deepsea.db'));
  opened.push(s);
  return s;
}

/** 让出几轮事件循环：停住的调用之后能跑的都跑完。 */
async function yieldLoop(n = 10): Promise<void> {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
}

/** 库里放一台已分配、离线够久的 VM。 */
function addAssignedVm(store: Store, id: string, lastSeenAt: number): void {
  store.vms.insert({ id, name: id, cpuCount: 2, memoryMib: 4096, diskGib: 32, state: 'assigned', agentTokenHash: `hash-${id}`, createdAt: 1 });
  store.vms.update(id, { providerData: { v: 1, name: `deepsea-${id}`, vlan: 2 }, lastSeenAt });
}

function provider(state: () => Promise<VmPowerState>, starts: string[]): VmProvider {
  const unsupported = async (): Promise<never> => {
    throw new Error('not used in this test');
  };
  return {
    create: unsupported,
    ejectSeed: unsupported,
    restart: unsupported,
    destroy: unsupported,
    state,
    async start(vmId) {
      starts.push(vmId);
    },
  };
}

describe('自动开机的关闭（审查意见 F12）', () => {
  test('关闭时等正在跑的检查结束；之后查到关机也不开机', async () => {
    const store = open();
    const clock = createFakeClock();
    addAssignedVm(store, 'vm-aaaaaaaaaaaa', clock.now() - AUTO_START_OFFLINE_MS - 60_000);
    let release!: (s: VmPowerState) => void;
    let reached!: () => void;
    const reachedP = new Promise<void>((r) => (reached = r));
    const starts: string[] = [];
    const p = provider(
      () =>
        new Promise<VmPowerState>((r) => {
          release = r;
          reached();
        }),
      starts,
    );
    const auto = createAutoStarter({ store, clock, logger: createLogger(() => {}), provider: p, isOnline: () => false });
    const t = auto.tick();
    await reachedP;

    let closeDone = false;
    const closing = Promise.resolve(auto.close()).then(() => {
      closeDone = true;
    });
    await yieldLoop();
    expect(closeDone, '检查还停在查状态：关闭要等它').toBe(false);

    release('stopped');
    await closing;
    await t;
    expect(starts, '关闭之后不开机').toEqual([]);
  });

  test('定时触发的检查出错时接住、记日志，不留下未处理的 rejection', async () => {
    const store = open();
    const clock = createFakeClock();
    const events: string[] = [];
    const logger = { info: (e: string) => events.push(e), warn: (e: string) => events.push(e), error: (e: string) => events.push(e) };
    // 库读不了（比如关闭的先后不对时库已经关了）：检查一开始读库就抛错
    store.close();
    opened.splice(opened.indexOf(store), 1);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const auto = createAutoStarter({ store, clock, logger, provider: provider(async () => 'running', []), isOnline: () => false });
      auto.start();
      await clock.advanceAsync(AUTO_START_CHECK_MS);
      await yieldLoop();
      expect(unhandled, '没有未处理的 rejection').toEqual([]);
      expect(events, '记了一条检查失败的日志').toContain('auto_start_failed_tick');
      await auto.close();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
