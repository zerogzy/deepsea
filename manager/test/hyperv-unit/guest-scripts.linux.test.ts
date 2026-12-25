// Linux 层：镜像里的 bash 脚本（manager/hyperv/provision、guest，design.md 决策 7、8）。
// 所有脚本过 `bash -n`；deepsea-router-up 在 PATH 最前面放假的 ip、nft、sysctl 跑，只记录调用，不碰真实网络。
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { makeTempDir } from '../../../packages/test-kit/src/index.ts';
import { HYPERV_DIR } from '../../src/hyperv/image/inputs.ts';
import { buildTar } from '../../src/hyperv/image/tar.ts';

const SCRIPTS = [
  'provision/agent/provision.sh',
  'provision/router/provision.sh',
  'guest/router/deepsea-router-up',
  'guest/router/deepsea-router-gateway',
  'guest/agent/deepsea.sh',
];

describe('bash 语法', () => {
  for (const rel of SCRIPTS) {
    test(rel, () => {
      const r = spawnSync('bash', ['-n', path.join(HYPERV_DIR, ...rel.split('/'))], { encoding: 'utf8' });
      expect(r.stderr).toBe('');
      expect(r.status).toBe(0);
    });
  }
});

describe('cloud-config 是合法的 YAML', () => {
  // 开发 VM 上有 python3 和 PyYAML（cloud-init 依赖它）。输出解析后的 JSON 再比对。
  const load = (rel: string): unknown => {
    const r = spawnSync(
      'python3',
      ['-c', 'import json, sys, yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1], encoding="utf-8"))))', path.join(HYPERV_DIR, ...rel.split('/'))],
      { encoding: 'utf8' },
    );
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    return JSON.parse(r.stdout) as unknown;
  };

  test('autoinstall：late-commands 每项都是字符串，写 99-deepsea.cfg 的那条展开后是真正的换行转义', () => {
    const d = load('autoinstall/user-data') as { autoinstall: Record<string, unknown> };
    const ai = d.autoinstall;
    expect(ai.version).toBe(1);
    expect(ai.shutdown).toBe('poweroff');
    expect((ai.ssh as Record<string, unknown>)['install-server']).toBe(false);
    const late = ai['late-commands'] as unknown[];
    for (const c of late) expect(typeof c).toBe('string');
    const cfg = late.find((c) => (c as string).includes('99-deepsea.cfg')) as string;
    expect(cfg).toBe(
      "printf 'datasource_list: [ NoCloud, None ]\\nusers: []\\ndisable_root: true\\nssh_pwauth: false\\n' > /target/etc/cloud/cloud.cfg.d/99-deepsea.cfg",
    );
    // 交给 shell 跑一遍，看写出来的内容（写到临时文件：spawnSync 的 stdout 是 socket，打不开 /dev/stdout）
    const out = path.join(makeTempDir('autoinstall-cfg'), '99-deepsea.cfg');
    const r = spawnSync('bash', ['-c', cfg.replace('/target/etc/cloud/cloud.cfg.d/99-deepsea.cfg', out)], { encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(out, 'utf8')).toBe('datasource_list: [ NoCloud, None ]\nusers: []\ndisable_root: true\nssh_pwauth: false\n');
    expect(late.at(-1)).toBe("echo 'DEEPSEA-BUILD stage1-late' > /dev/ttyS0");
  });

  for (const kind of ['agent', 'router']) {
    test(`provision/${kind}：runcmd 只有一条，挂 seed 跑 provision.sh`, () => {
      const d = load(`provision/${kind}/user-data`) as { runcmd: string[][] };
      expect(d.runcmd).toHaveLength(1);
      expect(d.runcmd[0]![0]).toBe('bash');
      expect(d.runcmd[0]![2]).toContain('mount -o ro /dev/disk/by-label/CIDATA /mnt/deepsea-seed && exec bash /mnt/deepsea-seed/provision.sh');
    });
  }
});

describe('buildTar 的产物 GNU tar 能解', () => {
  test('路径（含要用 ustar 前缀的长路径）、内容和权限都对', () => {
    const dir = makeTempDir('tar-gnu');
    const long = `${'d'.repeat(120)}/${'e'.repeat(30)}/f.ts`;
    const tarPath = path.join(dir, 't.tar');
    writeFileSync(
      tarPath,
      buildTar([
        { path: 'b/two.txt', data: Buffer.from('two\n') },
        { path: 'run.sh', data: Buffer.from('#!/bin/sh\n'), mode: 0o755 },
        { path: long, data: Buffer.alloc(3000, 0x61) },
      ]),
    );
    const out = path.join(dir, 'out');
    mkdirSync(out);
    const r = spawnSync('tar', ['-xf', tarPath, '-C', out, '--no-same-owner'], { encoding: 'utf8' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(readFileSync(path.join(out, 'b', 'two.txt'), 'utf8')).toBe('two\n');
    expect(statSync(path.join(out, 'run.sh')).mode & 0o777).toBe(0o755);
    expect(readFileSync(path.join(out, ...long.split('/'))).equals(Buffer.alloc(3000, 0x61))).toBe(true);
    const list = spawnSync('tar', ['-tf', tarPath], { encoding: 'utf8' });
    expect(list.stdout.trimEnd().split('\n')).toEqual(['b/two.txt', long, 'run.sh']);
  });
});

describe('deepsea-router-up', () => {
  const UP = path.join(HYPERV_DIR, 'guest', 'router', 'deepsea-router-up');

  /**
   * 建假命令和配置目录。vlans 控制假 ip 看到的子接口：none 一个也没有；all 全在（vl4094 在）；
   * partial 只建了 vl2、vl3（批处理中途失败）。假 ip 的 `-force -batch -` 把 stdin 逐行记进日志。
   */
  function setup(opts: { vlans: 'none' | 'all' | 'partial'; files?: string[]; nftFails?: boolean }): { dir: string; env: NodeJS.ProcessEnv; log: string } {
    const dir = makeTempDir('router-up');
    const bin = path.join(dir, 'bin');
    const conf = path.join(dir, 'conf');
    mkdirSync(bin);
    mkdirSync(conf);
    const log = path.join(dir, 'calls.log');
    const fake = (name: string, body: string) => {
      const p = path.join(bin, name);
      writeFileSync(p, `#!/bin/bash\nprintf '%s %s\\n' '${name}' "$*" >> '${log}'\n${body}\n`);
      chmodSync(p, 0o755);
    };
    const listing =
      opts.vlans === 'none'
        ? ''
        : "printf '7: vl2@trunk0: <BROADCAST,MULTICAST,UP> mtu 1500 qdisc noqueue\\n8: vl3@trunk0: <BROADCAST,MULTICAST,UP> mtu 1500 qdisc noqueue\\n'";
    fake(
      'ip',
      [
        `if [ "$*" = 'link show vl4094' ]; then exit ${opts.vlans === 'all' ? 0 : 1}; fi`,
        `if [ "$*" = '-o link show type vlan' ]; then ${listing === '' ? 'true' : listing}; exit 0; fi`,
        `if [ "$*" = '-force -batch -' ]; then while IFS= read -r l; do printf 'ip-stdin %s\\n' "$l" >> '${log}'; done; exit 0; fi`,
        'exit 0',
      ].join('\n'),
    );
    fake('nft', opts.nftFails === true ? 'exit 1' : 'exit 0');
    fake('sysctl', 'exit 0');
    fake('gateway', 'exit 0');
    for (const f of opts.files ?? ['vlans.batch', 'nftables.conf', 'relay.env']) writeFileSync(path.join(conf, f), 'x\n');
    return {
      dir,
      log,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, DEEPSEA_ROUTER_DIR: conf, DEEPSEA_ROUTER_GATEWAY: path.join(bin, 'gateway') },
    };
  }

  test('依次：等网卡、加载规则集、规则集加载成功后才开转发、建子接口、跑网关跟踪', () => {
    const { env, log, dir } = setup({ vlans: 'none' });
    const r = spawnSync('bash', [UP], { env, encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    const conf = path.join(dir, 'conf');
    const calls = readFileSync(log, 'utf8').split('\n').filter((l) => l !== '');
    expect(calls).toEqual([
      'ip link show trunk0',
      'ip link show uplink0',
      'ip link show trunk0',
      'ip link show uplink0',
      'ip link set trunk0 up',
      `nft -f ${conf}/nftables.conf`,
      'sysctl -q -w net.ipv4.ip_forward=1',
      'ip link show vl4094',
      'ip -o link show type vlan',
      `ip -batch ${conf}/vlans.batch`,
      'gateway ',
    ]);
  });

  test('加载规则集失败：非 0 退出，不开转发，不建子接口', () => {
    const { env, log } = setup({ vlans: 'none', nftFails: true });
    const r = spawnSync('bash', [UP], { env, encoding: 'utf8' });
    expect(r.status).not.toBe(0);
    const calls = readFileSync(log, 'utf8');
    expect(calls).toContain('nft -f ');
    expect(calls).not.toContain('sysctl');
    expect(calls).not.toContain('ip -batch');
  });

  test('子接口已经在（服务重启，vl4094 在）：不再删也不再建', () => {
    const { env, log } = setup({ vlans: 'all' });
    const r = spawnSync('bash', [UP], { env, encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    const calls = readFileSync(log, 'utf8');
    expect(calls).not.toContain('-batch');
    expect(calls).toContain('nft -f ');
    expect(calls).toContain('sysctl -q -w net.ipv4.ip_forward=1');
  });

  test('子接口只建了一部分（vl4094 不在）：先删掉已有的 vl*，再整批重建', () => {
    const { env, log, dir } = setup({ vlans: 'partial' });
    const r = spawnSync('bash', [UP], { env, encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    const calls = readFileSync(log, 'utf8').split('\n').filter((l) => l !== '');
    const del = calls.indexOf('ip -force -batch -');
    const add = calls.indexOf(`ip -batch ${path.join(dir, 'conf')}/vlans.batch`);
    expect(del).toBeGreaterThan(-1);
    expect(add).toBeGreaterThan(del);
    expect(calls.filter((l) => l.startsWith('ip-stdin '))).toEqual(['ip-stdin link del vl2', 'ip-stdin link del vl3']);
  });

  test('缺 seed 写的文件：退出码 2，不调用 nft 和 ip', () => {
    const { env, log } = setup({ vlans: 'none', files: ['vlans.batch', 'relay.env'] });
    const r = spawnSync('bash', [UP], { env, encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('nftables.conf');
    expect(existsSync(log)).toBe(false);
  });
});
