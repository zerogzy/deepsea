// 单元测试：镜像里的文件（manager/hyperv/autoinstall、provision、guest，design.md 决策 7、9）。
// 只看文件内容和 buildImages 用真实模板生成的 seed，不碰 Hyper-V。
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { makeTempDir } from '../../../packages/test-kit/src/index.ts';
import { AGENT_TAR, BUILD_ENV, buildImages, DNSMASQ_CONF, GUEST_TAR } from '../../src/hyperv/image/build.ts';
import type { StageSpec } from '../../src/hyperv/image/build.ts';
import { HYPERV_DIR } from '../../src/hyperv/image/inputs.ts';
import { dnsmasqConf } from '../../src/hyperv/router-config.ts';
import { AGENT_CONFIG_DIR, CLAUDE_PATH } from '../../src/hyperv/seed.ts';
import { readIso } from '../scenarios/vm-provisioning/iso-reader.ts';

const read = (rel: string): string => readFileSync(path.join(HYPERV_DIR, ...rel.split('/')), 'utf8');
const list = (rel: string): string[] => readdirSync(path.join(HYPERV_DIR, ...rel.split('/'))).sort();

function allFiles(rel: string): string[] {
  const out: string[] = [];
  for (const name of list(rel)) {
    const sub = `${rel}/${name}`;
    try {
      out.push(...allFiles(sub));
    } catch {
      out.push(sub);
    }
  }
  return out;
}

describe('autoinstall user-data', () => {
  const text = read('autoinstall/user-data');
  test('不装 openssh-server，装完关机，cloud-init 只认 NoCloud', () => {
    expect(text.startsWith('#cloud-config\n')).toBe(true);
    expect(text).not.toContain('openssh-server');
    expect(text).toMatch(/install-server: false/);
    expect(text).toMatch(/^ {2}shutdown: poweroff$/m);
    expect(text).toContain('datasource_list: [ NoCloud, None ]');
  });
  test('建 deepsea、锁密码、免密 sudo（0440），最后往串口写标记', () => {
    expect(text).toContain('useradd --create-home --shell /bin/bash --user-group deepsea');
    expect(text).toContain('passwd --lock deepsea');
    expect(text).toContain("printf 'deepsea ALL=(ALL) NOPASSWD:ALL\\n' > /target/etc/sudoers.d/90-deepsea");
    expect(text).toContain('chmod 0440 /target/etc/sudoers.d/90-deepsea');
    const late = text.slice(text.indexOf('late-commands:'));
    const lines = late.split('\n').filter((l) => l.startsWith('    - '));
    expect(lines.at(-1)).toBe("    - echo 'DEEPSEA-BUILD stage1-late' > /dev/ttyS0");
    expect(text).not.toMatch(/^ {2}identity:/m);
  });
  test('软件包有设计要的那些，没有 nftables、dnsmasq', () => {
    for (const p of ['curl', 'ca-certificates', 'xz-utils', 'tar', 'python3', 'cloud-init']) expect(text).toContain(`    - ${p}\n`);
    expect(text).not.toContain('dnsmasq');
    expect(text).not.toContain('nftables');
  });
});

describe('provisioning 脚本和镜像里的文件', () => {
  test('哪里都没有 DISABLE_AUTOUPDATER', () => {
    for (const rel of [...allFiles('provision'), ...allFiles('guest'), ...allFiles('autoinstall')]) {
      expect(read(rel), rel).not.toContain('DISABLE_AUTOUPDATER');
    }
  });

  for (const kind of ['agent', 'router'] as const) {
    test(`${kind}：provision.sh 用到的 guest 文件都在，最后写 done 并关机，出错写 failed`, () => {
      const script = read(`provision/${kind}/provision.sh`);
      const guest = new Set(allFiles(`guest/${kind}`).map((f) => f.slice(`guest/${kind}/`.length)));
      const used = [...script.matchAll(/"\$GUEST\/([^"]+)"/g)].map((m) => m[1]!);
      expect(used.length).toBeGreaterThan(0);
      for (const u of used) expect(guest.has(u), u).toBe(true);
      // guest 目录里的文件也都被装上了
      for (const g of guest) expect(used, g).toContain(g);
      expect(script).toContain('serial "failed line $1: $2"');
      // 最后一步交给排在 cloud-final.service 之后的临时单元：clean 成功才写 done，否则写 failed，然后关机（审查 B1）
      const tail = script.trimEnd().split('\n').slice(-2);
      expect(tail).toEqual([
        `finish='s() { timeout 20 python3 /run/deepsea-build-serial "$*" || printf "\\nDEEPSEA-BUILD %s\\n" "$*" > /dev/ttyS0; }; if cloud-init clean --logs --machine-id; then s done; else s failed cloud-init clean; fi; systemctl poweroff --no-block'`,
        'systemd-run --no-block --unit=deepsea-build-finish --property=Type=oneshot --property=After=cloud-final.service /bin/bash -c "$finish"',
      ]);
      // 脚本本身不再直接 clean、写 done
      expect(script.match(/cloud-init clean --logs/g)).toHaveLength(1);
      expect(script).not.toContain('serial "done"');
      // 串口一律经 /run 下的小脚本按 8 字节一块写（review.md 第 49 条），它在第一次 serial 之前写出来
      // 小脚本有 20 秒期限（R3-I-2），退路和小脚本都在标记前先写换行（R3-I-1）
      expect(script).toContain('serial() { timeout 20 python3 /run/deepsea-build-serial "$*" || printf "\\nDEEPSEA-BUILD %s\\n" "$*" > /dev/ttyS0 || true; }');
      const helper = script.indexOf("cat > /run/deepsea-build-serial <<'PY'\n");
      expect(helper).toBeGreaterThan(0);
      expect(helper).toBeLessThan(script.indexOf(`serial "provision ${kind} start"`));
      const body = script.slice(helper, script.indexOf('\nPY\n', helper));
      expect(body).toContain('range(0, len(data), 8)');
      expect(body).toContain('data = ("\\nDEEPSEA-BUILD " + ');
      expect(body).toContain('termios.tcdrain(fd)');
      // /run 挂载带 noexec：除了写出它的那一处，每次用到都经 python3 运行，不直接执行
      const code = script
        .split('\n')
        .filter((l) => !l.trimStart().startsWith('#'))
        .join('\n');
      for (const m of code.matchAll(/(\S+ )?\/run\/deepsea-build-serial/g)) expect(['python3 ', '> '], m[0]).toContain(m[1]);
      // 除了 serial() 和收尾单元的退路，没有直接往 ttyS0 写的地方
      expect(script.match(/> \/dev\/ttyS0/g)).toHaveLength(2);
      expect(script).toContain('rm -f /etc/netplan/50-cloud-init.yaml');
    });
  }

  test('agent：manifest 行在 done 之前，claude 以 deepsea 装到 CLAUDE_PATH', () => {
    const script = read('provision/agent/provision.sh');
    expect(script.indexOf('serial "manifest ')).toBeGreaterThan(0);
    // 取最后一处（finish 里那条）
    expect(script.indexOf('serial "manifest ')).toBeLessThan(script.lastIndexOf('then s done;'));
    expect(script).toContain("sudo -u deepsea -H bash -c 'cd ~ && curl -fsSL https://claude.ai/install.sh | bash -s stable'");
    expect(script).toContain(`test -x ${CLAUDE_PATH}`);
    // p3b-vm-access 决策 9：装中转端挪进 install-agent.sh（构建镜像和升级共用），provision.sh 调它
    expect(script).toContain('bash /usr/local/lib/deepsea/install-agent.sh "$SEED/agent.tar" "$agent_version"');
    expect(read('guest/agent/install-agent.sh')).toContain('pnpm install --prod --frozen-lockfile --filter "@deepsea/agent..."');
  });

  test('deepsea-agent.service：以 deepsea 跑、读 seed 写的配置、结束整个控制组、挂在 cloud-init.target 下', () => {
    const unit = read('guest/agent/deepsea-agent.service');
    expect(unit).toContain('User=deepsea\n');
    expect(unit).toContain(`ExecStart=/usr/local/bin/node /opt/deepsea/agent/agent/src/main.ts --config ${AGENT_CONFIG_DIR}/agent.json\n`);
    expect(unit).toContain(`ConditionPathExists=${AGENT_CONFIG_DIR}/agent.json\n`);
    expect(unit).toContain('Restart=always\n');
    expect(unit).toContain('KillMode=control-group\n');
    expect(unit).toContain('After=cloud-final.service network-online.target\n');
    expect(unit).toContain('WantedBy=cloud-init.target\n');
    expect(unit).not.toContain('NoNewPrivileges');
    expect(unit).toContain(`PATH=${path.posix.dirname(CLAUDE_PATH)}:`);
  });

  test('claude update 的 timer 和 service', () => {
    const timer = read('guest/agent/deepsea-claude-update.timer');
    expect(timer).toContain('OnCalendar=daily\n');
    expect(timer).toContain('Persistent=true\n');
    expect(timer).toContain('WantedBy=timers.target\n');
    const svc = read('guest/agent/deepsea-claude-update.service');
    expect(svc).toContain('User=deepsea\n');
    expect(svc).toContain(`ExecStart=${CLAUDE_PATH} update\n`);
    expect(svc).toContain('TimeoutStartSec=15min\n');
  });

  test('profile.d 把 claude 所在目录加进 PATH', () => {
    expect(read('guest/agent/deepsea.sh')).toContain(path.posix.dirname(CLAUDE_PATH));
  });

  // review.md 第 51 条：resolved 降级成 TCP 后整台 VM 解析不了；端到端只在上游慢的时候才暴露，这里守着配置
  test('agent 的 DNS 不经 resolved 的 stub，glibc 直接问网关', () => {
    const conf = read('guest/agent/resolved-no-stub.conf').split('\n');
    expect(conf).toContain('[Resolve]');
    expect(conf).toContain('DNSStubListener=no');
    const script = read('provision/agent/provision.sh');
    expect(script).toContain('install -m 0644 "$GUEST/resolved-no-stub.conf" /etc/systemd/resolved.conf.d/deepsea.conf\n');
    expect(script).toContain('ln -sfn ../run/systemd/resolve/resolv.conf /etc/resolv.conf\n');
    expect(script).toContain(`grep -Eq '^hosts:.*\\bresolve\\b' /etc/nsswitch.conf`);
    // 清单和收尾之前做完：失败时还能经 on_error 报出来
    expect(script.indexOf('/etc/resolv.conf')).toBeLessThan(script.indexOf('serial "manifest '));
  });

  // 审查 B2、B3、B11（R2-I-3）：路由 VM 没有 exec 入口，关机那几秒和 nftables 重启后的行为端到端看不到，只能在这里守着
  test('路由：drop-in、单元和 sysctl 装到对的位置，转发开关和服务依赖都在', () => {
    const script = read('provision/router/provision.sh');
    const installs: [string, string][] = [
      ['nftables-keep-rules.conf', '/etc/systemd/system/nftables.service.d/deepsea.conf'],
      ['dnsmasq-after-deepsea-router.conf', '/etc/systemd/system/dnsmasq.service.d/deepsea.conf'],
      ['deepsea-router.service', '/etc/systemd/system/deepsea-router.service'],
      ['99-deepsea-router.conf', '/etc/sysctl.d/99-deepsea-router.conf'],
    ];
    for (const [src, dest] of installs) expect(script, src).toContain(`install -m 0644 "$GUEST/${src}" ${dest}\n`);
    const lines = (rel: string): string[] => read(rel).split('\n');

    // nftables.service 停止、重载时不清空规则集（B2）
    const keep = lines('guest/router/nftables-keep-rules.conf');
    expect(keep).toContain('[Service]');
    expect(keep).toContain('ExecStop=');
    expect(keep).toContain('ExecReload=');
    // PartOf 不传播启动：nftables 分成 stop、start 两步时也要把 deepsea-router 拉起来（R2-I-2）
    expect(keep).toContain('[Unit]');
    expect(keep).toContain('Wants=deepsea-router.service');
    expect(keep.indexOf('Wants=deepsea-router.service')).toBeLessThan(keep.indexOf('[Service]'));

    // nftables 重启时跟着重新加载 seed 的规则集（B11）；停止时关转发（B2）
    const unit = lines('guest/router/deepsea-router.service');
    expect(unit).toContain('PartOf=nftables.service');
    expect(unit).toContain('After=cloud-init.service nftables.service');
    expect(unit).toContain('ExecStart=/usr/local/sbin/deepsea-router-up');
    expect(unit).toContain('ExecStop=/usr/sbin/sysctl -q -w net.ipv4.ip_forward=0');

    // dnsmasq 在约 4093 个子接口上监听，要放开 fd 上限（B3）
    const dns = lines('guest/router/dnsmasq-after-deepsea-router.conf');
    expect(dns).toContain('After=deepsea-router.service');
    expect(dns).toContain('LimitNOFILE=16384');

    const sysctl = lines('guest/router/99-deepsea-router.conf');
    // IPv4 转发只由 deepsea-router 开关；sysctl.d 里设了，重新应用 sysctl 时会在运行中把它关掉（R2-S-3）
    // net.ipv4.conf.<网卡>.forwarding 是同一个开关的另一种写法（R3-I-3）
    expect(sysctl.filter((l) => !l.startsWith('#') && (l.includes('ip_forward') || /net\.ipv4\.conf\.[^.\s]+\.forwarding/.test(l)))).toEqual([]);
    expect(sysctl).toContain('net.ipv6.conf.all.forwarding = 0');
    expect(sysctl).toContain('net.ipv6.conf.all.disable_ipv6 = 1');
  });

  test('路由镜像自带的 nftables.conf 默认丢弃 input 和 forward', () => {
    const conf = read('guest/router/nftables.conf');
    expect(conf).toContain('flush ruleset');
    expect(conf).toMatch(/hook input priority filter; policy drop;/);
    expect(conf).toMatch(/hook forward priority filter; policy drop;\n\s*}/);
  });
});

// ---- 用真实模板生成的 seed ----

const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

describe('buildImages 用真实模板生成的 seed', () => {
  test('第一阶段 seed 是 autoinstall 的文件；第二阶段 seed 带脚本、guest.tar 和各自的附件', async () => {
    const cacheDir = makeTempDir('guest-seed');
    const iso = Buffer.from('iso');
    const node = Buffer.from('node');
    mkdirSync(path.join(cacheDir, 'downloads'));
    writeFileSync(path.join(cacheDir, 'downloads', 'u.iso'), iso);
    writeFileSync(path.join(cacheDir, 'downloads', 'n.tar.xz'), node);
    const seeds = new Map<string, string[]>();
    const nodeData = new Map<string, Buffer>();
    try {
      await buildImages({
        cacheDir,
        items: {
          ubuntuIso: { name: 'u.iso', url: 'https://example.invalid/u', sha256: sha(iso) },
          node: { name: 'n.tar.xz', url: 'https://example.invalid/n', sha256: sha(node) },
        },
        download: async () => {
          throw new Error('no download expected');
        },
        agentPackage: async () => [{ path: 'agent/src/main.ts', data: Buffer.from('x') }],
        stageRunner: async (spec: StageSpec) => {
          const img = readIso(readFileSync(spec.dvds.at(-1)!));
          seeds.set(spec.kind, img.files.map((f) => f.name).sort());
          expect(img.volumeId).toBe('CIDATA');
          const nodeFile = img.files.find((f) => f.name === 'n.tar.xz');
          if (nodeFile !== undefined) nodeData.set(spec.kind, Buffer.from(nodeFile.data));
          const dns = img.files.find((f) => f.name === DNSMASQ_CONF);
          if (dns !== undefined) expect(Buffer.from(dns.data).toString('utf8')).toBe(dnsmasqConf());
          writeFileSync(spec.outputDisk, 'disk');
          return { markers: spec.kind === 'agent' ? ['manifest {"claudeVersion":"c","nodeVersion":"v","autoUpdatesChannel":"stable"}', 'done'] : [spec.doneMarker.slice('DEEPSEA-BUILD '.length)] };
        },
      });
    } finally {
      for (const f of readdirSync(cacheDir)) if (f.endsWith('.vhdx') || f.endsWith('.json')) chmodSync(path.join(cacheDir, f), 0o644);
    }
    expect(seeds.get('base')).toEqual(list('autoinstall'));
    expect(seeds.get('agent')).toEqual([...list('provision/agent'), GUEST_TAR, AGENT_TAR, BUILD_ENV, 'n.tar.xz'].sort());
    expect(seeds.get('router')).toEqual([...list('provision/router'), GUEST_TAR, DNSMASQ_CONF].sort());
    expect(nodeData.get('agent')?.equals(node)).toBe(true);
  });
});
