// 端到端测试：vm-image（真实 Hyper-V）。
// 依据：openspec/changes/p3a-vm-infra/specs/vm-image/spec.md
//       「镜像按构建输入的内容哈希命名和缓存」（镜像是只读的：单元层已测，这里看一次真实镜像）、
//       「镜像里的软件」（登录 shell 找得到运行时、Node 版本）、
//       「moor 用户和登录方式」（没有对外监听的端口、没有 sshd、密码锁定、免密 sudo）、
//       「中转端作为系统服务运行」（起机后自动连回管理端、以 moor 运行、中转端进程被杀后自动重启、停止服务时结束 exec 留下的进程）、
//       「claude 自动更新」（timer 已启用、claude update 不用交互、没有关闭自动更新）；
//       tasks.md 10.1；design.md 决策 9（服务）、决策 10（测试网关、资源、锁、前提检查、期限）。
//
// 拓扑：宿主机上跑测试网关（vm-gateway.ts，假 token）；网络安装建 Private 交换机和路由 VM；用 agent 黄金镜像建一台 VM，
// VLAN 200。VM 里的命令都经网关的 exec 执行（moor 用户的 bash -lc），正式 VM 没有别的入口。
// 准备和收尾见 ../hyperv-e2e.ts。只在 MOOR_E2E=1 时收集（scripts/lib/test-layers.ts）。
import { readFileSync, statSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { BUILD_DISK_GIB } from '../../../src/hyperv/image/build.ts';
import type { ImageManifest } from '../../../src/hyperv/image/build.ts';
import { NODE_VERSION, UBUNTU_ISO } from '../../../src/hyperv/image/inputs.ts';
import { resourceName } from '../../hyperv/resources.ts';
import {
  createVmsAndWaitOnline,
  EXEC_MS,
  expectExit0,
  logRouterTiming,
  setupHyperVE2e,
  setupTimeoutMs,
  teardownHyperVE2e,
  teardownTimeoutMs,
  VM_ONLINE_MS,
  vmExec,
} from '../hyperv-e2e.ts';
import type { HyperVE2eEnv, HyperVE2eState, TestVm } from '../hyperv-e2e.ts';

const VM = resourceName('img');
const VLAN = 200;
/** 中转端被杀后：网关看到断开（进程一死 TCP 就断）、systemd 5 秒后重启它、它再连上来。 */
const AGENT_OFFLINE_MS = 60_000;
const AGENT_RESTART_MS = 2 * 60_000;
/** claude update 的期限（规格：5 分钟）。 */
const CLAUDE_UPDATE_MS = 5 * 60_000;

const state: HyperVE2eState = {};
let env: HyperVE2eEnv;
let vm: TestVm;

beforeAll(async () => {
  env = await setupHyperVE2e(state, [VM]);
  vm = (await createVmsAndWaitOnline(env, [{ name: VM, vlan: VLAN, cpus: 2, memoryMiB: 2048, diskGiB: BUILD_DISK_GIB }]))[0]!;
  logRouterTiming(env, [vm]);
}, setupTimeoutMs(1));

afterAll(async () => {
  await teardownHyperVE2e(state);
}, teardownTimeoutMs(1));

/** 文件带只读属性：Windows 上 node 的 stat 把只读属性报成没有写权限位。 */
function isReadOnly(file: string): boolean {
  return (statSync(file).mode & 0o222) === 0;
}

describe('vm-image：镜像（真实 Hyper-V）', () => {
  test('镜像是只读的', () => {
    for (const img of [env.agentImage, env.routerImage]) {
      expect(isReadOnly(img.path), `${img.path} should be read-only`).toBe(true);
      expect(isReadOnly(img.manifestPath), `${img.manifestPath} should be read-only`).toBe(true);
      const manifest = JSON.parse(readFileSync(img.manifestPath, 'utf8')) as ImageManifest;
      expect(manifest.ubuntuIso).toBe(UBUNTU_ISO.name);
    }
    const agent = JSON.parse(readFileSync(env.agentImage.manifestPath, 'utf8')) as ImageManifest;
    expect(agent.nodeVersion).toBe(NODE_VERSION);
    expect(typeof agent.claudeVersion).toBe('string');
    expect(agent.claudeVersion!.trim()).not.toBe('');
  }, 30_000);
});

describe('vm-image：中转端作为系统服务运行', () => {
  test('起机后自动连回管理端', () => {
    // beforeAll 里没有任何人工操作：createVm 之后只等网关记下上线
    expect(env.gateway.isOnline(VM)).toBe(true);
    const online = env.gateway.events.find((e) => e.agentId === VM && e.event === 'agent_online' && e.at >= vm.startedAt);
    expect(online, 'the gateway should have logged agent_online after the vm started').toBeDefined();
    expect(online!.at - vm.startedAt).toBeLessThanOrEqual(VM_ONLINE_MS);
  }, 10_000);

  test('以 moor 运行', async () => {
    const r = await vmExec(env, VM, 'id -un');
    expectExit0(r, 'id -un');
    expect(r.stdout.trim()).toBe('moor');
  }, EXEC_MS + 10_000);
});

describe('vm-image：镜像里的软件', () => {
  test('登录 shell 找得到运行时', async () => {
    const r = await vmExec(env, VM, 'command -v node claude python3');
    expectExit0(r, 'command -v node claude python3');
    const lines = r.stdout.split('\n').map((l) => l.trim()).filter((l) => l !== '');
    expect(lines).toHaveLength(3);
    for (const l of lines) expect(l.startsWith('/'), `${l} should be an absolute path`).toBe(true);
    expect(lines[1]!.startsWith('/home/moor/.local/bin/'), `claude is at ${lines[1]}`).toBe(true);
  }, EXEC_MS + 10_000);

  test('Node 版本', async () => {
    const r = await vmExec(env, VM, 'node --version');
    expectExit0(r, 'node --version');
    expect(r.stdout.trim()).toBe('v24.24.0');
  }, EXEC_MS + 10_000);
});

/** `ss -ltnH` 一行的本地地址（第 4 列）去掉端口和 `%网卡` 后是不是回环地址（127.0.0.0/8、::1）。 */
function listensOnLoopbackOnly(line: string): boolean {
  const local = line.trim().split(/\s+/)[3];
  if (local === undefined) return false;
  const cut = local.lastIndexOf(':');
  if (cut <= 0) return false;
  let host = local.slice(0, cut);
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  host = host.replace(/%[^%]*$/, '');
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) || host === '::1';
}

describe('vm-image：moor 用户和登录方式', () => {
  test('没有对外监听的端口', async () => {
    const r = await vmExec(env, VM, 'ss -ltnH');
    expectExit0(r, 'ss -ltnH');
    const lines = r.stdout.split('\n').filter((l) => l.trim() !== '');
    const external = lines.filter((l) => !listensOnLoopbackOnly(l));
    expect(external, `listening sockets not on a loopback address:\n${r.stdout}`).toEqual([]);
  }, EXEC_MS + 10_000);

  test('没有 sshd', async () => {
    const r = await vmExec(env, VM, 'command -v sshd');
    expect(r.exitCode, `command -v sshd printed ${r.stdout}`).not.toBe(0);
    expect(r.exitCode).not.toBeNull();
  }, EXEC_MS + 10_000);

  test('密码锁定、免密 sudo', async () => {
    const p = await vmExec(env, VM, 'passwd -S moor');
    expectExit0(p, 'passwd -S moor');
    expect(p.stdout.trim().split(/\s+/)[1]).toBe('L');
    const s = await vmExec(env, VM, 'sudo -n true');
    expectExit0(s, 'sudo -n true');
  }, 2 * EXEC_MS + 10_000);
});

describe('vm-image：claude 自动更新', () => {
  test('timer 已启用', async () => {
    const r = await vmExec(env, VM, 'systemctl is-enabled moor-claude-update.timer');
    expectExit0(r, 'systemctl is-enabled moor-claude-update.timer');
    expect(r.stdout.trim()).toBe('enabled');
  }, EXEC_MS + 10_000);

  test('没有关闭自动更新', async () => {
    const e = await vmExec(env, VM, `bash -lc 'echo "\${DISABLE_AUTOUPDATER-unset}"'`);
    expectExit0(e, 'echo DISABLE_AUTOUPDATER');
    expect(e.stdout.trim()).toBe('unset');
    const f = await vmExec(env, VM, 'if [ -e /home/moor/.claude/settings.json ]; then cat /home/moor/.claude/settings.json; else echo MOOR-TEST-ABSENT; fi');
    expectExit0(f, 'read settings.json');
    const text = f.stdout.trim();
    if (text !== 'MOOR-TEST-ABSENT') {
      expect(text).not.toContain('DISABLE_AUTOUPDATER');
      const settings = JSON.parse(text) as Record<string, unknown>;
      expect(settings.autoUpdates).not.toBe(false);
    }
  }, 2 * EXEC_MS + 10_000);

  test('claude update 不用交互', async () => {
    const r = await vmExec(env, VM, 'claude update', { stdin: '', timeoutMs: CLAUDE_UPDATE_MS });
    expect(r.timedOut, `claude update did not finish within ${CLAUDE_UPDATE_MS} ms\nstdout: ${r.stdout}\nstderr: ${r.stderr}`).toBe(false);
    expectExit0(r, 'claude update');
  }, CLAUDE_UPDATE_MS + 30_000);
});

/** systemd 记的中转端主进程号。 */
async function agentMainPid(): Promise<number> {
  const r = await vmExec(env, VM, 'systemctl show -p MainPID --value moor-agent');
  expectExit0(r, 'systemctl show MainPID');
  const pid = Number(r.stdout.trim());
  expect(Number.isInteger(pid) && pid > 0, `MainPID is ${r.stdout.trim()}`).toBe(true);
  return pid;
}

describe('vm-image：中转端进程被杀和服务重启', () => {
  // exec 本身跑在中转端的控制组里：直接杀中转端或重启服务会连这条 exec 一起结束，结果送不回来。
  // 所以经 setsid -f 起一个脱离的子进程，1 秒后再动手，exec 先正常返回。

  test('中转端进程被杀后自动重启', async () => {
    const before = await agentMainPid();
    const since = Date.now();
    const r = await vmExec(env, VM, `setsid -f bash -c 'sleep 1; sudo kill -KILL ${before}' </dev/null >/dev/null 2>&1`);
    expectExit0(r, 'schedule kill');
    const offlineAt = await env.gateway.waitOffline(VM, AGENT_OFFLINE_MS, since);
    await env.gateway.waitOnline(VM, AGENT_RESTART_MS, offlineAt);
    const after = await agentMainPid();
    expect(after).not.toBe(before);
  }, AGENT_OFFLINE_MS + AGENT_RESTART_MS + 3 * EXEC_MS + 10_000);

  test('停止服务时结束 exec 留下的进程', async () => {
    const marker = `moor-test-marker-${Math.random().toString(16).slice(2, 10)}`;
    // 用 [m] 开头的模式：pgrep 不会匹配到自己这条命令行
    const pattern = `[m]${marker.slice(1)}`;
    const start = await vmExec(env, VM, `setsid -f bash -c 'exec -a ${marker} sleep 86400' </dev/null >/dev/null 2>&1`);
    expectExit0(start, 'start the setsid process');
    // 对照：重启之前查得到它
    const seen = await vmExec(env, VM, `pgrep -f '${pattern}'`);
    expectExit0(seen, 'pgrep before restart');

    const since = Date.now();
    const restart = await vmExec(env, VM, `setsid -f bash -c 'sleep 1; sudo systemctl restart moor-agent' </dev/null >/dev/null 2>&1`);
    expectExit0(restart, 'schedule restart');
    const offlineAt = await env.gateway.waitOffline(VM, AGENT_OFFLINE_MS, since);
    await env.gateway.waitOnline(VM, AGENT_RESTART_MS, offlineAt);

    const gone = await vmExec(env, VM, `pgrep -f '${pattern}'`);
    expect(gone.exitCode, `the setsid process is still there: ${gone.stdout}`).toBe(1);
  }, AGENT_OFFLINE_MS + AGENT_RESTART_MS + 4 * EXEC_MS + 10_000);
});
