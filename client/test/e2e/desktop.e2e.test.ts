// 端到端测试：P1c 桌面应用（tasks 16.1「桌面应用」），真实 claude（haiku）：登录、收到回复、批准一次 Bash、上传和下载一个文件、
// 切模型、停止、退出后重开接回、从一条回复分叉、继续一个历史对话。
// 依据：openspec/changes/p1c-desktop-client/specs/desktop-client（各需求的场景，界面层的场景测试在
// client/test/scenarios/desktop-client/*.ui.test.ts 用回放测过一遍，这里换成真实的中转端和 claude 各走一遍）；
// 接口：client/test/ui/ids.ts（只按它找元素）、client/test/ui-kit（launchDeepSea）、packages/test-kit/src/vm.ts（开发 VM 拓扑）。
//
// 只能在 Windows 宿主机上跑：和其他端到端测试一样，宿主机上跑测试网关并经 ssh 连开发 VM；另外这里要用 Playwright 启动
// Electron（client/test/ui-kit/launch.ts，和界面层一样只在 Windows 上用）。端到端层只在 DEEPSEA_E2E=1 时收集
// （scripts/lib/test-layers.ts），本文件在 client/ 下，按 *.e2e.test.ts 收进端到端层。
//
// 拓扑：宿主机上跑测试管理端（startTestManager，假凭据，recordRpcs 记下转发给中转端的请求；p2-manager tasks.md 18.3 起
// 照 ui-kit 改用测试管理端）和应用（launchDeepSea，经测试 CA 连使用端入口的 /client）；开发 VM 里跑真实中转端和真实 claude
// （startVmAgent，以 vm-a 的接入凭据连中转端入口）。登录页填子账号的用户名和密码（假凭据），vm-a 用 markReady 跳过授权。
// 测试另开一条原始协议连接（tm.connectClient，用同一个子账号换的票据）：订阅应用开的会话看事件（result、assistant 的模型），
// 查 session.list；「继续一个历史对话」用它先在 VM 上造一个对话。
//
// 应用的选择框、保存框在主进程里替换（launchDeepSea 的 stubs、files-ui-helpers.ts 的 setDialogs），不弹系统对话框。
// 应用的数据目录是本次运行的临时目录（deepsea-test- 前缀），「退出后重开接回」用同一个目录再启动一次。
//
// VM 上的工作目录：/tmp/deepsea-test-<运行编号>-e2edesk-<随机>/ 下的 d（大部分对话）、h（历史对话），由 beforeAll 用 vmExec 建，
// 收尾删除；claude 为它们写的会话记录（<配置目录>/projects/-tmp-deepsea-test-<运行编号>-e2edesk-<随机>-*）一并删除。
//
// 额度：全部用 haiku，只有切模型之后那一条用 sonnet。开 8 个对话、发 12 条消息：收到回复 1、Bash 1、上传 1、切模型 2、
// 停止 1（中途停掉）、接回 1、分叉的原对话 2 和分叉出的 1、历史对话造数据 1 和继续 1。
//
// 用例之间：除「登录」外各自新建对话，互不依赖；都要求应用已登录（登录失败或重开失败后，后面的直接失败并说明原因）。
// 「退出后重开接回」之后用的是重开的应用。
// 和 claude 的不确定行为有关的地方（是否调用 Bash、是否在前台等），先断言进入了要测的状态，没进入就以说明原因的消息失败。
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, onTestFailed, test } from 'vitest';
import type { Locator, Page } from 'playwright';
import { getRunId, makeTempDir, startTestManager, startVmAgent, syncToVm, vmExec } from '../../../packages/test-kit/src/index.ts';
import type { ReceivedFrame, TestConnection, TestManager, VmAgent } from '../../../packages/test-kit/src/index.ts';
import { call, Cleanups, ok, userMessage, waitUntil, writeCaFile } from '../../../packages/cli/test/scenarios/cli-client/helpers.ts';
import { launchDeepSea } from '../ui-kit/index.ts';
import type { DeepSeaApp } from '../ui-kit/index.ts';
import { ATTRS, byAttr, CONNECTION_STATE_TEXT, hidden, ids, newChat, send, UI_WAIT_MS, visible } from '../scenarios/desktop-client/chat-helpers.ts';
import { sentText, setDialogs } from '../scenarios/desktop-client/files-ui-helpers.ts';

/** 经开发 VM 的 RPC 比本机慢，给足时间。 */
const RPC_TIMEOUT = 30_000;
/** 应用开会话（中转端启动 claude）。 */
const OPEN_TIMEOUT = 120_000;
/** 一轮对话（含工具调用）从发出到出现 result。 */
const TURN_TIMEOUT = 180_000;
/** result 之后界面显示出来（一轮结束要安静 3 秒，再加上经网关转发）。 */
const SHOW_TIMEOUT = 60_000;
/** 登录、启动后连上网关。 */
const CONNECT_TIMEOUT = 30_000;

const MODEL = 'haiku';

/** 子账号（假凭据，只对本次的测试管理端有效）。 */
const USERNAME = 'deepsea-test-alice';
const PASSWORD = 'deepsea-test-pass-e2e';

const REMOTE = `/tmp/deepsea-test-${getRunId()}-e2edesk-${randomUUID().slice(0, 8)}`;
const DIR_D = `${REMOTE}/d`;
const DIR_H = `${REMOTE}/h`;
/** Bash 那一项让 claude 建的目录（同 P1a：用会改文件系统的命令，default 模式下一定要先批准）。 */
const BASH_DIR = `${REMOTE}/bash-made`;
const TRANSCRIPT_PREFIX = REMOTE.replace(/[^A-Za-z0-9]/g, '-');

const pyWait = (n: number): string => `python3 -c "import time; time.sleep(${n})"`;
const PROMPT_PONG = 'Reply with exactly the word: pong. Do not use any tools.';
const PROMPT_BASH = `Use the Bash tool to run exactly this one command: mkdir -p ${BASH_DIR} && echo deepsea-e2e-bash — call Bash only once and do not use any other tool. After it finishes reply with just: OK`;
const PROMPT_UPLOADED = 'I attached a file. Do not read it and do not use any tools. Reply with exactly the word: ok';
const PROMPT_OK = 'Reply with exactly the word: ok. Do not use any tools.';
const PROMPT_STOP = `Use the Bash tool to run exactly this command in the foreground (not in the background): ${pyWait(120)} — then reply with just: done`;
const BACK_WORD = 'deepseaback';
/**
 * 接回那一项前台等待的秒数：要长过「看到调用 → 关掉应用 → 查状态」（关应用要等主进程退出和两个输出流结束，几秒），
 * 关掉后这一轮一定还在进行。
 */
const BACK_WAIT_S = 30;
const PROMPT_BACK = `Use the Bash tool to run exactly this command in the foreground (not in the background): ${pyWait(BACK_WAIT_S)} — then reply with exactly the word: ${BACK_WORD}`;
const PROMPT_FORK_1 = 'Remember the word walnut. Reply with exactly the word: ok';
const PROMPT_FORK_2 = 'Now also remember the word maple. Reply with exactly the word: ok';
const PROMPT_FORK_ASK = 'List every word I asked you to remember, separated by spaces. Reply with just the words.';
const PROMPT_HIST_1 = 'Remember the word cedar. Reply with exactly the word: ok';
const PROMPT_HIST_ASK = 'What word did I ask you to remember? Reply with just that word.';

interface Ev {
  seq: number;
  msg: any;
}

const isSessionFrame = (f: ReceivedFrame, sid: string): boolean =>
  typeof f === 'object' && f !== null && !Buffer.isBuffer(f) && f.ch === 'session' && f.sid === sid;
const eventsOf = (conn: TestConnection, sid: string): Ev[] =>
  conn.frames.filter((f) => isSessionFrame(f, sid)).map((f) => ({ seq: f.seq as number, msg: f.msg }));
const isResult = (m: any): boolean => m?.type === 'result';

async function nextEvent(conn: TestConnection, sid: string, afterSeq: number, pred: (msg: any) => boolean, timeoutMs: number, what: string): Promise<Ev> {
  const find = (): Ev | undefined => eventsOf(conn, sid).find((e) => e.seq > afterSeq && pred(e.msg));
  await waitUntil(() => find() !== undefined, timeoutMs, what);
  return find()!;
}

/** 这些事件里有没有在前台执行、命令里含 needle 的 Bash 调用。 */
const hasForegroundBash = (m: any, needle: string): boolean =>
  m?.type === 'assistant' &&
  Array.isArray(m?.message?.content) &&
  m.message.content.some(
    (b: any) => b?.type === 'tool_use' && b?.name === 'Bash' && String(b?.input?.command ?? '').includes(needle) && b?.input?.run_in_background !== true,
  );

/** 回复区里各条 assistant 回复的文字。 */
async function assistantTexts(w: Page): Promise<string[]> {
  return (await w.getByTestId(ids.messages.assistant).allTextContents()).map((t) => t.replace(/\s+/g, ' ').trim()).filter((t) => t !== '');
}

/** 等回复区满足条件（按 assistant 回复的文字判断）。 */
async function expectReplies(w: Page, check: (texts: string[]) => boolean, what: string, timeoutMs = SHOW_TIMEOUT): Promise<void> {
  await expect
    .poll(async () => {
      const texts = await assistantTexts(w);
      return check(texts) ? 'ok' : `${what}，实际的回复：${JSON.stringify(texts)}`;
    }, { timeout: timeoutMs, interval: 500 })
    .toBe('ok');
}

/** 等已经有 n 个花费显示（n 轮结束），停止按钮消失。 */
async function waitTurns(w: Page, n: number): Promise<void> {
  await expect.poll(async () => w.getByTestId(ids.messages.turnCost).count(), { timeout: TURN_TIMEOUT, interval: 500 }).toBe(n);
  await hidden(w.getByTestId(ids.composer.stop), SHOW_TIMEOUT);
}

/** 在列表里点开这个会话的对话。 */
async function openConversation(w: Page, sid: string): Promise<void> {
  const item = byAttr(w, ids.conversations.item, ATTRS.sid, sid);
  await visible(item, SHOW_TIMEOUT);
  await item.first().click({ timeout: UI_WAIT_MS });
}

/** 同一个 testid 的各元素上某个属性的值（没有的跳过），按顺序。 */
async function attrsOf(scope: Page | Locator, testId: string, attr: string): Promise<string[]> {
  const els = scope.getByTestId(testId);
  const out: string[] = [];
  const n = await els.count();
  for (let i = 0; i < n; i++) {
    const v = await els.nth(i).getAttribute(attr, { timeout: UI_WAIT_MS });
    if (v !== null && v !== '') out.push(v);
  }
  return out;
}

/** assistant 消息上的"从这里分叉"（同 resume-conversations.ui.test.ts）。 */
function forkButton(w: Page, uuid: string): Locator {
  const attr = `${ATTRS.messageUuid}=${JSON.stringify(uuid)}`;
  return w.locator(`[${attr}] [data-testid="${ids.messages.fork}"], [data-testid="${ids.messages.fork}"][${attr}]`);
}

describe('P1c 端到端：桌面应用', () => {
  const cleanups = new Cleanups();
  let tm: TestManager;
  let agent: VmAgent;
  let raw: TestConnection;
  let caPath: string;
  /** 应用的数据目录：重开时用同一个。 */
  let userData: string;
  /** 当前开着的应用（重开后换成新的）。 */
  let deepsea: DeepSeaApp | undefined;
  /** 应用不能用了（登录失败、重开失败）：之后的用例直接失败。 */
  let appBroken: string | undefined;
  /** 原始连接已经订阅了的会话。 */
  const followed = new Set<string>();
  /** 原始连接自己开的会话，收尾关闭。应用开的会话不关：应用退出不停会话，留给中转端随测试结束。 */
  const rawSids = new Set<string>();

  beforeAll(async () => {
    await syncToVm();
    tm = await startTestManager({ recordRpcs: true });
    cleanups.add(() => tm.stop());
    const subId = await tm.createSubAccount(USERNAME, PASSWORD);
    const { vmId, agentToken } = await tm.createVm('vm-a');
    tm.markReady(vmId);
    const assigned = await tm.assign(vmId, subId);
    expect(assigned.status, assigned.text).toBe(200);
    // 登记在 startVmAgent 和启动应用之前：清理按登记的倒序执行，删 VM 上的目录和会话记录排在关应用、
    // 停中转端（连同它的 claude）之后，不会删到 claude 还在写的文件
    cleanups.add(async () => void (await vmExec(`rm -rf -- ${REMOTE}`).catch(() => {})));
    cleanups.add(async () => void (await vmExec(`rm -rf -- "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/"${TRANSCRIPT_PREFIX}-*`).catch(() => {})));
    // 中转端入口当作 startVmAgent 的目标：agent_online 日志里的 agentId 是 vmId
    agent = await startVmAgent({ port: tm.app.agentEntry.port, ca: tm.ca, agentToken: () => agentToken, waitForLog: tm.waitForLog }, { agentId: vmId });
    cleanups.add(() => agent.stop());
    const conn = await tm.connectClient(await tm.loginTicket(USERNAME, PASSWORD));
    if (!conn.ok) throw new Error(`raw /client connection failed: ${conn.status ?? conn.error}`);
    raw = conn.conn;
    cleanups.add(async () => void (await raw.close()));
    cleanups.add(async () => {
      for (const sid of rawSids) await call(raw, 'session.close', { sid }, RPC_TIMEOUT).catch(() => {});
    });
    caPath = writeCaFile(tm.ca);
    userData = makeTempDir('e2edeskdata');
    cleanups.add(async () => void (await deepsea?.close().catch(() => {})));

    const mk = await vmExec(`mkdir -m 700 -- ${REMOTE} && mkdir -- ${DIR_D} ${DIR_H}`);
    expect(mk.code, mk.stderr).toBe(0);
  }, 900_000);

  afterAll(() => cleanups.run(), 120_000);

  /** 一项：应用不能用了时直接失败；自己失败时不影响别的项（各自新建对话）。 */
  const step = (fn: (w: Page, app: DeepSeaApp) => Promise<void>) => async (): Promise<void> => {
    expect(appBroken, `the app is not usable (${appBroken}), skipping`).toBeUndefined();
    expect(deepsea, 'the app was not launched').toBeDefined();
    await fn(deepsea!.window, deepsea!);
  };

  const mark = (): number => tm.rpcs.length;
  const rpcsFrom = (from: number, method: string): any[] => tm.rpcs.slice(from).filter((r) => r.method === method).map((r) => r.params as any);
  async function waitRpcFrom(from: number, method: string, pred: (p: any) => boolean, what: string, timeoutMs = OPEN_TIMEOUT): Promise<any> {
    await waitUntil(() => rpcsFrom(from, method).some(pred), timeoutMs, what);
    return rpcsFrom(from, method).find(pred);
  }

  /** from 之后应用的第一条 session.send 所在的会话，原始连接从头订阅它。 */
  async function sentSid(from: number, what: string): Promise<string> {
    const p = await waitRpcFrom(from, 'session.send', () => true, `session.send of ${what}`);
    const sid = p.sid as string;
    expect(typeof sid).toBe('string');
    await follow(sid);
    return sid;
  }

  async function follow(sid: string): Promise<void> {
    if (followed.has(sid)) return;
    followed.add(sid);
    expect(await ok(raw, 'session.subscribe', { sid, afterSeq: 0 }, RPC_TIMEOUT)).toEqual({});
  }

  async function listed(sid: string): Promise<any> {
    const sessions = (await ok(raw, 'session.list', {}, RPC_TIMEOUT)).sessions as any[];
    return sessions.find((s) => s.sid === sid);
  }

  /** 第 n 个（从 1 起）result。 */
  async function nthResult(sid: string, n: number, what: string): Promise<Ev> {
    const find = (): Ev | undefined => eventsOf(raw, sid).filter((e) => isResult(e.msg))[n - 1];
    await waitUntil(() => find() !== undefined, TURN_TIMEOUT, what);
    return find()!;
  }

  /** 在登录页填地址、子账号的用户名和密码，选 CA（选择框换成了 caPath），登录，等到"已连接"。 */
  async function login(app: DeepSeaApp): Promise<void> {
    const w = app.window;
    await visible(w.getByTestId(ids.login.page), CONNECT_TIMEOUT);
    await w.getByTestId(ids.login.url).fill(tm.clientUrl, { timeout: UI_WAIT_MS });
    await w.getByTestId(ids.login.username).fill(USERNAME, { timeout: UI_WAIT_MS });
    await w.getByTestId(ids.login.password).fill(PASSWORD, { timeout: UI_WAIT_MS });
    await w.getByTestId(ids.login.caPick).click({ timeout: UI_WAIT_MS });
    await visible(w.getByTestId(ids.login.caPath).getByText(caPath), UI_WAIT_MS);
    await w.getByTestId(ids.login.submit).click({ timeout: UI_WAIT_MS });
    await visible(w.getByTestId(ids.main.shell), CONNECT_TIMEOUT);
    await visible(w.getByTestId(ids.main.connectionStatus).getByText(CONNECTION_STATE_TEXT.connected, { exact: true }), CONNECT_TIMEOUT);
  }

  // desktop-client：必须先登录（地址、token、CA），登录后连上网关
  test('登录：填网关地址、token，选 CA，登录后显示"已连接"', async () => {
    onTestFailed(() => {
      appBroken ??= 'login';
    });
    deepsea = await launchDeepSea({ userData, stubs: { openDialog: [caPath] } });
    await login(deepsea);
  }, 300_000);

  // desktop-client：发消息、流式显示回复、一轮结束
  test('收到回复：新建对话发一条消息，回复显示出来，这一轮结束', step(async (w) => {
    const from = mark();
    await newChat(w, { cwd: DIR_D, model: MODEL, permissionMode: 'default', planMode: false });
    await send(w, PROMPT_PONG);
    const open = await waitRpcFrom(from, 'session.open', () => true, 'session.open');
    expect(open.cwd).toBe(DIR_D);
    expect(String(open.model)).toMatch(/haiku/i);
    expect(open.permissionMode).toBe('default');
    const sid = await sentSid(from, 'pong');
    expect((await nthResult(sid, 1, 'result of pong')).msg.subtype).toBe('success');
    await waitTurns(w, 1);
    await expectReplies(w, (t) => t.some((x) => /pong/i.test(x)), '回复里应有 pong');
  }), 600_000);

  // desktop-client：审批卡片，点允许后命令执行
  test('批准一次 Bash：default 模式下出现 Bash 的审批卡片，点允许后命令在 VM 上执行，这一轮结束', step(async (w) => {
    const from = mark();
    await newChat(w, { cwd: DIR_D, model: MODEL, permissionMode: 'default', planMode: false });
    await send(w, PROMPT_BASH);
    const sid = await sentSid(from, 'bash');
    const card = w.locator(`[data-testid="${ids.cards.permission}"][${ATTRS.tool}="Bash"]`);
    await visible(card, TURN_TIMEOUT);
    expect(await listed(sid)).toMatchObject({ state: 'running', pending: 1 });
    expect((await vmExec(`test -d ${BASH_DIR}`)).code, `${BASH_DIR} exists before the approval`).not.toBe(0);
    await card.first().getByTestId(ids.cards.allow).click({ timeout: UI_WAIT_MS });

    const answer = await waitRpcFrom(from, 'session.answer', (p) => p.sid === sid, 'session.answer', RPC_TIMEOUT);
    expect(answer.response?.behavior).toBe('allow');
    expect((await nthResult(sid, 1, 'result after the approval')).msg.subtype).toBe('success');
    expect((await vmExec(`test -d ${BASH_DIR}`)).code, `${BASH_DIR} created by the approved Bash call`).toBe(0);
    await waitTurns(w, 1);
    await visible(w.getByTestId(ids.messages.toolResult), SHOW_TIMEOUT);
  }), 600_000);

  // desktop-client：上传文件（选择文件上传）、下载文件（下载一个文件）
  test('上传和下载一个文件：上传的文件出现在 VM 的 <工作目录>/uploads/ 下、内容相同；VM 上的文件下载到本机、内容相同', step(async (w, app) => {
    // 上传
    const upContent = `deepsea-e2e-up-${randomBytes(8).toString('hex')}`;
    const local = path.join(makeTempDir('e2edeskup'), 'deepsea-e2e-up.txt');
    writeFileSync(local, upContent);
    await setDialogs(app, { open: [local] });
    const from = mark();
    await newChat(w, { cwd: DIR_D, model: MODEL, permissionMode: 'bypassPermissions', planMode: false });
    await w.getByTestId(ids.composer.attach).click({ timeout: UI_WAIT_MS });
    await w.getByTestId(ids.composer.attachFile).click({ timeout: UI_WAIT_MS });
    await visible(byAttr(w, ids.composer.attachment, ATTRS.name, 'deepsea-e2e-up.txt'));
    await send(w, PROMPT_UPLOADED);
    const sent = await waitRpcFrom(from, 'session.send', () => true, 'session.send with the upload');
    expect(rpcsFrom(from, 'fs.upload').length).toBe(1);
    // 消息里附的是上传后在 VM 上的路径：<D>/uploads/<当天>/deepsea-e2e-up.txt。DIR_D 只含 [a-z0-9/-]，放进正则不用转义；
    // 匹配到的路径也只含这些字符，可以直接放进 vmExec 的命令
    const m = new RegExp(`${DIR_D}/uploads/[0-9A-Za-z_-]+/deepsea-e2e-up\\.txt`).exec(sentText(sent));
    expect(m, `upload path in the message: ${sentText(sent)}`).not.toBeNull();
    const remote = m![0];
    const cat = await vmExec(`cat -- ${remote}`);
    expect(cat.code, cat.stderr).toBe(0);
    expect(cat.stdout).toBe(upContent);
    await follow(sent.sid as string);
    expect((await nthResult(sent.sid as string, 1, 'result after the upload')).msg.subtype).toBe('success');
    await waitTurns(w, 1);

    // 下载
    const downContent = `deepsea-e2e-down-${randomBytes(8).toString('hex')}`;
    const wr = await vmExec(`printf %s '${downContent}' > ${DIR_D}/deepsea-e2e-down.txt`);
    expect(wr.code, wr.stderr).toBe(0);
    const saved = path.join(makeTempDir('e2edeskdown'), 'deepsea-e2e-down.txt');
    await setDialogs(app, { save: saved });
    const fromDown = mark();
    await newChat(w, { cwd: DIR_D });
    await w.getByTestId(ids.files.panelOpen).click({ timeout: UI_WAIT_MS });
    const panel = w.getByTestId(ids.files.panel);
    await visible(panel, SHOW_TIMEOUT);
    const item = byAttr(panel, ids.files.item, ATTRS.name, 'deepsea-e2e-down.txt').first();
    await visible(item, SHOW_TIMEOUT);
    await item.hover({ timeout: UI_WAIT_MS });
    await item.getByTestId(ids.files.download).click({ timeout: UI_WAIT_MS });
    await expect
      .poll(() => (existsSync(saved) ? readFileSync(saved, 'utf8') : '（还没有下载到本机）'), { timeout: SHOW_TIMEOUT, interval: 500 })
      .toBe(downContent);
    expect(rpcsFrom(fromDown, 'fs.download').length).toBe(1);
    await w.keyboard.press('Escape');
  }), 600_000);

  // desktop-client：对话进行中切换模型
  test('切模型：第一轮之后在模型选择里换成 sonnet，中转端收到 setModel，之后那一轮的回复来自 sonnet', step(async (w) => {
    const from = mark();
    await newChat(w, { cwd: DIR_D, model: MODEL, permissionMode: 'bypassPermissions', planMode: false });
    await send(w, PROMPT_OK);
    const sid = await sentSid(from, 'turn before setModel');
    expect((await nthResult(sid, 1, 'result before setModel')).msg.subtype).toBe('success');
    await waitTurns(w, 1);

    await w.getByTestId(ids.controls.model).first().click({ timeout: UI_WAIT_MS });
    const options = w.getByTestId(ids.controls.modelOption);
    await visible(options, SHOW_TIMEOUT);
    // 模型列表来自 VM 上的 claude（不写死），取名字里带 sonnet 的第一项
    const names = await attrsOf(w, ids.controls.modelOption, ATTRS.name);
    const target = names.find((n) => /sonnet/i.test(n));
    expect(target, `a sonnet entry in the model list: ${JSON.stringify(names)}`).toBeDefined();
    await byAttr(w, ids.controls.modelOption, ATTRS.name, target!).first().click({ timeout: UI_WAIT_MS });
    // 应用给支持 1M 上下文的模型自动带上 [1m]（client/src/renderer/app.js 的 with1m），按去掉 [..] 后缀的名字比
    const setModel = await waitRpcFrom(from, 'session.setModel', (p) => p.sid === sid, 'session.setModel', RPC_TIMEOUT);
    expect(String(setModel.model).replace(/\[.*\]$/, '')).toBe(target);
    await expect.poll(async () => (await listed(sid))?.model, { timeout: RPC_TIMEOUT, interval: 500 }).toBe(setModel.model);

    const before = (await nthResult(sid, 1, 'result before setModel')).seq;
    await send(w, PROMPT_OK);
    const second = await nthResult(sid, 2, 'result after setModel');
    expect(second.msg.subtype).toBe('success');
    const assistants = eventsOf(raw, sid).filter((e) => e.seq > before && e.seq < second.seq && e.msg?.type === 'assistant');
    expect(assistants.length).toBeGreaterThan(0);
    for (const a of assistants) expect(String(a.msg.message?.model)).toMatch(/sonnet/i);
    await waitTurns(w, 2);
  }), 600_000);

  // desktop-client：停止（回复进行中停止）
  test('停止：回复进行中点停止，中转端收到 interrupt（stopTasks），回复区显示"已停止"，停止按钮消失', step(async (w) => {
    const from = mark();
    await newChat(w, { cwd: DIR_D, model: MODEL, permissionMode: 'bypassPermissions', planMode: false });
    await send(w, PROMPT_STOP);
    const sid = await sentSid(from, 'stop');
    // 进入要测的状态：前台的长等待已经开始，这一轮还没结束
    const fg = await nextEvent(raw, sid, 0, (m) => hasForegroundBash(m, 'time.sleep(120)') || isResult(m), TURN_TIMEOUT, 'foreground wait call');
    expect(isResult(fg.msg), 'the turn ended before claude ran the foreground wait').toBe(false);
    const stop = w.getByTestId(ids.composer.stop);
    await visible(stop, SHOW_TIMEOUT);
    await stop.first().click({ timeout: UI_WAIT_MS });

    const p = await waitRpcFrom(from, 'session.interrupt', (x) => x.sid === sid, 'session.interrupt', RPC_TIMEOUT);
    expect(p.stopTasks).toBe(true);
    // 这一轮以 result 结束，远早于 120 秒的等待
    const result = await nextEvent(raw, sid, fg.seq, isResult, RPC_TIMEOUT, 'result after the interrupt');
    expect(result.msg.subtype).not.toBe('success');
    await visible(w.getByTestId(ids.messages.stopped).filter({ hasText: '已停止' }), SHOW_TIMEOUT);
    await hidden(stop, SHOW_TIMEOUT);
    await expect.poll(async () => (await listed(sid))?.state, { timeout: RPC_TIMEOUT, interval: 500 }).toBe('idle');
  }), 600_000);

  // desktop-client：关掉应用对话不停（回复中退出应用、重新启动后接回）
  test('退出后重开接回：回复进行中退出应用，这一轮在 VM 上照常结束；重开后自动连接，点开对话显示完整的回复', step(async (w, app) => {
    const from = mark();
    await newChat(w, { cwd: DIR_D, model: MODEL, permissionMode: 'bypassPermissions', planMode: false });
    await send(w, PROMPT_BACK);
    const sid = await sentSid(from, 'reattach');
    // 进入要测的状态：前台的等待已经开始，这一轮还没结束
    const fg = await nextEvent(raw, sid, 0, (m) => hasForegroundBash(m, `time.sleep(${BACK_WAIT_S})`) || isResult(m), TURN_TIMEOUT, 'foreground wait call');
    expect(isResult(fg.msg), 'the turn ended before claude ran the foreground wait; the app could not quit mid-turn').toBe(false);

    onTestFailed(() => {
      appBroken ??= 'relaunch';
    });
    deepsea = undefined;
    await app.close();
    // 关掉应用时这一轮还在进行：还没有 result，会话仍是 running（否则测的不是「回复中退出」）
    expect(eventsOf(raw, sid).some((e) => e.seq > fg.seq && isResult(e.msg)), 'the turn ended before the app finished closing').toBe(false);
    expect(await listed(sid)).toMatchObject({ state: 'running' });
    // 退出时没有停会话
    expect(rpcsFrom(from, 'session.interrupt').filter((p) => p.sid === sid)).toEqual([]);
    expect(rpcsFrom(from, 'session.close').filter((p) => p.sid === sid)).toEqual([]);
    const result = await nextEvent(raw, sid, fg.seq, isResult, TURN_TIMEOUT, 'result while the app is closed');
    expect(result.msg.subtype).toBe('success');
    expect(await listed(sid)).toMatchObject({ state: 'idle' });
    const fromRelaunch = mark();

    deepsea = await launchDeepSea({ userData });
    const w2 = deepsea.window;
    // 保存的登录信息自动连接，不显示登录页
    await visible(w2.getByTestId(ids.main.shell), CONNECT_TIMEOUT);
    await visible(w2.getByTestId(ids.main.connectionStatus).getByText(CONNECTION_STATE_TEXT.connected, { exact: true }), CONNECT_TIMEOUT);
    expect(await w2.getByTestId(ids.login.page).count()).toBe(0);
    await openConversation(w2, sid);
    await expectReplies(w2, (t) => t.some((x) => x.toLowerCase().includes(BACK_WORD)), `接回后的回复里应有 ${BACK_WORD}`);
    await hidden(w2.getByTestId(ids.composer.stop), SHOW_TIMEOUT);
    // 接回：从本机记下的序号订阅，没有重新开会话
    const subs = rpcsFrom(fromRelaunch, 'session.subscribe').filter((p) => p.sid === sid);
    expect(subs.length).toBeGreaterThan(0);
    expect(subs.at(-1)!.afterSeq).toBeGreaterThan(0);
    expect(rpcsFrom(from, 'session.open').length).toBe(1);
  }), 600_000);

  // desktop-client：分叉（从一条回复分叉）
  test('从一条回复分叉：在第一轮的回复上分叉，新对话发消息，中转端收到带 forkAt 的 session.open，回复只记得 walnut', step(async (w) => {
    const from = mark();
    await newChat(w, { cwd: DIR_D, model: MODEL, permissionMode: 'bypassPermissions', planMode: false });
    await send(w, PROMPT_FORK_1);
    const sid = await sentSid(from, 'fork source');
    await nthResult(sid, 1, 'result of fork source turn 1');
    await waitTurns(w, 1);
    // 分叉点：第一轮最后一条带 uuid 的回复（界面上给的那个）
    const uuids = await attrsOf(w, ids.messages.assistant, ATTRS.messageUuid);
    expect(uuids.length, 'assistant messages with a uuid after turn 1').toBeGreaterThan(0);
    const at = uuids.at(-1)!;
    await send(w, PROMPT_FORK_2);
    await nthResult(sid, 2, 'result of fork source turn 2');
    await waitTurns(w, 2);
    const original = await listed(sid);
    expect(original).toBeDefined();
    const convs = await w.getByTestId(ids.conversations.item).count();

    const msg = byAttr(w, ids.messages.assistant, ATTRS.messageUuid, at);
    await visible(msg);
    await msg.first().hover({ timeout: UI_WAIT_MS });
    await forkButton(w, at).first().click({ timeout: UI_WAIT_MS });
    await expect.poll(async () => w.getByTestId(ids.conversations.item).count(), { timeout: SHOW_TIMEOUT }).toBe(convs + 1);

    const fromFork = mark();
    await send(w, PROMPT_FORK_ASK);
    const open = await waitRpcFrom(fromFork, 'session.open', (p) => p.forkAt !== undefined, 'session.open with forkAt');
    expect(open.resume).toBe(original.claudeSessionId);
    expect(open.forkAt).toBe(at);
    const forkSid = await sentSid(fromFork, 'forked conversation');
    expect(forkSid).not.toBe(sid);
    const result = await nthResult(forkSid, 1, 'result of the forked conversation');
    expect(result.msg.subtype).toBe('success');
    await expectReplies(w, (t) => /walnut/i.test(t.at(-1) ?? '') && !/maple/i.test(t.at(-1) ?? ''), '分叉出的对话的最后一条回复应有 walnut、没有 maple');
    await hidden(w.getByTestId(ids.composer.stop), SHOW_TIMEOUT);
  }), 600_000);

  // desktop-client：历史对话（继续一个历史对话）
  test('继续一个历史对话：VM 上工作目录 h 里已有的对话出现在历史列表里，继续后发消息以 resume 接上，回复记得之前的内容', step(async (w) => {
    // 造数据：原始连接在 h 里开一个对话说一轮，然后关闭
    const opened = await ok(raw, 'session.open', { cwd: DIR_H, model: MODEL, permissionMode: 'bypassPermissions' }, OPEN_TIMEOUT);
    const histSid = opened.sid as string;
    const conversation = opened.claudeSessionId as string;
    rawSids.add(histSid);
    await follow(histSid);
    expect(await ok(raw, 'session.send', { sid: histSid, message: userMessage(PROMPT_HIST_1) }, RPC_TIMEOUT)).toEqual({});
    expect((await nthResult(histSid, 1, 'result of the history conversation')).msg.subtype).toBe('success');
    expect(await ok(raw, 'session.close', { sid: histSid }, RPC_TIMEOUT)).toEqual({});
    rawSids.delete(histSid);

    const from = mark();
    await newChat(w, { cwd: DIR_H });
    await w.getByTestId(ids.history.open).click({ timeout: UI_WAIT_MS });
    const list = w.getByTestId(ids.history.list);
    await visible(list, SHOW_TIMEOUT);
    const item = byAttr(list, ids.history.item, ATTRS.conversationId, conversation);
    await visible(item, SHOW_TIMEOUT);
    await item.first().getByTestId(ids.history.resume).click({ timeout: UI_WAIT_MS });
    // 先显示会话记录里的历史消息
    await expect
      .poll(async () => (await w.getByTestId(ids.messages.user).allTextContents()).some((t) => t.includes('cedar')), { timeout: SHOW_TIMEOUT, interval: 500 })
      .toBe(true);

    await send(w, PROMPT_HIST_ASK);
    const open = await waitRpcFrom(from, 'session.open', () => true, 'session.open of the resumed conversation');
    expect(open.resume).toBe(conversation);
    expect(open.cwd).toBe(DIR_H);
    expect(open.forkAt).toBeUndefined();
    const sid = await sentSid(from, 'resumed conversation');
    const result = await nthResult(sid, 1, 'result of the resumed conversation');
    expect(result.msg.subtype).toBe('success');
    await expectReplies(w, (t) => /cedar/i.test(t.at(-1) ?? ''), '继续后的最后一条回复应有 cedar');
    await hidden(w.getByTestId(ids.composer.stop), SHOW_TIMEOUT);
  }), 600_000);
});
