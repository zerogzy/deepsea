// 场景测试：admin-console / 中转端入口的证书
// 依据：openspec/changes/p2-manager/specs/admin-console/spec.md「中转端入口的证书」，design.md 决策 2、18，
// tasks.md 4.1 的安全项（只信任数据目录的 CA、rejectUnauthorized 保持默认、按 deepsea-manager 校验主机名）。
//
// "改了使用端入口的主机名"要经后台的设置接口改，在 settings.int.test.ts。
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import { afterEach, expect, test } from 'vitest';
import { AGENT_ENTRY_CERT_FILE, CA_CERT_FILE, CLIENT_ENTRY_CERT_FILE } from '../../../src/data-dir.ts';
import { generateCa } from '../../../src/tls.ts';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';

/** 一次 TLS 握手最多等多久（本机回环）。 */
const HANDSHAKE_DEADLINE_MS = 2_000;

let mgr: TestManager | undefined;
afterEach(async () => {
  await mgr?.stop();
  mgr = undefined;
});

type HandshakeResult = { ok: true; authorized: boolean } | { ok: false; error: string };

/** 连 127.0.0.1:<port>，按 servername 校验主机名，只信任给定的 CA；rejectUnauthorized 保持默认。 */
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
    const timer = setTimeout(() => finish({ ok: false, error: 'timeout' }), HANDSHAKE_DEADLINE_MS);
    socket.once('secureConnect', () => finish({ ok: true, authorized: socket.authorized }));
    socket.once('error', (err) => finish({ ok: false, error: (err as NodeJS.ErrnoException).code ?? err.message }));
  });
}

test('admin-console / 中转端入口的证书 / 中转端按 deepsea-manager 校验证书', async () => {
  mgr = await startTestManager();
  const ca = readFileSync(path.join(mgr.dir, CA_CERT_FILE), 'utf8');
  expect(mgr.ca).toBe(ca);
  const port = mgr.app.agentEntry.port;

  // 把 deepsea-manager 解析到管理端：连 127.0.0.1，用 deepsea-manager 作为 SNI 和要校验的主机名
  expect(await handshake(port, 'deepsea-manager', ca)).toEqual({ ok: true, authorized: true });

  // 反例：主机名不在证书里，握手失败
  const wrongName = await handshake(port, 'deepsea-wrong.invalid', ca);
  expect(wrongName.ok).toBe(false);
  if (!wrongName.ok) expect(wrongName.error).not.toBe('timeout');

  // 反例：信任的是另一个 CA，握手失败
  const otherCa = await generateCa({ commonName: 'deepsea-test-other-ca' });
  const wrongCa = await handshake(port, 'deepsea-manager', otherCa.certPem);
  expect(wrongCa.ok).toBe(false);
  if (!wrongCa.ok) expect(wrongCa.error).not.toBe('timeout');

  // 证书的 SAN 和签发者
  const caCert = new X509Certificate(ca);
  const agentCert = new X509Certificate(readFileSync(path.join(mgr.dir, AGENT_ENTRY_CERT_FILE)));
  const clientCert = new X509Certificate(readFileSync(path.join(mgr.dir, CLIENT_ENTRY_CERT_FILE)));
  const sans = (c: X509Certificate): string[] => (c.subjectAltName ?? '').split(',').map((s) => s.trim());
  expect(sans(agentCert)).toContain('DNS:deepsea-manager');
  expect(sans(clientCert)).toEqual(expect.arrayContaining(['DNS:localhost', 'IP Address:127.0.0.1']));
  for (const cert of [agentCert, clientCert]) {
    expect(cert.checkIssued(caCert)).toBe(true);
    expect(cert.verify(caCert.publicKey)).toBe(true);
  }
  // 反例：另一个 CA 签不出这两张
  const other = new X509Certificate(otherCa.certPem);
  expect(agentCert.verify(other.publicKey)).toBe(false);
});
