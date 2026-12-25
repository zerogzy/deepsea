// 场景测试：hyperv-provider / 交给 Hyper-V 的建 VM 参数
// 依据：openspec/changes/p3b-vm-access/specs/hyperv-provider/spec.md「交给 Hyper-V 的建 VM 参数」；
//       design.md 决策 2（create 调 P3a 的 createVm：name、cpus、memoryMiB、diskGiB、vlan、
//       managerUrl = wss://deepsea-manager:<中转端入口的实际端口>/agent、caPem（数据目录的 ca.crt）、token、switchName、
//       baseImage（当前的 agent 镜像）、vmRoot；日志只记操作名和 P3a 的错误码，不记参数的值）。
//
// P3a 的 createVm 不把 token、managerUrl、caPem 交给 runner，只写进 seed.iso（hv.calls 里的 seedPath）：这三项从 seed 里读
// （独立的 ISO 读取器）。场景里的 8443 是举例：测试的中转端入口监听端口 0，按实际端口断言。
// 接入凭据确实是这台 VM 的：拿它连中转端入口能握手成功。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { handshakeOutcome } from '../helpers.ts';
import {
  AGENT_TOKEN_RE,
  createVmApi,
  createVmCall,
  expectNoTokenPart,
  getVm,
  HV_TEST_TIMEOUT_MS,
  readSeed,
  startHvEnv,
  stringValues,
  SWITCH,
  vmNameOf,
  waitCreated,
  waitCreateFailed,
} from './helpers.ts';
import type { HvEnv } from './helpers.ts';

let env: HvEnv | undefined;
afterEach(async () => {
  await env?.stop();
  env = undefined;
});

const samePath = (a: unknown, b: string): boolean =>
  typeof a === 'string' && path.win32.normalize(a).replace(/\\+$/, '').toLowerCase() === path.win32.normalize(b).replace(/\\+$/, '').toLowerCase();

describe('hyperv-provider / 交给 Hyper-V 的建 VM 参数', () => {
  test(
    'hyperv-provider / 交给 Hyper-V 的建 VM 参数 / 参数',
    async () => {
      env = await startHvEnv();
      const { m, s, hv, image, vmRoot } = env;
      const vmId = await createVmApi(s, 'vm-a', { cpuCount: 2, memoryMiB: 4096, diskGiB: 64 });
      const pd = await waitCreated(m, vmId);
      const name = vmNameOf(vmId);
      const call = createVmCall(hv, name);

      expect(call.params['cpus']).toBe(2);
      expect(call.params['memoryMiB']).toBe(4096);
      expect(call.params['diskGiB']).toBe(64);
      expect(call.params['vlan']).toBe(pd.vlan);
      expect(call.params['switchName']).toBe(SWITCH);
      expect(samePath(call.params['baseImage'], image), `baseImage=${String(call.params['baseImage'])}`).toBe(true);
      expect(samePath(call.params['vmRoot'], vmRoot), `vmRoot=${String(call.params['vmRoot'])}`).toBe(true);
      // Hyper-V 上建出来的就是这些值
      expect(hv.vm(name)).toMatchObject({ cpus: 2, memoryMiB: 4096 });

      const seed = readSeed(call.params['seedPath']);
      expect(seed.managerUrl).toBe(`wss://deepsea-manager:${m.app.agentEntry.port}/agent`);
      expect(seed.caPem).toBe(readFileSync(path.join(m.dir, 'ca.crt'), 'utf8'));
      expect(seed.token).toMatch(AGENT_TOKEN_RE);
      // 是这台 VM 的接入凭据：握手成功
      expect(handshakeOutcome(await m.connectAgent(seed.token))).toEqual({ ok: true });

      // 接入凭据不在日志里
      expectNoTokenPart(m.logLines.join('\n'), seed.token, '日志');
    },
    HV_TEST_TIMEOUT_MS,
  );

  test(
    'hyperv-provider / 交给 Hyper-V 的建 VM 参数 / 建失败时日志里没有凭据',
    async () => {
      env = await startHvEnv();
      const { m, s, hv } = env;
      const logStart = m.logLines.length;
      // 建 VM 停在 Hyper-V 那一步（seed 已经写出），读出凭据后让它以 hyperv 失败（失败后 P3a 会删掉 VM 目录和 seed）
      const h = hv.hold('createVm');
      hv.failNext('createVm', 'hyperv');
      const vmId = await createVmApi(s, 'vm-a');
      const held = await h.reached;
      expect(held.params['name']).toBe(vmNameOf(vmId));
      const { token } = readSeed(held.params['seedPath']);
      expect(token, '前提：从 seed 里读到了接入凭据').toMatch(AGENT_TOKEN_RE);
      h.release();

      await waitCreateFailed(m, vmId);
      const view = await getVm(s, vmId);
      expect(view.createFailed).toBe('provider_error');

      // 这段时间的日志里有操作名和错误码
      const entries = m.logLines.slice(logStart).flatMap((l) => {
        try {
          return [JSON.parse(l) as Record<string, unknown>];
        } catch {
          return [];
        }
      });
      const hit = entries.find((e) => {
        const vals = stringValues(e);
        return vals.some((v) => v.includes('createVm')) && vals.includes('hyperv');
      });
      expect(hit, `日志里应有一条带操作名 createVm 和错误码 hyperv：${m.logLines.slice(logStart).join('\n')}`).toBeDefined();

      // 没有接入凭据的任何部分：日志、VM 详情和列表的响应
      expectNoTokenPart(m.logLines.join('\n'), token, '日志');
      expectNoTokenPart(JSON.stringify(view), token, 'VM 详情');
      expectNoTokenPart((await s.get('/admin/api/vms')).text, token, 'VM 列表');
    },
    HV_TEST_TIMEOUT_MS,
  );
});
