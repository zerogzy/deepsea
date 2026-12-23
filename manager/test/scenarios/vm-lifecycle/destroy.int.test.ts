// 场景测试：vm-lifecycle / 收回和删除；每台 VM 的接入凭据 / 用销毁了的 VM 的凭据连接；分配 / 旧的销毁后再分一台；
// gateway-routing / 中转端连接鉴权 / 已销毁的 VM 的凭据；gateway-routing / 分配关系变化时断开 / 收回时
// 依据：openspec/changes/p2-manager/specs/vm-lifecycle/spec.md「收回和删除」「每台 VM 的接入凭据」「分配」，
// specs/gateway-routing/spec.md「中转端连接鉴权」「分配关系变化时断开」；design.md 决策 8（销毁的步骤：confirmName 不对
// 什么都不做 → 标 destroying、从内存分配关系里去掉 → 以 4002 断开使用端 → 在线时发 agent.logout 最多等 30 秒，不在线跳过 →
// 清空凭据哈希、断开中转端 → provider.destroy → 成功转 destroyed，失败保持 destroying 回 502；重试时跳过已做的步骤）、
// 决策 9（agent.logout 以 cid mgr 发，管理端等 30 秒）；api-vms.ts 文件头（POST vms/:id/destroy {confirmName} 的响应）；
// tasks.md 9.1 清单第 5–10 条。
//
// "审计不随 VM 删除"要审计（第 13 组），留到那组。
//
// 中转端多数用原始连接（tm.connectAgent）模拟，测试自己读 agent.logout、自己回，能精确看到先后顺序；
// "收回"另有一个用真实中转端（startTestAgent）加回放的 claude 命令行（录制 auth-logout）的用例，
// "退出登录超时"有一个用录制 auth-logout-hang（命令行一直不退出）的用例和一个原始连接一直不回的用例，管理端都用假时钟走 30 秒。
//
// 每个用例只登录一次后台（tm.createVm、createSubAccount、assign 每次都重新登录，每次一个 scrypt），用 helpers 里的 *As 版本。
import { RESERVED_CID, WS_CLOSE_CODES } from '@moor/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { login, ticket } from '../../../../packages/client-core/src/account-api.ts';
import {
  createCliReplay,
  createFakeClock,
  loadCliRecording,
  loadRecording,
  startTestAgent,
  startTestManager,
} from '../../../../packages/test-kit/src/index.ts';
import type {
  AdminClient,
  AdminHttpResponse,
  CloseInfo,
  FakeProvider,
  ReplayProcess,
  TestAgent,
  TestConnection,
  TestManager,
  TestManagerOptions,
} from '../../../../packages/test-kit/src/index.ts';
import {
  createSubAccountAs,
  createVmAs,
  execResult,
  handshakeOutcome,
  isRequest,
  isResponse,
  mustConnectAgent,
  mustConnectClient,
  sendRpc,
  subWithVmAs,
  within,
} from '../helpers.ts';
import { ep } from '../sub-accounts/helpers.ts';
import { expectError, fakeOf, getVm, ISO_RE } from './helpers.ts';

const PASSWORD = 'moor-test-pass-1';
/** 等连接关闭的期限（本机回环上的关闭握手）。 */
const CLOSE_DEADLINE_MS = 1500;
/** 中转端不在线时，收回请求应当很快回来（不等 30 秒）；假时钟不走，等了就永远回不来。 */
const OFFLINE_DESTROY_DEADLINE_MS = 3000;
/** 管理端等 agent.logout 的时长（规格「收回和删除」：最多等 30 秒）。 */
const LOGOUT_WAIT_MS = 30_000;

let tm: TestManager | undefined;
const agents: TestAgent[] = [];
afterEach(async () => {
  for (const a of agents.splice(0)) await a.close();
  await tm?.stop();
  tm = undefined;
});

/** 起测试管理端，登录一次后台。 */
async function setup(opts: TestManagerOptions = {}): Promise<{ m: TestManager; s: AdminClient; fake: FakeProvider }> {
  const m = await startTestManager(opts);
  tm = m;
  return { m, s: await m.adminSession(), fake: fakeOf(m) };
}

function destroy(s: AdminClient, vmId: string, confirmName: string): Promise<AdminHttpResponse> {
  return s.post(`/admin/api/vms/${vmId}/destroy`, { confirmName });
}

function assign(s: AdminClient, vmId: string, subAccountId: number): Promise<AdminHttpResponse> {
  return s.post(`/admin/api/vms/${vmId}/assign`, { subAccountId });
}

/** 建一台 VM 并置为 ready。 */
async function readyVm(m: TestManager, s: AdminClient, name: string): Promise<string> {
  const { vmId } = await createVmAs(m, s, name);
  m.markReady(vmId);
  return vmId;
}

function closedWithin(c: TestConnection, what: string): Promise<CloseInfo> {
  return within(c.closed, CLOSE_DEADLINE_MS, what);
}

const isLogout = (f: unknown): boolean => isRequest(f) && (f as any).method === 'agent.logout';

/** 子账号登录后换票据，返回 vm。 */
async function ticketVm(m: TestManager, username: string): Promise<{ name: string } | null> {
  const r = await login(ep(m), { username, password: PASSWORD });
  if (!r.ok) throw new Error(`${username} 登录失败：${r.status} ${r.error}`);
  const t = await ticket(ep(m), r.refreshToken);
  if (!t.ok) throw new Error(`${username} 换票据失败：${t.status} ${t.error}`);
  return t.vm;
}

/** alice 分到 vm-a，vm-a 的中转端（原始连接）在线，alice 连着。 */
async function aliceOnline(
  m: TestManager,
  s: AdminClient,
): Promise<{ subId: number; vmId: string; agentToken: string; A: TestConnection; alice: TestConnection }> {
  const x = await subWithVmAs(m, s, 'alice', PASSWORD, 'vm-a');
  const A = await mustConnectAgent(m, x.agentToken);
  const alice = await mustConnectClient(m, await m.loginTicket('alice', PASSWORD));
  return { ...x, A, alice };
}

/** 起真实的测试中转端（claude 命令行用给定的回放），等管理端登记它上线。 */
async function realAgent(m: TestManager, vmId: string, agentToken: string, cli: ReturnType<typeof createCliReplay>): Promise<TestAgent> {
  const online = m.waitForLog('agent_online', (e) => e.agentId === vmId);
  const agent = await startTestAgent(m.agentTarget(agentToken), { claude: loadRecording('single'), cli });
  agents.push(agent);
  await online;
  return agent;
}

describe('vm-lifecycle / 收回和删除 / 收回', () => {
  test('alice 连着 vm-a 时以 confirmName vm-a 收回：alice 以 4002 关闭；中转端先收到 agent.logout，之后连接被关闭；销毁调一次；state 为 destroyed；alice 换票据 vm 为 null', async () => {
    const { m, s, fake } = await setup();
    const { vmId, agentToken, A, alice } = await aliceOnline(m, s);
    const hold = fake.hold('destroy');

    const resP = destroy(s, vmId, 'vm-a');

    // 中转端收到 agent.logout（cid 为 mgr）：这时它的连接还开着，alice 已经（或正在）以 4002 断开
    const req = await A.next(isLogout);
    expect(req.cid).toBe(RESERVED_CID);
    expect(req.params ?? {}).toEqual({});
    expect(A.isOpen).toBe(true);
    expect((await closedWithin(alice, 'alice closed')).code).toBe(WS_CLOSE_CODES.vmReclaimed);
    expect(fake.count('destroy', vmId)).toBe(0);

    // 回 agent.logout 之后，中转端的连接才被关闭
    A.send({ ch: 'rpc', id: req.id, result: {} });
    await closedWithin(A, 'agent closed');

    // 调销毁时凭据已经作废：此刻用它握手回 401
    await hold.reached;
    expect(handshakeOutcome(await m.connectAgent(agentToken))).toEqual({ ok: false, status: 401 });
    hold.release();

    const res = await resP;
    expect(res.status, `error=${String(res.body?.error)}`).toBe(200);
    expect(res.body.state).toBe('destroyed');
    expect(res.body.destroying).toBe(false);
    expect(fake.count('destroy', vmId)).toBe(1);

    const v = await getVm(s, vmId);
    expect(v.state).toBe('destroyed');
    expect(v.destroying).toBe(false);
    expect(v.online).toBe(false);
    expect(v.destroyedAt).toMatch(ISO_RE);
    expect(await ticketVm(m, 'alice')).toBeNull();

    // 接入凭据原文不进日志（tasks.md 9.1 清单第 10 条）
    expect(m.logLines.some((l) => l.includes(agentToken))).toBe(false);
  });

  test('真实中转端（claude 命令行回放录制 auth-logout）：收回时中转端在连着的时候执行了一次 claude auth logout；之后销毁、state 为 destroyed', async () => {
    const { m, s, fake } = await setup();
    const x = await subWithVmAs(m, s, 'alice', PASSWORD, 'vm-a');
    let agent: TestAgent | undefined;
    const connectedAtSpawn: boolean[] = [];
    const cli = createCliReplay([loadCliRecording('auth-logout')], {
      onSpawn: () => connectedAtSpawn.push(agent?.agent.connection.connected ?? false),
    });
    agent = await realAgent(m, x.vmId, x.agentToken, cli);
    const alice = await mustConnectClient(m, await m.loginTicket('alice', PASSWORD));

    const res = await destroy(s, x.vmId, 'vm-a');
    expect(res.status, `error=${String(res.body?.error)}`).toBe(200);
    expect(res.body.state).toBe('destroyed');
    expect((await closedWithin(alice, 'alice closed')).code).toBe(WS_CLOSE_CODES.vmReclaimed);

    expect(cli.spawns.map((r) => r.args)).toEqual([['auth', 'logout']]);
    expect(cli.errors).toEqual([]);
    expect(connectedAtSpawn).toEqual([true]);
    expect(fake.count('destroy', x.vmId)).toBe(1);
    expect((await getVm(s, x.vmId)).state).toBe('destroyed');
  });
});

describe('vm-lifecycle / 收回和删除 / 确认名不对', () => {
  test('收回 vm-a 时 confirmName 为 vm-b：400 confirm_mismatch；连接没有断开，销毁没有被调用，中转端没收到 agent.logout', async () => {
    const { m, s, fake } = await setup();
    const { vmId, A, alice } = await aliceOnline(m, s);
    // 另有一台真叫 vm-b 的 VM，它也不受影响
    const vmB = await readyVm(m, s, 'vm-b');

    const res = await destroy(s, vmId, 'vm-b');
    expectError(res, 400, 'confirm_mismatch');

    // alice 的连接照常收发（请求转到中转端、响应送回）
    sendRpc(alice, 'r1', 'session.list', {});
    const req = await A.next(isRequest);
    expect(req.method).toBe('session.list');
    A.send({ ch: 'rpc', id: req.id, result: { sessions: [] } });
    expect((await alice.next(isResponse('r1'))).result).toEqual({ sessions: [] });
    expect(alice.isOpen).toBe(true);
    expect(A.isOpen).toBe(true);
    expect(A.frames.some(isLogout)).toBe(false);

    expect(fake.count('destroy')).toBe(0);
    const v = await getVm(s, vmId);
    expect(v.state).toBe('assigned');
    expect(v.destroying).toBe(false);
    expect((await getVm(s, vmB)).state).toBe('ready');
    expect(await ticketVm(m, 'alice')).toEqual({ name: 'vm-a' });
  });

  test('confirmName 缺失或不是字符串、大小写不同：都回 400 confirm_mismatch，什么都没做', async () => {
    const { m, s, fake } = await setup();
    const { vmId, alice } = await aliceOnline(m, s);
    expectError(await s.post(`/admin/api/vms/${vmId}/destroy`, {}), 400, 'confirm_mismatch', '缺失');
    expectError(await s.post(`/admin/api/vms/${vmId}/destroy`, { confirmName: 1 }), 400, 'confirm_mismatch', '数字');
    expectError(await destroy(s, vmId, 'VM-A'), 400, 'confirm_mismatch', '大小写不同');
    expect(fake.count('destroy')).toBe(0);
    expect((await getVm(s, vmId)).destroying).toBe(false);
    expect(alice.isOpen).toBe(true);
  });
});

describe('vm-lifecycle / 收回和删除 / 中转端不在线', () => {
  test('收回一台中转端不在线的 VM：不等 30 秒（假时钟不走也能完成），作废凭据、调用销毁；state 为 destroyed', async () => {
    const { m, s, fake } = await setup({ clock: createFakeClock() });
    const { vmId, agentToken } = await subWithVmAs(m, s, 'alice', PASSWORD, 'vm-a');
    expect((await getVm(s, vmId)).online).toBe(false);

    const res = await within(destroy(s, vmId, 'vm-a'), OFFLINE_DESTROY_DEADLINE_MS, 'destroy of offline vm');
    expect(res.status, `error=${String(res.body?.error)}`).toBe(200);
    expect(res.body.state).toBe('destroyed');
    expect(fake.count('destroy', vmId)).toBe(1);
    expect((await getVm(s, vmId)).state).toBe('destroyed');
    expect(handshakeOutcome(await m.connectAgent(agentToken))).toEqual({ ok: false, status: 401 });
  });
});

describe('vm-lifecycle / 收回和删除 / 退出登录超时', () => {
  test('中转端收到 agent.logout 后一直不回应（录制 auth-logout-hang）：30 秒（假时钟）后照常作废凭据、调用销毁，state 为 destroyed', async () => {
    const clock = createFakeClock();
    const { m, s, fake } = await setup({ clock });
    const x = await subWithVmAs(m, s, 'alice', PASSWORD, 'vm-a');
    let spawned!: (p: ReplayProcess) => void;
    const spawnedP = new Promise<ReplayProcess>((r) => (spawned = r));
    const cli = createCliReplay([loadCliRecording('auth-logout-hang')], { onSpawn: (p) => spawned(p) });
    await realAgent(m, x.vmId, x.agentToken, cli);

    let settled = false;
    const resP = destroy(s, x.vmId, 'vm-a').finally(() => (settled = true));
    // 中转端已经在执行 claude auth logout（一直不退出）
    await spawnedP;
    expect(cli.spawns.map((r) => r.args)).toEqual([['auth', 'logout']]);

    // 差 1 毫秒到 30 秒：还在等，没调销毁
    await clock.advanceAsync(LOGOUT_WAIT_MS - 1);
    // 前提：回放的 claude auth logout 此刻仍在运行（中转端确实"一直不回应"）；不成立时这个用例测不到要测的东西
    const proc = cli.spawns[0]!.proc;
    expect({ exitCode: proc.exitCode, signalCode: proc.signalCode, errors: proc.errors }, '前提：claude auth logout 的回放仍在运行').toEqual({
      exitCode: null,
      signalCode: null,
      errors: [],
    });
    expect(settled).toBe(false);
    expect(fake.count('destroy')).toBe(0);
    expect((await getVm(s, x.vmId)).destroying).toBe(true);

    // 到 30 秒：照常往下走
    await clock.advanceAsync(1);
    const res = await resP;
    expect(res.status, `error=${String(res.body?.error)}`).toBe(200);
    expect(res.body.state).toBe('destroyed');
    expect(fake.count('destroy', x.vmId)).toBe(1);
    expect(handshakeOutcome(await m.connectAgent(x.agentToken))).toEqual({ ok: false, status: 401 });
  });

  test('原始连接收到 agent.logout 后一直不回：30 秒（假时钟）后照常作废凭据、断开中转端、调用销毁，state 为 destroyed', async () => {
    const clock = createFakeClock();
    const { m, s, fake } = await setup({ clock });
    const { vmId, agentToken, A } = await aliceOnline(m, s);

    let settled = false;
    const resP = destroy(s, vmId, 'vm-a').finally(() => (settled = true));
    await A.next(isLogout);

    await clock.advanceAsync(LOGOUT_WAIT_MS - 1);
    expect(settled).toBe(false);
    expect(fake.count('destroy')).toBe(0);
    expect(A.isOpen).toBe(true);

    await clock.advanceAsync(1);
    const res = await resP;
    expect(res.status, `error=${String(res.body?.error)}`).toBe(200);
    expect(res.body.state).toBe('destroyed');
    expect(fake.count('destroy', vmId)).toBe(1);
    await closedWithin(A, 'agent closed');
    expect(handshakeOutcome(await m.connectAgent(agentToken))).toEqual({ ok: false, status: 401 });
  });

  test('agent.logout 回错误（原始连接回 EXEC_FAILED）：照常作废凭据、调用销毁，state 为 destroyed', async () => {
    const { m, s, fake } = await setup();
    const { vmId, A } = await aliceOnline(m, s);
    const resP = destroy(s, vmId, 'vm-a');
    const req = await A.next(isLogout);
    A.send({ ch: 'rpc', id: req.id, error: { code: 'EXEC_FAILED', message: 'claude auth logout failed' } });
    const res = await resP;
    expect(res.status, `error=${String(res.body?.error)}`).toBe(200);
    expect(res.body.state).toBe('destroyed');
    expect(fake.count('destroy', vmId)).toBe(1);
    await closedWithin(A, 'agent closed');
  });
});

describe('vm-lifecycle / 收回和删除 / 销毁失败后重试', () => {
  test('销毁第一次报错：502 destroy_failed，state 不是 destroyed、destroying 为 true、凭据已作废；再请求一次收回，销毁再被调用，成功后 state 为 destroyed', async () => {
    const { m, s, fake } = await setup();
    const { vmId, agentToken, A, alice } = await aliceOnline(m, s);
    fake.failNext('destroy');

    const resP = destroy(s, vmId, 'vm-a');
    const req = await A.next(isLogout);
    A.send({ ch: 'rpc', id: req.id, result: {} });
    const first = await resP;
    expectError(first, 502, 'destroy_failed', '第一次');
    expect(fake.count('destroy', vmId)).toBe(1);
    expect((await closedWithin(alice, 'alice closed')).code).toBe(WS_CLOSE_CODES.vmReclaimed);
    await closedWithin(A, 'agent closed');

    const v1 = await getVm(s, vmId);
    expect(v1.state).not.toBe('destroyed');
    expect(v1.destroying).toBe(true);
    expect(v1.destroyedAt).toBeNull();
    // 凭据已作废
    expect(handshakeOutcome(await m.connectAgent(agentToken))).toEqual({ ok: false, status: 401 });
    // destroying 的 VM 不能再分配，原主人也连不上它（tasks.md 9.1 清单第 6、8 条：从内存分配关系里去掉后 ownsNow 为假，
    // 握手按"此刻没有 VM"回 409）。换票据时 vm 字段在 destroying 期间是什么，规格没写，这里不断言。
    const bob = await createSubAccountAs(s, 'bob', PASSWORD);
    expectError(await assign(s, vmId, bob), 409, 'destroying', '分配 destroying 的 VM');
    expect(handshakeOutcome(await m.connectClient(await m.loginTicket('alice', PASSWORD)))).toEqual({ ok: false, status: 409 });

    const second = await destroy(s, vmId, 'vm-a');
    expect(second.status, `error=${String(second.body?.error)}`).toBe(200);
    expect(second.body.state).toBe('destroyed');
    expect(second.body.destroying).toBe(false);
    expect(fake.count('destroy', vmId)).toBe(2);
    const v2 = await getVm(s, vmId);
    expect(v2.state).toBe('destroyed');
    expect(v2.destroying).toBe(false);
  });

  test('已销毁的 VM 再收回：409 destroyed，销毁不再调用', async () => {
    const { m, s, fake } = await setup();
    const { vmId } = await subWithVmAs(m, s, 'alice', PASSWORD, 'vm-a');
    expect((await destroy(s, vmId, 'vm-a')).status).toBe(200);
    expectError(await destroy(s, vmId, 'vm-a'), 409, 'destroyed');
    expect(fake.count('destroy', vmId)).toBe(1);
  });
});

describe('vm-lifecycle / 每台 VM 的接入凭据 / 用销毁了的 VM 的凭据连接（gateway-routing / 中转端连接鉴权 / 已销毁的 VM 的凭据）', () => {
  test('VM 销毁后用它的接入凭据连中转端入口：握手 401；管理端重启后（只剩数据库里的记录）仍是 401', async () => {
    const { m, s } = await setup();
    const { vmId, agentToken, A } = await aliceOnline(m, s);
    const resP = destroy(s, vmId, 'vm-a');
    const req = await A.next(isLogout);
    A.send({ ch: 'rpc', id: req.id, result: {} });
    expect((await resP).status).toBe(200);

    expect(handshakeOutcome(await m.connectAgent(agentToken))).toEqual({ ok: false, status: 401 });
    // 对照：别的 VM 的凭据照常能连（401 不是因为入口坏了）
    const { agentToken: other } = await createVmAs(m, s, 'vm-c');
    expect(handshakeOutcome(await m.connectAgent(other))).toEqual({ ok: true });

    await m.restart();
    expect(handshakeOutcome(await m.connectAgent(agentToken))).toEqual({ ok: false, status: 401 });
  });

  test('未分配、从没连上过的 VM 被删除后，它的凭据也连不上', async () => {
    const { m, s } = await setup();
    const { vmId, agentToken } = await createVmAs(m, s, 'vm-a');
    expect((await destroy(s, vmId, 'vm-a')).status).toBe(200);
    expect(handshakeOutcome(await m.connectAgent(agentToken))).toEqual({ ok: false, status: 401 });
  });
});

describe('vm-lifecycle / 分配 / 旧的销毁后再分一台', () => {
  test('alice 的 vm-a 被收回销毁后，把就绪的 vm-b 分给她：200，换票据 vm 为 {"name":"vm-b"}', async () => {
    const { m, s } = await setup();
    const { subId, vmId } = await subWithVmAs(m, s, 'alice', PASSWORD, 'vm-a');
    const vmB = await readyVm(m, s, 'vm-b');
    expect((await destroy(s, vmId, 'vm-a')).status).toBe(200);

    const res = await assign(s, vmB, subId);
    expect(res.status, `error=${String(res.body?.error)}`).toBe(200);
    expect(res.body).toMatchObject({ id: vmB, state: 'assigned', subAccountId: subId, subAccountName: 'alice' });
    expect(await ticketVm(m, 'alice')).toEqual({ name: 'vm-b' });
  });

  test('vm-a 收回没做完（destroying）时，再分一台 vm-b 给 alice 回 409 already_has_vm（destroying 的仍算她未销毁的 VM）', async () => {
    const { m, s, fake } = await setup();
    const { subId, vmId } = await subWithVmAs(m, s, 'alice', PASSWORD, 'vm-a');
    const vmB = await readyVm(m, s, 'vm-b');
    fake.failNext('destroy');
    expectError(await destroy(s, vmId, 'vm-a'), 502, 'destroy_failed');
    expectError(await assign(s, vmB, subId), 409, 'already_has_vm');
  });
});

describe('gateway-routing / 分配关系变化时断开 / 收回时', () => {
  test('alice 连着 vm-a 时管理员收回 vm-a：她的连接以 4002 关闭，之后 vm-a 的中转端回来的响应不再送达；她再连回 409', async () => {
    const { m, s } = await setup();
    const { vmId, A, alice } = await aliceOnline(m, s);
    // 收回前 alice 有一个已转给中转端、还没回来的请求
    sendRpc(alice, 'r1', 'exec', { command: 'slow' });
    const pending = await A.next(isRequest);
    expect(pending.params.command).toBe('slow');

    const resP = destroy(s, vmId, 'vm-a');
    const logout = await A.next(isLogout);
    expect((await closedWithin(alice, 'alice closed')).code).toBe(WS_CLOSE_CODES.vmReclaimed);
    // 中转端这时才回 alice 那个旧请求，然后回 agent.logout
    A.send({ ch: 'rpc', id: pending.id, result: execResult('stale') });
    A.send({ ch: 'rpc', id: logout.id, result: {} });
    expect((await resP).status).toBe(200);

    expect(alice.frames.some(isResponse('r1'))).toBe(false);
    // 换到的票据里没有 VM，握手回 409
    expect(handshakeOutcome(await m.connectClient(await m.loginTicket('alice', PASSWORD)))).toEqual({ ok: false, status: 409 });
  });

  test('别的子账号的连接不受影响', async () => {
    const { m, s } = await setup();
    const { vmId, A } = await aliceOnline(m, s);
    const b = await subWithVmAs(m, s, 'bob', PASSWORD, 'vm-b');
    const B = await mustConnectAgent(m, b.agentToken);
    const bob = await mustConnectClient(m, await m.loginTicket('bob', PASSWORD));
    const resP = destroy(s, vmId, 'vm-a');
    const logout = await A.next(isLogout);
    A.send({ ch: 'rpc', id: logout.id, result: {} });
    expect((await resP).status).toBe(200);

    sendRpc(bob, 'b1', 'session.list', {});
    const req = await B.next(isRequest);
    B.send({ ch: 'rpc', id: req.id, result: { sessions: [] } });
    expect((await bob.next(isResponse('b1'))).result).toEqual({ sessions: [] });
    expect(bob.isOpen).toBe(true);
    expect(B.isOpen).toBe(true);
    expect(B.frames.some(isLogout)).toBe(false);
  });
});
