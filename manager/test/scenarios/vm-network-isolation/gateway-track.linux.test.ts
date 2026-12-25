// 场景测试：vm-network-isolation / VM 能连管理端的中转端口 / 上行网关变化
// 依据：openspec/changes/p3a-vm-infra/specs/vm-network-isolation/spec.md「VM 能连管理端的中转端口」场景"上行网关变化"；
// design.md 决策 8「跟踪上行网关」；脚本的行为约定见 manager/src/hyperv/router-config.ts 文件头"网关跟踪脚本"一段。
//
// 被测的是路由 VM 里的 bash 脚本 manager/hyperv/guest/router/deepsea-router-gateway。
// PATH 最前面放假的 ip、nft（只记录调用、按测试准备的内容回答），不碰真实的路由表和 nftables。
// 假 ip 只回答 `-4 route show default dev uplink0`，假 nft 只认 `list set inet deepsea host_target` 和 `-f -`，
// 其他参数一律非 0 退出，脚本用错了命令会被发现。
import { spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, test } from 'vitest';
import { makeTempDir } from '../../../../packages/test-kit/src/index.ts';

const SCRIPT = fileURLToPath(new URL('../../../hyperv/guest/router/deepsea-router-gateway', import.meta.url));

const IP_ARGS = '-4 route show default dev uplink0';
const NFT_LIST_ARGS = 'list set inet deepsea host_target';
const NFT_APPLY_ARGS = '-f -';

let base: string;
let fakeBin: string;
let confFile: string;

/** 假 ip：参数追加到 ip.log；参数对就输出 ip.out 的内容，否则退出 2。 */
function fakeIp(dir: string): string {
  return `#!/bin/bash
printf '%s\\n' "$*" >> '${dir}/ip.log'
if [ "$*" = '${IP_ARGS}' ]; then
  cat '${dir}/ip.out'
  exit 0
fi
echo "fake ip: unexpected args: $*" >&2
exit 2
`;
}

/** 假 nft：参数追加到 nft.log；`-f -` 时把 stdin 存到 nft-stdin-<第几次调用>；list 时输出 nft-list.out。 */
function fakeNft(dir: string): string {
  return `#!/bin/bash
printf '%s\\n' "$*" >> '${dir}/nft.log'
n=$(wc -l < '${dir}/nft.log')
if [ "$*" = '${NFT_APPLY_ARGS}' ]; then
  cat > '${dir}/nft-stdin-'"$n"
  # 测试放了 nft-apply-fail 时模拟事务加载失败。
  [ ! -e '${dir}/nft-apply-fail' ] || exit 1
  exit 0
fi
if [ "$*" = '${NFT_LIST_ARGS}' ]; then
  cat '${dir}/nft-list.out'
  exit 0
fi
echo "fake nft: unexpected args: $*" >&2
exit 2
`;
}

/** 假 reboot：被调用就记下来（用于"地址里夹带命令"的用例）。 */
function fakeReboot(dir: string): string {
  return `#!/bin/bash
printf '%s\\n' "$*" >> '${dir}/reboot.log'
exit 0
`;
}

function writeExec(file: string, content: string): void {
  writeFileSync(file, content);
  chmodSync(file, 0o755);
}

/** host_target 集合的 `nft list set` 输出；current 为 undefined 时是空集合（没有 elements 行）。 */
function nftListOutput(current: string | undefined): string {
  const elements = current === undefined ? '' : `\t\telements = { ${current} }\n`;
  return `table inet deepsea {\n\tset host_target {\n\t\ttype ipv4_addr\n${elements}\t}\n}\n`;
}

function ipRouteOutput(gateway: string): string {
  return `default via ${gateway} proto dhcp src 192.168.199.7 metric 100\n`;
}

interface Setup {
  /** `ip -4 route show default dev uplink0` 的输出，空串表示没有默认路由。 */
  ipOut: string;
  /** host_target 里当前的元素，undefined 表示空集合。 */
  current: string | undefined;
  relayPort?: number;
  /** relay.env 的完整内容，给了就不用 relayPort。 */
  relayEnv?: string;
}

function runScript(s: Setup): SpawnSyncReturns<string> {
  writeFileSync(path.join(base, 'ip.out'), s.ipOut);
  writeFileSync(path.join(base, 'nft-list.out'), nftListOutput(s.current));
  writeFileSync(confFile, s.relayEnv ?? `RELAY_PORT=${s.relayPort ?? 8443}\n`);
  return spawnSync('bash', [SCRIPT], {
    encoding: 'utf8',
    timeout: 30_000,
    // 只给脚本需要的环境：不继承 SSH_*、BASH_ENV，免得 bash 读 ~/.bashrc 改掉 PATH（见 test-vm-remote.linux.test.ts）。
    env: {
      HOME: base,
      PATH: `${fakeBin}:/usr/bin:/bin`,
      DEEPSEA_ROUTER_CONF: confFile,
    },
  });
}

function readLines(file: string): string[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter((l) => l !== '');
}

function ipCalls(): string[] {
  return readLines(path.join(base, 'ip.log'));
}

function nftCalls(): string[] {
  return readLines(path.join(base, 'nft.log'));
}

/** 每次 `nft -f -` 收到的 stdin，按调用顺序。 */
function nftApplied(): string[] {
  const calls = nftCalls();
  const out: string[] = [];
  calls.forEach((args, i) => {
    if (args === NFT_APPLY_ARGS) out.push(readFileSync(path.join(base, `nft-stdin-${i + 1}`), 'utf8'));
  });
  return out;
}

function expectedTransaction(gateway: string, port: number): string[] {
  return [
    'flush chain inet deepsea relay_target',
    // 带端口的 dnat 前面必须有传输层协议匹配，否则 nft 拒绝加载（nftables 1.0.9 实测）。
    `add rule inet deepsea relay_target meta l4proto tcp dnat ip to ${gateway}:${port}`,
    'flush set inet deepsea host_target',
    `add element inet deepsea host_target { ${gateway} }`,
  ];
}

/** 探测方法本身对：ip 被调用过，且每次都是约定的参数；nft 只用了约定的两种调用。 */
function expectProbedCorrectly(): void {
  const ip = ipCalls();
  expect(ip.length).toBeGreaterThan(0);
  for (const args of ip) expect(args).toBe(IP_ARGS);
  for (const args of nftCalls()) expect([NFT_LIST_ARGS, NFT_APPLY_ARGS]).toContain(args);
}

/** 只调用了一次 `nft -f -`，stdin 去掉末尾换行后按行拆开正好是那四行事务。 */
function expectSingleTransaction(gateway: string, port: number): void {
  const applied = nftApplied();
  expect(applied).toHaveLength(1);
  expect(applied[0]!.replace(/\n+$/, '').split('\n')).toEqual(expectedTransaction(gateway, port));
}

function expectExitZero(r: SpawnSyncReturns<string>): void {
  expect(r.error, r.stderr).toBeUndefined();
  expect(r.signal, r.stderr).toBeNull();
  expect(r.status, r.stderr).toBe(0);
}

beforeEach(() => {
  base = makeTempDir('gwtrack');
  fakeBin = path.join(base, 'bin');
  mkdirSync(fakeBin);
  writeExec(path.join(fakeBin, 'ip'), fakeIp(base));
  writeExec(path.join(fakeBin, 'nft'), fakeNft(base));
  writeExec(path.join(fakeBin, 'reboot'), fakeReboot(base));
  confFile = path.join(base, 'relay.env');
});

describe('vm-network-isolation / VM 能连管理端的中转端口 / 上行网关变化', () => {
  test('网关从 A 变成 B：只调一次 nft -f -，把转发目标和 host_target 换成 B', () => {
    const r = runScript({ ipOut: ipRouteOutput('172.20.16.1'), current: '192.168.192.1' });
    expectExitZero(r);
    expectProbedCorrectly();
    expectSingleTransaction('172.20.16.1', 8443);
  });

  test('host_target 为空（刚开机）：同样只调一次 nft -f -，写入当前网关', () => {
    const r = runScript({ ipOut: ipRouteOutput('192.168.192.1'), current: undefined });
    expectExitZero(r);
    expectProbedCorrectly();
    expectSingleTransaction('192.168.192.1', 8443);
  });

  test('网关没变：退出码 0，不调用 nft -f', () => {
    const r = runScript({ ipOut: ipRouteOutput('192.168.192.1'), current: '192.168.192.1' });
    expectExitZero(r);
    expectProbedCorrectly();
    expect(nftCalls()).not.toContain(NFT_APPLY_ARGS);
  });

  test('没有默认路由：不改，退出码 0', () => {
    const r = runScript({ ipOut: '', current: '192.168.192.1' });
    expectExitZero(r);
    expectProbedCorrectly();
    expect(nftCalls()).not.toContain(NFT_APPLY_ARGS);
  });

  // 前导零（192.168.001.1）按不合法处理：主代理的定法。
  const invalid = ['999.1.1.1', '256.0.0.1', '1.2.3', '1.2.3.4;reboot', '1.2.3.4$(reboot)', 'abc', '192.168.001.1'];
  for (const gateway of invalid) {
    test(`网关地址不合法（${gateway}）：不改，退出码非 0`, () => {
      const r = runScript({ ipOut: ipRouteOutput(gateway), current: '192.168.192.1' });
      expect(r.error, r.stderr).toBeUndefined();
      expect(r.signal, r.stderr).toBeNull();
      expect(r.status).not.toBe(0);
      expectProbedCorrectly();
      expect(nftCalls()).not.toContain(NFT_APPLY_ARGS);
      expect(readLines(path.join(base, 'reboot.log'))).toEqual([]);
    });
  }

  test('端口跟着 relay.env：RELAY_PORT=9443 时规则里是 :9443', () => {
    const r = runScript({ ipOut: ipRouteOutput('172.20.16.1'), current: '192.168.192.1', relayPort: 9443 });
    expectExitZero(r);
    expectProbedCorrectly();
    expectSingleTransaction('172.20.16.1', 9443);
  });

  test('多条默认路由：取第一行的网关', () => {
    const ipOut = `${ipRouteOutput('172.20.16.1')}default via 10.9.9.1 proto dhcp src 10.9.9.7 metric 200\n`;
    const r = runScript({ ipOut, current: '192.168.192.1' });
    expectExitZero(r);
    expectProbedCorrectly();
    expectSingleTransaction('172.20.16.1', 8443);
  });

  test('nft -f 加载事务失败：脚本以非 0 退出', () => {
    writeFileSync(path.join(base, 'nft-apply-fail'), '');
    const r = runScript({ ipOut: ipRouteOutput('172.20.16.1'), current: '192.168.192.1' });
    expect(r.error, r.stderr).toBeUndefined();
    expect(r.signal, r.stderr).toBeNull();
    expect(r.status).not.toBe(0);
    expectProbedCorrectly();
    // 证明失败来自 nft -f，而不是更早的步骤。
    expectSingleTransaction('172.20.16.1', 8443);
  });

  // relay.env 没有合法的 RELAY_PORT：非 0 退出，不调用 ip 和 nft（主代理的定法）。
  const badEnvs: Array<[string, string]> = [
    ['没有 RELAY_PORT', 'OTHER=1\n'],
    ['空文件', ''],
    ['端口不是数字', 'RELAY_PORT=abc\n'],
    ['端口为空', 'RELAY_PORT=\n'],
    ['端口夹带命令', 'RELAY_PORT=8443;reboot\n'],
  ];
  for (const [label, relayEnv] of badEnvs) {
    test(`relay.env 没有合法的 RELAY_PORT（${label}）：非 0 退出，不调用 ip 和 nft`, () => {
      const r = runScript({ ipOut: ipRouteOutput('172.20.16.1'), current: '192.168.192.1', relayEnv });
      expect(r.error, r.stderr).toBeUndefined();
      expect(r.signal, r.stderr).toBeNull();
      expect(r.status).not.toBe(0);
      expect(ipCalls()).toEqual([]);
      expect(nftCalls()).toEqual([]);
      expect(readLines(path.join(base, 'reboot.log'))).toEqual([]);
    });
  }

  test('relay.env 不存在：非 0 退出，不调用 ip 和 nft', () => {
    writeFileSync(path.join(base, 'ip.out'), ipRouteOutput('172.20.16.1'));
    writeFileSync(path.join(base, 'nft-list.out'), nftListOutput('192.168.192.1'));
    const r = spawnSync('bash', [SCRIPT], {
      encoding: 'utf8',
      timeout: 30_000,
      env: { HOME: base, PATH: `${fakeBin}:/usr/bin:/bin`, DEEPSEA_ROUTER_CONF: path.join(base, 'missing.env') },
    });
    expect(r.error, r.stderr).toBeUndefined();
    expect(r.signal, r.stderr).toBeNull();
    expect(r.status).not.toBe(0);
    expect(ipCalls()).toEqual([]);
    expect(nftCalls()).toEqual([]);
  });
});
