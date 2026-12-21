// 场景测试：gateway-routing / 网关只提供 TLS 连接
// 依据：specs/gateway-routing/spec.md；接入路径和鉴权方式见 manager/src/gateway.ts 的说明。
import { afterEach, expect, test } from 'vitest';
import { WebSocket } from 'ws';
import { startTestGateway } from '../../../../packages/test-kit/src/index.ts';
import type { TestGateway } from '../../../../packages/test-kit/src/index.ts';

let gw: TestGateway | undefined;
afterEach(async () => {
  await gw?.close();
  gw = undefined;
});

/** 用不加密的 ws:// 连，返回 'open' 或 'failed'。 */
function plainConnect(url: string, token: string): Promise<'open' | 'failed'> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } });
    let settled = false;
    const finish = (r: 'open' | 'failed'): void => {
      if (settled) return;
      settled = true;
      resolve(r);
      ws.terminate();
    };
    ws.once('open', () => finish('open'));
    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      finish('failed');
    });
    ws.once('error', () => finish('failed'));
    ws.once('close', () => finish('failed'));
  });
}

test.each(['/agent', '/client'])('gateway-routing / 网关只提供 TLS 连接 / 用不加密的方式连接（%s）', async (path) => {
  gw = await startTestGateway();
  // 用合法的 token，确保失败不是因为鉴权
  const token = path === '/agent' ? gw.agentToken('agent-a') : gw.clientToken('client-agent-a');
  const r = await plainConnect(`ws://127.0.0.1:${gw.port}${path}`, token);
  expect(r).toBe('failed');
  // 对照：同一端口用 wss 能连上
  const ok = await gw.connect(path, token);
  expect(ok.ok).toBe(true);
});
