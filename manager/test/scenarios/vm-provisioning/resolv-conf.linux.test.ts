// 场景测试（Linux 专有）：vm-provisioning / VM 里的 DNS 查询带 EDNS0 / 写 resolv.conf 的命令真跑一遍
// 在开发 VM 里跑（pnpm test:vm）。依据：openspec/changes/p3b-vm-access/specs/vm-provisioning/spec.md
// 「VM 里的 DNS 查询带 EDNS0」（普通文件，不是符号链接；一行网关的 nameserver、一行 options edns0）；
// design.md 决策 10（agent 镜像的 /etc/resolv.conf 是指向 /run/systemd/resolve/resolv.conf 的符号链接，
// seed 的 runcmd 先写 <file>.deepsea 再 `mv -T` 换掉它）。
// 这里在临时目录里摆出同样的符号链接，用 `sh -c` 跑 resolvConfCommand(gw, <临时目录>/resolv.conf)，
// 和 cloud-init 的 runcmd 一样交给 sh。真实 VM 上的效果在 provisioning.e2e.test.ts。
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import { resolvConfCommand } from '../../../src/hyperv/seed.ts';

const GATEWAY = '10.64.0.21';
const EXPECTED = `nameserver ${GATEWAY}\noptions edns0\n`;
/** 符号链接原来指向的文件的内容（仿 systemd-resolved 的 stub）。 */
const TARGET_CONTENT = 'nameserver 127.0.0.53\noptions edns0 trust-ad\nsearch .\n';

function runSh(cmd: string): void {
  const r = spawnSync('sh', ['-c', cmd], { encoding: 'utf8', timeout: 10_000 });
  expect(r.status, `sh -c ${cmd} exited ${String(r.status)} (signal ${String(r.signal)})\nstdout: ${r.stdout}\nstderr: ${r.stderr}`).toBe(0);
}

function expectResult(file: string, target: string): void {
  expect(lstatSync(file).isSymbolicLink(), `${file} 不应是符号链接`).toBe(false);
  expect(lstatSync(file).isFile(), `${file} 应是普通文件`).toBe(true);
  expect(readFileSync(file, 'utf8')).toBe(EXPECTED);
  expect(readFileSync(target, 'utf8'), '链接原来指向的文件不应被改').toBe(TARGET_CONTENT);
  expect(existsSync(`${file}.deepsea`), '临时文件 .deepsea 不应留下').toBe(false);
}

describe('vm-provisioning / VM 里的 DNS 查询带 EDNS0 / 写 resolv.conf 的命令真跑一遍', () => {
  test('符号链接换成普通文件，内容是网关的 nameserver 和 options edns0；链接指向的文件不变；连跑两次结果一样', () => {
    const dir = makeTempDir('resolv-conf');
    const target = path.join(dir, 'stub-resolv.conf');
    const file = path.join(dir, 'resolv.conf');
    writeFileSync(target, TARGET_CONTENT);
    symlinkSync(target, file);
    // 前提：开始时是符号链接；临时路径只含普通字符（makeTempDir 的名字加 mkdtemp 的后缀），不会因路径被拒
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(file).toMatch(/^\/[A-Za-z0-9._/-]+$/);

    const cmd = resolvConfCommand(GATEWAY, file);
    runSh(cmd);
    expectResult(file, target);

    runSh(cmd);
    expectResult(file, target);
  });
});
