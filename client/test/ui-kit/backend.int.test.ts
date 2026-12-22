// startUiBackend（p1c design.md 决策 14）：网关、进程内中转端、沙箱 exec、RPC 记录、第二个使用端、中转端上下线。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { createReplaySpawnSequence, loadRecording } from '../../../packages/test-kit/src/index.ts';
import { startUiBackend } from './index.ts';
import type { UiBackend } from './index.ts';

let be: UiBackend | undefined;
afterEach(async () => {
  await be?.close();
  be = undefined;
});

test('第二个使用端经中转端 exec 调到沙箱里的假 claude，RPC 记录器记下方法和参数', async () => {
  be = await startUiBackend({ claude: loadRecording('single') });
  expect(be.url).toBe(`wss://localhost:${be.appLink.port}/client`);
  expect(readFileSync(be.caPath, 'utf8')).toBe(be.ca);
  const other = await be.connectOtherClient();
  const r = await other.call('exec', { command: 'claude --version; cd ~ && (pwd -W 2>/dev/null || pwd)' }, { timeoutMs: 15_000 });
  const [version, home] = r.stdout.trim().split('\n');
  expect(version).toBe('2.1.330 (Claude Code)');
  expect(path.resolve(home!)).toBe(be.sandbox.home);
  expect(be.claudeCalls()).toEqual([{ args: ['--version'], stdin: '', fixture: 'version.jsonl', code: 0 }]);
  expect(be.gateway.rpcs).toContainEqual({ agentId: 'agent-a', method: 'exec', params: { command: 'claude --version; cd ~ && (pwd -W 2>/dev/null || pwd)' } });
});

test('useClaude 之后新开的会话用新的回放，已经开的不变', async () => {
  const first = createReplaySpawnSequence([loadRecording('single')]);
  const second = createReplaySpawnSequence([loadRecording('single')]);
  be = await startUiBackend({ claude: first });
  const other = await be.connectOtherClient();
  const open = async (): Promise<void> => {
    const { sid } = await other.call('session.open', { cwd: be!.sandbox.home });
    await other.call('session.send', { sid, message: { type: 'user', message: { role: 'user', content: 'ping' } } });
  };
  await open();
  await expect.poll(() => first.spawns.length, { timeout: 5_000 }).toBe(1);
  be.useClaude(second);
  await open();
  await expect.poll(() => second.spawns.length, { timeout: 5_000 }).toBe(1);
  expect(first.spawns.length).toBe(1);
  expect(first.errors).toEqual([]);
  expect(second.errors).toEqual([]);
});

test('useClaude 不接受空的一组脚本', async () => {
  be = await startUiBackend({ claude: loadRecording('single') });
  expect(() => be!.useClaude([])).toThrow('at least one script is required');
});

test('agentOffline 之后网关报中转端离线，agentOnline 之后恢复', async () => {
  be = await startUiBackend({ claude: loadRecording('single') });
  const other = await be.connectOtherClient();
  await be.agentOffline();
  await expect(other.call('session.list', {})).rejects.toMatchObject({ code: 'AGENT_OFFLINE' });
  expect(() => be!.agent).toThrow('agent is offline');
  await be.agentOnline();
  await expect(other.call('session.list', {})).resolves.toEqual({ sessions: [] });
});
