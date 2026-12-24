// 场景测试：admin-console / 下载 CA 证书
// 依据：openspec/changes/p2-manager/specs/admin-console/spec.md「下载 CA 证书」，design.md 决策 7，api-settings.ts 文件头
// （GET ca.crt 回 CA 证书的 PEM），tasks.md 5.1 的安全项（只有一个 CERTIFICATE 块，没有 PRIVATE KEY）。
import { X509Certificate } from 'node:crypto';
import tls from 'node:tls';
import { afterEach, expect, test } from 'vitest';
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
    const timer = setTimeout(() => finish({ ok: false, error: 'timeout' }), HANDSHAKE_DEADLINE_MS);
    socket.once('secureConnect', () => finish({ ok: true, authorized: socket.authorized }));
    socket.once('error', (err) => finish({ ok: false, error: (err as NodeJS.ErrnoException).code ?? err.message }));
  });
}

test('admin-console / 下载 CA 证书 / 下载 CA 证书', async () => {
  mgr = await startTestManager();
  const s = await mgr.adminSession();

  const res = await s.get('/admin/api/ca.crt');
  expect(res.status).toBe(200);
  expect(String(res.headers['content-type'])).toMatch(/^application\/x-pem-file/);
  const pem = res.text;

  // 只有一个 CERTIFICATE 块，没有私钥
  expect(pem.match(/-----BEGIN CERTIFICATE-----/g)).toHaveLength(1);
  expect(pem.match(/-----END CERTIFICATE-----/g)).toHaveLength(1);
  expect(pem.match(/-----BEGIN [^-]+-----/g)).toEqual(['-----BEGIN CERTIFICATE-----']);
  expect(pem).not.toContain('PRIVATE KEY');

  // 就是数据目录里的那个 CA
  const cert = new X509Certificate(pem);
  expect(cert.ca).toBe(true);
  expect(cert.fingerprint256).toBe(new X509Certificate(mgr.ca).fingerprint256);

  // 用它作为唯一信任的 CA 能连上使用端入口
  expect(await handshake(mgr.app.clientEntry.port, 'localhost', pem)).toEqual({ ok: true, authorized: true });
});

test('admin-console / 下载 CA 证书 / 没登录时下载回 401', async () => {
  mgr = await startTestManager();
  const res = await mgr.adminRequest('GET', '/admin/api/ca.crt');
  expect(res.status).toBe(401);
  expect(res.body?.error).toBe('unauthorized');
  expect(res.text).not.toContain('-----BEGIN');
});
