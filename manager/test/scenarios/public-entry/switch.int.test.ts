// 场景测试（集成层，只在 Windows 上收集）：public-entry 经真的 frps、frpc 进来，以及启用、停用和改配置立即生效。
// 依据：openspec/changes/p3b-vm-access/specs/public-entry/spec.md「启用后使用端入口只接受经 frp 进来的连接」的「经 frp 进来」、
//       「来源地址取自 PROXY 头」的「登录审计里的地址」、「启用、停用和改配置立即生效」（启用时切换、停用时切回、证书带上 frps 的地址）；
//       design.md 决策 7「使用端入口」（前置层换监听和模式、断开已有连接；保存时把 serverAddr 并进证书 SAN、同一个 CA 重签、
//       setSecureContext）；tasks.md 15.3。
//
// "经 frps 进来"：测试连 frps 的对外端口（remotePort，frps 只绑 127.0.0.1），frps 经 frpc 转给使用端入口，frpc 带上 PROXY v2 头。
// TLS 按 servername localhost、只信任 m.ca 校验（使用端入口证书本来就有 localhost）。serverAddr 填 127.0.0.1。
// 「登录审计里的地址」：出站连接绑在 127.0.0.5 上，frps 看到的来源就是它，经 PROXY 头传到管理端。
import { readFileSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import path from 'node:path';
import type { Socket } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { CA_CERT_FILE } from '../../../src/data-dir.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { waitAudit } from '../audit-log/helpers.ts';
import type { Rec } from '../audit-log/helpers.ts';
import {
  assertVendorBinaries,
  CONNECT_DEADLINE_MS,
  enableBody,
  FRP_TOKEN,
  freePort,
  HANDSHAKE_DEADLINE_MS,
  FINAL_SWEEP_MS,
  frpcPidsOf,
  killLeftoverFrpc,
  killLeftoverKnownFrpc,
  loginViaFrps,
  mustPut,
  PASSWORD,
  startFrps,
  startPeManager,
  stopAllFrps,
  tlsConnect,
  waitView,
} from './frp-helpers.ts';
import { attemptTls } from './proxy-helpers.ts';

const TEST_TIMEOUT_MS = 120_000;
const QUICK_TIMEOUT_MS = 30_000;
/** 切换模式后已有连接被断开的期限。 */
const DROP_DEADLINE_MS = 5_000;
const OUTBOUND_ADDR = '127.0.0.5';

let tm: TestManager | undefined;
const sockets = new Set<Socket>();
afterEach(async () => {
  for (const s of sockets) s.destroy();
  sockets.clear();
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

const loginRecs = (recs: Rec[]): Rec[] => recs.filter((r) => r.cat === 'login' && r.who === 'sub');

/** 起 frps 和管理端、启用公网入口并等到 connected。 */
async function enabledViaFrps(): Promise<{ m: TestManager; s: Awaited<ReturnType<typeof startPeManager>>['s']; remotePort: number }> {
  const frps = await startFrps({ token: FRP_TOKEN });
  const remotePort = await freePort();
  const { m, s } = await startPeManager();
  tm = m;
  await mustPut(s, enableBody(frps.bindPort, remotePort));
  await waitView(s, (v) => v.status === 'connected', 'connected', CONNECT_DEADLINE_MS);
  return { m, s, remotePort };
}

describe('public-entry / 启用后使用端入口只接受经 frp 进来的连接 / 经 frp 进来', () => {
  test('公网入口启用着，使用端经 frps 的对外端口连进来：TLS 握手成功，子账号登录成功', async () => {
    const { m, remotePort } = await enabledViaFrps();
    await m.createSubAccount('alice', PASSWORD);
    const r = await loginViaFrps(m, remotePort, 'alice', PASSWORD);
    expect(r.status).toBe(200);
    expect(typeof r.json?.refreshToken).toBe('string');
  }, TEST_TIMEOUT_MS);
});

describe('public-entry / 来源地址取自 PROXY 头 / 登录审计里的地址', () => {
  test('使用端从 127.0.0.5 经 frps 连进来登录：登录审计里的来源地址是 127.0.0.5', async () => {
    const { m, remotePort } = await enabledViaFrps();
    await m.createSubAccount('alice', PASSWORD);
    const r = await loginViaFrps(m, remotePort, 'alice', PASSWORD, OUTBOUND_ADDR);
    expect(r.status).toBe(200);
    const recs = await waitAudit(m, (x) => loginRecs(x).some((y) => y.action === 'login'), '子账号登录成功的记录');
    const ok = loginRecs(recs).filter((x) => x.action === 'login');
    expect(ok).toHaveLength(1);
    expect(ok[0]!.remote).toBe(OUTBOUND_ADDR);
  }, TEST_TIMEOUT_MS);
});

describe('public-entry / 启用、停用和改配置立即生效 / 启用时切换', () => {
  test('公网入口没启用，一个使用端直接连着使用端入口；管理员启用：那条连接被断开，之后不带 PROXY 头的直连被拒绝，经 frps 进来的连接成功，管理端进程没有重启', async () => {
    const frps = await startFrps({ token: FRP_TOKEN });
    const remotePort = await freePort();
    const { m, s } = await startPeManager();
    tm = m;
    const app = m.app;
    const adminPort = m.app.admin.port;
    await m.createSubAccount('alice', PASSWORD);

    const direct = await attemptTls(m.app.clientEntry.port, m.ca, null, HANDSHAKE_DEADLINE_MS, sockets);
    expect(direct.secure, '前提：没启用时直连能握手').toBe(true);
    const dropped = new Promise<boolean>((resolve) => {
      if (direct.raw.destroyed) {
        resolve(true);
        return;
      }
      direct.raw.once('close', () => resolve(true));
    });

    await mustPut(s, enableBody(frps.bindPort, remotePort));
    const closed = await Promise.race([dropped, new Promise<boolean>((r) => setTimeout(() => r(false), DROP_DEADLINE_MS))]);
    expect(closed, '启用后原来的直连应当被断开').toBe(true);

    expect(m.app.clientEntry.host).toBe('127.0.0.1');
    const plain = await attemptTls(m.app.clientEntry.port, m.ca, null, HANDSHAKE_DEADLINE_MS, sockets);
    expect(plain.secure, '不带 PROXY 头的直连应当被拒绝').toBe(false);

    await waitView(s, (v) => v.status === 'connected', 'connected', CONNECT_DEADLINE_MS);
    const r = await loginViaFrps(m, remotePort, 'alice', PASSWORD);
    expect(r.status).toBe(200);

    // 管理端进程没有重启：还是同一个进程内句柄、后台端口没变、原来的后台会话照常可用
    expect(m.app).toBe(app);
    expect(m.app.admin.port).toBe(adminPort);
    expect((await s.get('/admin/api/public-entry')).status).toBe(200);
  }, TEST_TIMEOUT_MS);
});

describe('public-entry / 启用、停用和改配置立即生效 / 停用时切回', () => {
  test('公网入口启用着，管理员停用：使用端入口回到设置里的监听地址，直连成功', async () => {
    const { m, s } = await enabledViaFrps();
    const plainBefore = await attemptTls(m.app.clientEntry.port, m.ca, null, HANDSHAKE_DEADLINE_MS, sockets);
    expect(plainBefore.secure, '前提：启用着时直连被拒绝').toBe(false);

    await mustPut(s, { enabled: false });
    // 测试管理端的设置是 clientEntry.host = 127.0.0.1
    expect(m.app.clientEntry.host).toBe('127.0.0.1');
    const plain = await attemptTls(m.app.clientEntry.port, m.ca, null, HANDSHAKE_DEADLINE_MS, sockets);
    expect(plain.secure, '停用后直连应当成功').toBe(true);
    plain.tls.destroy();
    await m.createSubAccount('alice', PASSWORD);
    await m.login('alice', PASSWORD);
  }, TEST_TIMEOUT_MS);
});

describe('public-entry / 启用、停用和改配置立即生效 / 证书带上 frps 的地址', () => {
  test('管理员把 frps 的地址存成 frps.example.com：之后在使用端入口上握手拿到的证书的 SAN 里有它，签发它的是数据目录里的同一个 CA', async () => {
    const { m, s } = await startPeManager();
    tm = m;
    const before = await tlsConnect(m.app.clientEntry.port, m.ca);
    sockets.add(before);
    expect(before.getPeerCertificate().subjectaltname ?? '', '前提：保存前证书里没有 frps.example.com').not.toContain('DNS:frps.example.com');
    before.destroy();

    await mustPut(s, { serverAddr: 'frps.example.com', serverPort: 7000, remotePort: 18444, token: FRP_TOKEN });
    const after = await tlsConnect(m.app.clientEntry.port, m.ca);
    sockets.add(after);
    const peer = after.getPeerCertificate();
    const sans = (peer.subjectaltname ?? '').split(',').map((x) => x.trim());
    expect(sans).toContain('DNS:frps.example.com');
    // 原有的主机名还在（使用端照旧按 localhost 连）
    expect(sans).toContain('DNS:localhost');
    const leaf = new X509Certificate(peer.raw);
    const caFile = new X509Certificate(readFileSync(path.join(m.dir, CA_CERT_FILE)));
    // X509Certificate#checkIssued(other)：this 是不是 other 签发的
    expect(leaf.checkIssued(caFile), '签发者是数据目录里的 CA').toBe(true);
    expect(leaf.verify(caFile.publicKey), '签名能用数据目录里 CA 的公钥验过').toBe(true);
    expect(new X509Certificate(m.ca).fingerprint256).toBe(caFile.fingerprint256);
    after.destroy();
  }, QUICK_TIMEOUT_MS);
});
