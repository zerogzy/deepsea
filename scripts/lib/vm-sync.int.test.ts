// pipeTarToSsh 用真实的 tar 打包，ssh 换成 node 写的假进程，检查各种退出情况下都能及时结束、退出码正确。
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { makeTempDir, spawnTracked } from '../../packages/test-kit/src/index.ts';
import { finalOutcome, pipeTarToSsh, tarCommand } from './vm-sync.ts';

/** 一个比管道缓冲大得多的工作区：ssh 提前退出时 tar 一定还没写完。 */
function bigWorkspace(): { cwd: string; files: string[] } {
  const cwd = makeTempDir('vmsync');
  writeFileSync(path.join(cwd, 'big.bin'), randomBytes(8 * 1024 * 1024));
  writeFileSync(path.join(cwd, 'small.txt'), 'hello');
  return { cwd, files: ['big.bin', 'small.txt'] };
}

const TAR = { command: tarCommand(), args: ['-c', '-f', '-', '--null', '-T', '-'] };
const sha256 = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
const fakeSsh = (code: string) => ({ command: process.execPath, args: ['-e', code] });

test('ssh 立即以 255 退出（VM 连不上）时不挂住，按时返回 255', async () => {
  const ws = bigWorkspace();
  const r = await pipeTarToSsh({ ...ws, tar: TAR, ssh: fakeSsh('process.exit(255)'), spawnFn: spawnTracked });
  expect(r.sshCode).toBe(255);
}, 20_000);

test('ssh 读了一部分就以 75 退出（VM 里拿不到锁）时不挂住，按时返回 75', async () => {
  const ws = bigWorkspace();
  const r = await pipeTarToSsh({
    ...ws,
    tar: TAR,
    ssh: fakeSsh("process.stdin.once('data', () => process.exit(75))"),
    spawnFn: spawnTracked,
  });
  expect(r.sshCode).toBe(75);
}, 20_000);

test('ssh 读了一部分就以 0 退出时也不挂住：tar 收到 EPIPE 失败，最终结果判为失败', async () => {
  const ws = bigWorkspace();
  const r = await pipeTarToSsh({
    ...ws,
    tar: TAR,
    ssh: fakeSsh("process.stdin.once('data', () => process.exit(0))"),
    spawnFn: spawnTracked,
  });
  expect(r.sshCode).toBe(0);
  expect(r.tarCode).not.toBe(0);
  expect(finalOutcome(r.tarCode, r.sshCode).code).not.toBe(0);
}, 20_000);

test('ssh 读完全部数据后正常退出时，两边都是 0，收到的包解开后和原文件逐字节一致', async () => {
  const ws = bigWorkspace();
  const received = path.join(ws.cwd, 'received.tar');
  const r = await pipeTarToSsh({
    ...ws,
    tar: TAR,
    ssh: fakeSsh(
      `const out = require('fs').createWriteStream(${JSON.stringify(received)}); process.stdin.pipe(out); out.on('finish', () => process.exit(0));`,
    ),
    spawnFn: spawnTracked,
  });
  expect(r).toEqual({ tarCode: 0, sshCode: 0 });

  const outDir = makeTempDir('vmsync-out');
  const x = spawnSync(tarCommand(), ['-x', '-f', received, '-C', outDir]);
  expect(x.status).toBe(0);
  for (const f of ws.files) {
    expect(sha256(path.join(outDir, f)), f).toBe(sha256(path.join(ws.cwd, f)));
  }
}, 20_000);

test('ssh 启动失败时报错，不挂住', async () => {
  const ws = bigWorkspace();
  await expect(
    pipeTarToSsh({ ...ws, tar: TAR, ssh: { command: path.join(ws.cwd, 'no-such-ssh'), args: [] }, spawnFn: spawnTracked }),
  ).rejects.toThrow('ssh 启动失败');
}, 20_000);
