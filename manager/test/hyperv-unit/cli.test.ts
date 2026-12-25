// 单元测试：Hyper-V 命令行入口（manager/src/hyperv/cli.ts，tasks 8.4）。用假 runner，不启动 PowerShell。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, test } from 'vitest';
import { makeTempDir } from '../../../packages/test-kit/src/index.ts';
import { runCli } from '../../src/hyperv/cli.ts';
import { HyperVOpError } from '../../src/hyperv/errors.ts';
import type { CliIo } from '../../src/hyperv/cli.ts';
import type { BuildImagesOptions } from '../../src/hyperv/image/build.ts';
import type { OpName } from '../../src/hyperv/validate.ts';
import { validateOpParams } from '../../src/hyperv/validate.ts';
import type { OpRunner } from '../../src/hyperv/vms.ts';
import { generateCa } from '../../src/tls.ts';
import { readIso } from '../scenarios/vm-provisioning/iso-reader.ts';

const TOKEN = 'deepsea_at_cli-unit-token-0123456789';
let caFile = '';

beforeAll(async () => {
  const dir = makeTempDir('cli-ca');
  caFile = path.join(dir, 'ca.crt');
  writeFileSync(caFile, (await generateCa()).certPem);
});

function io(opts: { stdin?: string; respond?: (op: OpName, params: Record<string, unknown>) => unknown } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const calls: { op: OpName; params: Record<string, unknown> }[] = [];
  let stdinRead = 0;
  const runner: OpRunner = async (op, params) => {
    validateOpParams(op, params);
    calls.push({ op, params });
    const r = (opts.respond ?? (() => null))(op, params);
    // 真模块找不到 VM 时 inspectVm 抛 not_found，不回 null；listVms 回数组
    if (op === 'inspectVm' && r === null) throw new HyperVOpError('inspectVm', 'not_found', 'vm not found');
    if (op === 'listVms' && r === null) return [];
    return r;
  };
  const value: CliIo = {
    readStdin: async () => {
      stdinRead++;
      return opts.stdin ?? '';
    },
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    hyperv: { runner, imageVirtualSizeBytes: () => 1024 ** 3 },
  };
  return { value, out, err, calls, stdinRead: () => stdinRead };
}

function vmArgs(root: string, image: string): string[] {
  return [
    'create-vm',
    '--name', 'vm-a',
    '--cpus', '2',
    '--memory-mib', '2048',
    '--disk-gib', '40',
    '--vlan', '100',
    '--manager-url', 'wss://deepsea-manager:8443/agent',
    '--ca', caFile,
    '--switch', 'deepsea-sw',
    '--base-image', image,
    '--vm-root', root,
  ];
}

function vmSetup(): { root: string; image: string } {
  const dir = makeTempDir('cli');
  const root = path.join(dir, 'vms');
  mkdirSync(root);
  const image = path.join(dir, 'agent.vhdx');
  writeFileSync(image, 'x');
  return { root, image };
}

describe('token 只从 stdin 读', () => {
  for (const form of [['--token', TOKEN], [`--token=${TOKEN}`], ['-token', TOKEN], ['--TOKEN', TOKEN]]) {
    test(`命令行给 ${form[0]!.split('=')[0]}：用法错误退出 2，不读 stdin、不调 runner，输出里没有 token`, async () => {
      const { root, image } = vmSetup();
      const t = io({ stdin: TOKEN });
      const code = await runCli([...vmArgs(root, image), ...form], t.value);
      expect(code).toBe(2);
      expect(t.calls).toEqual([]);
      expect(t.stdinRead()).toBe(0);
      expect(t.err.join('\n')).toContain('stdin');
      expect([...t.out, ...t.err].join('\n')).not.toContain(TOKEN);
    });
  }

  test('其他命令也拒绝 --token', async () => {
    const t = io();
    expect(await runCli(['state', '--name', 'vm-a', '--token', TOKEN], t.value)).toBe(2);
    expect(t.calls).toEqual([]);
  });

  test('多余的位置参数（可能是 token）被拒绝，不回显', async () => {
    const { root, image } = vmSetup();
    const t = io({ stdin: TOKEN });
    expect(await runCli([...vmArgs(root, image), TOKEN], t.value)).toBe(2);
    expect(t.calls).toEqual([]);
    expect([...t.out, ...t.err].join('\n')).not.toContain(TOKEN);
  });

  test('create-vm 从 stdin 读 token（去掉结尾换行），写进 seed；交给 runner 的参数里没有 token', async () => {
    const { root, image } = vmSetup();
    const t = io({ stdin: `${TOKEN}\r\n` });
    const code = await runCli(vmArgs(root, image), t.value);
    expect(code, t.err.join('\n')).toBe(0);
    expect(t.calls.map((c) => c.op)).toEqual(['createVm']);
    expect(JSON.stringify(t.calls)).not.toContain(TOKEN);
    expect(JSON.parse(t.out[0]!)).toMatchObject({ name: 'vm-a', addresses: { vm: '10.64.1.146' } });
    // seed 里的 token 文件正是去掉 \r\n 的 token 加一个 \n
    const iso = readIso(readFileSync(path.join(root, 'vm-a', 'seed.iso')));
    const ud = iso.files.find((f) => f.name === 'user-data')!.data.toString('utf8');
    const parsed = JSON.parse(ud.slice(ud.indexOf('\n') + 1)) as { write_files: { path: string; content: string }[] };
    const tokenFile = parsed.write_files.find((f) => f.path === '/etc/deepsea/agent.token');
    expect(tokenFile?.content).toBe(`${TOKEN}\n`);
  });

  test('stdin 的 token 不合格：退出 1，错误指出 token，不回显它的任何片段', async () => {
    const { root, image } = vmSetup();
    const bad = 'deepsea_at_secretpart has-space-tail';
    const t = io({ stdin: bad });
    expect(await runCli(vmArgs(root, image), t.value)).toBe(1);
    const all = [...t.out, ...t.err].join('\n');
    expect(t.err.join('\n')).toContain('token');
    for (const piece of ['deepsea_at_secretpart', 'secretpart', 'has-space-tail']) expect(all).not.toContain(piece);
    expect(t.calls).toEqual([]);
  });
});

describe('其他命令', () => {
  test('state：输出 missing、running、stopped 之一，退出 0', async () => {
    for (const [state, want] of [
      [null, 'missing'],
      ['Running', 'running'],
      ['Off', 'stopped'],
    ] as const) {
      const t = io({ respond: () => ({ state }) });
      expect(await runCli(['state', '--name', 'deepsea-test-1-none'], t.value)).toBe(0);
      expect(t.out).toEqual([want]);
    }
  });

  test('state 名字不合格：退出 1', async () => {
    const t = io();
    expect(await runCli(['state', '--name', 'A;B'], t.value)).toBe(1);
    expect(t.calls).toEqual([]);
  });

  test('remove-vm、install-network、remove-network 调对应的操作', async () => {
    const { root, image } = vmSetup();
    const t = io({ respond: (op) => (op === 'getSwitch' ? { name: 'deepsea-sw', switchType: 'Private' } : null) });
    expect(await runCli(['remove-vm', '--name', 'vm-a', '--vm-root', root], t.value)).toBe(0);
    expect(
      await runCli(['install-network', '--switch', 'deepsea-sw', '--router', 'deepsea-router', '--router-image', image, '--vm-root', root, '--relay-port', '7443'], t.value),
    ).toBe(0);
    expect(await runCli(['remove-network', '--switch', 'deepsea-sw', '--router', 'deepsea-router', '--vm-root', root, '--keep-switch'], t.value)).toBe(0);
    expect(t.calls.map((c) => c.op)).toEqual(['listVms', 'removeVm', 'getSwitch', 'createRouterVm', 'listVms', 'removeVm']);
  });

  test('install-network 的 --drop 可重复，地址进路由 VM 的规则集；不合规的地址不调 Hyper-V（p3b-vm-access 决策 5）', async () => {
    const { root, image } = vmSetup();
    const t = io({ respond: (op) => (op === 'getSwitch' ? { name: 'deepsea-sw', switchType: 'Private' } : null) });
    const base = ['install-network', '--switch', 'deepsea-sw', '--router', 'deepsea-router', '--router-image', image, '--vm-root', root, '--relay-port', '7443'];
    expect(await runCli([...base, '--drop', '8.8.4.4', '--drop', '1.0.0.1'], t.value)).toBe(0);
    const create = t.calls.find((c) => c.op === 'createRouterVm')!;
    const iso = readIso(readFileSync(create.params.seedPath as string));
    const ud = iso.files.find((f) => f.name === 'user-data')!.data.toString('utf8');
    expect(ud).toContain('8.8.4.4, 1.0.0.1');

    const bad = io({ respond: (op) => (op === 'getSwitch' ? { name: 'deepsea-sw', switchType: 'Private' } : null) });
    const other = vmSetup();
    const badArgs = ['install-network', '--switch', 'deepsea-sw', '--router', 'deepsea-router', '--router-image', other.image, '--vm-root', other.root, '--relay-port', '7443'];
    expect(await runCli([...badArgs, '--drop', '1.2.3.4/0'], bad.value)).not.toBe(0);
    expect(bad.calls).toEqual([]);
  });

  test('build-images：把缓存目录和 kinds 交给 buildImages，输出产物路径', async () => {
    const seen: BuildImagesOptions[] = [];
    const t = io();
    t.value.buildImages = async (o) => {
      seen.push(o);
      const img = (kind: 'base' | 'agent') => ({ kind, path: `C:\\c\\${kind}.vhdx`, manifestPath: '', manifest: {} as never, cached: true });
      return { base: img('base'), agent: img('agent'), router: undefined };
    };
    expect(await runCli(['build-images', '--cache', 'C:\\c', '--kinds', 'agent'], t.value)).toBe(0);
    expect(seen[0]!.cacheDir).toBe(path.resolve('C:\\c'));
    expect(seen[0]!.kinds).toEqual(['agent']);
    expect(JSON.parse(t.out[0]!)).toEqual({ base: 'C:\\c\\base.vhdx', agent: 'C:\\c\\agent.vhdx' });
  });

  test('用法错误：没有命令、未知命令、缺选项、未知选项、整数不合格，退出 2 或 1', async () => {
    const t = io();
    expect(await runCli([], t.value)).toBe(2);
    expect(await runCli(['nope'], t.value)).toBe(2);
    expect(await runCli(['state'], t.value)).toBe(2);
    expect(await runCli(['state', '--name', 'a', '--extra', 'x'], t.value)).toBe(2);
    expect(await runCli(['build-images', '--cache', 'C:\\c', '--kinds', 'base'], t.value)).toBe(2);
    const { root, image } = vmSetup();
    const args = vmArgs(root, image);
    args[args.indexOf('--cpus') + 1] = '2x';
    expect(await runCli(args, io({ stdin: TOKEN }).value)).toBe(1);
    expect(t.calls).toEqual([]);
  });
});
