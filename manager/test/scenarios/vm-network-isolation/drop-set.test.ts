// 场景测试：vm-network-isolation / VM 访问不到内网和宿主机的其他端口
// 依据：openspec/changes/p3b-vm-access/specs/vm-network-isolation/spec.md「VM 访问不到内网和宿主机的其他端口」（MODIFIED）
//       的「规则里有补全的网段」「丢弃地址的参数不合规」，另加"合法的丢弃地址出现在生成的规则里"；
//       design.md 决策 5（宿主机的公网地址：dropAddresses，每项是合法的 IPv4，最多 64 个）、决策 14 的 B7（补全的网段）。
// 单元层：只看生成的规则集文本和 installNetwork 的接口；规则真的生效与否在 isolation.e2e.test.ts 里从 VM 里实际去连。
//
// 规则集的判据不依赖集合名：
// - forward 链里的"丢弃规则"是以 drop 结尾、带 `ip daddr` 的行；
// - 它引用的集合（`ip daddr @<名字>`）或直接列出的地址（`ip daddr { ... }`、`ip daddr <地址>`）就是丢弃集合；
// - 丢弃规则要排在 forward 链里第一条"出 uplink0、不限目的地址"的放行规则之前，否则丢不掉。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { createFakeHyperV, getRunId, makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import { HyperVParamError } from '../../../src/hyperv/errors.ts';
import { nftRuleset as nftRulesetImpl, PRIVATE_RANGES, routerConfig, ROUTER_FILES } from '../../../src/hyperv/router-config.ts';
import { installNetwork } from '../../../src/hyperv/vms.ts';
import { readIso } from '../vm-provisioning/iso-reader.ts';

/**
 * 本组给 nftRuleset 加的第二个参数（tasks.md 3.3）。写这份测试时实现还只有一个参数，
 * 这里按约定的签名取用，免得类型检查先挂；实现加上参数后这层转换可以去掉。
 */
const nftRuleset = nftRulesetImpl as (relayPort: number, dropAddresses?: readonly string[]) => string;

const RELAY_PORT = 8443;
const MACS = { trunkMac: '02AABBCCDDEE', uplinkMac: '02AABBCCDDEF' } as const;

/** 规格列出的 14 个网段。 */
const SPEC_RANGES = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/4',
  '240.0.0.0/4',
] as const;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/** 元素（地址或网段）作为独立的一项出现在文本里：前后是空白、逗号、花括号或行首行尾，避免 10.0.0.0/8 误配 110.0.0.0/8。 */
function hasElement(text: string, element: string, allowSlash32 = false): boolean {
  const body = escapeRe(element) + (allowSlash32 ? '(?:/32)?' : '');
  return new RegExp(`(?:^|[\\s{,])${body}(?=[\\s,}]|$)`, 'm').test(text);
}

/** 取出 forward 链的正文（按行，去掉首尾空白）。 */
function forwardLines(rules: string): string[] {
  // 和 manager/test/hyperv-unit/router-config.test.ts 一样按两格缩进的右花括号找链的结尾
  const m = /^ {2}chain forward \{\n([\s\S]*?)^ {2}\}/m.exec(rules);
  if (m === null) throw new Error('the ruleset has no forward chain');
  return m[1]!
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '');
}

/** 规则集里所有 `set <名字> { ... }` 块：名字到正文。 */
function sets(rules: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of rules.matchAll(/^ {2}set (\S+) \{\n([\s\S]*?)^ {2}\}/gm)) out.set(m[1]!, m[2]!);
  return out;
}

interface DropTarget {
  /** forward 链里的行号。 */
  line: number;
  /** 这条丢弃规则作用的地址文本：引用的集合正文，或行内直接列出的部分。 */
  text: string;
}

/**
 * forward 链里每条按目的地址丢弃的规则及其目标。
 * 只算排在第一条"出 uplink0、不限目的地址、也不是 dnat/ct state"的放行规则之前的那些（排在它后面的丢不掉）。
 */
function forwardDropTargets(rules: string): DropTarget[] {
  const lines = forwardLines(rules);
  const allSets = sets(rules);
  const generalAccept = lines.findIndex(
    (l) => /\baccept$/.test(l) && l.includes('oifname "uplink0"') && !l.includes('daddr') && !l.startsWith('ct ') && !l.includes('ct status'),
  );
  const limit = generalAccept === -1 ? lines.length : generalAccept;
  const out: DropTarget[] = [];
  for (let i = 0; i < limit; i++) {
    const l = lines[i]!;
    if (!/\bdrop$/.test(l) || !l.includes('ip daddr')) continue;
    for (const ref of l.matchAll(/ip daddr @(\S+)/g)) {
      const body = allSets.get(ref[1]!);
      if (body !== undefined) out.push({ line: i, text: body });
    }
    const inline = /ip daddr (\{[^}]*\}|[\d./]+)/.exec(l);
    if (inline !== null) out.push({ line: i, text: inline[1]! });
  }
  return out;
}

/** 断言 element 在 forward 链的某条（有效的）丢弃规则里。 */
function expectDropped(rules: string, element: string, allowSlash32 = false): void {
  const targets = forwardDropTargets(rules);
  expect(
    targets.some((t) => hasElement(t.text, element, allowSlash32)),
    `${element} should be in a set (or list) that a forward drop rule references before the general accept`,
  ).toBe(true);
}

function catchErr(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return undefined;
}

function expectDropParamError(err: unknown): void {
  expect(err).toBeInstanceOf(HyperVParamError);
  expect((err as HyperVParamError).param).toBe('dropAddresses');
}

/** n 个互不相同的公网地址：1.0.0.1、1.0.0.2……（n ≤ 254）。 */
function publicAddresses(n: number): string[] {
  return Array.from({ length: n }, (_, i) => `1.0.0.${i + 1}`);
}

/** 准备 installNetwork 的环境：假 Hyper-V（有 Default Switch）、vmRoot、假的路由镜像。 */
function installEnv(tag: string) {
  const runId = getRunId();
  const switchName = `deepsea-test-${runId}-sw`;
  const routerName = `deepsea-test-${runId}-router`;
  const dir = makeTempDir(tag);
  const vmRoot = path.join(dir, 'vms');
  mkdirSync(vmRoot);
  const routerImage = path.join(dir, 'router-test.vhdx');
  writeFileSync(routerImage, 'fake router image');
  const hv = createFakeHyperV();
  hv.addSwitch('Default Switch', 'Internal');
  return { hv, switchName, routerName, vmRoot, routerImage };
}

// 判据自检：现有实现里已经丢弃的网段要被认出来，没写进规则的地址不能被误认为丢弃了（证明下面的失败不是判据写错）。
describe('vm-network-isolation / VM 访问不到内网和宿主机的其他端口 / 判据自检', () => {
  test('P3a 已有的网段被认作丢弃，规则里没有的地址不被认作丢弃', () => {
    const rules = nftRuleset(RELAY_PORT);
    for (const r of ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '100.64.0.0/10']) expectDropped(rules, r);
    const targets = forwardDropTargets(rules);
    for (const a of ['8.8.8.8', '0.0.0.0/0', '110.0.0.0/8', '0.0.0.0/8x']) {
      expect(targets.some((t) => hasElement(t.text, a, true)), `${a} should not be seen as dropped`).toBe(false);
    }
  });
});

describe('vm-network-isolation / VM 访问不到内网和宿主机的其他端口 / 规则里有补全的网段', () => {
  test('PRIVATE_RANGES 正好是规格列出的 14 个网段', () => {
    expect([...PRIVATE_RANGES].sort()).toEqual([...SPEC_RANGES].sort());
    expect(new Set(PRIVATE_RANGES).size).toBe(PRIVATE_RANGES.length);
  });

  test('生成的规则集里，forward 链的丢弃集合含全部 14 个网段（不给 dropAddresses）', () => {
    const rules = nftRuleset(RELAY_PORT);
    for (const r of SPEC_RANGES) expectDropped(rules, r);
  });

  test('给了 dropAddresses 时 14 个网段仍然都在丢弃集合里', () => {
    const rules = nftRuleset(RELAY_PORT, ['8.8.4.4']);
    for (const r of SPEC_RANGES) expectDropped(rules, r);
  });

  test('routerConfig 生成的规则集同样含全部 14 个网段', () => {
    const { nftRuleset: rules } = routerConfig({ relayPort: RELAY_PORT, ...MACS });
    for (const r of SPEC_RANGES) expectDropped(rules, r);
  });
});

describe('vm-network-isolation / VM 访问不到内网和宿主机的其他端口 / 丢弃地址的参数不合规', () => {
  const cases: [string, string[]][] = [
    ['1.2.3.4/0', ['1.2.3.4/0']],
    ['not-an-ip', ['not-an-ip']],
    ['65 个合法地址', publicAddresses(65)],
  ];
  for (const [what, dropAddresses] of cases) {
    test(`installNetwork 收到 ${what}：以参数错误失败，没有调用 runner，没有建路由 VM 和它的目录`, async () => {
      const { hv, switchName, routerName, vmRoot, routerImage } = installEnv('dropbad');
      let caught: unknown;
      try {
        await installNetwork({ switchName, routerName, routerImage, vmRoot, relayPort: RELAY_PORT, dropAddresses }, { runner: hv.runner });
      } catch (err) {
        caught = err;
      }
      expectDropParamError(caught);
      expect(hv.calls).toEqual([]);
      expect(hv.vm(routerName)).toBeUndefined();
      expect(existsSync(path.join(vmRoot, routerName))).toBe(false);
    });
  }

  // 合法的地址混着一个不合规的：同样拒绝（不是只查第一项）
  test('installNetwork 收到合法地址后跟一个不合规的：以参数错误失败，没有调用 runner', async () => {
    const { hv, switchName, routerName, vmRoot, routerImage } = installEnv('dropmix');
    let caught: unknown;
    try {
      await installNetwork(
        { switchName, routerName, routerImage, vmRoot, relayPort: RELAY_PORT, dropAddresses: ['8.8.4.4', '1.1.1.1', '0.0.0.0/0'] },
        { runner: hv.runner },
      );
    } catch (err) {
      caught = err;
    }
    expectDropParamError(caught);
    expect(hv.calls).toEqual([]);
    expect(existsSync(path.join(vmRoot, routerName))).toBe(false);
  });

  const badValues: [string, string][] = [
    ['超过 255 的段 256.1.1.1', '256.1.1.1'],
    ['前导零 01.2.3.4', '01.2.3.4'],
    ['空字符串', ''],
    ['IPv6 ::1', '::1'],
    ['前面带空格', ' 1.2.3.4'],
    ['后面带空格', '1.2.3.4 '],
    ['中间带空格', '1.2. 3.4'],
    ['带换行', '1.2.3.4\n'],
    ['逗号连着两个地址', '1.2.3.4,10.0.0.1'],
    ['带花括号', '1.2.3.4 }'],
    ['只有三段', '1.2.3'],
    ['五段', '1.2.3.4.5'],
  ];
  for (const [what, value] of badValues) {
    test(`routerConfig 收到${what}：抛 HyperVParamError（dropAddresses）`, () => {
      expectDropParamError(catchErr(() => routerConfig({ relayPort: RELAY_PORT, ...MACS, dropAddresses: [value] })));
    });
  }

  test('routerConfig 收到 65 个合法地址：抛 HyperVParamError（dropAddresses）', () => {
    expectDropParamError(catchErr(() => routerConfig({ relayPort: RELAY_PORT, ...MACS, dropAddresses: publicAddresses(65) })));
  });

  test('参数错误的信息里不写地址的值', () => {
    const err = catchErr(() => routerConfig({ relayPort: RELAY_PORT, ...MACS, dropAddresses: ['not-an-ip'] }));
    expectDropParamError(err);
    expect((err as Error).message).not.toContain('not-an-ip');
  });
});

describe('vm-network-isolation / VM 访问不到内网和宿主机的其他端口 / 合法的丢弃地址出现在生成的规则里', () => {
  test('nftRuleset：8.8.4.4、1.1.1.1 出现在规则集里，并在 forward 链里被丢弃', () => {
    const addrs = ['8.8.4.4', '1.1.1.1'];
    const rules = nftRuleset(RELAY_PORT, addrs);
    // 对照：不给时规则集里没有这两个地址
    const plain = nftRuleset(RELAY_PORT);
    for (const a of addrs) {
      expect(hasElement(plain, a, true), `${a} should not appear without dropAddresses`).toBe(false);
      expect(hasElement(rules, a, true), `${a} should appear in the ruleset`).toBe(true);
      expectDropped(rules, a, true);
    }
    // 中转端口的转发仍在
    expect(rules).toContain(String(RELAY_PORT));
  });

  test('routerConfig：dropAddresses 进生成的规则集', () => {
    const { nftRuleset: rules } = routerConfig({ relayPort: RELAY_PORT, ...MACS, dropAddresses: ['8.8.4.4', '1.1.1.1'] });
    expectDropped(rules, '8.8.4.4', true);
    expectDropped(rules, '1.1.1.1', true);
  });

  test('正好 64 个地址通过，全部进丢弃规则', () => {
    const addrs = publicAddresses(64);
    const rules = nftRuleset(RELAY_PORT, addrs);
    for (const a of addrs) expectDropped(rules, a, true);
    const { nftRuleset: viaConfig } = routerConfig({ relayPort: RELAY_PORT, ...MACS, dropAddresses: addrs });
    for (const a of addrs) expectDropped(viaConfig, a, true);
  });

  test('不给 dropAddresses 或给空数组时规则集能生成', () => {
    const plain = nftRuleset(RELAY_PORT);
    const empty = nftRuleset(RELAY_PORT, []);
    expect(plain.length).toBeGreaterThan(0);
    expect(empty.length).toBeGreaterThan(0);
    expect(() => routerConfig({ relayPort: RELAY_PORT, ...MACS })).not.toThrow();
    expect(() => routerConfig({ relayPort: RELAY_PORT, ...MACS, dropAddresses: [] })).not.toThrow();
    // 空数组不能生成空的集合元素这类 nft 不认的写法：至少 14 个网段照常在
    for (const r of SPEC_RANGES) expectDropped(empty, r);
  });

  test('installNetwork：合法的 dropAddresses 写进路由 VM seed 里的规则集', async () => {
    const { hv, switchName, routerName, vmRoot, routerImage } = installEnv('dropok');
    await installNetwork(
      { switchName, routerName, routerImage, vmRoot, relayPort: RELAY_PORT, dropAddresses: ['8.8.4.4', '1.1.1.1'] },
      { runner: hv.runner },
    );
    const create = hv.calls.find((c) => c.op === 'createRouterVm');
    expect(create, 'createRouterVm should have been called').toBeDefined();
    const seedPath = create!.params.seedPath as string;
    const iso = readIso(readFileSync(seedPath));
    const ud = iso.files.find((f) => f.name === 'user-data')!.data.toString('utf8');
    const parsed = JSON.parse(ud.slice(ud.indexOf('\n') + 1)) as { write_files: { path: string; content: string }[] };
    const rules = parsed.write_files.find((f) => f.path === ROUTER_FILES.nftRuleset)?.content;
    expect(rules, 'the seed should write the nft ruleset').toBeDefined();
    expectDropped(rules!, '8.8.4.4', true);
    expectDropped(rules!, '1.1.1.1', true);
    for (const r of SPEC_RANGES) expectDropped(rules!, r);
  });
});
