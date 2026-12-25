// startUiBackend（p1c design.md 决策 14；p2-manager tasks.md 18.4）：测试管理端、进程内中转端、沙箱 exec、RPC 记录、
// 第二个使用端、中转端上下线、取票据的函数、没有 VM 的子账号和 assignReadyVm。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { TokenError } from '../../../packages/client-core/src/index.ts';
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
  expect(be.vmId).not.toBeNull();
  expect(be.manager.rpcs).toContainEqual({ agentId: be.vmId, method: 'exec', params: { command: 'claude --version; cd ~ && (pwd -W 2>/dev/null || pwd)' } });
});

test('ticketFn 每次调用换一张新票据（deepsea_tk_，彼此不同）；分到的 VM 是 vm-a', async () => {
  be = await startUiBackend({ claude: loadRecording('single') });
  const fn = be.ticketFn();
  const a = await fn();
  const b = await fn();
  expect(a).toMatch(/^deepsea_tk_/);
  expect(b).toMatch(/^deepsea_tk_/);
  expect(a).not.toBe(b);
  const refresh = await be.manager.login(be.username, be.password);
  expect(be.manager.store.vms.get(be.vmId!)?.name).toBe('vm-a');
  expect(refresh).toMatch(/^deepsea_rt_/);
});

test('withVm: false：子账号没有 VM，ticketFn 以 TokenError no_vm 失败；assignReadyVm 之后能连上并经中转端调用', async () => {
  be = await startUiBackend({ claude: loadRecording('single'), withVm: false });
  expect(be.vmId).toBeNull();
  expect(() => be!.agent).toThrow('no vm assigned');
  const err = await be.ticketFn()().then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(TokenError);
  expect((err as TokenError).kind).toBe('no_vm');

  const vm = await be.assignReadyVm({ name: 'vm-b' });
  expect(be.vmId).toBe(vm.vmId);
  expect(be.agent).toBe(vm.agent);
  const other = await be.connectOtherClient();
  await expect(other.call('session.list', {})).resolves.toEqual({ sessions: [] });
  expect(be.manager.rpcs).toContainEqual({ agentId: vm.vmId, method: 'session.list', params: {} });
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
