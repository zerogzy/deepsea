// 后台授权的逻辑（p2-manager design.md 决策 12；tasks 11.6）：中转端结果的映射表、VM 状态的检查顺序、
// 不合格的 code 和链接不发给中转端、日志里没有 code 和链接。中转端用假的 requestAgent。
import { describe, expect, test } from 'vitest';
import { rpcError } from '@deepsea/protocol';
import { SignInOps, resultError } from '../src/agent-ops/sign-in.ts';
import type { SignInOpsDeps } from '../src/agent-ops/sign-in.ts';
import type { Gateway } from '../src/gateway.ts';
import type { VmRow } from '../src/store/index.ts';
import { createFakeClock } from '../../packages/test-kit/src/index.ts';

const LINK = 'https://claude.ai/oauth/authorize?deepsea-test-query-secret';
const CODE = 'AbCdEfGhIj#KlMnOpQrSt';

function row(over: Partial<VmRow> = {}): VmRow {
  return {
    id: 'vm-000000000001',
    name: 'vm-a',
    state: 'awaiting_auth',
    createFailed: null,
    destroying: false,
    assignedTo: null,
    assignedUsername: null,
    ...over,
  } as VmRow;
}

interface Call {
  method: string;
  params: unknown;
}

function setup(vm: VmRow | undefined, answer: (method: string) => Awaited<ReturnType<Gateway['requestAgent']>>, online = true) {
  const calls: Call[] = [];
  const signed: string[] = [];
  const after: string[] = [];
  const seq: string[] = [];
  const logs: string[] = [];
  const log = (event: string, fields?: Record<string, unknown>) => logs.push(JSON.stringify({ event, fields }));
  const clock = createFakeClock();
  const deps: SignInOpsDeps = {
    get: (id) => (vm !== undefined && id === vm.id ? vm : undefined),
    isOnline: () => online,
    signedIn: (id) => {
      signed.push(id);
      seq.push('signedIn');
    },
    onSignedIn: (id) => {
      after.push(id);
      seq.push('onSignedIn');
    },
    clock,
    logger: { info: log, warn: log, error: log } as unknown as SignInOpsDeps['logger'],
  };
  const ops = new SignInOps(deps);
  ops.attach((async (_agent: string, method: string, params: unknown) => {
    calls.push({ method, params });
    return answer(method);
  }) as Gateway['requestAgent']);
  return { ops, calls, signed, after, seq, logs, clock };
}

const ok = (result: unknown) => ({ ok: true, result }) as never;
const signInFailed = (reason: unknown) => ({ ok: false, error: 'rpc', rpc: rpcError('SIGN_IN_FAILED', 'x', { reason }) }) as never;

describe('中转端结果的映射', () => {
  test('决策 12 的表', () => {
    for (const reason of ['code_rejected', 'incomplete_code', 'not_started', 'timeout', 'cancelled']) {
      expect(resultError(signInFailed(reason)), reason).toEqual({ ok: false, status: 409, error: reason });
    }
    expect(resultError(signInFailed('no_link'))).toEqual({ ok: false, status: 502, error: 'no_link' });
    expect(resultError(signInFailed('whatever'))).toEqual({ ok: false, status: 409, error: 'sign_in_failed' });
    expect(resultError({ ok: false, error: 'rpc', rpc: rpcError('SIGN_IN_FAILED', 'x') } as never)).toEqual({ ok: false, status: 409, error: 'sign_in_failed' });
    expect(resultError({ ok: false, error: 'rpc', rpc: rpcError('BAD_REQUEST', 'x') } as never)).toEqual({ ok: false, status: 409, error: 'sign_in_failed' });
    expect(resultError({ ok: false, error: 'agent_offline' })).toEqual({ ok: false, status: 409, error: 'agent_offline' });
    expect(resultError({ ok: false, error: 'timeout' })).toEqual({ ok: false, status: 504, error: 'agent_timeout' });
    expect(resultError({ ok: false, error: 'bad_result' })).toEqual({ ok: false, status: 502, error: 'bad_agent_result' });
  });
});

describe('start', () => {
  test('VM 的检查：不存在 404、已销毁、建失败、正在销毁、不在线，都不发请求', async () => {
    const cases: Array<[VmRow | undefined, boolean, number, string]> = [
      [undefined, true, 404, 'not_found'],
      [row({ state: 'destroyed' }), true, 409, 'destroyed'],
      [row({ createFailed: 'timeout', state: 'creating' }), true, 409, 'create_failed'],
      [row({ destroying: true, state: 'assigned' }), true, 409, 'destroying'],
      [row(), false, 409, 'agent_offline'],
    ];
    for (const [vm, online, status, error] of cases) {
      const s = setup(vm, () => ok({ url: LINK }), online);
      expect(await s.ops.start('vm-000000000001', 1), error).toEqual({ ok: false, status, error });
      expect(s.calls, error).toEqual([]);
    }
  });

  test('合格的链接：200，expiresAt 是 10 分钟后；已分配的带 assigned_vm，没分配的不带', async () => {
    const s = setup(row(), () => ok({ url: LINK }));
    const r = await s.ops.start('vm-000000000001', 1);
    expect(r).toEqual({ ok: true, body: { url: LINK, expiresAt: new Date(s.clock.now() + 600_000).toISOString() } });
    const a = setup(row({ state: 'assigned', assignedTo: 3 }), () => ok({ url: LINK }));
    const ra = await a.ops.start('vm-000000000001', 1);
    expect(ra.ok && ra.body.warning).toBe('assigned_vm');
  });

  test('不合格的链接：502 bad_link，响应里没有它，发 agent.signIn.cancel', async () => {
    const s = setup(row(), (m) => (m === 'agent.signIn.start' ? ok({ url: 'https://claude.ai.example.invalid/oauth/authorize?deepsea-test-query-secret' }) : ok({})));
    const r = await s.ops.start('vm-000000000001', 1);
    expect(r).toEqual({ ok: false, status: 502, error: 'bad_link' });
    expect(JSON.stringify(r)).not.toContain('deepsea-test-query-secret');
    expect(s.calls.map((c) => c.method)).toEqual(['agent.signIn.start', 'agent.signIn.cancel']);
    expect(s.logs.join('\n')).not.toContain('deepsea-test-query-secret');
  });
});

describe('submit', () => {
  test('code 不合格（类型、空、空白、控制字符、过长）回 400 bad_code，不含 # 回 400 incomplete_code，都不发请求', async () => {
    const s = setup(row(), () => ok({}));
    for (const bad of [undefined, 1, '', 'Ab cd#ef', 'Ab\ncd#ef', 'Ab\x00#', `#${'x'.repeat(4096)}`]) {
      expect(await s.ops.submit('vm-000000000001', bad, 1), JSON.stringify(bad)).toEqual({ ok: false, status: 400, error: 'bad_code' });
    }
    expect(await s.ops.submit('vm-000000000001', 'AbCdEf0123456789', 1)).toEqual({ ok: false, status: 400, error: 'incomplete_code' });
    expect(s.calls).toEqual([]);
  });

  test('成功：状态改过（signedIn）之后才调 onSignedIn；日志里没有 code', async () => {
    const s = setup(row(), () => ok({}));
    const r = await s.ops.submit('vm-000000000001', CODE, 1);
    expect(r).toEqual({ ok: true, body: {} });
    expect(s.calls).toEqual([{ method: 'agent.signIn.submit', params: { code: CODE } }]);
    expect(s.signed).toEqual(['vm-000000000001']);
    expect(s.after).toEqual(['vm-000000000001']);
    expect(s.seq).toEqual(['signedIn', 'onSignedIn']);
    expect(s.logs.join('\n')).not.toContain(CODE);
  });

  test('失败时不改状态', async () => {
    const s = setup(row(), () => signInFailed('code_rejected'));
    expect(await s.ops.submit('vm-000000000001', CODE, 1)).toEqual({ ok: false, status: 409, error: 'code_rejected' });
    expect(s.signed).toEqual([]);
    expect(s.after).toEqual([]);
  });
});

describe('cancel', () => {
  test('不存在 404、已销毁 409、不在线 409；在线时发 agent.signIn.cancel', async () => {
    expect(await setup(undefined, () => ok({})).ops.cancel('vm-000000000001', 1)).toEqual({ ok: false, status: 404, error: 'not_found' });
    expect(await setup(row({ state: 'destroyed' }), () => ok({})).ops.cancel('vm-000000000001', 1)).toEqual({ ok: false, status: 409, error: 'destroyed' });
    expect(await setup(row(), () => ok({}), false).ops.cancel('vm-000000000001', 1)).toEqual({ ok: false, status: 409, error: 'agent_offline' });
    const s = setup(row(), () => ok({}));
    expect(await s.ops.cancel('vm-000000000001', 1)).toEqual({ ok: true, body: {} });
    expect(s.calls.map((c) => c.method)).toEqual(['agent.signIn.cancel']);
  });
});
