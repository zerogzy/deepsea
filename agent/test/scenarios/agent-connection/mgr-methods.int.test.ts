// 场景测试：wire-protocol / 管理端专用的方法和保留的 cid（中转端这一侧）
// 依据：openspec/changes/p2-manager/specs/wire-protocol/spec.md「管理端专用的方法和保留的 cid」的
// "cid 不对的管理端方法""管理端发来的方法"；design.md 决策 9（中转端：agent.* 的请求 cid 不是 mgr 时走"未知方法"
// 那条路径，回 UNKNOWN_METHOD）、决策 15（claude 命令行以参数数组启动，AgentOptions.spawnClaudeCli 注入回放）。
//
// 做法：经真实网关时，使用端发不出 agent.*（网关直接回 UNKNOWN_METHOD），也发不出 cid 为 c3 的帧。所以这里让中转端
// 连一个测试自己写的最小"管理端"（真实 WSS，测试 CA），直接往中转端发原始帧、看它回什么。
// 中转端用 startAgent 整体起来（mgr 方法的处理函数是真实接上的），claude 命令行换成 test-kit 的回放。
//
// "管理端发来的方法"按规格原文用 agent.health（claude 命令行回放 version.jsonl 和 auth-status 两份真实录制）；
// 另有一个 agent.logout（录制 auth-logout）的用例，是 agent.health 实现之前写的代表，保留作补充。
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, test } from 'vitest';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { generateCa, issueServerCert } from '../../../../manager/src/tls.ts';
import { createCliReplay, createReplaySpawn, loadCliRecording, loadRecording, testShell } from '../../../../packages/test-kit/src/index.ts';
import type { CliReplay } from '../../../../packages/test-kit/src/index.ts';
import type { AgentHealth } from '@deepsea/protocol';
import { startAgent } from '../../../src/agent.ts';
import { expectDiskAndMemory, recordedVersion, versionScript } from '../vm-health/helpers.ts';
import { Cleanups } from './helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

/** 假凭据：只给这个测试里的假管理端看，它不校验。 */
const FAKE_AGENT_TOKEN = 'deepsea-fake-agent-token-9c2e4a6b8d0f1e3c5a7b9d1f3e5c7a9b';
/** 等中转端回响应的期限（本机回环，回放不按录制节奏等待）。 */
const RESPONSE_DEADLINE_MS = 5000;
/** 断言"没有回应/没有启动"时观察的时长。 */
const QUIET_MS = 300;

interface FakeManager {
  port: number;
  ca: string;
  /** 中转端连上之后的那条连接。 */
  agent(): Promise<WebSocket>;
  /** 中转端发来的全部帧（解析后），按到达顺序。 */
  readonly frames: any[];
  /** 等中转端发来 id 为给定值的 RPC 响应。 */
  response(id: string, timeoutMs?: number): Promise<any>;
}

async function startFakeManager(): Promise<FakeManager> {
  const ca = await generateCa({ commonName: 'DeepSea Test CA' });
  const cert = await issueServerCert(ca, ['localhost', '127.0.0.1']);
  const server = https.createServer({ cert: cert.certPem, key: cert.keyPem });
  const wss = new WebSocketServer({ server, path: '/agent' });
  const frames: any[] = [];
  const waiters = new Set<() => void>();
  let resolveAgent!: (ws: WebSocket) => void;
  const agentP = new Promise<WebSocket>((r) => (resolveAgent = r));
  wss.on('connection', (ws) => {
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      try {
        frames.push(JSON.parse(data.toString()));
      } catch {
        frames.push(data.toString());
      }
      for (const w of [...waiters]) w();
    });
    resolveAgent(ws);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanups.add(async () => {
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((r) => wss.close(() => r()));
    await new Promise<void>((r) => server.close(() => r()));
  });
  const isResp = (id: string) => (f: any) => typeof f === 'object' && f !== null && f.ch === 'rpc' && f.method === undefined && f.id === id;
  return {
    port: (server.address() as AddressInfo).port,
    ca: ca.certPem,
    agent: () => agentP,
    frames,
    response(id, timeoutMs = RESPONSE_DEADLINE_MS) {
      return new Promise((resolve, reject) => {
        const check = (): boolean => {
          const hit = frames.find(isResp(id));
          if (hit === undefined) return false;
          done();
          resolve(hit);
          return true;
        };
        const timer = setTimeout(() => {
          done();
          reject(new Error(`no response ${id} within ${timeoutMs} ms`));
        }, timeoutMs);
        const waiter = (): void => void check();
        const done = (): void => {
          clearTimeout(timer);
          waiters.delete(waiter);
        };
        if (!check()) waiters.add(waiter);
      });
    },
  };
}

/** 起一个连到假管理端的中转端，claude 命令行用给定的回放；返回中转端连上后的那条连接。 */
async function agentWithCli(mgr: FakeManager, cli: CliReplay): Promise<WebSocket> {
  const sh = testShell();
  const agent = startAgent({
    managerUrl: `wss://localhost:${mgr.port}/agent`,
    ca: mgr.ca,
    token: FAKE_AGENT_TOKEN,
    shell: sh.path,
    shellArgs: sh.args,
    // 本文件不开会话；给一份 SDK 回放，保证绝不启动真的 claude
    spawnClaudeCodeProcess: createReplaySpawn(loadRecording('single')),
    spawnClaudeCli: cli.spawn,
    backoff: { initialMs: 50, maxMs: 200, jitter: 0 },
  });
  cleanups.add(() => agent.close());
  return mgr.agent();
}

describe('wire-protocol / 管理端专用的方法和保留的 cid / cid 不对的管理端方法', () => {
  test('中转端收到 cid 为 c3 的 agent.logout：回 id 为 m1、错误码 UNKNOWN_METHOD 的响应；没有执行退出登录（claude 命令行一次都没启动）', async () => {
    const mgr = await startFakeManager();
    // 回放里有 auth-logout 的录制：如果中转端执行了，命令行就会被启动并成功退出
    const cli = createCliReplay([loadCliRecording('auth-logout')]);
    const ws = await agentWithCli(mgr, cli);

    ws.send('{"ch":"rpc","id":"m1","method":"agent.logout","params":{},"cid":"c3"}');
    const res = await mgr.response('m1');
    expect(res.error?.code).toBe('UNKNOWN_METHOD');
    expect(res.result).toBeUndefined();

    await new Promise((r) => setTimeout(r, QUIET_MS));
    expect(cli.spawns).toHaveLength(0);
    expect(cli.errors).toEqual([]);
    // 同一个请求只回一次
    expect(mgr.frames.filter((f) => f?.ch === 'rpc' && f.id === 'm1')).toHaveLength(1);
  });

  test('其他 agent.* 方法（agent.health、agent.signIn.start）cid 不是 mgr 时也回 UNKNOWN_METHOD，命令行没有启动', async () => {
    const mgr = await startFakeManager();
    const cli = createCliReplay([loadCliRecording('auth-logout'), loadCliRecording('auth-status')]);
    const ws = await agentWithCli(mgr, cli);

    ws.send(JSON.stringify({ ch: 'rpc', id: 'm1', method: 'agent.health', params: {}, cid: 'c3' }));
    ws.send(JSON.stringify({ ch: 'rpc', id: 'm2', method: 'agent.signIn.start', params: {}, cid: 'c7' }));
    expect((await mgr.response('m1')).error?.code).toBe('UNKNOWN_METHOD');
    expect((await mgr.response('m2')).error?.code).toBe('UNKNOWN_METHOD');

    await new Promise((r) => setTimeout(r, QUIET_MS));
    expect(cli.spawns).toHaveLength(0);
  });

  test('cid 不对的请求被拒之后，同一条连接上 cid 为 mgr 的 agent.logout 照常执行（拒绝不是因为连接坏了）', async () => {
    const mgr = await startFakeManager();
    const cli = createCliReplay([loadCliRecording('auth-logout')]);
    const ws = await agentWithCli(mgr, cli);

    ws.send(JSON.stringify({ ch: 'rpc', id: 'm1', method: 'agent.logout', params: {}, cid: 'c3' }));
    expect((await mgr.response('m1')).error?.code).toBe('UNKNOWN_METHOD');
    expect(cli.spawns).toHaveLength(0);

    ws.send(JSON.stringify({ ch: 'rpc', id: 'm2', method: 'agent.logout', params: {}, cid: 'mgr' }));
    const res = await mgr.response('m2');
    expect(res.error).toBeUndefined();
    expect(res.result).toEqual({});
    expect(cli.spawns).toHaveLength(1);
  });
});

describe('wire-protocol / 管理端专用的方法和保留的 cid / 管理端发来的方法', () => {
  test('中转端收到 cid 为 mgr 的 agent.health：照常执行并回结果（claudeVersion、auth 来自回放的录制，disk、memory 有数字）', async () => {
    const mgr = await startFakeManager();
    const cli = createCliReplay([versionScript(), loadCliRecording('auth-status')]);
    const ws = await agentWithCli(mgr, cli);

    ws.send('{"ch":"rpc","id":"m1","method":"agent.health","params":{},"cid":"mgr"}');
    const res = await mgr.response('m1');
    expect(res.error).toBeUndefined();
    const h = res.result as AgentHealth;
    expect(h).toBeTypeOf('object');
    // 照常执行：两条命令确实启动了，结果里是录制给出的内容
    expect(h.claudeVersion).toBe(recordedVersion());
    expect(h.auth).not.toBeNull();
    expect(h.auth!.loggedIn).toBe(true);
    expect(h.auth!.email).toBe('moor-test@example.invalid');
    expectDiskAndMemory(h);
    const argsSeen = cli.spawns.map((s) => s.args);
    expect(argsSeen).toContainEqual(['--version']);
    expect(argsSeen).toContainEqual(['auth', 'status', '--json']);
    // 同一个请求只回一次
    expect(mgr.frames.filter((f) => f?.ch === 'rpc' && f.id === 'm1')).toHaveLength(1);
  });

  test('中转端收到 cid 为 mgr 的 agent.logout：照常执行，回 {}；claude 命令行以参数 ["auth","logout"] 启动一次', async () => {
    const mgr = await startFakeManager();
    const cli = createCliReplay([loadCliRecording('auth-logout')]);
    const ws = await agentWithCli(mgr, cli);

    ws.send('{"ch":"rpc","id":"m1","method":"agent.logout","params":{},"cid":"mgr"}');
    const res = await mgr.response('m1');
    expect(res.error).toBeUndefined();
    expect(res.result).toEqual({});

    expect(cli.spawns).toHaveLength(1);
    expect(cli.spawns[0]!.args).toEqual(['auth', 'logout']);
    expect(cli.errors).toEqual([]);
    expect(cli.spawns[0]!.proc.errors).toEqual([]);
  });
});
