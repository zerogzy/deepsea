// 场景测试：admin-console / 设置项，以及要经设置接口改的「后台只监听本机」「中转端入口的证书」各一个场景
// 依据：openspec/changes/p2-manager/specs/admin-console/spec.md「设置项」「后台只监听本机」的"设置里改后台的地址"、
// 「中转端入口的证书」的"改了使用端入口的主机名"；design.md 决策 7「设置」；api-settings.ts 文件头的接口约定；
// tasks.md 5.1 的安全项（admin.host 改不了）。
//
// 重启用 startTestManager 的 restart()：同一个数据目录关掉再起，端口重新分配。
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { afterEach, expect, test } from 'vitest';
import { ERROR_MESSAGES } from '../../../src/admin/http.ts';
import { CA_CERT_FILE, CLIENT_ENTRY_CERT_FILE } from '../../../src/data-dir.ts';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { AdminHttpResponse, TestManager } from '../../../../packages/test-kit/src/index.ts';

/** 一次本机回环连接或握手最多等多久。 */
const CONNECT_DEADLINE_MS = 2_000;

let mgr: TestManager | undefined;
afterEach(async () => {
  await mgr?.stop();
  mgr = undefined;
});

function expectBadSetting(res: AdminHttpResponse, field: string): void {
  expect(res.status, field).toBe(400);
  expect(res.body?.error, field).toBe('bad_setting');
  expect(res.body?.field, field).toBe(field);
  expect(res.body?.message, field).toBe(ERROR_MESSAGES.bad_setting);
}

/** TCP 连 host:port，返回 'connected' 或错误码。 */
function tcpConnect(host: string, port: number): Promise<string> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const finish = (r: string): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(r);
    };
    const timer = setTimeout(() => finish('timeout'), CONNECT_DEADLINE_MS);
    socket.once('connect', () => finish('connected'));
    socket.once('error', (err) => finish((err as NodeJS.ErrnoException).code ?? err.message));
  });
}

type HandshakeResult = { ok: true; authorized: boolean; san: string } | { ok: false; error: string };

/** 连 127.0.0.1:<port>，只信任给定的 CA，按 servername 校验主机名；rejectUnauthorized 保持默认。 */
function handshake(port: number, servername: string, ca: string): Promise<HandshakeResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (r: HandshakeResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
      socket.destroy();
    };
    const socket = tls.connect({ host: '127.0.0.1', port, servername, ca });
    const timer = setTimeout(() => finish({ ok: false, error: 'timeout' }), CONNECT_DEADLINE_MS);
    socket.once('secureConnect', () =>
      finish({ ok: true, authorized: socket.authorized, san: socket.getPeerCertificate().subjectaltname ?? '' }),
    );
    socket.once('error', (err) => finish({ ok: false, error: (err as NodeJS.ErrnoException).code ?? err.message }));
  });
}

test('admin-console / 设置项 / 保留天数不合规', async () => {
  mgr = await startTestManager();
  const s = await mgr.adminSession();
  const before = await s.get('/admin/api/settings');
  expect(before.status).toBe(200);
  expect(before.body.settings['audit.retentionDays']).toBe(180);

  expectBadSetting(await s.put('/admin/api/settings', { 'audit.retentionDays': 0 }), 'audit.retentionDays');
  expect((await s.get('/admin/api/settings')).body.settings).toEqual(before.body.settings);
});

test('admin-console / 设置项 / 保留天数不合规（边界、类型不对、和合规的项一起给时一项都不改）', async () => {
  mgr = await startTestManager();
  const s = await mgr.adminSession();
  const before = (await s.get('/admin/api/settings')).body.settings;

  for (const v of [3651, -1, 1.5, '30', null]) {
    expectBadSetting(await s.put('/admin/api/settings', { 'audit.retentionDays': v }), 'audit.retentionDays');
  }
  // 合规的项在前、不合规的在后：整个请求不生效
  expectBadSetting(
    await s.put('/admin/api/settings', { 'reclaim.idleMs': 60_000, 'audit.retentionDays': 0 }),
    'audit.retentionDays',
  );
  // 不认识的键
  expectBadSetting(await s.put('/admin/api/settings', { 'deepsea.test.nothing': 1 }), 'deepsea.test.nothing');
  expect((await s.get('/admin/api/settings')).body.settings).toEqual(before);

  // 对照：两端的值合规
  for (const v of [1, 3650]) {
    const ok = await s.put('/admin/api/settings', { 'audit.retentionDays': v });
    expect(ok.status, String(v)).toBe(200);
    expect(ok.body.settings['audit.retentionDays']).toBe(v);
    // 立即生效的项不需要重启
    expect(ok.body.restartRequired).toBe(false);
  }
});

test('admin-console / 设置项 / 改了监听地址', async () => {
  mgr = await startTestManager();
  const s = await mgr.adminSession();
  expect(mgr.app.clientEntry.host).toBe('127.0.0.1');

  const res = await s.put('/admin/api/settings', { 'clientEntry.host': '127.0.0.2' });
  expect(res.status).toBe(200);
  expect(res.body.restartRequired).toBe(true);
  expect(res.body.settings['clientEntry.host']).toBe('127.0.0.2');
  expect(res.body.settings['clientEntry.port']).toBe(0);
  // 再查一次仍提示要重启
  expect((await s.get('/admin/api/settings')).body.restartRequired).toBe(true);

  // 重启之前仍在 127.0.0.1 上
  expect(mgr.app.clientEntry.host).toBe('127.0.0.1');
  expect(await tcpConnect('127.0.0.1', mgr.app.clientEntry.port)).toBe('connected');

  await mgr.restart();
  expect(mgr.app.clientEntry.host).toBe('127.0.0.2');
  expect(await tcpConnect('127.0.0.2', mgr.app.clientEntry.port)).toBe('connected');

  // 重启后用的就是库里的值，不再提示
  const after = await mgr.adminSession();
  expect((await after.get('/admin/api/settings')).body.restartRequired).toBe(false);
});

test('admin-console / 后台只监听本机 / 设置里改后台的地址', async () => {
  mgr = await startTestManager();
  const s = await mgr.adminSession();
  const before = (await s.get('/admin/api/settings')).body.settings;
  expect(before['admin.host']).toBe('127.0.0.1');

  for (const host of ['0.0.0.0', '127.0.0.2', '::', 'localhost']) {
    expectBadSetting(await s.put('/admin/api/settings', { 'admin.host': host }), 'admin.host');
  }
  expect((await s.get('/admin/api/settings')).body.settings).toEqual(before);
  expect(mgr.store.settings.all()['admin.host']).toBe('127.0.0.1');

  // 重启后仍只在 127.0.0.1 上
  await mgr.restart();
  expect(mgr.app.admin.host).toBe('127.0.0.1');
});

test('admin-console / 中转端入口的证书 / 改了使用端入口的主机名', async () => {
  mgr = await startTestManager();
  const s = await mgr.adminSession();
  const caBefore = mgr.ca;
  const name = 'deepsea.example.invalid';

  // 改之前，这个主机名校验不过
  const pre = await handshake(mgr.app.clientEntry.port, name, caBefore);
  expect(pre.ok).toBe(false);
  if (!pre.ok) expect(pre.error).not.toBe('timeout');

  const res = await s.put('/admin/api/settings', { 'clientEntry.hostnames': [name] });
  expect(res.status).toBe(200);
  expect(res.body.restartRequired).toBe(true);
  expect(res.body.settings['clientEntry.hostnames']).toEqual([name]);

  await mgr.restart();

  // 同一个 CA
  expect(mgr.ca).toBe(caBefore);
  expect(readFileSync(path.join(mgr.dir, CA_CERT_FILE), 'utf8')).toBe(caBefore);

  // 使用端入口送出的证书带新主机名，能用原来的 CA 校验通过
  const hs = await handshake(mgr.app.clientEntry.port, name, caBefore);
  expect(hs).toMatchObject({ ok: true, authorized: true });
  if (hs.ok) expect(hs.san.split(',').map((x) => x.trim())).toContain(`DNS:${name}`);

  // 数据目录里的证书文件也一样；localhost、127.0.0.1 仍在
  const caCert = new X509Certificate(caBefore);
  const cert = new X509Certificate(readFileSync(path.join(mgr.dir, CLIENT_ENTRY_CERT_FILE)));
  const sans = (cert.subjectAltName ?? '').split(',').map((x) => x.trim());
  expect(sans).toEqual(expect.arrayContaining([`DNS:${name}`, 'DNS:localhost', 'IP Address:127.0.0.1']));
  expect(cert.checkIssued(caCert)).toBe(true);
  expect(cert.verify(caCert.publicKey)).toBe(true);
  expect(await handshake(mgr.app.clientEntry.port, 'localhost', caBefore)).toMatchObject({ ok: true, authorized: true });
});

test('admin-console / 中转端入口的证书 / 改了使用端入口的主机名（不合规的主机名回 400）', async () => {
  mgr = await startTestManager();
  const s = await mgr.adminSession();
  const before = (await s.get('/admin/api/settings')).body.settings;
  for (const v of [['deepsea example'], ['deepsea_test.invalid'], 'deepsea.example.invalid', [''], [1]]) {
    expectBadSetting(await s.put('/admin/api/settings', { 'clientEntry.hostnames': v }), 'clientEntry.hostnames');
  }
  expect((await s.get('/admin/api/settings')).body.settings).toEqual(before);
});
