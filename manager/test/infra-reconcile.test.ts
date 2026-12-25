// 单元测试：和 Hyper-V 核对时库在变（manager/src/infra/reconcile.ts；p3b-vm-access 审查意见 F11）。
// 依据：openspec/changes/p3b-vm-access/specs/hyperv-provider/spec.md「和 Hyper-V 对不上时只告警」；design.md 决策 4。
//
// 核对要逐台 await provider.state，最后 await listVms，期间可能有 VM 新建或销毁。这里用可控的假 provider（每个调用
// 由测试放行），在调用停住时改库，断言不误报 vm_orphan、vm_missing。库是真的（临时目录里的 SQLite），时钟是假时钟。
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { createFakeClock, makeTempDir } from '../../packages/test-kit/src/index.ts';
import { createReconciler, RECONCILE_READY_POLL_MS } from '../src/infra/reconcile.ts';
import { createLogger } from '../src/log.ts';
import { openStore } from '../src/store/index.ts';
import type { Store } from '../src/store/index.ts';
import type { VmPowerState, VmProvider } from '../src/vm/provider.ts';

const opened: Store[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) s.close();
});

function open(): Store {
  const s = openStore(path.join(makeTempDir('reconcile'), 'deepsea.db'));
  opened.push(s);
  return s;
}

/** 在库里放一台已建好的 VM（有 providerData）。 */
function addVm(store: Store, id: string): void {
  store.vms.insert({ id, name: id, cpuCount: 2, memoryMib: 4096, diskGib: 32, state: 'ready', agentTokenHash: `hash-${id}`, createdAt: 1 });
  store.vms.update(id, { providerData: { v: 1, name: `deepsea-${id}`, vlan: 2 } });
}

interface Gate<T> {
  /** 调用到了（停住了）。 */
  reached: Promise<void>;
  release(value: T): void;
}

/** 可控的假 provider：state、listVms 每次调用都停住，由测试按 vmId / 调用放行。 */
function controlledProvider(): {
  provider: VmProvider;
  state(vmId: string): Gate<VmPowerState>;
  list(): Gate<Array<{ name: string; vmId: string }>>;
} {
  const stateGates = new Map<string, { reached: () => void; value: Promise<VmPowerState> }>();
  const stateHandles = new Map<string, Gate<VmPowerState>>();
  let listGate: { reached: () => void; value: Promise<Array<{ name: string; vmId: string }>> } | undefined;
  let listHandle: Gate<Array<{ name: string; vmId: string }>> | undefined;
  const makeGate = <T>(): { gate: Gate<T>; reached: () => void; value: Promise<T> } => {
    let release!: (v: T) => void;
    let reached!: () => void;
    const value = new Promise<T>((r) => (release = r));
    const reachedP = new Promise<void>((r) => (reached = r));
    return { gate: { reached: reachedP, release }, reached, value };
  };
  const unsupported = async (): Promise<never> => {
    throw new Error('not used in this test');
  };
  const provider: VmProvider = {
    create: unsupported,
    ejectSeed: unsupported,
    restart: unsupported,
    destroy: unsupported,
    async state(vmId) {
      const g = stateGates.get(vmId);
      if (g === undefined) throw new Error(`测试没有准备 ${vmId} 的 state`);
      g.reached();
      return g.value;
    },
    async listVms() {
      if (listGate === undefined) throw new Error('测试没有准备 listVms');
      listGate.reached();
      return listGate.value;
    },
    readiness: () => ({ ok: true }),
  };
  return {
    provider,
    state(vmId) {
      const h = stateHandles.get(vmId);
      if (h !== undefined) return h;
      const { gate, reached, value } = makeGate<VmPowerState>();
      stateGates.set(vmId, { reached, value });
      stateHandles.set(vmId, gate);
      return gate;
    },
    list() {
      if (listHandle !== undefined) return listHandle;
      const { gate, reached, value } = makeGate<Array<{ name: string; vmId: string }>>();
      listGate = { reached, value };
      listHandle = gate;
      return gate;
    },
  };
}

function setup(): { store: Store; ctl: ReturnType<typeof controlledProvider>; tick: () => Promise<void> } {
  const store = open();
  const ctl = controlledProvider();
  const reconciler = createReconciler({ store, clock: createFakeClock(), logger: createLogger(() => {}), provider: ctl.provider });
  return { store, ctl, tick: () => reconciler.tick() };
}

const kinds = (store: Store, kind: string): unknown[] => store.alerts.list({ limit: 100 }).filter((a) => a.kind === kind);

describe('hyperv-provider / 和 Hyper-V 对不上时只告警：核对期间库在变（审查意见 F11）', () => {
  test('核对期间新建的 VM 出现在 listVms 里：不告 vm_orphan', async () => {
    const { store, ctl, tick } = setup();
    addVm(store, 'vm-aaaaaaaaaaaa');
    const sa = ctl.state('vm-aaaaaaaaaaaa');
    const list = ctl.list();
    const t = tick();
    await sa.reached;
    // 核对停在查第一台的状态时，新建了一台（库里先插记录，再在 Hyper-V 上建出来）
    addVm(store, 'vm-bbbbbbbbbbbb');
    sa.release('running');
    await list.reached;
    list.release([
      { name: 'deepsea-vm-aaaaaaaaaaaa', vmId: 'vm-aaaaaaaaaaaa' },
      { name: 'deepsea-vm-bbbbbbbbbbbb', vmId: 'vm-bbbbbbbbbbbb' },
    ]);
    await t;
    expect(kinds(store, 'vm_orphan'), '新建的 VM 不是孤儿').toEqual([]);
  });

  test('核对期间销毁的 VM 查到 missing：不告 vm_missing', async () => {
    const { store, ctl, tick } = setup();
    addVm(store, 'vm-aaaaaaaaaaaa');
    const sa = ctl.state('vm-aaaaaaaaaaaa');
    const list = ctl.list();
    const t = tick();
    await sa.reached;
    // 查状态期间它被销毁了（Hyper-V 上删掉，库里标 destroyed）
    store.vms.update('vm-aaaaaaaaaaaa', { state: 'destroyed', destroyedAt: 2, providerData: null });
    sa.release('missing');
    await list.reached;
    list.release([]);
    await t;
    expect(kinds(store, 'vm_missing'), '已销毁的 VM 不告 vm_missing').toEqual([]);
  });

  test('核对期间开始销毁（destroying）的 VM 查到 missing：不告 vm_missing', async () => {
    const { store, ctl, tick } = setup();
    addVm(store, 'vm-aaaaaaaaaaaa');
    const sa = ctl.state('vm-aaaaaaaaaaaa');
    const list = ctl.list();
    const t = tick();
    await sa.reached;
    store.vms.update('vm-aaaaaaaaaaaa', { destroying: true });
    sa.release('missing');
    await list.reached;
    list.release([]);
    await t;
    expect(kinds(store, 'vm_missing'), '正在销毁的 VM 不告 vm_missing').toEqual([]);
  });

  test('listVms 期间新建的 VM 出现在列表里：不告 vm_orphan', async () => {
    const { store, ctl, tick } = setup();
    const list = ctl.list();
    const t = tick();
    await list.reached;
    // 列表还没回来时库里插了新记录，Hyper-V 上也建出来了，列表里有它
    addVm(store, 'vm-bbbbbbbbbbbb');
    list.release([{ name: 'deepsea-vm-bbbbbbbbbbbb', vmId: 'vm-bbbbbbbbbbbb' }]);
    await t;
    expect(kinds(store, 'vm_orphan'), '新建的 VM 不是孤儿').toEqual([]);
  });

  test('listVms 期间销毁完的 VM 还在列表里：不告 vm_orphan', async () => {
    const { store, ctl, tick } = setup();
    addVm(store, 'vm-aaaaaaaaaaaa');
    const sa = ctl.state('vm-aaaaaaaaaaaa');
    const list = ctl.list();
    sa.release('running');
    const t = tick();
    await list.reached;
    // 列表是在它被删之前取的，回来时库里已经是 destroyed
    store.vms.update('vm-aaaaaaaaaaaa', { state: 'destroyed', destroyedAt: 2, providerData: null });
    list.release([{ name: 'deepsea-vm-aaaaaaaaaaaa', vmId: 'vm-aaaaaaaaaaaa' }]);
    await t;
    expect(kinds(store, 'vm_orphan'), '刚销毁的 VM 不是孤儿').toEqual([]);
  });

  test('对照：真的没有记录的 VM 仍告 vm_orphan，真的不见了的 VM 仍告 vm_missing', async () => {
    const { store, ctl, tick } = setup();
    addVm(store, 'vm-aaaaaaaaaaaa');
    ctl.state('vm-aaaaaaaaaaaa').release('missing');
    ctl.list().release([{ name: 'deepsea-vm-ffffffffffff', vmId: 'vm-ffffffffffff' }]);
    await tick();
    expect(kinds(store, 'vm_missing')).toHaveLength(1);
    expect(kinds(store, 'vm_orphan')).toHaveLength(1);
  });
});

/** 让出几轮事件循环：停住的调用之后能跑的都跑完。 */
async function yieldLoop(n = 10): Promise<void> {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
}

describe('核对的关闭（审查意见 F12）', () => {
  test('关闭时等正在跑的核对结束；之后的结果不写库、不再列 VM', async () => {
    const store = open();
    const ctl = controlledProvider();
    let listCalled = false;
    const listVms = ctl.provider.listVms!;
    ctl.provider.listVms = () => {
      listCalled = true;
      return listVms();
    };
    const reconciler = createReconciler({ store, clock: createFakeClock(), logger: createLogger(() => {}), provider: ctl.provider });
    addVm(store, 'vm-aaaaaaaaaaaa');
    const sa = ctl.state('vm-aaaaaaaaaaaa');
    const t = reconciler.tick();
    await sa.reached;

    let closeDone = false;
    const closing = Promise.resolve(reconciler.close()).then(() => {
      closeDone = true;
    });
    await yieldLoop();
    expect(closeDone, '核对还停在查状态：关闭要等它').toBe(false);

    sa.release('missing');
    await closing;
    await t;
    expect(kinds(store, 'vm_missing'), '关闭之后查到的结果不写库').toEqual([]);
    expect(listCalled, '关闭之后不再列 VM').toBe(false);
  });

  test('定时触发的核对出错时接住、记日志，不留下未处理的 rejection', async () => {
    const store = open();
    const clock = createFakeClock();
    const events: string[] = [];
    const logger = { info: (e: string) => events.push(e), warn: (e: string) => events.push(e), error: (e: string) => events.push(e) };
    const provider: VmProvider = {
      ...controlledProvider().provider,
      listVms: async () => {
        throw new Error('not reached');
      },
    };
    // 库读不了（比如关闭的先后不对时库已经关了）：核对一开始读库就抛错
    store.close();
    opened.splice(opened.indexOf(store), 1);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const reconciler = createReconciler({ store, clock, logger, provider });
      reconciler.start();
      await clock.advanceAsync(RECONCILE_READY_POLL_MS);
      await yieldLoop();
      expect(unhandled, '没有未处理的 rejection').toEqual([]);
      expect(events, '记了一条核对失败的日志').toContain('reconcile_failed');
      await reconciler.close();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
