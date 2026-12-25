// claude-sign-in（管理端这一侧）场景测试共用的小工具（不是测试文件）。只依赖测试脚手架、协议包和后台的错误文字表，
// 不依赖授权的实现。
import { RESERVED_CID } from '@deepsea/protocol';
import { expect } from 'vitest';
import { loadRecording, startTestAgent, startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type {
  AdminClient,
  AdminHttpResponse,
  CliReplay,
  ReceivedFrame,
  TestAgent,
  TestConnection,
  TestManager,
  TestManagerOptions,
} from '../../../../packages/test-kit/src/index.ts';
import type { SignInTimeouts } from '../../../../agent/src/sign-in/sign-in-manager.ts';
import { ERROR_MESSAGES } from '../../../src/admin/http.ts';
import { createVmAs, isRequest, mustConnectAgent } from '../helpers.ts';

export interface Ctx {
  m: TestManager;
  s: AdminClient;
}

/** 每个测试文件一份：起测试管理端、登录一次后台；teardown 先关中转端，再关管理端。 */
export interface Harness {
  setup(opts?: TestManagerOptions): Promise<Ctx>;
  realAgent(m: TestManager, vmId: string, agentToken: string, cli: CliReplay, timeouts?: Partial<SignInTimeouts>): Promise<TestAgent>;
  teardown(): Promise<void>;
}

export function harness(): Harness {
  let tm: TestManager | undefined;
  const agents: TestAgent[] = [];
  return {
    async setup(opts = {}) {
      const m = await startTestManager(opts);
      tm = m;
      return { m, s: await m.adminSession() };
    },
    async realAgent(m, vmId, agentToken, cli, timeouts) {
      const a = await realAgentImpl(m, vmId, agentToken, cli, timeouts);
      agents.push(a);
      return a;
    },
    async teardown() {
      for (const a of agents.splice(0)) await a.close();
      await tm?.stop();
      tm = undefined;
    },
  };
}

/** 起真实的测试中转端（claude 命令行用给定的回放，授权期限可配短），等管理端登记它上线。 */
async function realAgentImpl(m: TestManager, vmId: string, agentToken: string, cli: CliReplay, timeouts: Partial<SignInTimeouts> = {}): Promise<TestAgent> {
  const online = m.waitForLog('agent_online', (e) => e.agentId === vmId);
  const agent = await startTestAgent(m.agentTarget(agentToken), { claude: loadRecording('single'), cli, signIn: { timeouts } });
  await online;
  return agent;
}

/** 建一台 VM，用原始连接（测试自己读请求、回响应）模拟它的中转端连上，等管理端登记上线。此时 VM 为 awaiting_auth。 */
export async function vmWithRawAgent(m: TestManager, s: AdminClient, name: string): Promise<{ vmId: string; agentToken: string; A: TestConnection }> {
  const { vmId, agentToken } = await createVmAs(m, s, name);
  const A = await rawAgentFor(m, vmId, agentToken);
  return { vmId, agentToken, A };
}

/** 给已有的 VM 接一条原始的中转端连接，等管理端登记上线。 */
export async function rawAgentFor(m: TestManager, vmId: string, agentToken: string): Promise<TestConnection> {
  const online = m.waitForLog('agent_online', (e) => e.agentId === vmId);
  const A = await mustConnectAgent(m, agentToken);
  await online;
  return A;
}

export const isMethod =
  (method: string) =>
  (f: ReceivedFrame): boolean =>
    isRequest(f) && (f as any).method === method;

export function signInStart(s: AdminClient, vmId: string): Promise<AdminHttpResponse> {
  return s.post(`/admin/api/vms/${vmId}/sign-in/start`, {});
}

export function signInSubmit(s: AdminClient, vmId: string, code: unknown): Promise<AdminHttpResponse> {
  return s.post(`/admin/api/vms/${vmId}/sign-in/submit`, { code });
}

export function signInCancel(s: AdminClient, vmId: string): Promise<AdminHttpResponse> {
  return s.post(`/admin/api/vms/${vmId}/sign-in/cancel`, {});
}

/** 原始中转端收下一条 agent.signIn.start（断言 cid 为 mgr、参数为空），回给定的 url。 */
export async function answerStart(A: TestConnection, url: string): Promise<ReceivedFrame> {
  const req = await A.next(isMethod('agent.signIn.start'));
  expect(req.cid).toBe(RESERVED_CID);
  expect(req.params ?? {}).toEqual({});
  A.send({ ch: 'rpc', id: req.id, result: { url } });
  return req;
}

/** 原始中转端收下一条 agent.signIn.submit，回 result（成功）或 SIGN_IN_FAILED 带 reason。 */
export async function answerSubmit(A: TestConnection, answer: { ok: true } | { reason: string }): Promise<ReceivedFrame> {
  const req = await A.next(isMethod('agent.signIn.submit'));
  expect(req.cid).toBe(RESERVED_CID);
  if ('ok' in answer) A.send({ ch: 'rpc', id: req.id, result: {} });
  else A.send({ ch: 'rpc', id: req.id, error: { code: 'SIGN_IN_FAILED', message: 'sign-in failed', data: { reason: answer.reason } } });
  return req;
}

/** 开始授权（原始中转端回 url），断言 200，返回响应体。 */
export async function startWithRaw(s: AdminClient, vmId: string, A: TestConnection, url: string): Promise<any> {
  const resP = signInStart(s, vmId);
  await answerStart(A, url);
  const res = await resP;
  expect(res.status, `start: error=${String(res.body?.error)}`).toBe(200);
  return res.body;
}

/**
 * 断言是出错的响应 `{error, message}`，message 是服务端对照表里这个 error 的文字（design.md 决策 7：页面不自己翻译，
 * 对照表只在服务端一份）。
 */
export function expectApiError(res: AdminHttpResponse, status: number, error: string, label = ''): void {
  expect(res.status, `${label} 状态码（error=${String(res.body?.error)}）`).toBe(status);
  expect(res.body?.error, `${label} error`).toBe(error);
  expect(ERROR_MESSAGES[error], `${label} 对照表里有 ${error}`).toBeDefined();
  expect(res.body?.message, `${label} message`).toBe(ERROR_MESSAGES[error]);
}

/** GET vms/:id 的 state。 */
export async function stateOf(s: AdminClient, vmId: string): Promise<string> {
  const res = await s.get(`/admin/api/vms/${vmId}`);
  expect(res.status).toBe(200);
  return res.body.state as string;
}

/** frames 里 agent.signIn.submit 请求的个数（不经 next 的队列）。 */
export function submitsSeen(A: TestConnection): ReceivedFrame[] {
  return A.frames.filter(isMethod('agent.signIn.submit'));
}
