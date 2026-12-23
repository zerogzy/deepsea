// Linux 层：镜像里的 bash 脚本（manager/hyperv/provision、guest，design.md 决策 7、8）。
// 所有脚本过 `bash -n`；moor-router-up 在 PATH 最前面放假的 ip、nft、sysctl 跑，只记录调用，不碰真实网络。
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
  'guest/router/moor-router-up',
  'guest/router/moor-router-gateway',
  'guest/agent/moor.sh',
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

  test('autoinstall：late-commands 每项都是字符串，写 99-moor.cfg 的那条展开后是真正的换行转义', () => {
    const d = load('autoinstall/user-data') as { autoinstall: Record<string, unknown> };
    const ai = d.autoinstall;
    expect(ai.version).toBe(1);
    expect(ai.shutdown).toBe('poweroff');
    expect((ai.ssh as Record<string, unknown>)['install-server']).toBe(false);
    const late = ai['late-commands'] as unknown[];
    for (const c of late) expect(typeof c).toBe('string');
    const cfg = late.find((c) => (c as string).includes('99-moor.cfg')) as string;
    expect(cfg).toBe(
      "printf 'datasource_list: [ NoCloud, None ]\\nusers: []\\ndisable_root: true\\nssh_pwauth: false\\n' > /target/etc/cloud/cloud.cfg.d/99-moor.cfg",
    );
    // 交给 shell 跑一遍，看写出来的内容（写到临时文件：spawnSync 的 stdout 是 socket，打不开 /dev/stdout）
    const out = path.join(makeTempDir('autoinstall-cfg'), '99-moor.cfg');
    const r = spawnSync('bash', ['-c', cfg.replace('/target/etc/cloud/cloud.cfg.d/99-moor.cfg', out)], { encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(out, 'utf8')).toBe('datasource_list: [ NoCloud, None ]\nusers: []\ndisable_root: true\nssh_pwauth: false\n');
    expect(late.at(-1)).toBe("echo 'MOOR-BUILD stage1-late' > /dev/ttyS0");
  });

  for (const kind of ['agent', 'router']) {
    test(`provision/${kind}：runcmd 只有一条，挂 seed 跑 provision.sh`, () => {
      const d = load(`provision/${kind}/user-data`) as { runcmd: string[][] };
      expect(d.runcmd).toHaveLength(1);
      expect(d.runcmd[0]![0]).toBe('bash');
      expect(d.runcmd[0]![2]).toContain('mount -o ro /dev/disk/by-label/CIDATA /mnt/moor-seed && exec bash /mnt/moor-seed/provision.sh');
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

describe('moor-router-up', () => {
  const UP = path.join(HYPERV_DIR, 'guest', 'router', 'moor-router-up');

  /** 建假命令和配置目录。vl2Exists 控制假 ip 对 `link show vl2` 的回答。 */
  function setup(opts: { vl2Exists: boolean; files?: string[] }): { dir: string; env: NodeJS.ProcessEnv; log: string } {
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
    fake('ip', `if [ "$*" = 'link show vl2' ]; then exit ${opts.vl2Exists ? 0 : 1}; fi\nexit 0`);
    fake('nft', 'exit 0');
    fake('sysctl', 'exit 0');
    fake('gateway', 'exit 0');
    for (const f of opts.files ?? ['vlans.batch', 'nftables.conf', 'relay.env']) writeFileSync(path.join(conf, f), 'x\n');
    return {
      dir,
      log,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, MOOR_ROUTER_DIR: conf, MOOR_ROUTER_GATEWAY: path.join(bin, 'gateway') },
    };
  }

  test('依次：打开转发、等网卡、加载规则集、建子接口、跑网关跟踪', () => {
    const { env, log, dir } = setup({ vl2Exists: false });
    const r = spawnSync('bash', [UP], { env, encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    const conf = path.join(dir, 'conf');
    const calls = readFileSync(log, 'utf8').split('\n').filter((l) => l !== '');
    expect(calls).toEqual([
      'sysctl -q -w net.ipv4.ip_forward=1',
      'ip link show trunk0',
      'ip link show uplink0',
      'ip link show trunk0',
      'ip link show uplink0',
      'ip link set trunk0 up',
      `nft -f ${conf}/nftables.conf`,
      'ip link show vl2',
      `ip -batch ${conf}/vlans.batch`,
      'gateway ',
    ]);
  });

  test('子接口已经在（服务重启）：不再跑 ip -batch', () => {
    const { env, log } = setup({ vl2Exists: true });
    const r = spawnSync('bash', [UP], { env, encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    const calls = readFileSync(log, 'utf8');
    expect(calls).not.toContain('ip -batch');
    expect(calls).toContain('nft -f ');
  });

  test('缺 seed 写的文件：退出码 2，不调用 nft 和 ip', () => {
    const { env, log } = setup({ vl2Exists: false, files: ['vlans.batch', 'relay.env'] });
    const r = spawnSync('bash', [UP], { env, encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('nftables.conf');
    expect(existsSync(log)).toBe(false);
  });
});
