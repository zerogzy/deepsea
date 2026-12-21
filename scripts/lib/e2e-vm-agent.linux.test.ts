// e2e-vm-agent.ts 的临时目录清理（10.4 安全审查 S2）：在 Linux 上直接跑辅助脚本，TMPDIR 指向测试自己的目录。
// 中转端连的端口上没有网关，它会一直重连；测试关掉标准输入让辅助脚本结束它。
import type { ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { getRunId, makeTempDir, spawnTracked } from '../../packages/test-kit/src/index.ts';

const SCRIPT = fileURLToPath(new URL('./e2e-vm-agent.ts', import.meta.url));
const FAKE_TOKEN = 'moor-fake-e2e-token-5c1f0a9d7e3b';
const FAKE_CA = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n';

function run(tmpdir: string): { child: ChildProcess; stdout: () => string; stderr: () => string; exited: Promise<number | null> } {
  const child = spawnTracked(process.execPath, [SCRIPT], {
    env: { ...process.env, TMPDIR: tmpdir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout!.setEncoding('utf8').on('data', (d: string) => (out += d));
  child.stderr!.setEncoding('utf8').on('data', (d: string) => (err += d));
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  child.stdin!.write(`${JSON.stringify({ runId: getRunId(), port: 1, ca: FAKE_CA, token: FAKE_TOKEN })}\n`);
  return { child, stdout: () => out, stderr: () => err, exited };
}

async function deadPid(): Promise<number> {
  const c = spawnTracked('true', [], { stdio: 'ignore' });
  await new Promise((resolve) => c.once('exit', resolve));
  return c.pid!;
}

test('启动时清掉进程已不在的残留目录，留下进程还在的；结束后自己的目录也删掉', async () => {
  const root = makeTempDir('e2evmroot');
  const stale = path.join(root, 'moor-test-old-e2eagent-x');
  const live = path.join(root, 'moor-test-other-e2eagent-y');
  mkdirSync(stale);
  mkdirSync(live);
  writeFileSync(path.join(stale, 'moor-test.pid'), String(await deadPid()));
  writeFileSync(path.join(live, 'moor-test.pid'), String(process.pid));

  const r = run(root);
  await expect.poll(() => r.stdout(), { timeout: 10_000 }).toContain('"event":"started"');
  expect(existsSync(stale)).toBe(false);
  expect(existsSync(live)).toBe(true);
  r.child.stdin!.end();
  await r.exited;
  expect(readdirSync(root).filter((n) => n.includes('e2eagent')).sort()).toEqual(['moor-test-other-e2eagent-y']);
}, 30_000);

test('临时目录建不起来时报错退出，不启动中转端，错误信息里没有 token', async () => {
  const root = makeTempDir('e2evmro');
  chmodSync(root, 0o500);
  try {
    const r = run(root);
    const code = await r.exited;
    expect(code).toBe(1);
    expect(r.stderr()).toContain('start failed');
    expect(r.stderr()).not.toContain(FAKE_TOKEN);
    expect(r.stdout()).not.toContain('"event":"started"');
    expect(readdirSync(root).filter((n) => n.includes('e2eagent'))).toEqual([]);
  } finally {
    chmodSync(root, 0o700);
  }
}, 30_000);
