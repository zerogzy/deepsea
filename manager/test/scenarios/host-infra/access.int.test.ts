// 场景测试：host-infra / 基础设施的状态只给管理员看（没登录、使用端入口上没有）
// 依据：openspec/changes/p3b-vm-access/specs/host-infra/spec.md「基础设施的状态只给管理员看」（GET /admin/api/infra 只在后台、
//       没有后台会话时 401）；design.md 决策 3。
//
// 集成层：startInfraEnv 走真实的启动准备。使用端入口上的请求照 sub-accounts 的 clientRaw（TLS，只信任管理端的 CA）。
// 两个用例各自先确认带会话时 GET infra 是 200、而且是完整的状态（image、network、hostAddresses、firewall），
// 免得"接口根本不存在"也被当成 401 / 404 通过。
import { afterEach, describe, expect, test } from 'vitest';
import { clientRaw } from '../sub-accounts/helpers.ts';
import { INFRA_TEST_TIMEOUT_MS, infraState, startInfraEnv } from './helpers.ts';
import type { InfraEnv } from './helpers.ts';

let env: InfraEnv | undefined;
afterEach(async () => {
  await env?.stop();
  env = undefined;
});

describe('host-infra / 基础设施的状态只给管理员看', () => {
  test(
    'host-infra / 基础设施的状态只给管理员看 / 没登录',
    async () => {
      env = await startInfraEnv({ mode: 'succeed' });
      const { m, s } = env;
      await infraState(s);

      const anon = await m.adminRequest('GET', '/admin/api/infra');
      expect(anon.status, '不带后台会话').toBe(401);
      expect(anon.body?.image, '401 的响应里没有基础设施的状态').toBeUndefined();
      expect(anon.body?.network).toBeUndefined();
    },
    INFRA_TEST_TIMEOUT_MS,
  );

  test(
    'host-infra / 基础设施的状态只给管理员看 / 使用端入口上没有',
    async () => {
      env = await startInfraEnv({ mode: 'succeed' });
      const { m, s } = env;
      await infraState(s);

      const res = await clientRaw(m, '/admin/api/infra', { method: 'GET', contentType: null });
      expect(res.status, '使用端入口上请求 /admin/api/infra').toBe(404);
      const text = res.body.toString('utf8');
      expect(text, '响应里没有基础设施的状态').not.toContain('"network"');
      expect(text).not.toContain('"image"');
    },
    INFRA_TEST_TIMEOUT_MS,
  );
});
