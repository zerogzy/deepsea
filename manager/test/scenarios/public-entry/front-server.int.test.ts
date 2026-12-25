// 场景测试（集成层）：public-entry / 启用后使用端入口只接受经 frp 进来的连接，以及「来源地址取自 PROXY 头」的进程内接线。
// 依据：openspec/changes/p3b-vm-access/specs/public-entry/spec.md「启用后使用端入口只接受经 frp 进来的连接」（不带头直连、
//       只监听本机、头不合规、头发了一半、头和握手数据在同一个包里）、「来源地址取自 PROXY 头」；design.md 决策 7「使用端入口」
//       （前置层 net.Server；direct 不读任何东西；proxy 只监听 127.0.0.1、先读 PROXY v2 头、3 秒内读不满或不合规就 destroy，
//       记日志 proxy_header_rejected 带原因不带内容；启用和停用立即生效、断开已有连接）；tasks.md 14.3。
//
// 不起 frp：PROXY v2 头由测试用 net.connect 手写（proxy-helpers.ts）。切模式用进程内句柄 m.app.setClientEntryMode，
// 之后的监听地址取它的返回值（m.app.clientEntry 也应跟着变）。
// 「经 frp 进来」「登录审计里的地址」要真的 frps/frpc，在第 15 组写。
//
// "被断开"的断言都配了正面对照：同一个管理端、同一种模式下，带合规头的连接能握手。
import net from 'node:net';
import os from 'node:os';
import type { Socket } from 'node:net';
import { afterEach, describe, expect, test } from 'vitest';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { PROXY_HEADER_TIMEOUT_MS } from '../../../src/frp/proxy-protocol.ts';
import { auditRecords, waitAudit } from '../audit-log/helpers.ts';
import type { Rec } from '../audit-log/helpers.ts';
import { attemptTls, goodIpv4Header, jsonOverTls, normalizeIpv6, proxyV2Header, SIGNATURE } from './proxy-helpers.ts';

/** 每个用例的期限（起管理端、建子账号、等 3 秒的读头期限都在里面）。 */
const TEST_TIMEOUT_MS = 30_000;
/** 本机回环上一次 TLS 握手最多等多久。 */
const HANDSHAKE_DEADLINE_MS = 5_000;
/** 头不合规时应当立即断开：要比读头期限（3 秒）短得多，才能和"等到期限才断"分开。 */
const REJECT_DEADLINE_MS = 2_000;
/** 头没发完时断开的时刻：不早于这个（期限是 3 秒，留 0.5 秒给计时误差）…… */
const HALF_HEADER_MIN_MS = PROXY_HEADER_TIMEOUT_MS - 500;
/** ……不晚于这个（3 秒加上忙碌宿主机上的调度延迟）。 */
const HALF_HEADER_MAX_MS = PROXY_HEADER_TIMEOUT_MS + 3_000;
/** 一次 HTTP 请求最多等多久。 */
const REQUEST_DEADLINE_MS = 5_000;
/** 等一条日志的期限。 */
const LOG_DEADLINE_MS = 3_000;
/** 切模式后已有连接被断开的期限。 */
const DROP_DEADLINE_MS = 3_000;

const PASSWORD = 'deepsea-test-pass-1';
const FORGED = '203.0.113.9';
const LOOPBACK = /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/;

let tm: TestManager | undefined;
const sockets = new Set<Socket>();
afterEach(async () => {
  for (const s of sockets) s.destroy();
  sockets.clear();
  await tm?.stop();
  tm = undefined;
});

/** 起管理端并切到 proxy 模式，返回新的监听端口。 */
async function startProxyMode(settings?: Parameters<typeof startTestManager>[0]): Promise<{ m: TestManager; port: number }> {
  const m = (tm = await startTestManager(settings));
  const addr = await m.app.setClientEntryMode('proxy');
  expect(addr.host).toBe('127.0.0.1');
  expect(m.app.clientEntry).toEqual(addr);
  return { m, port: addr.port };
}

/** 正面对照：带合规头（来源 FORGED）的连接在这个端口上能握手。 */
async function expectGoodHeaderHandshakes(m: TestManager, port: number): Promise<void> {
  const ok = await attemptTls(port, m.ca, goodIpv4Header(), HANDSHAKE_DEADLINE_MS, sockets);
  expect(ok.secure, '对照：带合规 PROXY v2 头的连接应当能握手').toBe(true);
  ok.tls.destroy();
}

/** proxy_header_rejected 日志：有一条带这个原因的，且日志里不带头的内容。 */
async function expectRejectLog(m: TestManager, reason: string | undefined): Promise<void> {
  const e = await m.waitForLog('proxy_header_rejected', (x) => reason === undefined || Object.values(x).includes(reason), LOG_DEADLINE_MS);
  const text = JSON.stringify(e);
  expect(text).not.toContain(FORGED);
  expect(text).not.toContain('PROXY TCP4');
}

/** 不合规的头加 ClientHello：立即被断开，管理端一个字节都没回（没有 ServerHello）。 */
async function expectRejected(m: TestManager, port: number, prefix: Buffer, reason: string): Promise<void> {
  const a = await attemptTls(port, m.ca, prefix, HANDSHAKE_DEADLINE_MS, sockets);
  expect(a.secure).toBe(false);
  expect(a.closed, '连接应当被管理端断开').toBe(true);
  expect(a.closedAfterMs!).toBeLessThan(REJECT_DEADLINE_MS);
  expect(a.serverBytes, '没有进行 TLS 握手：管理端不应回任何字节').toBe(0);
  await expectRejectLog(m, reason);
}

/** 本机一个非回环的 IPv4 地址（没有时返回 undefined）。 */
function nonLoopbackIpv4(): string | undefined {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) return a.address;
  }
  return undefined;
}

/** TCP 连 host:port，返回 'connected' 或错误码。 */
function tcpConnect(host: string, port: number): Promise<string> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    sockets.add(socket);
    const finish = (r: string): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(r);
    };
    const timer = setTimeout(() => finish('timeout'), REQUEST_DEADLINE_MS);
    socket.once('connect', () => finish('connected'));
    socket.once('error', (err) => finish((err as NodeJS.ErrnoException).code ?? err.message));
  });
}

/** 连上 127.0.0.1:port，只写 data（可以为空），等它被关掉；返回从写完到关掉的毫秒数和收到的字节数，期限内没关掉时 ms 为 undefined。 */
async function writeAndWaitClose(port: number, data: Buffer, deadlineMs: number): Promise<{ ms: number | undefined; serverBytes: number }> {
  const raw = net.connect({ host: '127.0.0.1', port });
  sockets.add(raw);
  raw.on('error', () => undefined);
  await new Promise<void>((resolve, reject) => {
    raw.once('connect', () => resolve());
    raw.once('error', reject);
  });
  let serverBytes = 0;
  raw.on('data', (c: Buffer) => (serverBytes += c.length));
  if (data.length > 0) await new Promise<void>((resolve) => raw.write(data, () => resolve()));
  const start = Date.now();
  const ms = await new Promise<number | undefined>((resolve) => {
    const timer = setTimeout(() => resolve(undefined), deadlineMs);
    raw.once('close', () => {
      clearTimeout(timer);
      resolve(Date.now() - start);
    });
  });
  return { ms, serverBytes };
}

/** 带 PROXY 头 prefix 连 port，握手后 POST /client/api/login。 */
async function loginVia(m: TestManager, port: number, prefix: Buffer, username: string, password: string): Promise<{ status: number; json: any }> {
  const a = await attemptTls(port, m.ca, prefix, HANDSHAKE_DEADLINE_MS, sockets);
  expect(a.secure, '带合规头的连接应当能握手').toBe(true);
  return jsonOverTls(a.tls, 'POST', '/client/api/login', { username, password }, REQUEST_DEADLINE_MS);
}

const loginRecs = (recs: Rec[]): Rec[] => recs.filter((r) => r.cat === 'login' && r.who === 'sub');

describe('public-entry / 启用后使用端入口只接受经 frp 进来的连接 / 不带头直连', () => {
  test('公网入口启用着，本机的一个客户端直接连使用端入口的端口并发起 TLS 握手：握手不成功，连接被管理端断开', async () => {
    const { m, port } = await startProxyMode();
    const a = await attemptTls(port, m.ca, null, HANDSHAKE_DEADLINE_MS, sockets);
    expect(a.secure).toBe(false);
    expect(a.closed, '连接应当被管理端断开').toBe(true);
    // ClientHello 的第一个字节 0x16 就对不上签名，应当立即断开，不等 3 秒的读头期限
    expect(a.closedAfterMs!).toBeLessThan(REJECT_DEADLINE_MS);
    expect(a.serverBytes).toBe(0);
    await expectRejectLog(m, 'bad_signature');
    await expectGoodHeaderHandshakes(m, port);
  }, TEST_TIMEOUT_MS);
});

describe('public-entry / 启用后使用端入口只接受经 frp 进来的连接 / 只监听本机', () => {
  test('公网入口启用着，使用端入口的设置是监听 0.0.0.0：使用端入口实际监听的地址是 127.0.0.1', async () => {
    const m = (tm = await startTestManager({ settings: { 'clientEntry.host': '0.0.0.0' } }));
    expect(m.app.clientEntry.host, '前提：direct 模式下照设置监听 0.0.0.0').toBe('0.0.0.0');
    const lan = nonLoopbackIpv4();
    if (lan !== undefined) expect(await tcpConnect(lan, m.app.clientEntry.port), `前提：direct 模式下从 ${lan} 能连上`).toBe('connected');

    const addr = await m.app.setClientEntryMode('proxy');
    expect(addr.host).toBe('127.0.0.1');
    expect(m.app.clientEntry.host).toBe('127.0.0.1');
    if (lan !== undefined) expect(await tcpConnect(lan, addr.port), `proxy 模式下从 ${lan} 不应连上`).not.toBe('connected');
    await expectGoodHeaderHandshakes(m, addr.port);

    // 停用后照原来的设置监听
    const back = await m.app.setClientEntryMode('direct');
    expect(back.host).toBe('0.0.0.0');
    expect(m.app.clientEntry.host).toBe('0.0.0.0');
  }, TEST_TIMEOUT_MS);
});

describe('public-entry / 启用后使用端入口只接受经 frp 进来的连接 / 头不合规', () => {
  test('连接先发来 PROXY v1 的文本头（后面接着 ClientHello）：连接被断开，没有进行 TLS 握手', async () => {
    const { m, port } = await startProxyMode();
    await expectRejected(m, port, Buffer.from(`PROXY TCP4 ${FORGED} 127.0.0.1 51234 443\r\n`, 'latin1'), 'bad_signature');
    await expectGoodHeaderHandshakes(m, port);
  }, TEST_TIMEOUT_MS);

  test('连接先发来签名对、版本命令字节不是 0x21 的头（后面接着 ClientHello）：连接被断开，没有进行 TLS 握手', async () => {
    const { m, port } = await startProxyMode();
    const h = proxyV2Header({ family: 'ipv4', src: FORGED, srcPort: 51234, dst: '127.0.0.1', dstPort: 443, versionCommand: 0x11 });
    await expectRejected(m, port, h, 'bad_version_command');
    await expectGoodHeaderHandshakes(m, port);
  }, TEST_TIMEOUT_MS);

  test('连接先发来地址段长度写成 60000 的头（后面接着 ClientHello）：连接被断开，没有进行 TLS 握手', async () => {
    const { m, port } = await startProxyMode();
    const h = proxyV2Header({ family: 'ipv4', src: FORGED, srcPort: 51234, dst: '127.0.0.1', dstPort: 443, lengthOverride: 60000 });
    await expectRejected(m, port, h, 'too_long');
    await expectGoodHeaderHandshakes(m, port);
  }, TEST_TIMEOUT_MS);
});

describe('public-entry / 启用后使用端入口只接受经 frp 进来的连接 / 头发了一半', () => {
  test('连接只发来 PROXY v2 头的前 8 个字节，之后不再发：3 秒后连接被断开', async () => {
    const { m, port } = await startProxyMode();
    const r = await writeAndWaitClose(port, SIGNATURE.subarray(0, 8), HALF_HEADER_MAX_MS);
    expect(r.ms, `应当在 ${HALF_HEADER_MAX_MS} 毫秒内被断开`).toBeDefined();
    expect(r.ms!).toBeGreaterThan(HALF_HEADER_MIN_MS);
    expect(r.ms!).toBeLessThan(HALF_HEADER_MAX_MS);
    expect(r.serverBytes).toBe(0);
    await expectRejectLog(m, undefined);
    await expectGoodHeaderHandshakes(m, port);
  }, TEST_TIMEOUT_MS);

  // 需求原文"3 秒内没发完头的连接，管理端直接断开"：一个字节都不发的也算
  test('连上之后一个字节都不发：3 秒后连接被断开', async () => {
    const { m, port } = await startProxyMode();
    const r = await writeAndWaitClose(port, Buffer.alloc(0), HALF_HEADER_MAX_MS);
    expect(r.ms, `应当在 ${HALF_HEADER_MAX_MS} 毫秒内被断开`).toBeDefined();
    expect(r.ms!).toBeGreaterThan(HALF_HEADER_MIN_MS);
    expect(r.ms!).toBeLessThan(HALF_HEADER_MAX_MS);
    expect(r.serverBytes).toBe(0);
    await expectGoodHeaderHandshakes(m, port);
  }, TEST_TIMEOUT_MS);
});

describe('public-entry / 启用后使用端入口只接受经 frp 进来的连接 / 头和握手数据在同一个包里', () => {
  test('连接把合规的 PROXY v2 头和 TLS 的 ClientHello 一次发来：TLS 握手成功，之后子账号 API 能用', async () => {
    const { m, port } = await startProxyMode();
    await m.createSubAccount('alice', PASSWORD);
    // attemptTls 把头和 TLS 的第一次写（ClientHello）拼成一次 write，在 noDelay 的回环连接上一起到达
    const a = await attemptTls(port, m.ca, goodIpv4Header(), HANDSHAKE_DEADLINE_MS, sockets);
    expect(a.secure).toBe(true);
    const r = await jsonOverTls(a.tls, 'POST', '/client/api/login', { username: 'alice', password: PASSWORD }, REQUEST_DEADLINE_MS);
    expect(r.status).toBe(200);
    expect(typeof r.json?.refreshToken).toBe('string');
  }, TEST_TIMEOUT_MS);
});

describe('public-entry / 启用后使用端入口只接受经 frp 进来的连接 / direct 模式不解析 PROXY 头', () => {
  test('direct 模式下连接先发来一个合规的 PROXY 头再握手：握手失败，来源地址没有被改', async () => {
    const m = (tm = await startTestManager());
    await m.createSubAccount('alice', PASSWORD);
    const a = await attemptTls(m.app.clientEntry.port, m.ca, goodIpv4Header(FORGED), HANDSHAKE_DEADLINE_MS, sockets);
    expect(a.secure, 'direct 模式不读头，头的字节交给 TLS 会让握手失败').toBe(false);
    // 带着伪造头的连接上登录不了；普通连接登录，审计里的来源是本机
    await m.login('alice', PASSWORD);
    const recs = await waitAudit(m, (r) => loginRecs(r).some((x) => x.action === 'login'), '子账号登录成功的记录');
    for (const r of loginRecs(recs)) expect(r.remote).toMatch(LOOPBACK);
    expect(JSON.stringify(await auditRecords(m))).not.toContain(FORGED);
    expect(m.logLines.join('\n')).not.toContain(FORGED);
  }, TEST_TIMEOUT_MS);
});

describe('public-entry / 启用后使用端入口只接受经 frp 进来的连接 / 换回 direct 模式', () => {
  test('setClientEntryMode 先 proxy 再 direct：不带头的普通连接又能握手，子账号 API 照常可用', async () => {
    const { m, port } = await startProxyMode();
    const blocked = await attemptTls(port, m.ca, null, HANDSHAKE_DEADLINE_MS, sockets);
    expect(blocked.secure, '前提：proxy 模式下不带头的连接握手不成功').toBe(false);

    const addr = await m.app.setClientEntryMode('direct');
    expect(addr.host).toBe('127.0.0.1');
    expect(m.app.clientEntry).toEqual(addr);
    const plain = await attemptTls(addr.port, m.ca, null, HANDSHAKE_DEADLINE_MS, sockets);
    expect(plain.secure).toBe(true);
    plain.tls.destroy();
    await m.createSubAccount('alice', PASSWORD);
    await m.login('alice', PASSWORD);
  }, TEST_TIMEOUT_MS);

  // design.md 决策 7："启用和停用立即生效：关掉前置层的监听和它上面的全部连接"
  test('换模式时使用端入口上已有的连接被断开', async () => {
    const m = (tm = await startTestManager());
    const a = await attemptTls(m.app.clientEntry.port, m.ca, null, HANDSHAKE_DEADLINE_MS, sockets);
    expect(a.secure, '前提：direct 模式下普通连接能握手').toBe(true);
    const closed = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), DROP_DEADLINE_MS);
      a.raw.once('close', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    await m.app.setClientEntryMode('proxy');
    expect(await closed, '切到 proxy 模式后，原来的连接应当被断开').toBe(true);
  }, TEST_TIMEOUT_MS);
});

// 规格「来源地址取自 PROXY 头」的场景「登录审计里的地址」要真的 frp，在第 15 组；这里只查 clientAddress 接到登录审计的接线
describe('public-entry / 来源地址取自 PROXY 头 / proxy 模式下登录审计用头里的地址（进程内接线检查，不经 frp）', () => {
  test('proxy 模式下带来源 203.0.113.9 的合规头登录：登录审计里的来源地址是 203.0.113.9', async () => {
    const { m, port } = await startProxyMode();
    await m.createSubAccount('alice', PASSWORD);
    const r = await loginVia(m, port, goodIpv4Header(FORGED, 40001), 'alice', PASSWORD);
    expect(r.status).toBe(200);
    const recs = await waitAudit(m, (x) => loginRecs(x).some((y) => y.action === 'login'), '子账号登录成功的记录');
    const ok = loginRecs(recs).filter((x) => x.action === 'login');
    expect(ok).toHaveLength(1);
    expect(ok[0]!.remote).toBe(FORGED);
  }, TEST_TIMEOUT_MS);

  test('proxy 模式下带来源 203.0.113.9 的合规头用错误的密码登录：登录失败的审计里来源地址也是 203.0.113.9', async () => {
    const { m, port } = await startProxyMode();
    await m.createSubAccount('alice', PASSWORD);
    const r = await loginVia(m, port, goodIpv4Header(FORGED, 40002), 'alice', 'deepsea-test-wrong-pass-7');
    expect(r.status).not.toBe(200);
    const recs = await waitAudit(m, (x) => loginRecs(x).some((y) => y.action === 'login_failed'), '子账号登录失败的记录');
    const fails = loginRecs(recs).filter((x) => x.action === 'login_failed');
    expect(fails).toHaveLength(1);
    expect(fails[0]!.remote).toBe(FORGED);
  }, TEST_TIMEOUT_MS);

  test('proxy 模式下带 IPv6 来源 2001:db8::5 的合规头登录：登录审计里的来源地址是这个 IPv6 地址', async () => {
    const { m, port } = await startProxyMode();
    await m.createSubAccount('alice', PASSWORD);
    const h = proxyV2Header({ family: 'ipv6', src: '2001:db8::5', srcPort: 40003, dst: '::1', dstPort: 443 });
    const r = await loginVia(m, port, h, 'alice', PASSWORD);
    expect(r.status).toBe(200);
    const recs = await waitAudit(m, (x) => loginRecs(x).some((y) => y.action === 'login'), '子账号登录成功的记录');
    const remote = loginRecs(recs).find((x) => x.action === 'login')!.remote as string;
    expect(net.isIPv6(remote)).toBe(true);
    expect(normalizeIpv6(remote)).toBe(normalizeIpv6('2001:db8::5'));
  }, TEST_TIMEOUT_MS);
});
