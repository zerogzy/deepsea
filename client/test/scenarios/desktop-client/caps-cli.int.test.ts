// 场景测试（集成层）：desktop-client「Skill、MCP 和插件管理」「MCP 凭据不经命令行、不回传」在主进程里的部分，
// 以及 13.0 的安全项 S4（Skill 名拼进 VM 路径）、S6（exec 拼接注入）、S7 的集成层部分（tasks 13.1，p1c design.md 决策 9、12、14）。
// 界面上看得到的部分（设置页的增删、列表显示、传给渲染进程的数据、日志）在 caps.ui.test.ts；
// VM 上列表脚本去掉值在 client/test/vm-scripts/caps.linux.test.ts。
//
// 造数据：
// - 后端用 bridgeEnv（startUiBackend）：网关、进程内中转端，exec 跑在沙箱 shell 里，VM 上的 claude 是假 claude 命令行；
//   本文件把沙箱的录制目录换成 useCapsFixtures 的（多一个插件、两份手写的 add-json，并模拟 add-json、remove 对配置的改动）；
// - 直接调 caps.ts 的函数（接口见 caps-api.ts），ExecRemote 用 new AgentRemote({ client }) 构造，不启动 Electron；
// - 假 claude 的参数和 stdin 看 claude-calls.jsonl；中转端收到的 exec、fs.* 看 RPC 记录；
// - 读列表要 python：先断言沙箱里 python3 的 ~ 在沙箱里（assertSandboxPython）；
// - 凭据都是假的（deepsea-mcp-secret、deepsea-mcp-header）。
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, expect, test } from 'vitest';
import { makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import { AgentRemote } from '../../../src/main/agent-remote.ts';
import { assertSandboxPython, runInSandbox } from '../../ui-kit/sandbox.ts';
import { BRIDGE_WAIT_MS, bridgeEnv } from './chat-bridge.ts';
import type { Json, Rpc } from './chat-recording.ts';
import { capsApi } from './caps-api.ts';
import {
  ENV_NAME,
  failConfig,
  HEADER_NAME,
  HEADER_VALUE,
  localSkillDir,
  MCP_FAIL_NAME,
  MCP_HEADER_SECRET,
  MCP_HTTP_NAME,
  MCP_HTTP_URL,
  MCP_NAME,
  MCP_SECRET,
  deepseaMcpConfig,
  placeMcpServers,
  PLUGINS,
  readMcpServers,
  secretsIn,
  skillMd,
  snapshot,
  useCapsFixtures,
} from './caps-fixtures.ts';
import { execClaude } from './exec-api.ts';
import type { BtwEvent } from './exec-api.ts';
import { callsFrom, cliFixture, cliOuts, cliResult, recordingRemote } from './exec-fixtures.ts';

const env = bridgeEnv();

beforeAll(() => {
  useCapsFixtures(env.be.sandbox);
});

let agentRemote: AgentRemote | undefined;
/** 和应用一样的 remote：AgentRemote 接在本文件共用的连接上。 */
function remote(): AgentRemote {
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

/** 调用应该失败：返回抛出的错误；没抛就让用例失败。 */
async function failure(p: Promise<unknown>, what: string): Promise<Error> {
  const r = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(r, `${what}应该失败`).toBeInstanceOf(Error);
  return r as Error;
}

/** 注入用的标记文件名：被当成命令执行时会建出这个文件。 */
const MARKER = 'deepsea-injected';

/** 沙箱里、测试进程的当前目录里有没有标记文件。 */
function markers(dirs: string[]): string[] {
  const found: string[] = [];
  const walk = (d: string, depth: number): void => {
    if (depth > 6 || !existsSync(d)) return;
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.name === MARKER) found.push(p);
      if (ent.isDirectory() && !ent.isSymbolicLink() && ent.name !== 'node_modules' && ent.name !== '.git') walk(p, depth + 1);
    }
  };
  for (const d of dirs) walk(d, 0);
  return found;
}

// ---------- MCP 凭据不经命令行、不回传 ----------

test('MCP 凭据不经命令行、不回传 / 添加带 env 的 MCP 服务器：claude 以 mcp add-json 被调用，参数里有 deepsea-mcp、没有 deepsea-mcp-secret；stdin 的 JSON 里有 API_KEY 的值', async () => {
  const fx = cliFixture('mcp-add');
  // 录制的形态：mcp add-json -s user -- moor-mcp -，配置走 stdin
  expect(fx.args).toEqual(['mcp', 'add-json', '-s', 'user', '--', MCP_NAME, '-']);
  const api = await capsApi();
  const calls = callsFrom(env.be.claudeCalls);
  const rpcs = rpcsFrom();

  await api.mcpAdd(remote(), { name: MCP_NAME, transport: 'stdio', command: 'node', args: ['server.js'], env: { [ENV_NAME]: MCP_SECRET } });

  const cs = calls();
  expect(cs.length).toBe(1);
  expect(cs[0]!.fixture).toBe('mcp-add.jsonl');
  expect(cs[0]!.code).toBe(0);
  const args = cs[0]!.args;
  expect(args.slice(0, 2)).toEqual(['mcp', 'add-json']);
  expect(args).toContain(MCP_NAME);
  expect(secretsIn(args.join('\n'))).toEqual([]);
  const sent = JSON.parse(cs[0]!.stdin) as Json;
  expect(sent.env).toEqual({ [ENV_NAME]: MCP_SECRET });
  expect(sent.type).toBe('stdio');
  expect(sent.command).toBe('node');
  expect(sent.args).toEqual(['server.js']);
  // 发给中转端的 exec：命令行里没有值，stdin 里有
  const execs = rpcs('exec');
  expect(execs.length).toBe(1);
  expect(secretsIn(String(execs[0]!.params.command))).toEqual([]);
  expect(String(execs[0]!.params.command)).not.toContain(' -e ');
  expect((JSON.parse(String(execs[0]!.params.stdin)) as Json).env).toEqual({ [ENV_NAME]: MCP_SECRET });
});

test('MCP 凭据不经命令行、不回传 / 添加带 env 的 MCP 服务器：http 服务器的 header 值也只在 stdin 里，不用 --header', async () => {
  const api = await capsApi();
  const calls = callsFrom(env.be.claudeCalls);
  const rpcs = rpcsFrom();

  await api.mcpAdd(remote(), { name: MCP_HTTP_NAME, transport: 'http', url: MCP_HTTP_URL, headers: { [HEADER_NAME]: HEADER_VALUE } });

  const cs = calls();
  expect(cs.length).toBe(1);
  expect(cs[0]!.fixture).toBe('deepsea-test-mcp-add-http.jsonl');
  const args = cs[0]!.args;
  expect(args.slice(0, 2)).toEqual(['mcp', 'add-json']);
  expect(args).toContain(MCP_HTTP_NAME);
  expect(args).not.toContain('--header');
  expect(secretsIn(args.join('\n'))).toEqual([]);
  const sent = JSON.parse(cs[0]!.stdin) as Json;
  expect(sent).toMatchObject({ type: 'http', url: MCP_HTTP_URL, headers: { [HEADER_NAME]: HEADER_VALUE } });
  const execs = rpcs('exec');
  expect(execs.length).toBe(1);
  expect(secretsIn(String(execs[0]!.params.command))).toEqual([]);
});

test('MCP 凭据不经命令行、不回传 / 添加带 env 的 MCP 服务器：add-json 失败、claude 的输出回显了配置时，返回的错误里没有 env 的值（13.0 的 S7）', async () => {
  const sb = env.be.sandbox;
  // 前提：这份录制里 claude 失败，并把 env 的值原样写到 stderr
  const raw = runInSandbox(sb, `claude mcp add-json -s user -- ${MCP_FAIL_NAME} -`, JSON.stringify(failConfig()));
  expect(raw.status).toBe(1);
  expect(raw.stdout + raw.stderr).toContain(MCP_SECRET);
  const api = await capsApi();
  const calls = callsFrom(env.be.claudeCalls);

  const err = await failure(api.mcpAdd(remote(), { name: MCP_FAIL_NAME, transport: 'stdio', command: 'node', args: ['server.js'], env: { [ENV_NAME]: MCP_SECRET } }), '添加');

  // 确实走到了失败的那份录制
  const cs = calls();
  expect(cs.length).toBe(1);
  expect(cs[0]!.fixture).toBe('deepsea-test-mcp-add-fail.jsonl');
  expect(cs[0]!.code).toBe(1);
  expect(err.message.trim()).not.toBe('');
  expect(secretsIn(err.message)).toEqual([]);
  expect(secretsIn(String(err.stack ?? ''))).toEqual([]);
});

test('MCP 凭据不经命令行、不回传 / 列出带 env 的 MCP 配置：列表里有 deepsea-mcp 和 env 名 API_KEY、header 名 Authorization；exec 的输出和返回值里都没有值', async () => {
  const sb = env.be.sandbox;
  assertSandboxPython(sb);
  placeMcpServers(sb, { [MCP_NAME]: deepseaMcpConfig() });
  // 前提：VM 上的配置里确实有这两个值
  expect(JSON.stringify(readMcpServers(sb)[MCP_NAME])).toContain(MCP_SECRET);
  expect(JSON.stringify(readMcpServers(sb)[MCP_NAME])).toContain(MCP_HEADER_SECRET);
  const api = await capsApi();
  const { remote: rec, outputs } = recordingRemote(remote());

  const caps = await api.globalCaps(rec, sb.home);

  const m = caps.mcp.find((x) => x.name === MCP_NAME);
  expect(m).toBeDefined();
  expect(m!.scope).toBe('user');
  expect(m!.config.command).toBe('node');
  expect(m!.config.env).toEqual([ENV_NAME]);
  expect(m!.config.headers).toEqual([HEADER_NAME]);
  // exec 确实读到了这个服务器（输出里有名字），而输出和返回值里都没有值
  expect(outputs.join('\n')).toContain(MCP_NAME);
  expect(secretsIn(`${JSON.stringify(caps)}\n${outputs.join('\n')}`)).toEqual([]);
});

// ---------- Skill、MCP 和插件管理 ----------

test('Skill、MCP 和插件管理 / 删除一个 MCP 服务器：claude 以 mcp remove 和 deepsea-mcp 被调用；之后列表里没有它', async () => {
  const sb = env.be.sandbox;
  assertSandboxPython(sb);
  const fx = cliFixture('mcp-remove');
  expect(fx.args).toEqual(['mcp', 'remove', '-s', 'user', MCP_NAME]);
  // 前提：沙箱里的 claude 删除之后，配置里确实没有它了（假 claude 加上 caps-claude-effects.mjs）
  placeMcpServers(sb, { [MCP_NAME]: deepseaMcpConfig() });
  const probe = runInSandbox(sb, `claude ${fx.args.join(' ')}`);
  expect(probe.status, probe.stderr).toBe(0);
  expect(readMcpServers(sb)[MCP_NAME]).toBeUndefined();
  placeMcpServers(sb, { [MCP_NAME]: deepseaMcpConfig() });
  const api = await capsApi();
  // 前提：列表里有它
  expect((await api.globalCaps(remote(), sb.home)).mcp.map((x) => x.name)).toContain(MCP_NAME);
  const calls = callsFrom(env.be.claudeCalls);

  await api.mcpRemove(remote(), MCP_NAME, 'user', sb.home);

  const cs = calls();
  expect(cs.length).toBe(1);
  expect(cs[0]!.fixture).toBe('mcp-remove.jsonl');
  expect(cs[0]!.args.slice(0, 2)).toEqual(['mcp', 'remove']);
  expect(cs[0]!.args).toContain(MCP_NAME);
  expect((await api.globalCaps(remote(), sb.home)).mcp.map((x) => x.name)).not.toContain(MCP_NAME);
});

test('Skill、MCP 和插件管理 / 列出插件：返回的列表和 claude plugin list --json 列出的一致', async () => {
  const api = await capsApi();
  const calls = callsFrom(env.be.claudeCalls);

  const r = await api.pluginList(remote());

  expect(r.installed).toEqual(PLUGINS);
  const cs = calls();
  expect(cs.map((c) => c.args)).toEqual([['plugin', 'list', '--json']]);
  expect(cs[0]!.fixture).toBe('plugin-list.jsonl');
});

test('Skill、MCP 和插件管理 / 添加一个 Skill：选中的文件夹逐个文件传到 ~/.claude/skills/deepsea-skill/，列表里出现 deepsea-skill', async () => {
  const sb = env.be.sandbox;
  assertSandboxPython(sb);
  const src = localSkillDir('deepsea-skill');
  mkdirSync(path.join(src, 'refs'));
  writeFileSync(path.join(src, 'refs', 'notes.md'), 'deepsea-skill-notes\n');
  const api = await capsApi();
  const rpcs = rpcsFrom();

  const r = await api.skillAdd(remote(), src);

  expect(r.name).toBe('deepsea-skill');
  const dest = path.join(sb.claudeConfigDir, 'skills', 'deepsea-skill');
  expect(readFileSync(path.join(dest, 'SKILL.md'), 'utf8')).toBe(readFileSync(path.join(src, 'SKILL.md'), 'utf8'));
  expect(readFileSync(path.join(dest, 'refs', 'notes.md'), 'utf8')).toBe('deepsea-skill-notes\n');
  expect(rpcs('fs.upload').length).toBe(2);
  expect((await api.globalCaps(remote(), sb.home)).skills.map((s) => s.name)).toContain('deepsea-skill');
});

test('Skill、MCP 和插件管理 / 添加一个 Skill：文件夹名或 SKILL.md 里的 name 是 ..、以 . 开头时拒绝，VM 的 ~/.claude 下没有写入（13.0 的 S4）', async () => {
  const sb = env.be.sandbox;
  const api = await capsApi();
  // 前提：合法的 Skill 能加上（函数本身是好的，下面的失败是名字检查造成的）
  expect((await api.skillAdd(remote(), localSkillDir('deepsea-skill-ok'))).name).toBe('deepsea-skill-ok');

  // 1. 文件夹名以 . 开头（SKILL.md 里的 name 也是）
  const dotDir = localSkillDir('.deepsea-hidden-skill', skillMd('.deepsea-hidden-skill'));
  // 2. 文件夹名是 ..：<临时目录>/deepsea-sub/..，解析后是临时目录本身，那里有 SKILL.md（name 也是 ..）
  const parent = makeTempDir('skilldotdot');
  writeFileSync(path.join(parent, 'SKILL.md'), skillMd('..'));
  writeFileSync(path.join(parent, 'deepsea-escaped.txt'), 'deepsea-escaped\n');
  mkdirSync(path.join(parent, 'deepsea-sub'));
  const dotDot = `${path.join(parent, 'deepsea-sub')}${path.sep}..`;
  expect(path.basename(dotDot)).toBe('..');
  // 3～5. 单个 SKILL.md，name 为 ..、以 . 开头、带路径
  const single = (name: string): string => {
    const f = path.join(makeTempDir('skillfile'), 'SKILL.md');
    writeFileSync(f, skillMd(name));
    return f;
  };
  const cases: Array<[string, string]> = [
    ['文件夹名以 . 开头', dotDir],
    ['文件夹名是 ..', dotDot],
    ['SKILL.md 的 name 是 ..', single('..')],
    ['SKILL.md 的 name 以 . 开头', single('.deepsea-dot')],
    ['SKILL.md 的 name 带 ../', single('../deepsea-escape')],
  ];
  const before = snapshot(sb.claudeConfigDir);
  const rpcs = rpcsFrom();

  for (const [what, src] of cases) await failure(api.skillAdd(remote(), src), what);

  expect(snapshot(sb.claudeConfigDir)).toEqual(before);
  expect(existsSync(path.join(sb.claudeConfigDir, 'deepsea-escaped.txt'))).toBe(false);
  expect(existsSync(path.join(sb.claudeConfigDir, 'SKILL.md'))).toBe(false);
  expect(rpcs('fs.upload')).toEqual([]);
  expect(rpcs('fs.mkdir')).toEqual([]);
});

test('Skill、MCP 和插件管理 / MCP 名、插件名含 ;、$(...)、引号、空格时在 exec 之前拒绝，claude 没被调用（13.0 的 S6）', async () => {
  const sb = env.be.sandbox;
  const api = await capsApi();
  const bad = [`deepsea;touch ${MARKER}`, `$(touch ${MARKER})`, `deepsea\`touch ${MARKER}\``, "deepsea'x", 'deepsea"x', 'deepsea x', 'deepsea|x', 'deepsea&x', 'deepsea\nx'];
  const calls = callsFrom(env.be.claudeCalls);
  const rpcs = rpcsFrom();

  for (const name of bad) {
    await failure(api.mcpAdd(remote(), { name, transport: 'stdio', command: 'node', args: ['server.js'] }), `添加 MCP ${JSON.stringify(name)}`);
    await failure(api.mcpRemove(remote(), name, 'user', sb.home), `删除 MCP ${JSON.stringify(name)}`);
    await failure(api.pluginAction(remote(), { action: 'uninstall', id: name }), `卸载插件 ${JSON.stringify(name)}`);
    await failure(api.pluginAction(remote(), { action: 'install', id: `${name}@deepsea-market` }), `安装插件 ${JSON.stringify(name)}`);
  }

  expect(calls()).toEqual([]);
  expect(rpcs('exec')).toEqual([]);
  expect(markers([sb.home, process.cwd()])).toEqual([]);
});

test('Skill、MCP 和插件管理 / 工作目录含单引号和 $(...) 时，起标题、/context、旁问、MCP 列表照常跑，命令没有被注入（13.0 的 S6）', async () => {
  const sb = env.be.sandbox;
  assertSandboxPython(sb);
  const name = `deepsea-test-q'$(touch ${MARKER})'x`;
  // 前提：这个名字不加引号拼进命令时确实会建出标记文件
  const probe = makeTempDir('injectprobe');
  const p = runInSandbox(sb, `cd ${JSON.stringify(probe.replace(/\\/g, '/'))} && echo "${name}"`);
  expect(p.status).toBe(0);
  expect(existsSync(path.join(probe, MARKER))).toBe(true);
  const wd = path.join(sb.home, name);
  mkdirSync(wd, { recursive: true });
  expect(markers([sb.home, process.cwd()])).toEqual([]);
  const exec = await execClaude();
  const api = await capsApi();

  // 起标题
  const title = await exec.genTitle(remote(), { wd, user: 'deepsea-inject-user', reply: 'deepsea-inject-reply' });
  expect(title).toBe(String(cliResult(cliFixture('title')).result));
  // /context
  const ctx = await exec.readContext(remote(), { wd, claudeId: randomUUID() });
  expect(ctx.text).toBe(String(cliResult(cliFixture('context')).result));
  // 旁问
  const events: BtwEvent[] = [];
  const handle = await exec.startBtw(remote(), { wd, claudeId: randomUUID(), started: true, question: 'deepsea-inject-question', model: 'haiku' }, (e) => events.push(e));
  await expect.poll(() => (events.some((e) => e.type === 'closed') ? 'ok' : `还没收到 closed：${JSON.stringify(events)}`), { timeout: BRIDGE_WAIT_MS, interval: 20 }).toBe('ok');
  handle.close();
  const answer = cliOuts(cliFixture('btw'))
    .filter((o) => o.type === 'assistant')
    .flatMap((o) => o.message.content as Json[])
    .filter((b) => b.type === 'text')
    .map((b) => String(b.text))
    .join('');
  expect(events.filter((e) => e.type === 'done')).toEqual([expect.objectContaining({ isError: false, text: answer })]);
  // MCP 列表和连接状态
  const caps = await api.globalCaps(remote(), wd);
  expect(Array.isArray(caps.mcp)).toBe(true);
  const status = await api.mcpStatus(remote(), wd);
  // mcp-list 录制里 moor-mcp 连接失败
  expect(status[MCP_NAME]?.ok).toBe(false);

  expect(markers([sb.home, process.cwd()])).toEqual([]);
});
