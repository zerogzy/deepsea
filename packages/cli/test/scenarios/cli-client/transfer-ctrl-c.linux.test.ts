// 场景测试（Linux 专有）：cli-client / 上传文件 / 上传中按 Ctrl+C，cli-client / 下载文件 / 下载中按 Ctrl+C
// 来源：这个测试来自 P1b 审查意见 F-cli-2。
// 实现依据：p1b-files-and-streams design.md 决策 14（upload、download 在 SIGINT 时取消流、等终止帧（最多 5 秒），download 删掉本地的临时文件，
// 以 130 退出）、决策 6（上传在失败、取消时关闭文件、删除远端临时文件 .<目标名>.deepsea-<随机>.part）、决策 3（额度窗口）。
// Linux 专有：要向 CLI 发真实的 SIGINT（Windows 上 child.kill('SIGINT') 直接结束进程）。由 pnpm test:vm 在开发 VM 里跑。
//
// 让传输停在中途：中转端经 fs-helpers.ts 的 GateProxy 连管理端，卡住中转端到管理端的方向。
// - 下载：同 download.int.test.ts「下载中途失败」，代理在 CLI 启动后再转发 1 MiB 就卡住，文件 8 MiB；
// - 上传：代理在 CLI 启动后只转发中转端发出的第一块数据（打开上传的 RPC 回应）就卡住，此后中转端补的额度（CREDIT）
//   到不了 CLI，CLI 发完初始窗口（STREAM_WINDOW_BYTES）就停下。文件 8 MiB，远端临时文件停在不超过一个窗口的大小。
// 卡住的只是中转端到管理端的方向，CLI 发出的 CANCEL 照常到达中转端；中转端回的终止帧被卡住，CLI 最多等 5 秒。
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { STREAM_WINDOW_BYTES } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { loadRecording, startTestAgent, startTestGateway } from '../../../../test-kit/src/index.ts';
import { MiB, names, remotePath, startGateProxy, workDir, writeRandomFile } from './fs-helpers.ts';
import type { GateProxy } from './fs-helpers.ts';
import { CLIENT, Cleanups, cliEnv, runCli, sleep, waitUntil, writeCaFile } from './helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

async function gatedEnv(remote: string): Promise<{ proxy: GateProxy; connArgs: string[]; env: NodeJS.ProcessEnv }> {
  const gw = await startTestGateway();
  cleanups.add(() => gw.close());
  const proxy = await startGateProxy(gw.port);
  cleanups.add(() => proxy.close());
  const agent = await startTestAgent(gw, { claude: loadRecording('single'), homeDir: remote, via: proxy });
  cleanups.add(() => agent.close());
  await agent.waitConnected();
  return {
    proxy,
    connArgs: ['--url', `${gw.url}/client`, '--ca', writeCaFile(gw.ca)],
    env: cliEnv({ DEEPSEA_TOKEN: gw.clientToken(CLIENT) }),
  };
}

describe('cli-client / 下载文件 / 下载中按 Ctrl+C', () => {
  test('下载进行中按 Ctrl+C，退出码 130，本地没有临时文件也没有目标文件', async () => {
    const remote = workDir('cli-down-remote');
    const local = workDir('cli-down-local');
    const { proxy, connArgs, env } = await gatedEnv(remote);
    const size = 8 * MiB;
    const src = path.join(remote, 'big.bin');
    writeRandomFile(src, size);
    const target = path.join(local, 'big.bin');

    const base = proxy.upstreamBytes();
    proxy.holdAfter(base + MiB);
    const cli = runCli(['download', ...connArgs, remotePath(src), target], env, cleanups);

    // 前提：下载停在中途，本地已有写了数据的临时文件，目标还不存在
    await waitUntil(() => proxy.holding(), 20_000, 'proxy holds agent data');
    expect(proxy.upstreamBytes() - base).toBeLessThan(size / 2);
    await waitUntil(
      () => names(local).some((n) => n.endsWith('.part') && statSync(path.join(local, n)).size > 0),
      10_000,
      'local temp file with data',
    );
    expect(cli.running).toBe(true);
    expect(existsSync(target)).toBe(false);

    cli.child.kill('SIGINT');
    const exit = await cli.waitExit(10_000);

    expect(exit, cli.describe()).toEqual({ code: 130, signal: null });
    expect(names(local)).toEqual([]);
  }, 50_000);
});

describe('cli-client / 上传文件 / 上传中按 Ctrl+C', () => {
  test('上传进行中按 Ctrl+C，退出码 130，远端没有临时文件也没有目标文件', async () => {
    const remote = workDir('cli-up-remote');
    const local = workDir('cli-up-local');
    const { proxy, connArgs, env } = await gatedEnv(remote);
    const size = 8 * MiB;
    const src = path.join(local, 'big.bin');
    writeRandomFile(src, size);
    const target = path.join(remote, 'big.bin');
    const isPart = (n: string): boolean => /^\.big\.bin\.deepsea-[0-9a-f]{8}\.part$/.test(n);
    const partSize = (): number | undefined => {
      const part = readdirSync(remote).find(isPart);
      return part === undefined ? undefined : statSync(path.join(remote, part)).size;
    };

    const base = proxy.upstreamBytes();
    proxy.holdAfter(base + 1);
    const cli = runCli(['upload', ...connArgs, src, remotePath(target)], env, cleanups);

    // 前提：上传停在中途——代理已卡住；远端临时文件已写进数据，大小不再变，不超过一个窗口；目标还不存在
    await waitUntil(() => proxy.holding(), 20_000, 'proxy holds agent data');
    await waitUntil(() => (partSize() ?? 0) > 0, 10_000, 'remote temp file with data');
    await sleep(500);
    const stalled = partSize()!;
    await sleep(300);
    expect(partSize()).toBe(stalled);
    expect(stalled).toBeGreaterThan(0);
    expect(stalled).toBeLessThanOrEqual(STREAM_WINDOW_BYTES);
    expect(names(remote).filter(isPart)).toHaveLength(1);
    expect(existsSync(target)).toBe(false);
    expect(cli.running).toBe(true);

    cli.child.kill('SIGINT');
    const exit = await cli.waitExit(10_000);

    expect(exit, cli.describe()).toEqual({ code: 130, signal: null });
    // 远端收尾是异步的：最多等 5 秒，远端目录里既没有临时文件也没有目标文件
    await waitUntil(() => names(remote).length === 0, 5000, 'remote temp file removed');
    expect(names(remote)).toEqual([]);
  }, 50_000);
});
