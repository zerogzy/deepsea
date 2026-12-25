// 端到端测试：vm-image（真实 Hyper-V）。
// 依据：openspec/changes/p3a-vm-infra/specs/vm-image/spec.md
//       「镜像按构建输入的内容哈希命名和缓存」（镜像是只读的：单元层已测，这里看一次真实镜像）、
//       「镜像里的软件」（登录 shell 找得到运行时、Node 版本）、
//       「deepsea 用户和登录方式」（没有对外监听的端口、没有 sshd、密码锁定、免密 sudo）、
//       「中转端作为系统服务运行」（起机后自动连回管理端、以 deepsea 运行、中转端进程被杀后自动重启、停止服务时结束 exec 留下的进程）、
//       「claude 自动更新」（timer 已启用、claude update 不用交互、没有关闭自动更新）；
//       tasks.md 10.1；design.md 决策 9（服务）、决策 10（测试网关、资源、锁、前提检查、期限）。
//       p3b 加：openspec/changes/p3b-vm-access/specs/vm-image/spec.md「claude 走 stable 通道」「自动装安全补丁，不自动重启」
//       （p3b 的 tasks.md 5.1、design.md 决策 10）。
//
// 拓扑：宿主机上跑测试网关（vm-gateway.ts，假 token）；网络安装建 Private 交换机和路由 VM；用 agent 黄金镜像建一台 VM，
// VLAN 200。VM 里的命令都经网关的 exec 执行（deepsea 用户的 bash -lc），正式 VM 没有别的入口。
// 准备和收尾见 ../hyperv-e2e.ts。只在 DEEPSEA_E2E=1 时收集（scripts/lib/test-layers.ts）。
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { AgentHealth } from '@deepsea/protocol';
import { agentPackageEntries } from '../../../src/hyperv/image/agent-package.ts';
import { BUILD_DISK_GIB } from '../../../src/hyperv/image/build.ts';
import { buildTar } from '../../../src/hyperv/image/tar.ts';
import type { ImageManifest } from '../../../src/hyperv/image/build.ts';
import { NODE_VERSION, UBUNTU_ISO } from '../../../src/hyperv/image/inputs.ts';
import { vlanAddresses } from '../../../src/hyperv/vlan.ts';
import { resourceName } from '../../hyperv/resources.ts';
import { EXEC_REPLY_MARGIN_MS } from '../../hyperv/vm-gateway.ts';
import {
  createVmsAndWaitOnline,
  EXEC_MS,
  expectExit0,
  logRouterTiming,
  newHyperVE2eState,
  runHyperVE2eSetup,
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
/** 测试网关的 exec 从总期限里扣掉的部分：等使用端连上（最多 10 秒）和等回应的余量（EXEC_REPLY_MARGIN_MS）。 */
const EXEC_OVERHEAD_MS = 10_000 + EXEC_REPLY_MARGIN_MS;

/**
 * 打印 ~/.claude.json 里 installMethod、autoUpdates、autoUpdatesProtectedForNative 三项组成的 JSON 对象（没有的项是 null），
 * 文件不在时打印 DEEPSEA-TEST-ABSENT。文件里可能有账号信息，不打印别的内容。
 */
const CLAUDE_JSON_AUTO_UPDATES_PY = `
import json, os
p = os.path.expanduser('~/.claude.json')
if not os.path.exists(p):
    print('DEEPSEA-TEST-ABSENT')
else:
    with open(p) as f:
        c = json.load(f)
    print(json.dumps({k: c.get(k) for k in ('installMethod', 'autoUpdates', 'autoUpdatesProtectedForNative')}))
`;

const state: HyperVE2eState = newHyperVE2eState();
let env: HyperVE2eEnv;
let vm: TestVm;

beforeAll(async () => {
  await runHyperVE2eSetup(state, async () => {
    env = await setupHyperVE2e(state, [VM]);
    vm = (await createVmsAndWaitOnline(state, env, [{ name: VM, vlan: VLAN, cpus: 2, memoryMiB: 2048, diskGiB: BUILD_DISK_GIB }]))[0]!;
    logRouterTiming(env, [vm]);
  });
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
  test('起机后自动连回管理端', async () => {
    // beforeAll 里没有任何人工操作：createVm 之后只等网关记下上线
    expect(env.gateway.isOnline(VM)).toBe(true);
    const online = env.gateway.events.find((e) => e.agentId === VM && e.event === 'agent_online' && e.at >= vm.startedAt);
    expect(online, 'the gateway should have logged agent_online after the vm started').toBeDefined();
    expect(online!.at - vm.startedAt).toBeLessThanOrEqual(VM_ONLINE_MS);
    // 中转端是在 cloud-init 处理完这份 seed 之后起来的：这次开机的 instance 已经建好，cloud-init 做完、没有报错
    const link = await vmExec(env, VM, 'test -L /var/lib/cloud/instance');
    expectExit0(link, 'test -L /var/lib/cloud/instance');
    const st = await vmExec(env, VM, 'cloud-init status --long');
    expect(st.exitCode, `cloud-init status --long exited ${String(st.exitCode)}\nstdout: ${st.stdout}\nstderr: ${st.stderr}`).not.toBeNull();
    const status = /^status:\s*(\S+)/m.exec(st.stdout)?.[1];
    expect(status, `cloud-init status --long:\n${st.stdout}`).toBe('done');
    // errors 一项：没有，或者是空列表
    const errors = /^errors:\s*(.*)$/m.exec(st.stdout)?.[1]?.trim();
    expect(errors === undefined || errors === '[]', `cloud-init reported errors:\n${st.stdout}`).toBe(true);
    // 退出码 1 是 cloud-init 出错（2 是只有可恢复的警告，不算 errors）
    expect(st.exitCode, `cloud-init status --long:\n${st.stdout}`).not.toBe(1);
  }, 2 * EXEC_MS + 10_000);

  test('以 deepsea 运行', async () => {
    const r = await vmExec(env, VM, 'id -un');
    expectExit0(r, 'id -un');
    expect(r.stdout.trim()).toBe('deepsea');
  }, EXEC_MS + 10_000);
});

describe('vm-image：镜像里的软件', () => {
  test('登录 shell 找得到运行时', async () => {
    const r = await vmExec(env, VM, 'command -v node claude python3');
    expectExit0(r, 'command -v node claude python3');
    const lines = r.stdout.split('\n').map((l) => l.trim()).filter((l) => l !== '');
    expect(lines).toHaveLength(3);
    for (const l of lines) expect(l.startsWith('/'), `${l} should be an absolute path`).toBe(true);
    expect(lines[1]!.startsWith('/home/deepsea/.local/bin/'), `claude is at ${lines[1]}`).toBe(true);
  }, EXEC_MS + 10_000);

  test('Node 版本', async () => {
    const r = await vmExec(env, VM, 'node --version');
    expectExit0(r, 'node --version');
    expect(r.stdout.trim()).toBe('v24.24.0');
  }, EXEC_MS + 10_000);
});

describe('vm-image：DNS', () => {
  // design.md 决策 7 的 DNS 一条：resolved 会把网关降级成 TCP，路由 VM 的 TCP 查询拿不到回答，所以 glibc 直接问网关
  test('DNS 直接问网关，不经 resolved 的 stub', async () => {
    const link = await vmExec(env, VM, 'readlink /etc/resolv.conf');
    expectExit0(link, 'readlink /etc/resolv.conf');
    expect(link.stdout.trim(), `readlink /etc/resolv.conf printed ${link.stdout}`).toBe('../run/systemd/resolve/resolv.conf');

    const conf = await vmExec(env, VM, 'cat /etc/resolv.conf');
    expectExit0(conf, 'cat /etc/resolv.conf');
    const nameservers = conf.stdout
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => /^nameserver\s/.test(l))
      .map((l) => l.split(/\s+/)[1]);
    expect(nameservers, `/etc/resolv.conf:\n${conf.stdout}`).toEqual([vlanAddresses(VLAN).gateway]);

    const ns = await vmExec(env, VM, "grep -E '^[[:space:]]*hosts:' /etc/nsswitch.conf");
    expectExit0(ns, 'grep hosts in /etc/nsswitch.conf');
    const hostsLines = ns.stdout.split('\n').filter((l) => l.trim() !== '');
    expect(hostsLines.length, `hosts lines in /etc/nsswitch.conf:\n${ns.stdout}`).toBeGreaterThanOrEqual(1);
    for (const l of hostsLines) expect(l, `hosts lines in /etc/nsswitch.conf:\n${ns.stdout}`).not.toMatch(/\bresolve\b/);

    const q = await vmExec(env, VM, 'timeout 15 getent ahostsv4 api.anthropic.com');
    expectExit0(q, 'timeout 15 getent ahostsv4 api.anthropic.com');
    expect(q.stdout.trim(), `getent ahostsv4 api.anthropic.com printed ${q.stdout}`).not.toBe('');
  }, 4 * EXEC_MS + 10_000);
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

describe('vm-image：deepsea 用户和登录方式', () => {
  test('没有对外监听的端口', async () => {
    const r = await vmExec(env, VM, 'ss -ltnH');
    expectExit0(r, 'ss -ltnH');
    const lines = r.stdout.split('\n').filter((l) => l.trim() !== '');
    const external = lines.filter((l) => !listensOnLoopbackOnly(l));
    expect(external, `listening sockets not on a loopback address:\n${r.stdout}`).toEqual([]);
  }, EXEC_MS + 10_000);

  test('没有 sshd', async () => {
    // 规格的步骤：登录 shell 的 PATH 里找不到
    const r = await vmExec(env, VM, 'command -v sshd');
    expect(r.exitCode, `command -v sshd printed ${r.stdout}`).not.toBe(0);
    expect(r.exitCode).not.toBeNull();
    // deepsea 的 PATH 可能不含 sbin：对照证明加上 sbin 后找得到 sbin 里的程序，再用同样的 PATH 查 sshd
    const sbinPath = 'PATH=$PATH:/usr/sbin:/sbin';
    const control = await vmExec(env, VM, `${sbinPath} command -v useradd`);
    expectExit0(control, 'control: command -v useradd with sbin in PATH');
    const withSbin = await vmExec(env, VM, `${sbinPath} command -v sshd`);
    expect(withSbin.exitCode, `sshd found with sbin in PATH: ${withSbin.stdout}`).not.toBe(0);
    expect(withSbin.exitCode).not.toBeNull();
    // 文件不在，包也没装
    const file = await vmExec(env, VM, 'test ! -e /usr/sbin/sshd');
    expectExit0(file, 'test ! -e /usr/sbin/sshd');
    // 包没装按 dpkg 记的状态判断，不看 dpkg-query -W 的退出码：包在可用列表里但没装时，-W 照样退出 0（实测输出
    // `openssh-server\t`，版本为空）。两种都算没装：dpkg 知道这个包、状态是 not-installed 或 config-files（删了程序、
    // 留着配置）；dpkg 根本不知道这个包，退出 1、没有输出。查询本身没跑成（超时、exitCode 为 null、别的退出码）不算。
    const pkg = await vmExec(env, VM, "dpkg-query -W -f='${db:Status-Status}' openssh-server");
    const pkgDetail = `dpkg-query exited ${String(pkg.exitCode)}\nstdout: ${pkg.stdout}\nstderr: ${pkg.stderr}`;
    expect(pkg.exitCode, pkgDetail).not.toBeNull();
    expect([0, 1], pkgDetail).toContain(pkg.exitCode);
    if (pkg.exitCode === 0) expect(['not-installed', 'config-files'], pkgDetail).toContain(pkg.stdout.trim());
    else expect(pkg.stdout.trim(), pkgDetail).toBe('');
  }, 5 * EXEC_MS + 10_000);

  test('密码锁定、免密 sudo', async () => {
    const p = await vmExec(env, VM, 'passwd -S deepsea');
    expectExit0(p, 'passwd -S deepsea');
    expect(p.stdout.trim().split(/\s+/)[1]).toBe('L');
    const s = await vmExec(env, VM, 'sudo -n true');
    expectExit0(s, 'sudo -n true');
  }, 2 * EXEC_MS + 10_000);
});

describe('vm-image：claude 自动更新', () => {
  test('timer 已启用', async () => {
    const r = await vmExec(env, VM, 'systemctl is-enabled deepsea-claude-update.timer');
    expectExit0(r, 'systemctl is-enabled deepsea-claude-update.timer');
    expect(r.stdout.trim()).toBe('enabled');
  }, EXEC_MS + 10_000);

  test('没有关闭自动更新', async () => {
    const e = await vmExec(env, VM, `bash -lc 'echo "\${DISABLE_AUTOUPDATER-unset}"'`);
    expectExit0(e, 'echo DISABLE_AUTOUPDATER');
    expect(e.stdout.trim()).toBe('unset');
    const f = await vmExec(env, VM, 'if [ -e /home/deepsea/.claude/settings.json ]; then cat /home/deepsea/.claude/settings.json; else echo DEEPSEA-TEST-ABSENT; fi');
    expectExit0(f, 'read settings.json');
    const text = f.stdout.trim();
    if (text !== 'DEEPSEA-TEST-ABSENT') {
      expect(text).not.toContain('DISABLE_AUTOUPDATER');
      const settings = JSON.parse(text) as Record<string, unknown>;
      expect(settings.autoUpdates).not.toBe(false);
    }
    // autoUpdates 也可能在 ~/.claude.json（全局配置）。它里面可能有账号信息，只在 VM 里取出相关的三项。
    // 原生安装自己会写 autoUpdates: false：实测（开发 VM 上用临时 HOME 跑官方 install.sh，claude 2.1.357）安装脚本写下
    // "installMethod": "native", "autoUpdates": false, "autoUpdatesProtectedForNative": true，这时（没有 DISABLE_AUTOUPDATER）
    // `claude doctor` 报 `Auto-updates: enabled`。所以 autoUpdates 是 false 时，只有原生安装且 autoUpdatesProtectedForNative
    // 是 true 才算开着自动更新。
    const g = await vmExec(env, VM, 'python3 -', { stdin: CLAUDE_JSON_AUTO_UPDATES_PY });
    expectExit0(g, 'read auto-update keys from ~/.claude.json');
    const out = g.stdout.trim();
    if (out !== 'DEEPSEA-TEST-ABSENT') {
      const keys = JSON.parse(out) as { installMethod: unknown; autoUpdates: unknown; autoUpdatesProtectedForNative: unknown };
      const enabled =
        keys.autoUpdates !== false || (keys.installMethod === 'native' && keys.autoUpdatesProtectedForNative === true);
      expect(enabled, `~/.claude.json auto-update keys: ${out}`).toBe(true);
    }
  }, 3 * EXEC_MS + 10_000);

  test('claude update 不用交互', async () => {
    // exec 的 timeoutMs 是总期限（含等连上和等回应的余量），命令本身至少要有规格的 5 分钟
    const r = await vmExec(env, VM, 'claude update', { stdin: '', timeoutMs: CLAUDE_UPDATE_MS + EXEC_OVERHEAD_MS });
    expect(r.timedOut, `claude update did not finish within ${CLAUDE_UPDATE_MS} ms\nstdout: ${r.stdout}\nstderr: ${r.stderr}`).toBe(false);
    expectExit0(r, 'claude update');
  }, CLAUDE_UPDATE_MS + EXEC_OVERHEAD_MS + 10_000);
});

// p3b：openspec/changes/p3b-vm-access/specs/vm-image/spec.md「claude 走 stable 通道」「自动装安全补丁，不自动重启」；
// design.md 决策 10；tasks.md 5.1。exec 本身就是 deepsea 用户的 bash -lc（见「以 deepsea 运行」），所以"以 deepsea 执行"直接跑。
describe('vm-image / claude 走 stable 通道', () => {
  test('vm-image / claude 走 stable 通道 / 设置里是 stable 通道', async () => {
    const r = await vmExec(env, VM, 'cat /home/deepsea/.claude/settings.json');
    expectExit0(r, 'cat /home/deepsea/.claude/settings.json');
    const settings = JSON.parse(r.stdout) as Record<string, unknown>;
    expect(settings.autoUpdatesChannel, `settings.json:\n${r.stdout}`).toBe('stable');
  }, EXEC_MS + 10_000);

  test('vm-image / claude 走 stable 通道 / 更新时查的是 stable 通道', async () => {
    const who = await vmExec(env, VM, 'id -un');
    expectExit0(who, 'id -un');
    expect(who.stdout.trim(), '前提：exec 以 deepsea 执行').toBe('deepsea');
    const r = await vmExec(env, VM, 'claude update', { stdin: '', timeoutMs: CLAUDE_UPDATE_MS + EXEC_OVERHEAD_MS });
    expect(r.timedOut, `claude update did not finish within ${CLAUDE_UPDATE_MS} ms\nstdout: ${r.stdout}\nstderr: ${r.stderr}`).toBe(false);
    expectExit0(r, 'claude update');
    expect(`${r.stdout}\n${r.stderr}`, 'claude update 的输出应提到 stable').toContain('stable');
  }, EXEC_MS + CLAUDE_UPDATE_MS + EXEC_OVERHEAD_MS + 10_000);
});

/** `apt-config dump` 里 `<key> "<value>";` 这种行的值（只认完全等于 key 的行，不认 key-xxx 或 key::子项）。 */
function aptConfigValues(dump: string, key: string): string[] {
  const out: string[] = [];
  for (const line of dump.split('\n')) {
    const t = line.trim();
    if (!t.startsWith(`${key} `)) continue;
    const m = /^\S+ "(.*)";$/.exec(t);
    if (m) out.push(m[1]!);
  }
  return out;
}

describe('vm-image / 自动装安全补丁，不自动重启', () => {
  test('vm-image / 自动装安全补丁，不自动重启 / 自动更新已打开', async () => {
    const r = await vmExec(env, VM, "apt-config dump | grep -E '^(APT::Periodic::Unattended-Upgrade|Unattended-Upgrade::Automatic-Reboot) '");
    expectExit0(r, 'apt-config dump | grep');
    expect(aptConfigValues(r.stdout, 'APT::Periodic::Unattended-Upgrade'), `apt-config dump:\n${r.stdout}`).toEqual(['1']);
    expect(aptConfigValues(r.stdout, 'Unattended-Upgrade::Automatic-Reboot'), `apt-config dump:\n${r.stdout}`).toEqual(['false']);
  }, EXEC_MS + 10_000);

  test('vm-image / 自动装安全补丁，不自动重启 / 只有安全源', async () => {
    const r = await vmExec(env, VM, "apt-config dump | grep -E '^Unattended-Upgrade::Allowed-Origins'");
    expectExit0(r, 'apt-config dump | grep Allowed-Origins');
    // 列表的每一项是 `Unattended-Upgrade::Allowed-Origins:: "<来源>";`；父节点那行的值是空串，不算来源。
    const origins = aptConfigValues(r.stdout, 'Unattended-Upgrade::Allowed-Origins::').filter((o) => o !== '');
    expect(origins.length, `apt-config dump:\n${r.stdout}`).toBeGreaterThan(0);
    for (const o of origins) {
      expect(o, `origins:\n${r.stdout}`).not.toMatch(/-(updates|backports)$/);
      // 以 -security 结尾，或是 ESM 的安全源（ESMApps / ESM 的 *-security）。
      const ok = o.endsWith('-security') || (/ESM/.test(o) && /security/.test(o));
      expect(ok, `origin ${o} is not a security origin\n${r.stdout}`).toBe(true);
    }
  }, EXEC_MS + 10_000);

  test('vm-image / 自动装安全补丁，不自动重启 / 定时器已启用', async () => {
    const r = await vmExec(env, VM, 'systemctl is-enabled apt-daily-upgrade.timer');
    expectExit0(r, 'systemctl is-enabled apt-daily-upgrade.timer');
    expect(r.stdout.trim()).toBe('enabled');
  }, EXEC_MS + 10_000);

  test('vm-image / 自动装安全补丁，不自动重启 / 装补丁后不重启中转端', async () => {
    const r = await vmExec(env, VM, 'cat /etc/needrestart/conf.d/*.conf');
    expectExit0(r, 'cat /etc/needrestart/conf.d/*.conf');
    // 形如 `$nrconf{override_rc}{qr(^deepsea-agent\.service$)} = 0;`：没注释掉、提到 override_rc 和 deepsea-agent、值是 0（不重启）。
    const lines = r.stdout
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => !l.startsWith('#') && l.includes('override_rc') && l.includes('deepsea-agent'));
    expect(lines.length, `/etc/needrestart/conf.d:\n${r.stdout}`).toBeGreaterThan(0);
    expect(lines.some((l) => /=\s*0\s*;/.test(l)), `override_rc for deepsea-agent should be 0:\n${lines.join('\n')}`).toBe(true);
  }, EXEC_MS + 10_000);
});

/** systemd 记的中转端主进程号。 */
async function agentMainPid(): Promise<number> {
  const r = await vmExec(env, VM, 'systemctl show -p MainPID --value deepsea-agent');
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
    const marker = `deepsea-test-marker-${Math.random().toString(16).slice(2, 10)}`;
    // 用 [m] 开头的模式：pgrep 不会匹配到自己这条命令行
    const pattern = `[m]${marker.slice(1)}`;
    const start = await vmExec(env, VM, `setsid -f bash -c 'exec -a ${marker} sleep 86400' </dev/null >/dev/null 2>&1`);
    expectExit0(start, 'start the setsid process');
    // 对照：重启之前查得到它
    const seen = await vmExec(env, VM, `pgrep -f '${pattern}'`);
    expectExit0(seen, 'pgrep before restart');

    const since = Date.now();
    const restart = await vmExec(env, VM, `setsid -f bash -c 'sleep 1; sudo systemctl restart deepsea-agent' </dev/null >/dev/null 2>&1`);
    expectExit0(restart, 'schedule restart');
    const offlineAt = await env.gateway.waitOffline(VM, AGENT_OFFLINE_MS, since);
    await env.gateway.waitOnline(VM, AGENT_RESTART_MS, offlineAt);

    const gone = await vmExec(env, VM, `pgrep -f '${pattern}'`);
    expect(gone.exitCode, `the setsid process is still there: ${gone.stdout}`).toBe(1);
  }, AGENT_OFFLINE_MS + AGENT_RESTART_MS + 4 * EXEC_MS + 10_000);
});

// p3b：openspec/changes/p3b-vm-access/specs/vm-image/spec.md「中转端按版本放目录」；design.md 决策 9「版本」「VM 里的布局」、
// 决策 10；tasks.md 6.3。exec 是 deepsea 用户的 bash -lc（见「以 deepsea 运行」），`test -w` 判的就是 deepsea 的权限。
// 放在文件最后：上一组重启过中转端，那里已经等它重新上线。

/** agent.health 的期限：中转端要现跑 claude --version、claude auth status。 */
const HEALTH_MS = 30_000;

/**
 * 构建这个镜像时中转端包的版本：`buildTar(await agentPackageEntries())` 的 SHA-256 前 16 个十六进制字符（决策 9）。
 * 镜像按构建输入的内容哈希缓存，中转端包是输入之一，所以 setup 用到的镜像就是用本次检出的这份包建的。
 */
async function expectedAgentVersion(): Promise<string> {
  return createHash('sha256')
    .update(buildTar(await agentPackageEntries()))
    .digest('hex')
    .slice(0, 16);
}

/** 以 cid mgr 调一次 agent.health。 */
async function agentHealth(): Promise<AgentHealth> {
  const r = await env.gateway.requestAgent(VM, 'agent.health', {}, { timeoutMs: HEALTH_MS });
  if (!r.ok) throw new Error(`agent.health failed: ${r.error}${r.error === 'rpc' ? ` ${r.rpc.code} ${r.rpc.message}` : ''}`);
  return r.result;
}

describe('vm-image / 中转端按版本放目录', () => {
  test('vm-image / 中转端按版本放目录 / 目录布局', async () => {
    const link = await vmExec(env, VM, 'readlink /opt/deepsea/agent');
    expectExit0(link, 'readlink /opt/deepsea/agent');
    const target = link.stdout.trim();
    // 链接指向 agent-<版本>：相对的 agent-<版本>，或绝对的 /opt/deepsea/agent-<版本>
    const m = /^(?:\/opt\/deepsea\/)?agent-([0-9a-f]{16})$/.exec(target);
    expect(m, `readlink /opt/deepsea/agent printed ${link.stdout}`).not.toBeNull();
    const version = m![1]!;

    const ver = await vmExec(env, VM, 'cat /opt/deepsea/agent/VERSION');
    expectExit0(ver, 'cat /opt/deepsea/agent/VERSION');
    // 一行，16 个十六进制字符，和链接指向的目录名是同一个版本
    expect(ver.stdout, `VERSION: ${JSON.stringify(ver.stdout)}`).toMatch(/^[0-9a-f]{16}\n?$/);
    expect(ver.stdout.trim()).toBe(version);

    // /opt/deepsea/agent 是符号链接，指向的版本目录是真实目录
    const kinds = await vmExec(env, VM, `test -L /opt/deepsea/agent && test -d /opt/deepsea/agent-${version} && test ! -L /opt/deepsea/agent-${version}`);
    expectExit0(kinds, 'test -L /opt/deepsea/agent && test -d the version directory');
  }, 3 * EXEC_MS + 10_000);

  test('vm-image / 中转端按版本放目录 / 管理端看到的版本', async () => {
    const want = await expectedAgentVersion();
    expect(want, '前提：算出的版本是 16 个十六进制字符').toMatch(/^[0-9a-f]{16}$/);
    const h = await agentHealth();
    expect(h.agentVersion, `agent.health: ${JSON.stringify({ agentVersion: h.agentVersion, lastUpgrade: h.lastUpgrade })}`).toBe(want);
    // 镜像里还没升级过
    expect(h.lastUpgrade).toBeNull();
    // 和 VM 里的版本文件是同一个
    const ver = await vmExec(env, VM, 'cat /opt/deepsea/agent/VERSION');
    expectExit0(ver, 'cat /opt/deepsea/agent/VERSION');
    expect(ver.stdout.trim()).toBe(want);
  }, HEALTH_MS + EXEC_MS + 10_000);

  test('vm-image / 中转端按版本放目录 / 升级脚本和权限', async () => {
    const who = await vmExec(env, VM, 'id -un');
    expectExit0(who, 'id -un');
    expect(who.stdout.trim(), '前提：exec 以 deepsea 执行').toBe('deepsea');

    const st = await vmExec(env, VM, "stat -c '%U %a' /usr/local/sbin/deepsea-agent-upgrade /opt/deepsea");
    expectExit0(st, 'stat deepsea-agent-upgrade /opt/deepsea');
    const lines = st.stdout.split('\n').map((l) => l.trim()).filter((l) => l !== '');
    expect(lines, `stat printed:\n${st.stdout}`).toHaveLength(2);
    for (const [i, what] of ['/usr/local/sbin/deepsea-agent-upgrade', '/opt/deepsea'].entries()) {
      const [owner, mode] = lines[i]!.split(/\s+/);
      expect(owner, `${what}: ${lines[i]}`).toBe('root');
      expect(mode, `${what}: ${lines[i]}`).toMatch(/^[0-7]{3,4}$/);
      // 组和其他用户都没有写权限
      expect(parseInt(mode!, 8) & 0o022, `${what}: ${lines[i]}`).toBe(0);
    }
    // 升级脚本能执行
    const x = await vmExec(env, VM, 'test -x /usr/local/sbin/deepsea-agent-upgrade');
    expectExit0(x, 'test -x /usr/local/sbin/deepsea-agent-upgrade');

    // 暂存目录对 deepsea 可写
    const w = await vmExec(env, VM, 'test -w /var/lib/deepsea/upgrade');
    expectExit0(w, 'test -w /var/lib/deepsea/upgrade');

    // 安装目录 deepsea 不可写（需求正文：安装目录属 root，deepsea 用户不可写）：当前版本的目录和里面的代码
    const nw = await vmExec(env, VM, 'd=$(readlink -f /opt/deepsea/agent); test -w "$d" || test -w "$d/VERSION" || test -w /opt/deepsea');
    expect(nw.exitCode, `deepsea can write into the install directory\nstdout: ${nw.stdout}\nstderr: ${nw.stderr}`).toBe(1);
  }, 5 * EXEC_MS + 10_000);
});
