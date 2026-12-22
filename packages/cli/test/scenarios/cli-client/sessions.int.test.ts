// 场景测试：cli-client / 列出会话
// 依据：openspec/changes/p1a-session-interaction/specs/cli-client/spec.md（MODIFIED「列出会话」）、
// specs/agent-session/spec.md（列出会话）；p1a design.md 决策 10（sessions 每行输出 sid、状态、lastSeq、
// claudeSessionId、pending）。
// 接口 packages/cli/src/main.ts 文件头（P0：每个会话一行，字段以制表符分隔，没有表头）。决策 10 没有写分隔符，
// 这里假定沿用 P0 的制表符，字段顺序按决策 10 列出的顺序："<sid>\t<state>\t<lastSeq>\t<claudeSessionId>\t<pending>"。
//
// 准备五个会话（按开会话的顺序用不同录制）：
// - A（single）：完成一轮，空闲，lastSeq 为这一轮的事件数；
// - B（interrupt）：回复停在中断前（录制里中断之后的输出要等真的收到中断才吐出），一直在 running，lastSeq 不再变化；
// - C（single）：刚开，还没有事件，空闲，lastSeq 为 0；
// - D（single）：开了就关闭，状态为 ended；
// - E（perm-allow，以 default 权限模式打开，与录制一致）：停在 Bash 的审批请求上，pending 为 1。
// 期望的列表取自测试自己的连接调 session.list 的结果，再核对它和上面的预期相符。
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { loadRecording } from '../../../../test-kit/src/index.ts';
import {
  Cleanups,
  events,
  isControlRequest,
  isTextDelta,
  listSessions,
  ok,
  runCli,
  setup,
  userMessage,
  waitUntil,
  writeTokenFile,
  cliEnv,
} from './helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

interface ListingRow {
  sid: string;
  state: string;
  lastSeq: number;
  claudeSessionId: string;
  pending: number;
}

function parseListing(stdout: string): ListingRow[] {
  const lines = stdout.split(/\r?\n/).filter((l) => l !== '');
  return lines.map((l) => {
    const parts = l.split('\t');
    expect(parts, `line "${l}"`).toHaveLength(5);
    expect(parts[2], `line "${l}"`).toMatch(/^\d+$/);
    expect(parts[4], `line "${l}"`).toMatch(/^\d+$/);
    return { sid: parts[0]!, state: parts[1]!, lastSeq: Number(parts[2]), claudeSessionId: parts[3]!, pending: Number(parts[4]) };
  });
}

const bySid = <T extends { sid: string }>(xs: T[]): T[] => [...xs].sort((a, b) => a.sid.localeCompare(b.sid));

describe('cli-client / 列出会话 / 列出会话', () => {
  test('打印中转端上所有会话的 ID、状态、最新事件序号、Claude 对话 ID 和待回答的请求数', async () => {
    const { client, gw, caFile, token, connArgs, env } = await setup(cleanups, {
      claude: [loadRecording('single'), loadRecording('interrupt'), loadRecording('single'), loadRecording('single'), loadRecording('perm-allow')],
    });

    const a = (await ok(client, 'session.open', {})).sid as string;
    await ok(client, 'session.subscribe', { sid: a, afterSeq: 0 });
    await ok(client, 'session.send', { sid: a, message: userMessage('a') });
    await waitUntil(() => events(client, a).some((e) => e.msg?.type === 'result'), 5000, 'A finishes');

    const b = (await ok(client, 'session.open', {})).sid as string;
    await ok(client, 'session.subscribe', { sid: b, afterSeq: 0 });
    await ok(client, 'session.send', { sid: b, message: userMessage('b') });
    await waitUntil(() => events(client, b).some((e) => isTextDelta(e.msg)), 5000, 'B is replying');

    const cOpened = await ok(client, 'session.open', {});
    const c = cOpened.sid as string;
    expect(cOpened.claudeSessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    const d = (await ok(client, 'session.open', {})).sid as string;
    await ok(client, 'session.close', { sid: d });

    const e = (await ok(client, 'session.open', { permissionMode: 'default' })).sid as string;
    await ok(client, 'session.subscribe', { sid: e, afterSeq: 0 });
    await ok(client, 'session.send', { sid: e, message: userMessage('e') });
    await waitUntil(() => events(client, e).some((x) => isControlRequest(x.msg)), 5000, 'E waits for an answer');

    const listed = await listSessions(client);
    const state = new Map(listed.map((s) => [s.sid, s]));
    expect(state.get(a)?.state).toBe('idle');
    expect(state.get(a)?.lastSeq).toBe(events(client, a).at(-1)!.seq);
    expect(state.get(b)?.state).toBe('running');
    // C 不带参数开、没发过消息：P1c 加的设置字段取默认值（p1c design.md 决策 7），家目录是测试中转端的默认 os.homedir()
    expect(state.get(c)).toEqual({
      sid: c,
      state: 'idle',
      lastSeq: 0,
      claudeSessionId: cOpened.claudeSessionId,
      pending: 0,
      cwd: path.resolve(os.homedir()),
      model: null,
      effort: null,
      permissionMode: 'auto',
      backgroundTasks: 0,
    });
    expect(state.get(d)?.state).toBe('ended');
    expect(state.get(e)?.pending).toBe(1);
    expect(listed).toHaveLength(5);

    const cli = runCli(['sessions', ...connArgs], env, cleanups);
    const exit = await cli.waitExit(15_000);
    expect(exit.code).toBe(0);
    expect(bySid(parseListing(cli.stdout))).toEqual(
      bySid(listed.map((s) => ({ sid: s.sid, state: s.state, lastSeq: s.lastSeq, claudeSessionId: s.claudeSessionId, pending: s.pending }))),
    );

    // token 从 --token-file 读取也一样
    const cli2 = runCli(['sessions', '--url', `${gw.url}/client`, '--ca', caFile, '--token-file', writeTokenFile(token)], cliEnv(), cleanups);
    expect((await cli2.waitExit(15_000)).code).toBe(0);
    expect(bySid(parseListing(cli2.stdout))).toEqual(bySid(parseListing(cli.stdout)));
  }, 30_000);

  test('没有会话时不输出任何行，退出码为 0', async () => {
    const { connArgs, env } = await setup(cleanups, { claude: loadRecording('single') });
    const cli = runCli(['sessions', ...connArgs], env, cleanups);
    const exit = await cli.waitExit(15_000);
    expect(exit.code).toBe(0);
    expect(cli.stdout).toBe('');
  }, 20_000);
});
