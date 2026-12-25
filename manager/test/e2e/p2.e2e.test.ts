// 端到端测试：P2 管理端（p2-manager tasks 19.1，做法照 design.md 决策 18「端到端」），真实 claude（haiku）。
//   - 授权失败路径（独立配置目录的中转端）：拿到真链接，url 合格；提交不含 # 的 code 回 400 incomplete_code；提交
//     deepsea-test-AbCd#EfGh 回 409 code_rejected；重新开始后取消，再提交回 not_started；授权期限配置成 30 秒，等满后提交回
//     not_started；
//   - 收回：收回这台 VM，中转端收到 agent.logout（claude auth logout 以 0 退出）并以 0 结束，之后用它的接入凭据握手回 401，
//     provider 的 destroy 结束了这个中转端、删掉了它的目录；
//   - 健康：claudeVersion 是开发 VM 上的版本，connectors 不为 null；
//   - 对话（开发 VM 原有登录的中转端，markReady，不收回）：用 client-core 发一轮 haiku 消息，审计里有这一轮的消息和 result，
//     usage_manager 有一行；经 exec 在 VM 里 printenv ENABLE_CLAUDEAI_MCP_SERVERS 输出 false。
// 依据：openspec/changes/p2-manager/specs（claude-sign-in、vm-lifecycle 的收回、vm-health、audit-log、usage-report）和
// design.md 决策 8（收回的顺序）、12（授权）、13（健康）、15（子进程的环境、claudeConfigDir）、18「端到端」。
//
// 拓扑：宿主机上跑测试管理端（startTestManager，数据库模式，假的管理员和子账号密码）；建 VM 的接口是 createDevVmProvider：
// 管理端每建一台 VM，它就在开发 VM 里起一个真实中转端（startVmAgent，接入凭据经 ssh 的标准输入交过去），经反向隧道连中转端入口。
//   - 授权那台（SIGN_VM）：isolated，claudeConfigDir 是 /tmp/deepsea-test-<运行编号>-e2eagent-*/claude-config（新建的空目录），
//     授权期限 30 秒（VM 里用 scripts/lib/e2e-agent-main.ts 启动，见那个文件的说明）；
//   - 对话那台（CHAT_VM）：vm-login，用开发 VM 原有的登录。
//
// **对话那台绝不收回**：收回会先发 agent.logout，中转端跑 `claude auth logout`，开发 VM 原来的登录就没了（design.md 决策 18）。
// 保证：
//   1. 测试里只有 reclaimIsolated() 调收回的 API，它先断言这台 VM 是 isolated 的；
//   2. provider 对 vm-login 的 destroy 直接抛错（挡不住已经发出的 agent.logout，只让误收回变成明显的失败）；
//   3. 收尾用 provider.releaseAll() 只结束中转端，不经管理端；
//   4. 最后一项断言对话那台没有任何收回的日志、provider 没被调过 destroy，开发 VM 的登录仍在。
// 授权那台的 `claude auth logout` 作用在它自己的空配置目录上（录制 auth-logout 同样是在临时配置目录里录的）；收回前后各查一次
// 开发 VM 原有的登录（只取 claude auth status --json 的 loggedIn，不读、不打印凭据和账号信息）。
//
// 凭据：管理员、子账号的密码和授权 code 都是 deepsea-test- 开头的假值；接入凭据由管理端现生成，只经 provider 交给 VM，
// 断言消息里不出现它、票据和授权链接（链接只用布尔断言检查）。
// VM 上的工作目录：/tmp/deepsea-test-<运行编号>-e2ep2-<随机>/chat，由 beforeAll 建；收尾删掉它、claude 为它写的会话记录
// （<配置目录>/projects/-tmp-deepsea-test-<运行编号>-e2ep2-<随机>-*）和 /tmp/deepsea-test-<运行编号>-*。
// 进程：只结束 provider 起的中转端（按 VM 里报告的 PID，见 dev-vm-provider.ts）。
//
// 额度：只有对话那一项发 1 条 haiku 消息。授权失败路径不登录成功；健康信息的额度检查是中转端后台的只读请求。
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { AgentHealth, UserMessage } from '@deepsea/protocol';
import { createClient } from '../../../packages/client-core/src/index.ts';
import type { DeepSeaClient } from '../../../packages/client-core/src/index.ts';
import { createDevVmProvider, getRunId, startTestManager, syncToVm, vmExec } from '../../../packages/test-kit/src/index.ts';
import type { AdminClient, AdminHttpResponse, DevVmInstance, DevVmProvider, TestManager } from '../../../packages/test-kit/src/index.ts';
import { Cleanups, sleep, waitUntil } from '../../../packages/cli/test/scenarios/cli-client/helpers.ts';
import { commandsOf, messagesOf, waitAudit } from '../scenarios/audit-log/helpers.ts';

/** 经开发 VM 的 RPC 比本机慢，给足时间。 */
const RPC_TIMEOUT = 30_000;
/** session.open 要启动 claude。 */
const OPEN_TIMEOUT = 120_000;
/** 一轮对话从发出到出现 result。 */
const TURN_TIMEOUT = 180_000;
/** 使用端连上（取票据、握手）。 */
const CONNECT_TIMEOUT = 30_000;
/** 审计订阅收到 result 并写进文件（经开发 VM 转发）。 */
const AUDIT_TIMEOUT = 60_000;
/** usage_manager 记下这一轮（审计订阅收到 result 时加）。 */
const USAGE_TIMEOUT = 60_000;
/** 中转端起来后第一次后台检查连接器（claude mcp list 最多 60 秒）跑完。 */
const HEALTH_TIMEOUT = 150_000;

/** 授权期限（tasks 19.1：配置成 30 秒）。 */
const SIGN_IN_LOGIN_MS = 30_000;
/** 等授权超时的总期限：期限本身加上余量。 */
const SIGN_IN_TIMEOUT_WAIT = SIGN_IN_LOGIN_MS + 60_000;

const MODEL = 'haiku';
const RUN = getRunId();

const SIGN_VM = 'deepsea-test-signin';
const CHAT_VM = 'deepsea-test-chat';
/** 子账号（假凭据，只对本次的测试管理端有效）。 */
const USERNAME = 'deepsea-test-alice';
const PASSWORD = 'deepsea-test-pass-e2e';
/** 授权的假 code：不含 #（管理端判 incomplete_code），和格式完整但无效的（真 claude 判 code_rejected）。 */
const INCOMPLETE_CODE = 'deepsea-test-AbCdEfGh';
const REJECTED_CODE = 'deepsea-test-AbCd#EfGh';

/** VM 上的临时目录（deepsea-test- 前缀）。运行编号只含小写字母和数字，整个路径只含 [a-z0-9/-]，可以直接放进 vmExec 的命令。 */
const REMOTE = `/tmp/deepsea-test-${RUN}-e2ep2-${randomUUID().slice(0, 8)}`;
const DIR_CHAT = `${REMOTE}/chat`;
const TRANSCRIPT_PREFIX = REMOTE.replace(/[^A-Za-z0-9]/g, '-');
/** 开发 VM 上的 claude（docs/dev-vm.md；e2e-vm-agent.ts 给中转端配的也是它）。 */
const VM_CLAUDE = '"$HOME/.npm-global/bin/claude"';

const PROMPT = 'Reply with exactly the word: pong. Do not use any tools.';

/** 只打印 `claude auth status --json` 的 loggedIn（true / false），别的输出不离开 VM。解析不了时打印 unparsable。 */
const LOGGED_IN_CMD =
  `${VM_CLAUDE} auth status --json 2>/dev/null | node -e '` +
  'let s="";process.stdin.on("data",(d)=>{s+=d;}).on("end",()=>{let v="unparsable";' +
  'try{const o=JSON.parse(s);if(typeof o.loggedIn==="boolean")v=String(o.loggedIn);}catch{}process.stdout.write(v);});' +
  "'";

/** 开发 VM 原有的登录是否还在：'true' / 'false' / 'unparsable'。 */
async function vmLoggedIn(): Promise<string> {
  const r = await vmExec(LOGGED_IN_CMD);
  return r.stdout.trim();
}

/**
 * 授权链接合格：https，主机 claude.ai 或 claude.com，路径 /oauth/authorize 或 /cai/oauth/authorize，带查询，
 * redirect_uri（有的话）不是本机。只返回布尔值，链接本身不进断言消息。
 */
function isAuthorizeLink(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || !['claude.ai', 'claude.com'].includes(u.hostname) || u.port !== '' || u.username !== '') return false;
  if (!['/oauth/authorize', '/cai/oauth/authorize'].includes(u.pathname) || u.search.length <= 1) return false;
  const redirect = u.searchParams.get('redirect_uri');
  if (redirect === null) return true;
  try {
    return !['localhost', '127.0.0.1', '[::1]'].includes(new URL(redirect).hostname);
  } catch {
    return false;
  }
}

/** 后台响应的要点（只有状态码和错误码，不带响应体里的链接）。 */
const brief = (r: AdminHttpResponse): string => `status ${r.status}, error ${String(r.body?.error)}`;

/** 中转端日志（VmAgent.logLines，每行一条 JSON）里从 from 行起有没有满足 pred 的。 */
function agentLogHas(lines: readonly string[], from: number, pred: (e: Record<string, unknown>) => boolean): boolean {
  return lines.slice(from).some((l) => {
    try {
      return pred(JSON.parse(l) as Record<string, unknown>);
    } catch {
      return false;
    }
  });
}

describe('P2 端到端：Claude 授权的失败路径、收回、健康信息、对话的审计和用量', () => {
  const cleanups = new Cleanups();
  let tm: TestManager;
  let provider: DevVmProvider;
  let admin: AdminClient;
  /** 开发 VM 上 claude --version 的第一行。 */
  let vmClaudeVersion: string;
  let sign: { vmId: string; agentToken: string; inst: DevVmInstance };
  let chat: { vmId: string; subId: number };

  beforeAll(async () => {
    // 运行编号要放进 VM 上的 rm 命令：只接受小写字母和数字
    expect(RUN).toMatch(/^[a-z0-9]+$/);
    await syncToVm();
    provider = createDevVmProvider();
    tm = await startTestManager({ provider });
    cleanups.add(() => tm.stop());
    provider.bind(() => ({ port: tm.app.agentEntry.port, ca: tm.ca, waitForLog: tm.waitForLog }));
    // 登记在起中转端之前：清理按登记的倒序执行，删目录排在结束中转端（连同它的 claude）之后
    cleanups.add(async () => void (await vmExec(`rm -rf -- ${REMOTE} /tmp/deepsea-test-${RUN}-*`).catch(() => {})));
    cleanups.add(async () => void (await vmExec(`rm -rf -- "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/"${TRANSCRIPT_PREFIX}-*`).catch(() => {})));
    // 只结束中转端，不经管理端收回（不发 agent.logout）
    cleanups.add(() => provider.releaseAll());

    const version = await vmExec(`${VM_CLAUDE} --version`);
    expect(version.code, version.stderr).toBe(0);
    vmClaudeVersion = version.stdout.split('\n').map((l) => l.trim()).find((l) => l !== '') ?? '';
    expect(vmClaudeVersion, 'claude --version on the dev VM').not.toBe('');
    // 对话要用开发 VM 原有的登录；收回前后还要拿它对照
    expect(await vmLoggedIn(), 'the dev VM is not logged in to Claude (claude auth status --json)').toBe('true');

    admin = await tm.adminSession();
    // 授权那台：独立配置目录，授权期限 30 秒
    provider.nextCreate({ claudeConfig: 'isolated', signInLoginMs: SIGN_IN_LOGIN_MS });
    const sv = await tm.createVm(SIGN_VM);
    sign = { ...sv, inst: await provider.waitCreated(sv.vmId) };
    // 对话那台：开发 VM 原有的登录，跳过授权，分配给子账号
    provider.nextCreate({ claudeConfig: 'vm-login' });
    const cv = await tm.createVm(CHAT_VM);
    tm.markReady(cv.vmId);
    await provider.waitCreated(cv.vmId);
    const subId = await tm.createSubAccount(USERNAME, PASSWORD);
    const assigned = await tm.assign(cv.vmId, subId);
    expect(assigned.status, brief(assigned)).toBe(200);
    chat = { vmId: cv.vmId, subId };

    const mk = await vmExec(`mkdir -m 700 -- ${REMOTE} && mkdir -- ${DIR_CHAT}`);
    expect(mk.code, mk.stderr).toBe(0);
  }, 900_000);

  afterAll(() => cleanups.run(), 180_000);

  const signInPath = (action: 'start' | 'submit' | 'cancel'): string => `/admin/api/vms/${sign.vmId}/sign-in/${action}`;
  async function start(): Promise<string> {
    const r = await admin.post(signInPath('start'));
    expect(r.status, brief(r)).toBe(200);
    return r.body.url as string;
  }
  const submit = (code: string): Promise<AdminHttpResponse> => admin.post(signInPath('submit'), { code });

  /**
   * 收回一台 VM。只用于 isolated（独立配置目录）的 VM：收回会发 agent.logout，用开发 VM 原有登录的那台收回了，
   * 开发 VM 原来的登录就没了。
   */
  async function reclaimIsolated(vmId: string, name: string): Promise<AdminHttpResponse> {
    if (vmId === chat.vmId || provider.instance(vmId)?.claudeConfig !== 'isolated') {
      throw new Error(`refusing to reclaim ${name}: only VMs with an isolated claude config may be reclaimed`);
    }
    return admin.post(`/admin/api/vms/${vmId}/destroy`, { confirmName: name });
  }

  // ---------- 授权的失败路径（独立配置目录的中转端，真 claude） ----------

  // claude-sign-in：开始授权，中转端启动 claude auth login --claudeai，交回识别出的授权链接
  test('授权：VM 待授权时开始授权，拿到真 claude 打出的链接，url 合格', async () => {
    const vm = await admin.get(`/admin/api/vms/${sign.vmId}`);
    expect(vm.status, brief(vm)).toBe(200);
    expect(vm.body.state).toBe('awaiting_auth');
    expect(vm.body.online).toBe(true);
    // 前提：这台用的是独立的配置目录
    expect(sign.inst.claudeConfig).toBe('isolated');
    expect(sign.inst.claudeConfigDir).toBe(`${sign.inst.dir}/claude-config`);

    const r = await admin.post(signInPath('start'));
    expect(r.status, brief(r)).toBe(200);
    expect(isAuthorizeLink(r.body.url), 'the sign-in url is a claude.ai / claude.com authorize link').toBe(true);
    expect(Date.parse(r.body.expiresAt)).toBeGreaterThan(Date.now());
    // 没分配的 VM 不带提醒
    expect(r.body.warning).toBeUndefined();
    const c = await admin.post(signInPath('cancel'));
    expect(c.status, brief(c)).toBe(200);
  }, 180_000);

  // claude-sign-in：提交的 code 不完整（不含 #）
  test('授权：提交不含 # 的 code 回 400 incomplete_code', async () => {
    await start();
    const r = await submit(INCOMPLETE_CODE);
    expect(r.status, brief(r)).toBe(400);
    expect(r.body.error).toBe('incomplete_code');
    const c = await admin.post(signInPath('cancel'));
    expect(c.status, brief(c)).toBe(200);
  }, 180_000);

  // claude-sign-in：code 被拒（真 claude 校验 code 后以 1 退出）
  test('授权：提交 deepsea-test-AbCd#EfGh 回 409 code_rejected；code、链接和接入凭据不在管理端和中转端的日志里', async () => {
    const url = await start();
    const r = await submit(REJECTED_CODE);
    expect(r.status, brief(r)).toBe(409);
    expect(r.body.error).toBe('code_rejected');
    const logs = [...tm.logLines, ...sign.inst.agent.logLines].join('\n');
    expect(logs.includes(REJECTED_CODE), 'the sign-in code appears in the logs').toBe(false);
    expect(logs.includes(url), 'the sign-in link appears in the logs').toBe(false);
    expect(logs.includes(sign.agentToken), 'the agent token appears in the logs').toBe(false);
  }, 180_000);

  // claude-sign-in：取消授权后再提交
  test('授权：重新开始后取消，再提交回 409 not_started', async () => {
    await start();
    const c = await admin.post(signInPath('cancel'));
    expect(c.status, brief(c)).toBe(200);
    const r = await submit(REJECTED_CODE);
    expect(r.status, brief(r)).toBe(409);
    expect(r.body.error).toBe('not_started');
  }, 180_000);

  // claude-sign-in：授权超时（中转端的授权期限配置成 30 秒）
  test('授权：期限配置成 30 秒，开始后等满期限，中转端结束授权，再提交回 409 not_started', async () => {
    const from = sign.inst.agent.logLines.length;
    const t0 = Date.now();
    await start();
    await waitUntil(
      () => agentLogHas(sign.inst.agent.logLines, from, (e) => e.event === 'sign_in_ended' && e.reason === 'timeout'),
      SIGN_IN_TIMEOUT_WAIT,
      'sign_in_ended (timeout) in the agent log',
    );
    // 是配置的 30 秒到期（不是更早的别的原因）：计时在中转端收到 start 之后才开始，宿主机上量到的不会更短
    expect(Date.now() - t0).toBeGreaterThanOrEqual(SIGN_IN_LOGIN_MS - 1_000);
    const r = await submit(REJECTED_CODE);
    expect(r.status, brief(r)).toBe(409);
    expect(r.body.error).toBe('not_started');
  }, 240_000);

  // ---------- 收回（独立配置目录的那台） ----------

  // vm-lifecycle：收回的顺序（决策 8）：发 agent.logout → 作废接入凭据、断开中转端 → provider.destroy
  test('收回：中转端收到 agent.logout 并成功退出登录，中转端以 0 结束，之后用它的接入凭据握手回 401；provider 的 destroy 结束了中转端、删掉了它的目录', async () => {
    const inst = sign.inst;
    const r = await reclaimIsolated(sign.vmId, SIGN_VM);
    expect(r.status, brief(r)).toBe(200);
    expect(r.body.state).toBe('destroyed');

    // 中转端回了 agent.logout（claude auth logout 以 0 退出才回 {}）
    const logout = tm.logs().filter((e) => e.event === 'vm_destroy_logout' && e.vmId === sign.vmId);
    expect(logout.map((e) => e.outcome)).toEqual(['ok']);
    // provider 的 destroy 被调了一次，结束了中转端：辅助脚本报告它以 0 退出（SIGTERM 后正常关闭）
    expect(provider.calls.filter((c) => c.vmId === sign.vmId && c.method === 'destroy')).toHaveLength(1);
    expect(inst.ended).toBe(true);
    expect(inst.agent.exit).toEqual({ code: 0, signal: null });
    // VM 里这个 PID 不在了，临时目录（连同独立的配置目录）删掉了
    expect((await vmExec(`kill -0 ${inst.pid} 2>/dev/null`)).code, `agent pid ${inst.pid} still running on the dev VM`).not.toBe(0);
    expect((await vmExec(`test -e '${inst.dir}'`)).code, `${inst.dir} still exists on the dev VM`).not.toBe(0);

    // 接入凭据已作废
    const hs = await tm.connectAgent(sign.agentToken);
    if (hs.ok) hs.conn.terminate();
    expect(hs.ok ? 'connected' : hs.status).toBe(401);

    // 退出登录只作用在独立的配置目录上：开发 VM 原有的登录还在
    expect(await vmLoggedIn(), 'the dev VM login after reclaiming the isolated VM').toBe('true');
  }, 180_000);

  // ---------- 健康信息（开发 VM 原有登录的那台） ----------

  // vm-health：健康信息（claude 版本、连接器）
  test('健康：agent.health 的 claudeVersion 是开发 VM 上 claude --version 的输出，连接器检查跑完后 connectors 不为 null', async () => {
    const deadline = Date.now() + HEALTH_TIMEOUT;
    let health: AgentHealth;
    for (;;) {
      const r = await tm.requestAgent(chat.vmId, 'agent.health', {}, { timeoutMs: RPC_TIMEOUT });
      if (!r.ok) throw new Error(`agent.health failed: ${r.error}${r.error === 'rpc' ? ` ${r.rpc.code}` : ''}`);
      health = r.result;
      if (health.connectorsCheckedAt !== null) break;
      if (Date.now() > deadline) throw new Error(`the first connector check did not finish within ${HEALTH_TIMEOUT} ms`);
      await sleep(2_000);
    }
    expect(health.claudeVersion).toBe(vmClaudeVersion);
    expect(health.connectors, 'connectors (null means claude mcp list failed or timed out)').not.toBeNull();
    expect(Array.isArray(health.connectors)).toBe(true);
  }, 240_000);

  // ---------- 对话（开发 VM 原有登录的那台，不收回） ----------

  // audit-log：记录完整消息、记录会话指令；usage-report：管理端自己统计用量；决策 15：子进程环境里 ENABLE_CLAUDEAI_MCP_SERVERS=false
  test('对话：client-core 发一轮 haiku 消息，审计里有这一轮的消息和 result、session.send 的指令，usage_manager 有一行；exec 里 ENABLE_CLAUDEAI_MCP_SERVERS 是 false', async () => {
    const client: DeepSeaClient = createClient({ url: tm.clientUrl, ca: tm.ca, token: () => tm.loginTicket(USERNAME, PASSWORD), rpcTimeoutMs: RPC_TIMEOUT });
    cleanups.add(() => client.close());
    await client.waitConnected(CONNECT_TIMEOUT);

    const opened = await client.call('session.open', { cwd: DIR_CHAT, model: MODEL, permissionMode: 'bypassPermissions' }, { timeoutMs: OPEN_TIMEOUT });
    const sid = opened.sid;
    cleanups.add(async () => void (await client.call('session.close', { sid }).catch(() => {})));
    const events: Array<{ seq: number; msg: any }> = [];
    const sub = client.subscribe(sid, 0, { onEvent: (seq, msg) => events.push({ seq, msg }) });
    await sub.ready;
    const message: UserMessage = { type: 'user', message: { role: 'user', content: PROMPT }, parent_tool_use_id: null };
    expect(await client.call('session.send', { sid, message })).toEqual({});
    await waitUntil(() => events.some((e) => e.msg?.type === 'result'), TURN_TIMEOUT, 'result of the haiku turn');
    const result = events.find((e) => e.msg?.type === 'result')!;
    expect(result.msg.subtype).toBe('success');

    // 审计：这一轮的消息（有 assistant）和 result，序号和使用端收到的一致；归在这个子账号和这台 VM 名下
    const recs = await waitAudit(tm, (rs) => messagesOf(rs, sid).some((x) => x.seq === result.seq), `result (seq ${result.seq}) of ${sid} in the audit`, AUDIT_TIMEOUT);
    const msgs = messagesOf(recs, sid);
    expect(msgs.find((x) => x.seq === result.seq)?.message?.type).toBe('result');
    expect(msgs.some((x) => x.message?.type === 'assistant'), 'an assistant message of this turn in the audit').toBe(true);
    for (const x of msgs) {
      expect(x.vm?.id).toBe(chat.vmId);
      expect(x.sub?.id).toBe(chat.subId);
    }
    const sends = commandsOf(recs).filter((x) => x.method === 'session.send' && x.sid === sid);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.params?.message?.message?.content).toBe(PROMPT);
    expect(sends[0]!.outcome).toEqual({ ok: true });

    // 用量：usage_manager 里这台 VM 有一行，归在这个子账号名下，模型是 haiku
    await waitUntil(() => tm.store.usageManager.list({ vmId: chat.vmId }).length >= 1, USAGE_TIMEOUT, 'a usage_manager row of the chat VM');
    const rows = tm.store.usageManager.list({ vmId: chat.vmId });
    expect(rows.length).toBeGreaterThanOrEqual(1);
    for (const row of rows) expect(row.subAccountId).toBe(chat.subId);
    expect(rows.some((row) => /haiku/i.test(row.model)), `models: ${rows.map((row) => row.model).join(', ')}`).toBe(true);

    // 中转端给子进程的环境（exec 也用它）
    const ex = await client.call('exec', { command: 'printenv ENABLE_CLAUDEAI_MCP_SERVERS' });
    expect(ex.exitCode, ex.stderr).toBe(0);
    expect(ex.stdout.trim()).toBe('false');
  }, 600_000);

  // 安全前提（design.md 决策 18）：对话那台没有被收回，开发 VM 原来的登录还在
  test('对话那台 VM 没有被收回：没有收回的日志，provider 没被调过 destroy，开发 VM 原有的登录还在', async () => {
    expect(provider.calls.filter((c) => c.vmId === chat.vmId && c.method === 'destroy')).toEqual([]);
    expect(tm.logs().filter((e) => e.vmId === chat.vmId && /^vm_destroy/.test(String(e.event))).map((e) => e.event)).toEqual([]);
    expect(tm.store.vms.get(chat.vmId)?.state).toBe('assigned');
    expect(await vmLoggedIn(), 'the dev VM login at the end of the run').toBe('true');
  }, 120_000);
});
