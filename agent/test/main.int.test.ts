// 中转端启动入口：按配置文件连上管理端，日志里没有 token；参数和配置错误时退出码 2。
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test } from 'vitest';
import { makeTempDir, spawnTracked, startTestGateway, testShell } from '../../packages/test-kit/src/index.ts';
import { Cleanups, waitUntil } from './scenarios/session-helpers.ts';

const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const cleanups = new Cleanups();
afterEach(() => cleanups.run());

test('按配置启动后连上管理端，stderr 里没有 token；SIGTERM 后退出', async () => {
  const gw = await startTestGateway();
  cleanups.add(() => gw.close());
  const dir = makeTempDir('agentmain');
  const token = gw.agentToken('agent-a');
  writeFileSync(path.join(dir, 'ca.crt'), gw.ca);
  writeFileSync(path.join(dir, 'agent.token'), `${token}\n`);
  writeFileSync(
    path.join(dir, 'agent.json'),
    // main.ts 打开连接器和额度的后台检查（p2-manager 决策 13）：claudePath 指向不存在的文件，绝不启动真的 claude；
    // claudeConfigDir 是空目录，没有凭据就不发额度请求、不读本机的 ~/.claude
    JSON.stringify({
      managerUrl: `wss://localhost:${gw.port}/agent`,
      ca: 'ca.crt',
      tokenFile: 'agent.token',
      shell: testShell().path,
      claudePath: path.join(dir, 'no-such-claude'),
      claudeConfigDir: path.join(dir, 'claude-config'),
    }),
  );
  const child = spawnTracked(process.execPath, [MAIN, '--config', path.join(dir, 'agent.json')], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr!.on('data', (d) => (stderr += d));
  const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
  await gw.waitForLog('agent_online', undefined, 10_000);
  await waitUntil(() => stderr.includes('"event":"connected"'), 10_000, 'agent connected log');
  // 后台检查跑了一轮：命令行起不来时连接器为 null，没有凭据时额度失败原因是 no_credentials
  await waitUntil(() => stderr.includes('"event":"health_quota_checked"') && stderr.includes('"event":"health_connectors_checked"'), 10_000, 'health checked logs');
  expect(stderr).toContain('"error":"no_credentials"');
  child.kill('SIGTERM');
  await exited;
  expect(stderr).not.toContain(token);
});

test('参数不对时退出码 2', () => {
  const r = spawnSync(process.execPath, [MAIN], { encoding: 'utf8' });
  expect(r.status).toBe(2);
  expect(r.stderr).toContain('--config');
});

test('配置文件读不出来时退出码 2，错误信息不带路径', () => {
  const dir = makeTempDir('agentmain');
  const file = path.join(dir, 'missing.json');
  const r = spawnSync(process.execPath, [MAIN, '--config', file], { encoding: 'utf8' });
  expect(r.status).toBe(2);
  expect(r.stderr).not.toContain(dir);
});
