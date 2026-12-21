// 管理端启动入口：按 dev-init 生成的配置启动，能用生成的 token 连上；参数和配置错误时退出码 2。
import { spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { WebSocket } from 'ws';
import { devInit } from '../../scripts/lib/dev-init.ts';
import { makeTempDir, spawnTracked } from '../../packages/test-kit/src/index.ts';

const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));

function waitForPort(child: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error(`no listening log: ${buf}`)), 10_000);
    child.stderr!.on('data', (d) => {
      buf += d;
      for (const line of buf.split('\n')) {
        try {
          const e = JSON.parse(line);
          if (e.event === 'gateway_listening') {
            clearTimeout(timer);
            resolve(e.port);
          }
        } catch {
          // 还没收全的行
        }
      }
    });
    child.once('exit', () => reject(new Error(`exited early: ${buf}`)));
  });
}

test('按 dev-init 的配置启动，中转端用生成的 token 能连上，日志里没有 token', async () => {
  const dir = makeTempDir('mgrmain');
  await devInit({ dir });
  const configFile = path.join(dir, 'manager.json');
  const config = JSON.parse(readFileSync(configFile, 'utf8'));
  config.listen = { host: '127.0.0.1', port: 0 };
  writeFileSync(configFile, JSON.stringify(config));
  const child = spawnTracked(process.execPath, [MAIN, '--config', configFile], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr!.on('data', (d) => (stderr += d));
  const port = await waitForPort(child);
  const token = readFileSync(path.join(dir, 'agent.token'), 'utf8').trim();
  const ws = new WebSocket(`wss://localhost:${port}/agent`, {
    ca: readFileSync(path.join(dir, 'ca.crt'), 'utf8'),
    headers: { authorization: `Bearer ${token}` },
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.close();
  const exited = new Promise((r) => child.once('exit', r));
  child.kill('SIGTERM');
  await exited;
  expect(stderr).toContain('agent_online');
  expect(stderr).not.toContain(token);
});

test.each([[[]], [['--config']], [['--bogus', 'x']]])('参数不对时退出码 2：%j', (args) => {
  expect(spawnSync(process.execPath, [MAIN, ...args]).status).toBe(2);
});

test('配置不合法时退出码 2，错误信息不回显值', () => {
  const dir = makeTempDir('mgrmain');
  const file = path.join(dir, 'manager.json');
  writeFileSync(file, JSON.stringify({ listen: { host: 'x', port: 1 }, tls: { cert: 'a', key: 'b' }, agents: [{ id: 'a', tokenSha256: 'LEAK-ME' }], clients: [] }));
  const r = spawnSync(process.execPath, [MAIN, '--config', file], { encoding: 'utf8' });
  expect(r.status).toBe(2);
  expect(r.stderr).not.toContain('LEAK-ME');
});
