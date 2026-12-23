// 假的建 VM 接口（p2-manager design.md 决策 18）：实现 manager/src/vm/provider.ts 的 VmProvider，不建任何真的 VM。
//
//   const provider = createFakeProvider();
//   startTestManager({ provider });
//   provider.calls                       // 每次调用：方法名和参数，按调用顺序
//   provider.agentToken(vmId)            // create 时截下的接入凭据原文，交给 startTestAgent
//   provider.failNext('destroy')         // 只让下一次 destroy 失败（抛 FakeProviderError）
//   const h = provider.hold('create');   // 下一次 create 停住：await h.reached 等到它被调用，h.release() 放行
//
// 用 hold 不用延时赛跑（docs/lessons.md）。create 返回的 providerData 是 { fakeVmId }，以后每次调用传回时原样记下。
// state 默认 running，destroy 成功后为 missing；setState 可以改。
import type { VmCreateSpec, VmPowerState, VmProvider } from '../../../manager/src/vm/provider.ts';

export type FakeProviderMethod = 'create' | 'ejectSeed' | 'restart' | 'destroy' | 'state';

export interface FakeProviderCall {
  method: FakeProviderMethod;
  vmId: string;
  /** create 时的参数（agentToken 在这里，也可以用 agentToken(vmId) 取）。 */
  spec?: VmCreateSpec;
  /** 其余方法收到的 providerData。 */
  providerData?: unknown;
}

/** failNext 让调用抛出的错误。 */
export class FakeProviderError extends Error {
  constructor(method: FakeProviderMethod) {
    super(`fake provider: ${method} failed`);
    this.name = 'FakeProviderError';
  }
}

export interface FakeProviderHold {
  /** 被 hold 的那次调用开始时完成。 */
  readonly reached: Promise<FakeProviderCall>;
  /** 放行：那次调用继续往下走（照常成功，或按 failNext 失败）。 */
  release(): void;
}

export interface FakeProvider extends VmProvider {
  readonly calls: FakeProviderCall[];
  /** create 时截下的接入凭据原文；没 create 过时为 undefined。 */
  agentToken(vmId: string): string | undefined;
  /** 只让下一次 method 调用失败。可以叠加：调两次就让接下来两次失败。 */
  failNext(method: FakeProviderMethod): void;
  /** 让下一次 method 调用停住，由测试放行。 */
  hold(method: FakeProviderMethod): FakeProviderHold;
  /** state() 的返回值。 */
  setState(vmId: string, state: VmPowerState): void;
  /** 某个方法被调用的次数。 */
  count(method: FakeProviderMethod, vmId?: string): number;
}

export function createFakeProvider(): FakeProvider {
  const calls: FakeProviderCall[] = [];
  const tokens = new Map<string, string>();
  const states = new Map<string, VmPowerState>();
  const failures = new Map<FakeProviderMethod, number>();
  const holds = new Map<FakeProviderMethod, Array<{ gate: Promise<void>; reached: (c: FakeProviderCall) => void }>>();

  const enter = async (call: FakeProviderCall): Promise<void> => {
    calls.push(call);
    const queue = holds.get(call.method);
    const h = queue?.shift();
    if (h !== undefined) {
      h.reached(call);
      await h.gate;
    }
    const n = failures.get(call.method) ?? 0;
    if (n > 0) {
      failures.set(call.method, n - 1);
      throw new FakeProviderError(call.method);
    }
  };

  return {
    calls,
    agentToken: (vmId) => tokens.get(vmId),
    failNext(method) {
      failures.set(method, (failures.get(method) ?? 0) + 1);
    },
    hold(method) {
      let release!: () => void;
      let reached!: (c: FakeProviderCall) => void;
      const gate = new Promise<void>((r) => (release = r));
      const reachedP = new Promise<FakeProviderCall>((r) => (reached = r));
      const queue = holds.get(method) ?? [];
      queue.push({ gate, reached });
      holds.set(method, queue);
      return { reached: reachedP, release };
    },
    setState(vmId, state) {
      states.set(vmId, state);
    },
    count: (method, vmId) => calls.filter((c) => c.method === method && (vmId === undefined || c.vmId === vmId)).length,

    async create(spec) {
      tokens.set(spec.vmId, spec.agentToken);
      await enter({ method: 'create', vmId: spec.vmId, spec: { ...spec } });
      states.set(spec.vmId, 'running');
      return { providerData: { fakeVmId: spec.vmId } };
    },
    async ejectSeed(vmId, providerData) {
      await enter({ method: 'ejectSeed', vmId, providerData });
    },
    async restart(vmId, providerData) {
      await enter({ method: 'restart', vmId, providerData });
    },
    async destroy(vmId, providerData) {
      await enter({ method: 'destroy', vmId, providerData });
      states.set(vmId, 'missing');
    },
    async state(vmId, providerData) {
      await enter({ method: 'state', vmId, providerData });
      return states.get(vmId) ?? 'missing';
    },
  };
}
