// 场景测试：cli-client / 下载文件
// 依据：specs/cli-client/spec.md「下载文件」；design.md 决策 14（deepsea download [--overwrite] [连接选项] <远端路径> [<本地路径>]；
// 远端名字过不了 isUsableLocalName 时打印 "deepsea: remote name cannot be used as a local file name; give a local path"，以 2 退出；
// 本地已存在且没有 --overwrite 时打印 "deepsea: local file exists (use --overwrite)"，以 1 退出；先写到目标所在目录的
// .<名字>.deepsea-<随机>.part，END 到了再改名，失败时删除；FS 错误打印 "deepsea: FS_FAILED (<reason>)"）、决策 4（中转端离线时
// 管理端对每个流给使用端发 ERROR AGENT_OFFLINE）、决策 11、12。
// 测试中转端跑在测试进程里，远端文件放在测试自己的临时目录，见 fs-helpers.ts。
//
// 「下载中途失败」的做法：中转端经 fs-helpers.ts 的 GateProxy 连管理端。CLI 启动前记下中转端到管理端已转发的字节数，
// 让代理在此之后再转发 1 MiB 就卡住（不再读中转端的数据），文件 8 MiB，于是下载确定地停在中途；
// 确认卡住了、CLI 已经开始写本地临时文件（下载确实在进行中）之后，再断开中转端的连接（中转端离线）。
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { loadRecording, startTestAgent, startTestGateway } from '../../../../test-kit/src/index.ts';
import { MiB, names, remotePath, startGateProxy, workDir, writeRandomFile } from './fs-helpers.ts';
import { CLIENT, Cleanups, cliEnv, runCli, setup, waitUntil, writeCaFile } from './helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

async function env() {
  const remote = workDir('cli-down-remote');
  const local = workDir('cli-down-local');
  const e = await setup(cleanups, { claude: loadRecording('single'), homeDir: remote });
  return { ...e, remote, local };
}

describe('cli-client / 下载文件 / 下载成功', () => {
  test('cli-client / 下载文件 / 下载成功：3 MiB 的远端文件下载到本地不存在的路径，退出码 0，内容一致，没有留下临时文件', async () => {
    const { connArgs, env: e, remote, local } = await env();
    const src = path.join(remote, 'big.bin');
    const data = writeRandomFile(src, 3 * MiB);
    const target = path.join(local, 'got.bin');

    const cli = runCli(['download', ...connArgs, remotePath(src), target], e, cleanups);
    const exit = await cli.waitExit(30_000);

    expect(exit.code, cli.describe()).toBe(0);
    expect(readFileSync(target).equals(data)).toBe(true);
    expect(names(local)).toEqual(['got.bin']);
  }, 40_000);
});

describe('cli-client / 下载文件 / 不给本地路径', () => {
  test('cli-client / 下载文件 / 不给本地路径：下载远端的 .../x/report.txt，当前目录里出现 report.txt，内容一致', async () => {
    const { connArgs, env: e, remote, local } = await env();
    const dir = path.join(remote, 'x');
    mkdirSync(dir);
    const src = path.join(dir, 'report.txt');
    const data = writeRandomFile(src, 4096);

    const cli = runCli(['download', ...connArgs, remotePath(src)], e, cleanups, { cwd: local });
    const exit = await cli.waitExit(15_000);

    expect(exit.code, cli.describe()).toBe(0);
    expect(names(local)).toEqual(['report.txt']);
    expect(readFileSync(path.join(local, 'report.txt')).equals(data)).toBe(true);
  }, 20_000);
});

describe('cli-client / 下载文件 / 远端名字不能用作本地文件名', () => {
  // 远端文件不建：Windows 宿主机上建不出 aux.txt（设备名），而名字的校验不依赖远端文件是否存在。
  test('cli-client / 下载文件 / 远端名字不能用作本地文件名：下载 .../x/aux.txt 不给本地路径，退出码 2，提示要给本地路径，当前目录没有新文件', async () => {
    const { connArgs, env: e, remote, local } = await env();
    const src = `${remotePath(remote)}/x/aux.txt`;

    const cli = runCli(['download', ...connArgs, src], e, cleanups, { cwd: local });
    const exit = await cli.waitExit(15_000);

    expect(exit.code, cli.describe()).toBe(2);
    expect(cli.stderrLines()).toContain('deepsea: remote name cannot be used as a local file name; give a local path');
    expect(names(local)).toEqual([]);
  }, 20_000);
});

describe('cli-client / 下载文件 / 本地已存在', () => {
  test('cli-client / 下载文件 / 本地已存在：不加 --overwrite，退出码 1，本地文件没变', async () => {
    const { connArgs, env: e, remote, local } = await env();
    const src = path.join(remote, 'r.bin');
    writeRandomFile(src, 2000);
    const target = path.join(local, 'l.bin');
    const old = writeRandomFile(target, 1000);

    const cli = runCli(['download', ...connArgs, remotePath(src), target], e, cleanups);
    const exit = await cli.waitExit(15_000);

    expect(exit.code, cli.describe()).toBe(1);
    expect(cli.stderrLines()).toContain('deepsea: local file exists (use --overwrite)');
    expect(readFileSync(target).equals(old)).toBe(true);
    expect(names(local)).toEqual(['l.bin']);
  }, 20_000);
});

describe('cli-client / 下载文件 / 远端不存在', () => {
  test('cli-client / 下载文件 / 远端不存在：退出码 1，标准错误有 FS_FAILED 和 not_found，本地没有目标文件也没有临时文件', async () => {
    const { connArgs, env: e, remote, local } = await env();
    const src = path.join(remote, 'missing.bin');
    const target = path.join(local, 'missing.bin');

    const cli = runCli(['download', ...connArgs, remotePath(src), target], e, cleanups);
    const exit = await cli.waitExit(15_000);

    expect(exit.code, cli.describe()).toBe(1);
    expect(cli.stderrLines()).toContain('deepsea: FS_FAILED (not_found)');
    expect(names(local)).toEqual([]);
  }, 20_000);
});

describe('cli-client / 下载文件 / 下载中途失败', () => {
  test('cli-client / 下载文件 / 下载中途失败：下载进行中中转端离线，退出码 1，本地没有目标文件也没有临时文件', async () => {
    const remote = workDir('cli-down-remote');
    const local = workDir('cli-down-local');
    const gw = await startTestGateway();
    cleanups.add(() => gw.close());
    const proxy = await startGateProxy(gw.port);
    cleanups.add(() => proxy.close());
    const agent = await startTestAgent(gw, { claude: loadRecording('single'), homeDir: remote, via: proxy });
    cleanups.add(() => agent.close());
    await agent.waitConnected();
    const connArgs = ['--url', `${gw.url}/client`, '--ca', writeCaFile(gw.ca)];
    const e = cliEnv({ DEEPSEA_TOKEN: gw.clientToken(CLIENT) });

    const size = 8 * MiB;
    const src = path.join(remote, 'big.bin');
    writeRandomFile(src, size);
    const target = path.join(local, 'big.bin');

    const base = proxy.upstreamBytes();
    proxy.holdAfter(base + MiB);
    const cli = runCli(['download', ...connArgs, remotePath(src), target], e, cleanups);

    // 前提：下载确实在进行中——代理已经卡住，卡住前转发的数据远少于文件大小；CLI 已经在写本地临时文件
    await waitUntil(() => proxy.holding(), 20_000, 'proxy holds agent data');
    const sent = proxy.upstreamBytes() - base;
    expect(sent).toBeGreaterThanOrEqual(MiB);
    expect(sent).toBeLessThan(size / 2);
    await waitUntil(
      () => names(local).some((n) => n.endsWith('.part') && statSync(path.join(local, n)).size > 0),
      10_000,
      'local temp file with data',
    );
    expect(cli.running).toBe(true);
    expect(existsSync(target)).toBe(false);

    // 中转端离线
    proxy.dropAll();
    const exit = await cli.waitExit(15_000);

    expect(exit.code, cli.describe()).toBe(1);
    expect(cli.stderr).toContain('AGENT_OFFLINE');
    expect(names(local)).toEqual([]);
  }, 40_000);
});

describe('cli-client / 下载文件 / 远端名字很长（审查意见 F-cli-1）', () => {
  // 决策 14：本地临时文件名 .<名字>.deepsea-<随机>.part 按 UTF-8 不超过 255 字节，名字太长时只取开头一段。
  // 250 字节的名字本身合法，但不截短的话临时文件名有 250 + 23 字节，超过 255 建不出来。
  test('F-cli-1：远端文件名是 250 字节的 ASCII 名字，download 不给本地路径，下载成功，本地目录里只有这个文件', async () => {
    const { connArgs, env: e, remote, local } = await env();
    const name = `${'n'.repeat(246)}.bin`;
    // 前提：名字正好 250 字节，不加截短的临时文件名会超过 255 字节
    expect(Buffer.byteLength(name)).toBe(250);
    expect(Buffer.byteLength(`.${name}.deepsea-00000000.part`)).toBeGreaterThan(255);
    const src = path.join(remote, name);
    const data = writeRandomFile(src, 200_000);

    const cli = runCli(['download', ...connArgs, remotePath(src)], e, cleanups, { cwd: local });
    const exit = await cli.waitExit(15_000);

    expect(exit.code, cli.describe()).toBe(0);
    expect(names(local)).toEqual([name]);
    expect(readFileSync(path.join(local, name)).equals(data)).toBe(true);
  }, 20_000);
});

describe('cli-client / 下载文件 / 下载期间本地目标被建出来', () => {
  // 决策 14：不加 --overwrite 时 link 到目标再删临时文件，目标在下载期间被建出来时 link 得到 EEXIST，
  // 打印 "deepsea: local file exists (use --overwrite)"，以 1 退出，不覆盖。
  // 做法同「下载中途失败」：代理卡住中转端到管理端方向，让下载停在中途；建出目标后放行，让下载走完。
  test('下载不覆盖时目标在下载期间被建出来：退出码 1，提示 local file exists，本地目标内容没被改，没有临时文件', async () => {
    const remote = workDir('cli-down-remote');
    const local = workDir('cli-down-local');
    const gw = await startTestGateway();
    cleanups.add(() => gw.close());
    const proxy = await startGateProxy(gw.port);
    cleanups.add(() => proxy.close());
    const agent = await startTestAgent(gw, { claude: loadRecording('single'), homeDir: remote, via: proxy });
    cleanups.add(() => agent.close());
    await agent.waitConnected();
    const connArgs = ['--url', `${gw.url}/client`, '--ca', writeCaFile(gw.ca)];
    const e = cliEnv({ DEEPSEA_TOKEN: gw.clientToken(CLIENT) });

    const size = 8 * MiB;
    const src = path.join(remote, 'big.bin');
    const data = writeRandomFile(src, size);
    const target = path.join(local, 'big.bin');

    const base = proxy.upstreamBytes();
    proxy.holdAfter(base + MiB);
    const cli = runCli(['download', ...connArgs, remotePath(src), target], e, cleanups);

    // 前提：下载停在中途，CLI 已经在写本地临时文件，目标还不存在
    await waitUntil(() => proxy.holding(), 20_000, 'proxy holds agent data');
    expect(proxy.upstreamBytes() - base).toBeLessThan(size / 2);
    await waitUntil(
      () => names(local).some((n) => n.endsWith('.part') && statSync(path.join(local, n)).size > 0),
      10_000,
      'local temp file with data',
    );
    expect(cli.running).toBe(true);
    expect(existsSync(target)).toBe(false);

    // 下载期间建出目标，再放行
    const old = writeRandomFile(target, 1000);
    proxy.release();
    const exit = await cli.waitExit(30_000);

    expect(exit.code, cli.describe()).toBe(1);
    expect(cli.stderrLines()).toContain('deepsea: local file exists (use --overwrite)');
    expect(readFileSync(target).equals(old)).toBe(true);
    expect(readFileSync(target).equals(data)).toBe(false);
    expect(names(local)).toEqual(['big.bin']);
  }, 50_000);
});
