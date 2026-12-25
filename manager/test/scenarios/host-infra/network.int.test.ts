// 场景测试：host-infra / 启动时准备网络（第一次启动、已经装好、路由 VM 关着、中转端口改了、没有权限建交换机、重新安装网络）
// 依据：openspec/changes/p3b-vm-access/specs/host-infra/spec.md「启动时准备网络」；design.md 决策 3（网络的状态
//       pending → installing → ready 或 failed；镜像就绪后算出期望的路由配置 {routerImage, relayPort, dropAddresses}，
//       和设置 infra.router 比较：路由 VM 在、配置一样时 stopped 就开机；不在或不一样时 removeNetwork({keepSwitch:true})
//       再 installNetwork；失败记告警 network_failed，权限错误时状态里带 install-network-admin.ps1 -SwitchName deepsea-sw；
//       POST /admin/api/infra/network/reinstall 强制拆了重装，记管理审计 infra.network_reinstall）。
//
// 集成层：startInfraEnv 走真实的启动准备（假构建、假 Hyper-V，见 helpers.ts）。网络安装经 P3a 的 installNetwork /
// removeNetwork，落到假 Hyper-V 的 getSwitch、createSwitch、createRouterVm、removeVm、startVm 这些操作上。
//
// 测试管理端的中转端入口端口是 0（每次启动换一个）。"配置和上次一样"的用例在重启前把当前端口写进设置，
// 重启后用同一个端口；"中转端口改了"让它保持 0，重启后换成另一个端口。
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import { waitAudit } from '../audit-log/helpers.ts';
import type { Rec } from '../audit-log/helpers.ts';
import {
  alerts,
  callsSince,
  INFRA_TEST_TIMEOUT_MS,
  infraState,
  postVm,
  readRouterSeed,
  reinstallNetwork,
  ROUTER,
  startInfraEnv,
  SWITCH,
  waitHvCall,
  waitNetwork,
  waitNetworkFailed,
  waitNetworkReady,
  waitReady,
} from './helpers.ts';
import type { InfraEnv } from './helpers.ts';

let env: InfraEnv | undefined;
afterEach(async () => {
  await env?.stop();
  env = undefined;
});

/** 把当前的中转端入口端口写进设置：重启后管理端监听同一个端口，期望的路由配置不变。 */
function pinAgentPort(e: InfraEnv): number {
  const port = e.m.app.agentEntry.port;
  e.m.app.store.settings.setMany({ 'agentEntry.port': port });
  return port;
}

describe('host-infra / 启动时准备网络', () => {
  test(
    'host-infra / 启动时准备网络 / 第一次启动',
    async () => {
      env = await startInfraEnv({ mode: 'hold', existingSwitch: false });
      const { s, hv, stages } = env;
      expect(hv.switches.map((x) => x.name), '前提：Hyper-V 上没有 DeepSea 的交换机').not.toContain(SWITCH);
      expect(hv.vm(ROUTER), '前提：没有路由 VM').toBeUndefined();

      // 镜像还在构建：网络在等镜像（pending），没有动 Hyper-V 的网络
      await stages.stage(1);
      const before = await infraState(s);
      expect(before.image.state, '前提：镜像在构建').toBe('building');
      expect(before.network.state, '镜像没就绪时网络是 pending').toBe('pending');
      expect(hv.count('createSwitch') + hv.count('createRouterVm'), '镜像没就绪时不装网络').toBe(0);

      stages.releaseAll();
      await waitReady(s);
      const net = await waitNetworkReady(s);
      expect(net.dropAddresses, '默认网卡只有私有地址：丢弃名单是空的').toEqual([]);

      const sw = hv.switches.filter((x) => x.name === SWITCH);
      expect(sw, `建出了交换机 ${SWITCH}`).toHaveLength(1);
      expect(sw[0]!.switchType).toBe('Private');
      expect(hv.count('createSwitch'), '交换机建了一次').toBe(1);
      const router = hv.vm(ROUTER);
      expect(router, `建出了路由 VM ${ROUTER}`).toBeDefined();
      expect(router!.kind).toBe('router');
      expect(router!.state).toBe('Running');
      expect(router!.adapters.find((a) => a.mode === 'trunk')?.switchName, '路由 VM 的 trunk 网卡接在 deepsea-sw 上').toBe(SWITCH);
      // 转发的是中转端入口的端口
      expect(readRouterSeed(hv).relayPort).toBe(env.m.app.agentEntry.port);
    },
    INFRA_TEST_TIMEOUT_MS,
  );

  test(
    'host-infra / 启动时准备网络 / 已经装好',
    async () => {
      env = await startInfraEnv({ mode: 'succeed', existingSwitch: false });
      const { hv } = env;
      await waitNetworkReady(env.s);
      expect(hv.count('createRouterVm'), '前提：第一次启动装了网络').toBe(1);
      expect(hv.vm(ROUTER)?.state, '前提：路由 VM 在运行').toBe('Running');
      const port = pinAgentPort(env);

      const from = hv.calls.length;
      const s2 = await env.restart();
      expect(env.m.app.agentEntry.port, '前提：重启后中转端口没变').toBe(port);
      await waitReady(s2);
      await waitNetworkReady(s2);

      expect(callsSince(hv, from, 'removeVm'), '没有删除路由 VM').toEqual([]);
      expect(callsSince(hv, from, 'createRouterVm'), '没有重建路由 VM').toEqual([]);
      expect(callsSince(hv, from, 'createSwitch'), '没有再建交换机').toEqual([]);
      expect(hv.vm(ROUTER)?.state).toBe('Running');
    },
    INFRA_TEST_TIMEOUT_MS,
  );

  test(
    'host-infra / 启动时准备网络 / 路由 VM 关着',
    async () => {
      env = await startInfraEnv({ mode: 'succeed', existingSwitch: false });
      const { hv } = env;
      await waitNetworkReady(env.s);
      expect(hv.count('createRouterVm'), '前提：第一次启动装了网络').toBe(1);
      const port = pinAgentPort(env);
      // 路由 VM 关机了（比如有人在 Hyper-V 管理器里关了它），配置没变，再启动管理端
      hv.setVmState(ROUTER, 'Off');

      const from = hv.calls.length;
      const s2 = await env.restart();
      expect(env.m.app.agentEntry.port, '前提：重启后中转端口没变').toBe(port);
      await waitReady(s2);
      await waitNetworkReady(s2);

      expect(callsSince(hv, from, 'startVm').map((c) => c.params.name), '把路由 VM 开机').toEqual([ROUTER]);
      expect(hv.vm(ROUTER)?.state).toBe('Running');
      expect(callsSince(hv, from, 'removeVm'), '没有删除路由 VM').toEqual([]);
      expect(callsSince(hv, from, 'createRouterVm'), '没有重建路由 VM').toEqual([]);
    },
    INFRA_TEST_TIMEOUT_MS,
  );

  test(
    'host-infra / 启动时准备网络 / 中转端口改了',
    async () => {
      env = await startInfraEnv({ mode: 'succeed', existingSwitch: false });
      const { hv } = env;
      await waitNetworkReady(env.s);
      const created = await postVm(env.s, 'vm-a');
      expect(created.status, `前提：建出一台中转端 VM（error=${String(created.body?.error)}）`).toBe(201);
      const agentVms = (): typeof hv.vms => hv.vms.filter((v) => v.kind === 'vm');
      expect(agentVms(), '前提：Hyper-V 上有一台中转端 VM').toHaveLength(1);
      const oldPort = env.m.app.agentEntry.port;
      expect(readRouterSeed(hv).relayPort, '前提：路由 VM 转发的是原来的端口').toBe(oldPort);

      // 设置里的端口保持 0：重启后监听另一个端口
      const from = hv.calls.length;
      const s2 = await env.restart();
      const newPort = env.m.app.agentEntry.port;
      expect(newPort, '前提：重启后中转端口变了').not.toBe(oldPort);
      await waitReady(s2);
      await waitHvCall(hv, (c) => hv.calls.indexOf(c) >= from && c.op === 'createRouterVm', '重建路由 VM（createRouterVm）');
      const net = await waitNetworkReady(s2);
      expect(net.state).toBe('ready');

      expect(callsSince(hv, from, 'removeVm').map((c) => c.params.name), '删掉了旧的路由 VM').toEqual([ROUTER]);
      expect(callsSince(hv, from, 'createRouterVm'), '路由 VM 重建了一次').toHaveLength(1);
      expect(readRouterSeed(hv).relayPort, '新的路由 VM 转发的是新端口').toBe(newPort);
      // 交换机留着（keepSwitch），中转端 VM 仍接在上面
      expect(callsSince(hv, from, 'removeSwitch'), '没有删交换机').toEqual([]);
      expect(hv.switches.filter((x) => x.name === SWITCH)).toHaveLength(1);
      const vms = agentVms();
      expect(vms, '中转端 VM 还在').toHaveLength(1);
      expect(vms[0]!.adapters.map((a) => a.switchName), '中转端 VM 仍接在 deepsea-sw 上').toEqual([SWITCH]);
    },
    INFRA_TEST_TIMEOUT_MS,
  );

  test(
    'host-infra / 启动时准备网络 / 没有权限建交换机',
    async () => {
      env = await startInfraEnv({ mode: 'hold', existingSwitch: false });
      const { s, hv, stages } = env;
      hv.failNext('createSwitch', 'permission');
      stages.releaseAll();
      await waitReady(s);

      const failed = await waitNetworkFailed(s);
      expect(typeof failed.error === 'string' && failed.error.length > 0, `error=${String(failed.error)}`).toBe(true);
      expect(typeof failed.at === 'string' && !Number.isNaN(Date.parse(failed.at)), `at=${String(failed.at)}`).toBe(true);
      expect(typeof failed.adminCommand, `权限失败时带要以管理员身份运行的命令：${JSON.stringify(failed)}`).toBe('string');
      expect(failed.adminCommand).toContain('install-network-admin.ps1');
      expect(failed.adminCommand).toContain(SWITCH);
      expect(hv.vm(ROUTER), '没有建路由 VM').toBeUndefined();

      const got = (await alerts(s)).filter((a) => a.kind === 'network_failed');
      expect(got, '告警列表里有一条 network_failed').toHaveLength(1);
    },
    INFRA_TEST_TIMEOUT_MS,
  );

  test(
    'host-infra / 启动时准备网络 / 重新安装网络',
    async () => {
      env = await startInfraEnv({ mode: 'succeed', existingSwitch: false });
      const { m, s, hv } = env;
      await waitNetworkReady(s);
      expect(hv.count('createRouterVm'), '前提：第一次启动装了网络').toBe(1);

      const from = hv.calls.length;
      const res = await reinstallNetwork(s);
      expect(res.status, `error=${String(res.body?.error)}`).toBe(202);
      await waitHvCall(hv, (c) => hv.calls.indexOf(c) >= from && c.op === 'createRouterVm', '重建路由 VM（createRouterVm）');
      await waitNetwork(s, (st) => st.state === 'ready', 'ready（重新安装之后）');

      const ops = hv.calls.slice(from).map((c) => `${c.op}:${String(c.params.name ?? c.params.switchName ?? '')}`);
      const removed = ops.indexOf(`removeVm:${ROUTER}`);
      const recreated = ops.indexOf(`createRouterVm:${ROUTER}`);
      expect(removed, `先删掉了路由 VM：${ops.join(', ')}`).toBeGreaterThanOrEqual(0);
      expect(recreated, `再建了路由 VM：${ops.join(', ')}`).toBeGreaterThan(removed);
      expect(hv.vm(ROUTER)?.state).toBe('Running');

      const isReinstall = (r: Rec): boolean => r.cat === 'admin' && r.action === 'infra.network_reinstall';
      const recs = await waitAudit(m, (rs) => rs.some(isReinstall), 'infra.network_reinstall 的管理操作');
      const hits = recs.filter(isReinstall);
      expect(hits).toHaveLength(1);
      expect(hits[0]!.actor?.username, '操作者是 admin').toBe('admin');
    },
    INFRA_TEST_TIMEOUT_MS,
  );

  // 审查意见 F5：期望的路由配置还要比上行交换机和 VM 根目录，改了设置重启后重建路由 VM，不判 ready 了事
  test(
    'host-infra / 启动时准备网络：上行交换机改了，重启后路由 VM 重建、接到新交换机上（审查意见 F5）',
    async () => {
      env = await startInfraEnv({ mode: 'succeed', existingSwitch: false });
      const { hv } = env;
      await waitNetworkReady(env.s);
      const uplinkOf = (): string | undefined => hv.vm(ROUTER)?.adapters.find((a) => a.name === 'uplink')?.switchName;
      expect(uplinkOf(), '前提：路由 VM 的上行网卡接在 Default Switch 上').toBe('Default Switch');
      pinAgentPort(env);
      const NEW_UPLINK = 'deepsea-test-uplink-2';
      hv.addSwitch(NEW_UPLINK, 'Internal');
      env.m.app.store.settings.setMany({ 'hyperv.uplinkSwitch': NEW_UPLINK });

      const from = hv.calls.length;
      const s2 = await env.restart();
      await waitReady(s2);
      await waitHvCall(hv, (c) => hv.calls.indexOf(c) >= from && c.op === 'createRouterVm', '重建路由 VM（createRouterVm）');
      await waitNetworkReady(s2);

      expect(callsSince(hv, from, 'removeVm').map((c) => c.params.name), '删掉了旧的路由 VM').toEqual([ROUTER]);
      expect(callsSince(hv, from, 'createRouterVm').map((c) => c.params.uplinkSwitch), '按新的上行交换机重建了一次').toEqual([NEW_UPLINK]);
      expect(uplinkOf(), '新的路由 VM 接在新的上行交换机上').toBe(NEW_UPLINK);
    },
    INFRA_TEST_TIMEOUT_MS,
  );

  test(
    'host-infra / 启动时准备网络：VM 根目录改了，重启后按旧目录删掉路由 VM、在新目录里重建（审查意见 F5）',
    async () => {
      env = await startInfraEnv({ mode: 'succeed', existingSwitch: false });
      const { hv } = env;
      await waitNetworkReady(env.s);
      const oldRoot = path.join(env.m.dir, 'vms');
      expect(hv.vm(ROUTER)?.path.toLowerCase(), '前提：路由 VM 在默认的 VM 根目录里').toBe(path.win32.join(oldRoot, ROUTER).toLowerCase());
      pinAgentPort(env);
      const newRoot = makeTempDir('vmroot2');
      env.m.app.store.settings.setMany({ 'hyperv.vmRoot': newRoot });

      const from = hv.calls.length;
      const s2 = await env.restart();
      await waitReady(s2);
      await waitHvCall(hv, (c) => hv.calls.indexOf(c) >= from && c.op === 'createRouterVm', '重建路由 VM（createRouterVm）');
      const net = await waitNetworkReady(s2);
      expect(net.state).toBe('ready');

      expect(callsSince(hv, from, 'removeVm').map((c) => c.params.name), '删掉了旧的路由 VM').toEqual([ROUTER]);
      expect(callsSince(hv, from, 'createRouterVm').map((c) => String(c.params.vmRoot).toLowerCase()), '在新目录里重建了一次').toEqual([newRoot.toLowerCase()]);
      expect(hv.vm(ROUTER)?.path.toLowerCase(), '新的路由 VM 在新的 VM 根目录里').toBe(path.win32.join(newRoot, ROUTER).toLowerCase());
    },
    INFRA_TEST_TIMEOUT_MS,
  );
});
