// 场景测试（集成层）：desktop-client「自动起标题」「旁问」「本轮改过的文件」「上下文用量和明细」
// 「不显示 Claude 账号信息和额度」的模型列表和 /status（p1c design.md 决策 8、14，tasks 12.1）。
// 界面上看得到的部分在 exec-cli.ui.test.ts、exec-models.ui.test.ts；额度和统计的桥接部分在 exec-usage.int.test.ts。
//
// 造数据：
// - 后端用 startUiBackend（bridgeEnv）：网关、进程内中转端，exec 跑在沙箱 shell 里，VM 上的 claude 是假 claude 命令行
//   （按参数回放 packages/test-kit/fixtures/claude-cli/ 的录制，调用记录在沙箱的 claude-calls.jsonl）；
// - 直接调 exec-claude.ts 的函数（接口见 exec-api.ts），ExecRemote 用 new AgentRemote({ client }) 构造，不启动 Electron；
// - 中转端收到的 exec、exec.stream 参数看 RPC 记录；假 claude 的参数和 stdin 看 claude-calls.jsonl；
// - 需要"对话进行过一轮"的（旁问、/context）先用桥接跑一轮 single，取 bound 里的 claude 对话 ID；
// - 模型列表的初始化响应用录下的那份，邮箱换成 deepsea-account@example.invalid（exec-fixtures.ts 的 useAccountFixtures）；
//   过滤脚本在宿主机的 python 上跑，先确认沙箱里 python 的 ~ 在沙箱里（assertSandboxPython）。
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { AgentRemote } from '../../../src/main/agent-remote.ts';
import { assertSandboxPython, runInSandbox, shQuote } from '../../ui-kit/sandbox.ts';
import { BRIDGE_WAIT_MS, bridgeEnv, evType, FAST_QUIET_MS } from './chat-bridge.ts';
import type { BridgeCase } from './chat-bridge.ts';
import { recording } from './chat-recording.ts';
import type { Json, Rpc } from './chat-recording.ts';
import { execClaude } from './exec-api.ts';
import type { BtwEvent, ExecRemote } from './exec-api.ts';
import {
  ACCOUNT_EMAIL,
  argAfter,
  BTW_UNSTARTED_FIXTURE,
  callsFrom,
  cliFixture,
  cliOutLines,
  cliOuts,
  cliResult,
  initializeResponse,
  recordingRemote,
  useAccountFixtures,
  useUnstartedBtwFixture,
} from './exec-fixtures.ts';

const env = bridgeEnv();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let agentRemote: AgentRemote | undefined;
/** 和应用一样的 ExecRemote：AgentRemote 接在本文件共用的连接上。 */
function remote(): ExecRemote {
  agentRemote ??= new AgentRemote({ client: env.client });
  return agentRemote;
}

/** 从现在起中转端收到的 RPC。 */
function rpcsFrom(): (method: string) => Rpc[] {
  const from = env.be.manager.rpcs.length;
  return (method) =>
    env.be.manager.rpcs
      .slice(from)
      .filter((r) => r.method === method)
      .map((r): Rpc => ({ method: r.method, params: (r.params ?? {}) as Json }));
}

/** 用桥接跑一轮 single，返回用例和 claude 的对话 ID。 */
async function oneTurn(): Promise<{ c: BridgeCase; claudeId: string }> {
  const c = env.begin([recording('single')], { quietMs: FAST_QUIET_MS });
  await c.run();
  await c.waitEv(evType('end'), ' end');
  const bound = c.evs().find(evType('bound'));
  expect(bound).toBeDefined();
  const claudeId = String(bound!.claudeSessionId);
  // 前提：对话 ID 是 uuid（旁问只在这时带 --resume）
  expect(claudeId).toMatch(UUID);
  return { c, claudeId };
}

/** 录制里 assistant 回复的文字（旁问的回答）。 */
function assistantText(outs: Json[]): string {
  return outs
    .filter((o) => o.type === 'assistant' && Array.isArray(o.message?.content))
    .flatMap((o) => o.message.content as Json[])
    .filter((b) => b.type === 'text')
    .map((b) => String(b.text))
    .join('');
}

// ---------- 自动起标题 ----------

test('自动起标题 / 第一轮结束后起标题：exec 跑一次 claude -p --no-session-persistence，用户原文只在 stdin，返回 claude 起的标题', async () => {
  const fx = cliFixture('title');
  const want = String(cliResult(fx).result);
  expect(want).not.toBe('');
  const api = await execClaude();
  const calls = callsFrom(env.be.claudeCalls);
  const rpcs = rpcsFrom();
  const user = 'deepsea-title-user 帮我写一个读取 CSV 文件的 Python 脚本';
  const reply = 'deepsea-title-reply 好的，可以用 csv 模块逐行读取。';

  const title = await api.genTitle(remote(), { wd: env.be.sandbox.home, user, reply });
  expect(title).toBe(want);

  const cs = calls();
  expect(cs.length).toBe(1);
  expect(cs[0]!.fixture).toBe('title.jsonl');
  expect(cs[0]!.code).toBe(0);
  expect(cs[0]!.args).toContain('-p');
  expect(cs[0]!.args).toContain('--no-session-persistence');
  expect(cs[0]!.args.join('\n')).not.toContain('deepsea-title-user');
  expect(cs[0]!.stdin).toContain(user);
  // 发给中转端的 exec：命令行里没有用户原文，stdin 里有
  const execs = rpcs('exec');
  expect(execs.length).toBe(1);
  expect(String(execs[0]!.params.command)).not.toContain('deepsea-title-user');
  expect(String(execs[0]!.params.stdin)).toContain(user);
});

// ---------- 旁问 ----------

test('旁问 / 旁问：exec.stream 跑 claude，从当前对话分叉、不保存、不能用工具，问题只在 stdin；回答经事件返回；不发 session.send', async () => {
  const fx = cliFixture('btw');
  // 录制的形态：--tools 后面是空串，带 --resume <uuid> --fork-session --model haiku
  expect(argAfter(fx.args, '--tools')).toBe('');
  expect(fx.args).toContain('--fork-session');
  expect(argAfter(fx.args, '--model')).toBe('haiku');
  const answer = assistantText(cliOuts(fx));
  expect(answer).not.toBe('');
  const result = cliResult(fx);
  expect(typeof result.total_cost_usd).toBe('number');
  const api = await execClaude();
  const { c, claudeId } = await oneTurn();
  const sends = c.rpcs('session.send').length;
  const calls = callsFrom(env.be.claudeCalls);
  const rpcs = rpcsFrom();
  const question = 'deepsea-side-question';

  const events: BtwEvent[] = [];
  const handle = await api.startBtw(remote(), { wd: env.be.sandbox.home, claudeId, started: true, question, model: 'haiku' }, (e) => events.push(e));
  await expect.poll(() => (events.some((e) => e.type === 'closed') ? 'ok' : `还没收到 closed：${JSON.stringify(events)}`), { timeout: BRIDGE_WAIT_MS, interval: 20 }).toBe('ok');
  handle.close();

  // 回答：text 拼起来是 claude 的回答；done 带回答、不是错误、花费取 result 的 total_cost_usd；closed 没有错误
  const texts = events.filter((e): e is Extract<BtwEvent, { type: 'text' }> => e.type === 'text');
  expect(texts.map((e) => e.text).join('')).toBe(answer);
  const done = events.filter((e) => e.type === 'done');
  expect(done).toEqual([{ type: 'done', isError: false, text: answer, cost: result.total_cost_usd }]);
  const closed = events.find((e): e is Extract<BtwEvent, { type: 'closed' }> => e.type === 'closed');
  expect(closed!.err).toBeFalsy();
  expect(events.indexOf(done[0]!)).toBeGreaterThan(events.indexOf(texts[0]!));

  // 假 claude 的参数和 stdin
  const cs = calls();
  expect(cs.length).toBe(1);
  expect(cs[0]!.fixture).toBe('btw.jsonl');
  const args = cs[0]!.args;
  expect(args).toContain('-p');
  expect(args).toContain('--fork-session');
  expect(args).toContain('--no-session-persistence');
  expect(argAfter(args, '--resume')).toBe(claudeId);
  expect(argAfter(args, '--tools')).toBe('');
  expect(args.join('\n')).not.toContain(question);
  expect(cs[0]!.stdin).toContain(question);
  // 发给中转端的是 exec.stream：命令行里没有问题，stdin 里有
  const streams = rpcs('exec.stream');
  expect(streams.length).toBe(1);
  expect(String(streams[0]!.params.command)).not.toContain(question);
  expect(String(streams[0]!.params.stdin)).toContain(question);
  expect(rpcs('exec')).toEqual([]);
  // 不往当前对话发消息
  expect(c.rpcs('session.send').length).toBe(sends);
});

test('旁问 / 旁问：对话还没开始时不带 --resume 和 --fork-session，其余照旧', async () => {
  // 假 claude 按参数匹配录制：补一份不带 --resume、--fork-session 的旁问录制，否则它不读 stdin 就退出
  const unstartedArgs = useUnstartedBtwFixture(env.be.sandbox);
  expect(unstartedArgs).not.toContain('--resume');
  const api = await execClaude();
  const calls = callsFrom(env.be.claudeCalls);
  const question = 'deepsea-side-question-unstarted';
  const events: BtwEvent[] = [];
  const handle = await api.startBtw(remote(), { wd: env.be.sandbox.home, claudeId: randomUUID(), started: false, question, model: 'haiku' }, (e) => events.push(e));
  await expect.poll(() => (events.some((e) => e.type === 'closed') ? 'ok' : `还没收到 closed：${JSON.stringify(events)}`), { timeout: BRIDGE_WAIT_MS, interval: 20 }).toBe('ok');
  handle.close();

  const cs = calls();
  expect(cs.length).toBe(1);
  const args = cs[0]!.args;
  // 匹配上了补的那份录制（假 claude 才会读 stdin）
  expect(cs[0]!.fixture, `参数 ${JSON.stringify(args)} 没有匹配上 ${BTW_UNSTARTED_FIXTURE}`).toBe(BTW_UNSTARTED_FIXTURE);
  expect(args).not.toContain('--resume');
  expect(args).not.toContain('--fork-session');
  expect(args).toContain('--no-session-persistence');
  expect(argAfter(args, '--tools')).toBe('');
  expect(args.join('\n')).not.toContain(question);
  expect(cs[0]!.stdin).toContain(question);
});

// ---------- 本轮改过的文件 ----------

test('本轮改过的文件 / 一轮里新建了文件：列出 since 之后在工作目录里新建的 deepsea-new.txt，不列之前的文件', async () => {
  const api = await execClaude();
  const wd = path.join(env.be.sandbox.home, 'deepsea-changed');
  mkdirSync(wd, { recursive: true });
  // 一轮开始之前就有的文件：修改时间在两小时前
  const old = path.join(wd, 'deepsea-old.txt');
  writeFileSync(old, 'old');
  const twoHoursAgo = Date.now() / 1000 - 7200;
  utimesSync(old, twoHoursAgo, twoHoursAgo);
  const since = Math.floor(Date.now() / 1000) - 1;
  // 一轮进行中新建的文件
  const body = 'deepsea new file\n';
  writeFileSync(path.join(wd, 'deepsea-new.txt'), body);

  const files = await api.changedFiles(remote(), wd, since);
  expect(files.map((f) => f.rel)).toEqual(['deepsea-new.txt']);
  expect(files[0]!.size).toBe(Buffer.byteLength(body));
  expect(path.posix.basename(files[0]!.path.replace(/\\/g, '/'))).toBe('deepsea-new.txt');
});

// ---------- 上下文用量和明细 ----------

test('上下文用量和明细 / 上下文明细：exec 跑 claude -p --no-session-persistence --resume <对话 ID>，stdin 是 /context，返回 claude 的输出；不发 session.send', async () => {
  const fx = cliFixture('context');
  const want = String(cliResult(fx).result);
  // 录制的形态：输出里有按类别列的表
  expect(want).toContain('Estimated usage by category');
  const api = await execClaude();
  const { c, claudeId } = await oneTurn();
  const sends = c.rpcs('session.send').length;
  const calls = callsFrom(env.be.claudeCalls);
  const rpcs = rpcsFrom();

  const r = await api.readContext(remote(), { wd: env.be.sandbox.home, claudeId });
  expect(r.text).toBe(want);

  const cs = calls();
  expect(cs.length).toBe(1);
  expect(cs[0]!.fixture).toBe('context.jsonl');
  expect(cs[0]!.args).toContain('-p');
  expect(cs[0]!.args).toContain('--no-session-persistence');
  expect(argAfter(cs[0]!.args, '--resume')).toBe(claudeId);
  expect(['/context', '/context\n']).toContain(cs[0]!.stdin);
  const execs = rpcs('exec');
  expect(execs.length).toBe(1);
  expect(['/context', '/context\n']).toContain(execs[0]!.params.stdin);
  expect(c.rpcs('session.send').length).toBe(sends);
});

// ---------- 不显示 Claude 账号信息和额度 ----------

test('不显示 Claude 账号信息和额度 / 模型列表：列出 claude 返回的模型，exec 的输出和返回值里都没有账号邮箱', async () => {
  assertSandboxPython(env.be.sandbox);
  const init = initializeResponse(cliFixture('models'));
  const models = init.models as Json[];
  expect(models.length).toBeGreaterThan(0);
  // 录制的形态：commands 按账号列表规则清空了，account 带邮箱
  expect(init.commands).toEqual([]);
  expect(init.account).toBeDefined();
  const dir = useAccountFixtures(env.be.sandbox);
  expect(readFileSync(path.join(dir, 'models.jsonl'), 'utf8')).toContain(ACCOUNT_EMAIL);
  // 前提：沙箱里的 claude 不经过滤直接跑时，输出里确实有这个邮箱
  const fx = cliFixture('models');
  const raw = runInSandbox(env.be.sandbox, `claude ${fx.args.map(shQuote).join(' ')}`, `${JSON.stringify({ type: 'control_request', request_id: 'deepsea-test', request: { subtype: 'initialize' } })}\n`);
  expect(raw.status).toBe(0);
  expect(raw.stdout).toContain(ACCOUNT_EMAIL);
  const api = await execClaude();
  const calls = callsFrom(env.be.claudeCalls);
  const rpcs = rpcsFrom();
  const { remote: rec, outputs } = recordingRemote(remote());

  const got = await api.listModels(rec);

  expect(Object.keys(got).sort()).toEqual(['commands', 'models']);
  expect(got.models.map((m) => ({ value: m.value, resolved: m.resolved, name: m.name, description: m.description }))).toEqual(
    models.map((m) => ({ value: m.value, resolved: m.resolvedModel, name: m.displayName, description: m.description })),
  );
  models.forEach((m, i) => {
    const levels = Array.isArray(m.supportedEffortLevels) ? m.supportedEffortLevels : [];
    expect(got.models[i]!.efforts ?? []).toEqual(levels);
  });
  expect(got.commands).toEqual([]);
  // exec 的输出（VM 上过滤后）和返回值里都没有账号信息
  expect(outputs.join('')).toContain('"models"');
  const seen = `${JSON.stringify(got)}\n${outputs.join('\n')}`;
  expect(seen).not.toContain(ACCOUNT_EMAIL);
  expect(seen).not.toContain('subscriptionType');
  expect(seen).not.toContain('"account"');

  // 假 claude：录制的参数，stdin 是一条 initialize 控制请求
  const cs = calls();
  expect(cs.length).toBe(1);
  expect(cs[0]!.fixture).toBe('models.jsonl');
  expect(cs[0]!.code).toBe(0);
  const first = JSON.parse(cs[0]!.stdin.split('\n')[0]!) as Json;
  expect(first).toMatchObject({ type: 'control_request', request: { subtype: 'initialize' } });
  // 过滤在 VM 上做：发给中转端的命令里有 python3
  const execs = rpcs('exec');
  expect(execs.length).toBe(1);
  expect(String(execs[0]!.params.command)).toContain('python3');
});

test('不显示 Claude 账号信息和额度 / /status：只跑 claude --version 取版本，不查账号', async () => {
  const fx = cliFixture('version');
  const lines = cliOutLines(fx);
  expect(lines.length).toBe(1);
  const want = lines[0]!.trim();
  const api = await execClaude();
  const calls = callsFrom(env.be.claudeCalls);

  expect(await api.claudeVersion(remote())).toBe(want);

  const cs = calls();
  expect(cs.map((x) => x.args)).toEqual([['--version']]);
  expect(cs[0]!.fixture).toBe('version.jsonl');
});
