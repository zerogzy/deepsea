// CLI 测试用的假中转端（不是测试文件）：test-kit 网关 + connectAgent，测试自己读请求、回响应、推事件。
import { rpcError } from '@deepsea/protocol';
import type { ErrorCode } from '@deepsea/protocol';
import { startTestGateway } from '../../test-kit/src/index.ts';
import type { ReceivedFrame, TestConnection } from '../../test-kit/src/index.ts';
import { CLIENT, cliEnv, writeCaFile } from './scenarios/cli-client/helpers.ts';
import type { Cleanups } from './scenarios/cli-client/helpers.ts';

export interface FakeAgentEnv {
  agent: TestConnection;
  /** CLI 的连接选项。 */
  args: string[];
  env: NodeJS.ProcessEnv;
}

export async function fakeAgentEnv(cleanups: Cleanups): Promise<FakeAgentEnv> {
  const gw = await startTestGateway();
  cleanups.add(() => gw.close());
  const agent = await gw.connectAgent('agent-a');
  return {
    agent,
    args: ['--url', `${gw.url}/client`, '--ca', writeCaFile(gw.ca)],
    env: cliEnv({ DEEPSEA_TOKEN: gw.clientToken(CLIENT) }),
  };
}

/** 等 CLI 发来的下一个 method 请求。 */
export function request(agent: TestConnection, method: string, timeoutMs = 10_000): Promise<ReceivedFrame> {
  return agent.next((f) => f.ch === 'rpc' && f.method === method, timeoutMs);
}

export function reply(agent: TestConnection, req: ReceivedFrame, result: unknown): void {
  agent.send({ ch: 'rpc', id: req.id, result });
}

/** 回错误响应（形状见 @deepsea/protocol 的 RpcResponse、RpcError）；data 为 undefined 时不带 data 字段。 */
export function replyError(agent: TestConnection, req: ReceivedFrame, code: ErrorCode, message: string, data?: unknown): void {
  agent.send({ ch: 'rpc', id: req.id, error: rpcError(code, message, data) });
}

/** 一轮回复里的事件。 */
export const msgs = {
  start: (id: string) => ({ type: 'stream_event', event: { type: 'message_start', message: { id } } }),
  delta: (text: string) => ({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } }),
  assistant: (id: string, text: string) => ({ type: 'assistant', message: { id, content: [{ type: 'text', text }] } }),
  stop: () => ({ type: 'stream_event', event: { type: 'message_stop' } }),
  result: () => ({ type: 'result', subtype: 'success' }),
};

/**
 * 接上已有会话的 chat：回 session.list（sid 的状态为 state、最新序号为 lastSeq，P1a 起另带固定的 claudeSessionId 和 pending 0，P1c 起另带固定的设置和 backgroundTasks 0）和订阅请求，返回推事件的函数。
 */
export async function attach(agent: TestConnection, sid: string, state: 'idle' | 'running', lastSeq = 0): Promise<(msg: object) => void> {
  const list = await request(agent, 'session.list');
  reply(agent, list, { sessions: [{ sid, state, lastSeq, claudeSessionId: '00000000-0000-4000-8000-000000000001', pending: 0, cwd: '/home/deepsea-test', model: null, effort: null, permissionMode: 'auto', backgroundTasks: 0 }] });
  const sub = await request(agent, 'session.subscribe');
  reply(agent, sub, {});
  let seq = 0;
  return (msg) => agent.send({ ch: 'session', sid, seq: ++seq, cid: sub.cid, msg });
}
