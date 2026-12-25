// 单元测试：子账号服务和票据表（p2-manager 任务 6.4，design.md 决策 4、6）。
// 密码哈希换成注入的假函数（不跑 scrypt），数据库用临时目录里的文件。
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { createFakeClock, makeTempDir } from '../../packages/test-kit/src/index.ts';
import type { FakeClock } from '../../packages/test-kit/src/index.ts';
import { DbDirectory } from '../src/accounts/directory.ts';
import { DUMMY_PASSWORD_HASH, isValidPassword, isValidUsername } from '../src/accounts/password.ts';
import { REFRESH_PRUNE_AFTER_MS, REFRESH_TTL_MS, SubAccountService } from '../src/accounts/sub-accounts.ts';
import type { LoginAttempt } from '../src/accounts/sub-accounts.ts';
import { LoginThrottle, ScryptGate } from '../src/accounts/throttle.ts';
import { MAX_TICKETS_PER_ACCOUNT, TICKET_TTL_MS, TicketTable } from '../src/accounts/tickets.ts';
import { createLogger } from '../src/log.ts';
import { openStore } from '../src/store/index.ts';
import type { Store } from '../src/store/index.ts';

const opened: Store[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) s.close();
});

interface Harness {
  store: Store;
  clock: FakeClock;
  tickets: TicketTable;
  svc: SubAccountService;
  verifyCalls: string[];
  revoked: Array<[number, string]>;
  attempts: LoginAttempt[];
  /** 打开后 verify、hash 停在 scrypt 中，按调用先后排进 held，测试逐个放行（第 1 轮审查 A1）。 */
  hold: { verify: boolean; hash: boolean; held: Array<() => void> };
}

/** 假哈希：`fake:<密码>`。verify 记下每次比的是哪个哈希。 */
function harness(gate = new ScryptGate()): Harness {
  const hold: Harness['hold'] = { verify: false, hash: false, held: [] };
  const wait = (on: boolean): Promise<void> | undefined => (on ? new Promise<void>((r) => hold.held.push(r)) : undefined);
  const store = openStore(path.join(makeTempDir('sub-unit'), 'deepsea.db'));
  opened.push(store);
  const clock = createFakeClock();
  const tickets = new TicketTable(clock);
  const verifyCalls: string[] = [];
  const revoked: Array<[number, string]> = [];
  const attempts: LoginAttempt[] = [];
  const svc = new SubAccountService({
    store,
    clock,
    logger: createLogger(() => {}),
    throttle: new LoginThrottle(clock),
    gate,
    tickets,
    events: { onLoginsRevoked: (id, reason) => revoked.push([id, reason]), onLoginAttempt: (a) => attempts.push(a) },
    passwords: {
      hash: async (p) => {
        await wait(hold.hash);
        return `fake:${p}`;
      },
      verify: async (stored, p) => {
        verifyCalls.push(stored);
        await wait(hold.verify);
        return stored === `fake:${p}`;
      },
    },
  });
  return { store, clock, tickets, svc, verifyCalls, revoked, attempts, hold };
}

async function withAlice(h: Harness): Promise<number> {
  const r = await h.svc.create('alice', 'deepsea-test-pass-1');
  if (!r.ok) throw new Error(r.error);
  return r.account.id;
}

describe('用户名和密码的边界', () => {
  test('用户名 3、32 个字符合规，2、33 个不合规', () => {
    expect(isValidUsername('abc')).toBe(true);
    expect(isValidUsername('a'.repeat(32))).toBe(true);
    expect(isValidUsername('ab')).toBe(false);
    expect(isValidUsername('a'.repeat(33))).toBe(false);
  });

  test('密码按码点 8、128 个合规，7、129 个不合规', () => {
    const emoji = '😀'; // 一个码点，两个 UTF-16 单元
    expect(isValidPassword(emoji.repeat(8))).toBe(true);
    expect(isValidPassword(emoji.repeat(128))).toBe(true);
    expect(isValidPassword(emoji.repeat(7))).toBe(false);
    expect(isValidPassword(emoji.repeat(129))).toBe(false);
    expect(isValidPassword('a'.repeat(8))).toBe(true);
    expect(isValidPassword('a'.repeat(129))).toBe(false);
  });
});

describe('SubAccountService.login', () => {
  test('用户名不存在时拿假哈希照样算一遍', async () => {
    const h = harness();
    await withAlice(h);
    h.verifyCalls.length = 0;
    expect(await h.svc.login('nobody', 'deepsea-test-pass-1')).toEqual({ ok: false, error: 'bad_credentials' });
    expect(h.verifyCalls).toEqual([DUMMY_PASSWORD_HASH]);
    // 不合规的用户名也算一遍，但不计入锁定
    expect(await h.svc.login('a b', 'deepsea-test-pass-1')).toEqual({ ok: false, error: 'bad_credentials' });
    expect(h.verifyCalls).toEqual([DUMMY_PASSWORD_HASH, DUMMY_PASSWORD_HASH]);
  });

  test('锁定期间不校验密码', async () => {
    const h = harness();
    await withAlice(h);
    for (let i = 0; i < 5; i++) await h.svc.login('alice', `deepsea-test-wrong-${i}`);
    h.verifyCalls.length = 0;
    const r = await h.svc.login('alice', 'deepsea-test-pass-1');
    expect(r).toMatchObject({ ok: false, error: 'locked' });
    expect(h.verifyCalls).toEqual([]);
  });

  test('停用的子账号密码对回 disabled，不签发、不清零失败次数', async () => {
    const h = harness();
    const id = await withAlice(h);
    for (let i = 0; i < 4; i++) await h.svc.login('alice', `deepsea-test-wrong-${i}`);
    h.svc.disable(id);
    expect(await h.svc.login('alice', 'deepsea-test-pass-1')).toEqual({ ok: false, error: 'disabled' });
    expect(h.store.db.prepare('SELECT COUNT(*) AS n FROM refresh_tokens').get()).toEqual({ n: 0 });
    h.svc.enable(id);
    // 失败次数还在：再错一次就锁
    expect(await h.svc.login('alice', 'deepsea-test-wrong-x')).toMatchObject({ error: 'locked' });
  });

  test('scrypt 排队满时回 busy', async () => {
    let release!: () => void;
    const blocker = new Promise<void>((r) => (release = r));
    const gate = new ScryptGate({ maxConcurrent: 1, maxQueue: 0 });
    const h = harness(gate);
    await withAlice(h);
    const held = gate.run(() => blocker);
    expect(await h.svc.login('alice', 'deepsea-test-pass-1')).toEqual({ ok: false, error: 'busy' });
    expect(await h.svc.create('bob', 'deepsea-test-pass-1')).toEqual({ ok: false, error: 'busy' });
    release();
    await held;
    expect((await h.svc.login('alice', 'deepsea-test-pass-1')).ok).toBe(true);
  });

  test('登录审计：clientVersion 截到 64 个字符，不带密码', async () => {
    const h = harness();
    const id = await withAlice(h);
    await h.svc.login('alice', 'deepsea-test-pass-1', { remote: '127.0.0.1', clientVersion: 'v'.repeat(100) });
    await h.svc.login('nobody', 'deepsea-test-pass-1');
    expect(h.attempts).toEqual([
      { username: 'alice', subAccountId: id, ok: true, remote: '127.0.0.1', clientVersion: 'v'.repeat(64) },
      { username: 'nobody', ok: false, error: 'bad_credentials' },
    ]);
    expect(JSON.stringify(h.attempts)).not.toContain('deepsea-test-pass-1');
  });
});

describe('记住登录的凭据', () => {
  test('满 30 天那一刻过期；作废先于过期判断', async () => {
    const h = harness();
    await withAlice(h);
    const r = await h.svc.login('alice', 'deepsea-test-pass-1');
    if (!r.ok) throw new Error(r.error);
    h.clock.advance(REFRESH_TTL_MS - 1);
    expect(h.svc.checkRefresh(r.refreshToken).ok).toBe(true);
    h.clock.advance(1);
    expect(h.svc.checkRefresh(r.refreshToken)).toEqual({ ok: false, error: 'expired' });
    h.svc.logout(r.refreshToken);
    expect(h.svc.checkRefresh(r.refreshToken)).toEqual({ ok: false, error: 'revoked' });
  });

  test('格式不对、查不到都是 bad_credentials', () => {
    const h = harness();
    for (const t of ['', 'deepsea_rt_', `deepsea_rt_${'a'.repeat(42)}`, `deepsea_tk_${'a'.repeat(43)}`, `deepsea_rt_${'a'.repeat(43)}`]) {
      expect(h.svc.checkRefresh(t), t).toEqual({ ok: false, error: 'bad_credentials' });
    }
  });

  test('过期超过 7 天的行被清理，没到的留着', async () => {
    const h = harness();
    await withAlice(h);
    await h.svc.login('alice', 'deepsea-test-pass-1');
    h.clock.advance(REFRESH_TTL_MS + REFRESH_PRUNE_AFTER_MS - 1);
    expect(h.svc.pruneRefreshTokens()).toBe(0);
    h.clock.advance(2);
    expect(h.svc.pruneRefreshTokens()).toBe(1);
  });
});

describe('作废全部登录', () => {
  test('改密码：其他凭据和票据作废，新凭据能用，通知 password', async () => {
    const h = harness();
    const id = await withAlice(h);
    const a = await h.svc.login('alice', 'deepsea-test-pass-1');
    const b = await h.svc.login('alice', 'deepsea-test-pass-1');
    if (!a.ok || !b.ok) throw new Error('login');
    const tb = h.svc.ticket(b.refreshToken);
    if (!tb.ok) throw new Error('ticket');
    const r = await h.svc.changePassword(a.refreshToken, 'deepsea-test-pass-1', 'deepsea-test-pass-2');
    if (!r.ok) throw new Error(r.error);
    expect(h.svc.checkRefresh(a.refreshToken)).toEqual({ ok: false, error: 'revoked' });
    expect(h.svc.checkRefresh(b.refreshToken)).toEqual({ ok: false, error: 'revoked' });
    expect(h.svc.checkRefresh(r.refreshToken).ok).toBe(true);
    expect(h.tickets.take(tb.ticket)).toEqual({ ok: false, reason: 'unknown' });
    expect(h.revoked).toEqual([[id, 'password']]);
  });

  test('改密码的检查顺序：凭据 → 锁定 → 旧密码 → 新密码', async () => {
    const h = harness();
    await withAlice(h);
    const a = await h.svc.login('alice', 'deepsea-test-pass-1');
    if (!a.ok) throw new Error('login');
    expect(await h.svc.changePassword('deepsea_rt_x', 'x', 'y')).toEqual({ ok: false, error: 'bad_credentials' });
    // 旧密码不对且新密码不合规：先报旧密码
    expect(await h.svc.changePassword(a.refreshToken, 'deepsea-test-wrong', 'short')).toEqual({ ok: false, error: 'wrong_password' });
    expect(await h.svc.changePassword(a.refreshToken, 'deepsea-test-pass-1', 'short')).toEqual({ ok: false, error: 'weak_password' });
    expect(h.revoked).toEqual([]);
  });

  test('停用：凭据和票据作废，通知 disabled；重置密码通知 password；不存在的 ID not_found', async () => {
    const h = harness();
    const id = await withAlice(h);
    const a = await h.svc.login('alice', 'deepsea-test-pass-1');
    if (!a.ok) throw new Error('login');
    const t = h.svc.ticket(a.refreshToken);
    if (!t.ok) throw new Error('ticket');
    expect(h.svc.disable(id)).toEqual({ ok: true });
    expect(h.svc.checkRefresh(a.refreshToken)).toEqual({ ok: false, error: 'revoked' });
    expect(h.tickets.size).toBe(0);
    expect(h.svc.enable(id)).toEqual({ ok: true });
    expect(await h.svc.resetPassword(id, 'deepsea-test-pass-3')).toEqual({ ok: true });
    expect(h.revoked).toEqual([
      [id, 'disabled'],
      [id, 'password'],
    ]);
    expect(h.svc.disable(999)).toEqual({ ok: false, error: 'not_found' });
    expect(h.svc.enable(999)).toEqual({ ok: false, error: 'not_found' });
    expect(await h.svc.resetPassword(999, 'deepsea-test-pass-3')).toEqual({ ok: false, error: 'not_found' });
    expect(await h.svc.resetPassword(id, 'short')).toEqual({ ok: false, error: 'weak_password' });
  });
});

// 第 1 轮审查 A1：scrypt 之后在同一个同步段里重新查锁定和账号行，期间的重置、停用、删除、锁定都不能被绕过
describe('scrypt 期间账号变了（第 1 轮审查 A1）', () => {
  const tokenRows = (h: Harness): unknown => h.store.db.prepare('SELECT COUNT(*) AS n FROM refresh_tokens').get();

  /** 再错 n 次，返回最后一次的结果。 */
  async function failTimes(h: Harness, n: number): Promise<unknown> {
    let r: unknown;
    for (let i = 0; i < n; i++) r = await h.svc.login('alice', `deepsea-test-wrong-${i}`);
    return r;
  }

  test('登录在 scrypt 中时管理员重置了密码：按密码不对处理并计数，不签发', async () => {
    const h = harness();
    const id = await withAlice(h);
    h.hold.verify = true;
    const p = h.svc.login('alice', 'deepsea-test-pass-1');
    expect(h.hold.held).toHaveLength(1);
    expect(await h.svc.resetPassword(id, 'deepsea-test-pass-2')).toEqual({ ok: true });
    h.hold.verify = false;
    h.hold.held.shift()!();
    expect(await p).toEqual({ ok: false, error: 'bad_credentials' });
    expect(tokenRows(h)).toEqual({ n: 0 });
    // 计入了失败次数：再错 4 次就锁
    expect(await failTimes(h, 4)).toMatchObject({ ok: false, error: 'locked' });
  });

  test('登录在 scrypt 中时子账号被停用：回 disabled，不签发', async () => {
    const h = harness();
    const id = await withAlice(h);
    h.hold.verify = true;
    const p = h.svc.login('alice', 'deepsea-test-pass-1');
    h.svc.disable(id);
    h.hold.held.shift()!();
    expect(await p).toEqual({ ok: false, error: 'disabled' });
    expect(tokenRows(h)).toEqual({ n: 0 });
  });

  test('登录在 scrypt 中时子账号被删除：回 bad_credentials 并计数，不签发', async () => {
    const h = harness();
    const id = await withAlice(h);
    h.hold.verify = true;
    const p = h.svc.login('alice', 'deepsea-test-pass-1');
    h.store.subAccounts.delete(id);
    h.hold.held.shift()!();
    expect(await p).toEqual({ ok: false, error: 'bad_credentials' });
    expect(tokenRows(h)).toEqual({ n: 0 });
    h.hold.verify = false;
    expect(await failTimes(h, 4)).toMatchObject({ ok: false, error: 'locked' });
  });

  test('同一用户名并发 5 次错误密码加 1 次正确密码：锁定后正确密码也回 locked', async () => {
    const h = harness(new ScryptGate({ maxConcurrent: 8 }));
    await withAlice(h);
    h.hold.verify = true;
    const wrong = [0, 1, 2, 3, 4].map((i) => h.svc.login('alice', `deepsea-test-wrong-${i}`));
    const right = h.svc.login('alice', 'deepsea-test-pass-1');
    expect(h.hold.held).toHaveLength(6);
    for (let i = 0; i < 5; i++) h.hold.held.shift()!();
    const results = await Promise.all(wrong);
    expect(results[4]).toMatchObject({ ok: false, error: 'locked' });
    h.hold.held.shift()!();
    expect(await right).toMatchObject({ ok: false, error: 'locked' });
    expect(tokenRows(h)).toEqual({ n: 0 });
  });

  test('改密码在验旧密码时被重置了密码：按旧密码不对处理并计数，哈希留着重置的', async () => {
    const h = harness();
    const id = await withAlice(h);
    const a = await h.svc.login('alice', 'deepsea-test-pass-1');
    if (!a.ok) throw new Error('login');
    h.hold.verify = true;
    const p = h.svc.changePassword(a.refreshToken, 'deepsea-test-pass-1', 'deepsea-test-pass-9');
    expect(await h.svc.resetPassword(id, 'deepsea-test-pass-2')).toEqual({ ok: true });
    h.hold.verify = false;
    h.hold.held.shift()!();
    expect(await p).toEqual({ ok: false, error: 'wrong_password' });
    expect(h.store.subAccounts.get(id)?.passwordHash).toBe('fake:deepsea-test-pass-2');
    expect(await failTimes(h, 4)).toMatchObject({ ok: false, error: 'locked' });
  });

  test('改密码在验旧密码时子账号被删除：回 bad_credentials', async () => {
    const h = harness();
    const id = await withAlice(h);
    const a = await h.svc.login('alice', 'deepsea-test-pass-1');
    if (!a.ok) throw new Error('login');
    h.hold.verify = true;
    const p = h.svc.changePassword(a.refreshToken, 'deepsea-test-pass-1', 'deepsea-test-pass-9');
    h.store.subAccounts.delete(id);
    h.hold.held.shift()!();
    expect(await p).toEqual({ ok: false, error: 'bad_credentials' });
  });

  test('改密码在验旧密码时被停用：凭据已作废，回 revoked，不换哈希', async () => {
    const h = harness();
    const id = await withAlice(h);
    const a = await h.svc.login('alice', 'deepsea-test-pass-1');
    if (!a.ok) throw new Error('login');
    h.hold.verify = true;
    const p = h.svc.changePassword(a.refreshToken, 'deepsea-test-pass-1', 'deepsea-test-pass-9');
    h.svc.disable(id);
    h.hold.held.shift()!();
    expect(await p).toEqual({ ok: false, error: 'revoked' });
    expect(h.store.subAccounts.get(id)?.passwordHash).toBe('fake:deepsea-test-pass-1');
  });

  test('改密码在算新哈希时哈希被换了（凭据没作废）：不改、不签发', async () => {
    const h = harness();
    const id = await withAlice(h);
    const a = await h.svc.login('alice', 'deepsea-test-pass-1');
    if (!a.ok) throw new Error('login');
    h.hold.hash = true;
    const p = h.svc.changePassword(a.refreshToken, 'deepsea-test-pass-1', 'deepsea-test-pass-9');
    await Promise.resolve();
    await new Promise((r) => setImmediate(r));
    expect(h.hold.held).toHaveLength(1);
    h.store.subAccounts.setPassword(id, 'fake:deepsea-test-pass-2');
    h.hold.held.shift()!();
    expect(await p).toMatchObject({ ok: false });
    expect(h.store.subAccounts.get(id)?.passwordHash).toBe('fake:deepsea-test-pass-2');
    expect(tokenRows(h)).toEqual({ n: 1 });
  });

  test('同一子账号并发 5 次旧密码不对加 1 次对的改密码：锁定后对的也回 locked', async () => {
    const h = harness(new ScryptGate({ maxConcurrent: 8 }));
    const id = await withAlice(h);
    const a = await h.svc.login('alice', 'deepsea-test-pass-1');
    if (!a.ok) throw new Error('login');
    h.hold.verify = true;
    const wrong = [0, 1, 2, 3, 4].map((i) => h.svc.changePassword(a.refreshToken, `deepsea-test-wrong-${i}`, 'deepsea-test-pass-9'));
    const right = h.svc.changePassword(a.refreshToken, 'deepsea-test-pass-1', 'deepsea-test-pass-9');
    expect(h.hold.held).toHaveLength(6);
    for (let i = 0; i < 5; i++) h.hold.held.shift()!();
    expect((await Promise.all(wrong))[4]).toMatchObject({ ok: false, error: 'locked' });
    h.hold.held.shift()!();
    expect(await right).toMatchObject({ ok: false, error: 'locked' });
    expect(h.store.subAccounts.get(id)?.passwordHash).toBe('fake:deepsea-test-pass-1');
  });
});

// 第 8 组：握手时用掉票据（design.md 决策 4、5）
describe('SubAccountService.redeemTicket 和 DbDirectory', () => {
  async function ticketFor(h: Harness): Promise<{ refreshToken: string; ticket: string }> {
    const l = await h.svc.login('alice', 'deepsea-test-pass-1');
    if (!l.ok) throw new Error('login');
    const t = h.svc.ticket(l.refreshToken);
    if (!t.ok) throw new Error('ticket');
    return { refreshToken: l.refreshToken, ticket: t.ticket };
  }

  test('成功一次后再用是 bad_token；过期 expired（过期的也用掉了）；格式不对 bad_token', async () => {
    const h = harness();
    const id = await withAlice(h);
    const a = await ticketFor(h);
    expect(h.svc.redeemTicket(a.ticket)).toEqual({ ok: true, subAccountId: id, username: 'alice' });
    expect(h.svc.redeemTicket(a.ticket)).toEqual({ ok: false, reason: 'bad_token' });
    const b = await ticketFor(h);
    h.clock.advance(TICKET_TTL_MS);
    expect(h.svc.redeemTicket(b.ticket)).toEqual({ ok: false, reason: 'expired' });
    expect(h.svc.redeemTicket(b.ticket)).toEqual({ ok: false, reason: 'bad_token' });
    expect(h.svc.redeemTicket('deepsea_rt_x')).toEqual({ ok: false, reason: 'bad_token' });
  });

  test('换它的记住登录凭据已作废或过期 revoked；子账号停用或不在了 disabled；都先用掉票据', async () => {
    const h = harness();
    const id = await withAlice(h);
    // 退出只作废这一个凭据，不删它换的票据：握手时才发现
    const a = await ticketFor(h);
    h.svc.logout(a.refreshToken);
    expect(h.svc.redeemTicket(a.ticket)).toEqual({ ok: false, reason: 'revoked' });
    expect(h.tickets.size).toBe(0);
    // 票据 60 秒内有效，凭据在这之间到期（凭据快到 30 天时换的票据）
    const b = await ticketFor(h);
    h.clock.advance(REFRESH_TTL_MS - 30_000);
    const t = h.svc.ticket(b.refreshToken);
    if (!t.ok) throw new Error('ticket');
    h.clock.advance(30_000);
    expect(h.svc.redeemTicket(t.ticket)).toEqual({ ok: false, reason: 'revoked' });
    // 直接改库模拟"停用的通知还没删掉票据"
    const c = await ticketFor(h);
    h.store.subAccounts.setDisabled(id, true);
    expect(h.svc.redeemTicket(c.ticket)).toEqual({ ok: false, reason: 'disabled' });
    h.store.subAccounts.setDisabled(id, false);
    const d = await ticketFor(h);
    h.store.subAccounts.delete(id);
    expect(h.svc.redeemTicket(d.ticket).ok).toBe(false);
    expect(h.tickets.size).toBe(0);
  });

  test('DbDirectory：没有 VM 409 no_vm；有 VM 时 identity 是 sub:<ID>；ownsNow 按内存的分配关系', () => {
    const owners = new Map<string, number>();
    let redeem: ReturnType<SubAccountService['redeemTicket']> = { ok: true, subAccountId: 7, username: 'alice' };
    const dir = new DbDirectory({
      accounts: { redeemTicket: () => redeem },
      vms: {
        authenticateAgent: (b) => (b === 'ok' ? { agentId: 'vm-a', label: 'a' } : null),
        vmOf: (id) => [...owners].find(([, o]) => o === id)?.[0],
        ownerOf: (vm) => owners.get(vm),
      },
    });
    expect(dir.authenticateClient('t')).toEqual({ ok: false, status: 409, reason: 'no_vm' });
    owners.set('vm-a', 7);
    expect(dir.authenticateClient('t')).toEqual({ ok: true, identity: 'sub:7', label: 'alice', agentId: 'vm-a' });
    redeem = { ok: false, reason: 'expired' };
    expect(dir.authenticateClient('t')).toEqual({ ok: false, status: 401, reason: 'expired' });
    expect(dir.ownsNow('sub:7', 'vm-a')).toBe(true);
    expect(dir.ownsNow('sub:8', 'vm-a')).toBe(false);
    expect(dir.ownsNow('cfg:7', 'vm-a')).toBe(false);
    expect(dir.ownsNow('sub:7', 'vm-b')).toBe(false);
    owners.delete('vm-a');
    expect(dir.ownsNow('sub:7', 'vm-a')).toBe(false);
    expect(dir.authenticateAgent('ok')).toEqual({ agentId: 'vm-a', label: 'a' });
    expect(dir.authenticateAgent('no')).toBeNull();
  });
});

describe('TicketTable', () => {
  test('60 秒那一刻过期；用过一次就没了（过期的也删掉）', () => {
    const clock = createFakeClock();
    const t = new TicketTable(clock);
    const a = t.issue(1, 'h');
    expect(a).toMatch(/^deepsea_tk_[A-Za-z0-9_-]{43}$/);
    clock.advance(TICKET_TTL_MS - 1);
    expect(t.take(a)).toEqual({ ok: true, entry: { subAccountId: 1, refreshHash: 'h', expiresAt: clock.now() + 1 } });
    expect(t.take(a)).toEqual({ ok: false, reason: 'unknown' });
    const b = t.issue(1, 'h');
    clock.advance(TICKET_TTL_MS);
    expect(t.take(b)).toEqual({ ok: false, reason: 'expired' });
    expect(t.take(b)).toEqual({ ok: false, reason: 'unknown' });
    expect(t.size).toBe(0);
  });

  test('revokeFor 只删这个子账号的', () => {
    const t = new TicketTable(createFakeClock());
    const a = t.issue(1, 'h1');
    const b = t.issue(2, 'h2');
    t.revokeFor(1);
    expect(t.take(a).ok).toBe(false);
    expect(t.take(b).ok).toBe(true);
  });

  test('签新票据时清掉过期的；每个子账号最多留 16 张，再签删最早的', () => {
    const clock = createFakeClock();
    const t = new TicketTable(clock);
    t.issue(9, 'old');
    clock.advance(TICKET_TTL_MS);
    const first = t.issue(1, 'h');
    expect(t.size).toBe(1);
    for (let i = 1; i < MAX_TICKETS_PER_ACCOUNT; i++) t.issue(1, 'h');
    expect(t.size).toBe(MAX_TICKETS_PER_ACCOUNT);
    const last = t.issue(1, 'h');
    expect(t.size).toBe(MAX_TICKETS_PER_ACCOUNT);
    expect(t.take(first)).toEqual({ ok: false, reason: 'unknown' });
    expect(t.take(last).ok).toBe(true);
  });

  test('格式不对的票据回 unknown', () => {
    const t = new TicketTable(createFakeClock());
    for (const s of ['', 'deepsea_tk_', `deepsea_rt_${'a'.repeat(43)}`, `deepsea_tk_${'a'.repeat(44)}`]) expect(t.take(s)).toEqual({ ok: false, reason: 'unknown' });
  });
});

describe('删除子账号（任务 9.5，决策 7）', () => {
  test('先停用、作废登录（4001 的通知），再销毁 VM，最后删行；同名可以再建', async () => {
    const h = harness();
    const id = await withAlice(h);
    const login = await h.svc.login('alice', 'deepsea-test-pass-1');
    if (!login.ok) throw new Error('login');
    const order: string[] = [];
    const r = await h.svc.remove(id, 'alice', async (subId) => {
      order.push(`destroy:${subId}`);
      // 销毁时子账号已停用、登录已作废，行还在
      expect(h.store.subAccounts.get(subId)?.disabled).toBe(true);
      expect(h.svc.checkRefresh(login.refreshToken).ok).toBe(false);
      return true;
    });
    expect(r).toEqual({ ok: true });
    expect(h.revoked).toEqual([[id, 'disabled']]);
    expect(order).toEqual([`destroy:${id}`]);
    expect(h.store.subAccounts.get(id)).toBeUndefined();
    expect((await h.svc.login('alice', 'deepsea-test-pass-1')).ok).toBe(false);
    expect((await h.svc.create('alice', 'deepsea-test-pass-2')).ok).toBe(true);
  });

  test('确认名不对：什么都不做', async () => {
    const h = harness();
    const id = await withAlice(h);
    let called = false;
    for (const bad of ['Alice', 'bob', '', undefined, 3]) {
      expect(await h.svc.remove(id, bad, async () => (called = true)), String(bad)).toEqual({ ok: false, error: 'confirm_mismatch' });
    }
    expect(called).toBe(false);
    expect(h.revoked).toEqual([]);
    expect(h.store.subAccounts.get(id)?.disabled).toBe(false);
  });

  test('VM 销毁失败：destroy_failed，子账号保持停用、行还在；重试成功后删掉', async () => {
    const h = harness();
    const id = await withAlice(h);
    expect(await h.svc.remove(id, 'alice', async () => false)).toEqual({ ok: false, error: 'destroy_failed' });
    const row = h.store.subAccounts.get(id);
    expect(row?.disabled).toBe(true);
    expect(await h.svc.login('alice', 'deepsea-test-pass-1')).toMatchObject({ ok: false, error: 'disabled' });
    expect(await h.svc.remove(id, 'alice', async () => true)).toEqual({ ok: true });
    expect(h.store.subAccounts.get(id)).toBeUndefined();
  });

  test('没有这个 ID：not_found', async () => {
    const h = harness();
    expect(await h.svc.remove(999, 'alice', async () => true)).toEqual({ ok: false, error: 'not_found' });
  });
});

describe('票据里的 VM（review.md 第 70 条）', () => {
  test('分到的 VM 正在销毁时，票据的 vm 为 null；没在销毁时是它的名字', async () => {
    const h = harness();
    const id = await withAlice(h);
    const login = await h.svc.login('alice', 'deepsea-test-pass-1');
    if (!login.ok) throw new Error('login');
    h.store.vms.insert({ id: 'vm-0123456789ab', name: 'vm-a', cpuCount: 1, memoryMib: 1024, diskGib: 16, state: 'creating', agentTokenHash: 'h', createdAt: 0 });
    h.store.vms.update('vm-0123456789ab', { state: 'assigned', assignedTo: id, assignedUsername: 'alice', assignedAt: 0 });
    const t1 = h.svc.ticket(login.refreshToken);
    expect(t1.ok && t1.vm).toEqual({ name: 'vm-a' });
    h.store.vms.update('vm-0123456789ab', { destroying: true });
    const t2 = h.svc.ticket(login.refreshToken);
    expect(t2.ok).toBe(true);
    expect(t2.ok && t2.vm).toBeNull();
  });
});
