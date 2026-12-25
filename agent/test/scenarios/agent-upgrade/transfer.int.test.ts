// 场景测试：agent-upgrade / 升级包分块传给中转端并校验（中转端这一侧，apply 用假的）；
// wire-protocol / 管理端专用的方法和保留的 cid / 使用端调不到升级的方法；
// wire-protocol / 升级方法的参数（要中转端真的 begin 过的那一半："chunk 太大"的已收到字节数不变、"合规的 chunk"的结果）。
//
// 依据：openspec/changes/p3b-vm-access/specs/agent-upgrade/spec.md「升级包分块传给中转端并校验」的 9 个场景，
// specs/wire-protocol/spec.md「管理端专用的方法和保留的 cid」（MODIFIED）、「升级方法的参数」；
// design.md 决策 9「协议」（中转端这一侧：begin 清掉上次的 .part；chunk 按顺序追加；commit 核对大小和 SHA-256，改名成
// <版本>.tar 再调 apply；begin 之后 idleMs 没有 commit 或管理端连接断开就丢掉收到一半的包）。
// 接口：agent/src/upgrade.ts 的 UpgradeOptions（stagingDir、apply、idleMs），startTestAgent({ upgrade })。
//
// 做法：startTestAgent 整体起中转端，连测试自己的最小"管理端"（真实 WSS、测试 CA、监听 127.0.0.1:0，写法同
// session-idle-reclaim/helpers.ts 的 setupDirect），测试站在管理端的位置以 cid mgr 发请求。和 setupDirect 不同的是这里
// 记下每一条连进来的连接：「传到一半断了」要由管理端这一侧断开，再等中转端自己重连（test-kit 默认 backoff 50～200 ms）。
//
// 暂存目录：makeTempDir 建的临时目录下的子目录 staging（makeTempDir 会在它建的目录里写一个 pid 文件，所以不直接拿它当
// 暂存目录，免得"目录里没有文件"的断言被 pid 文件干扰）。apply 是假的：记下每次调用的 tarPath、version，调用时就读出
// tarPath 的内容和暂存目录的文件列表；可以让它抛错或挂住。
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { RESERVED_CID } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { WebSocketServer } from 'ws';
import { generateCa, issueServerCert } from '../../../../manager/src/tls.ts';
import { loadRecording, makeTempDir, PID_FILE, startTestAgent, TestConnection } from '../../../../packages/test-kit/src/index.ts';
import type { ReceivedFrame, TestAgent } from '../../../../packages/test-kit/src/index.ts';
import type { UpgradeOptions } from '../../../src/upgrade.ts';
import { Cleanups, waitUntil } from '../agent-connection/helpers.ts';
import { rpc } from '../session-idle-reclaim/helpers.ts';
import type { AgentLink } from '../session-idle-reclaim/helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

/** 假凭据：只给这个测试里的假管理端看，它不校验。 */
const FAKE_AGENT_TOKEN = 'deepsea-fake-agent-token-8e1a3c5b7d9f2a4c6e8b0d1f3a5c7e9b';

/** 本层的期限：管理端断开 / idleMs 到期后，中转端删掉收到一半的包（真实时钟，本机文件操作）。 */
const DISCARD_DEADLINE_MS = 2000;
/** 本层的期限：管理端断开后中转端重连上来（backoff 50～200 ms，加 TLS 握手）。 */
const RECONNECT_DEADLINE_MS = 2500;

const VERSION = '0123456789abcdef';
const CHUNK = 256 * 1024;
/** 包的开头放一段可辨认的内容，用来断言错误响应里不含包的内容。 */
const MARKER = 'DEEPSEA-TEST-UPGRADE-PACKAGE-CONTENT-MARKER';

function makePackage(size: number): Buffer {
  const head = Buffer.from(MARKER, 'utf8');
  return Buffer.concat([head, randomBytes(Math.max(0, size - head.length))]).subarray(0, size);
}

const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

interface ApplyCall {
  tarPath: string;
  version: string;
  /** apply 被调用时 tarPath 的内容。 */
  content: Buffer;
  /** apply 被调用时暂存目录里的文件。 */
  stagingFiles: string[];
}

type ApplyBehavior = 'ok' | 'throw' | 'hang';

interface FakeApply {
  calls: ApplyCall[];
  apply: UpgradeOptions['apply'];
  /** 让挂住的 apply 返回。 */
  release(): void;
}

function fakeApply(staging: string, behavior: ApplyBehavior = 'ok'): FakeApply {
  const calls: ApplyCall[] = [];
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  return {
    calls,
    release: () => release(),
    apply: async (tarPath, version) => {
      calls.push({ tarPath, version, content: readFileSync(tarPath), stagingFiles: readdirSync(staging).sort() });
      if (behavior === 'throw') throw new Error('deepsea-test: upgrade script did not start');
      if (behavior === 'hang') await released;
    },
  };
}

interface UpEnv {
  agent: TestAgent;
  /** 连进假管理端的每一条中转端连接，按连入顺序。 */
  links: AgentLink[];
  /** 当前（最后一条）连接。 */
  link: AgentLink;
  /** 暂存目录。 */
  staging: string;
  /** 暂存目录的父目录（makeTempDir 建的）。 */
  parent: string;
  fake: FakeApply;
}

async function startDirectManager(): Promise<{ port: number; ca: string; links: AgentLink[] }> {
  const ca = await generateCa({ commonName: 'DeepSea Test CA' });
  const cert = await issueServerCert(ca, ['localhost', '127.0.0.1']);
  const server = https.createServer({ cert: cert.certPem, key: cert.keyPem });
  const wss = new WebSocketServer({ server, path: '/agent' });
  const links: AgentLink[] = [];
  wss.on('connection', (ws) => {
    const conn = new TestConnection(ws, { streamWithCid: true });
    const times: number[] = [];
    ws.on('message', () => {
      times[conn.frames.length - 1] = Date.now();
    });
    links.push({ conn, times });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanups.add(async () => {
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((r) => wss.close(() => r()));
    await new Promise<void>((r) => server.close(() => r()));
  });
  return { port: (server.address() as AddressInfo).port, ca: ca.certPem, links };
}

/**
 * 起假管理端和测试中转端。upgrade 为 false 时不给 UpgradeOptions（"不支持升级"的中转端）。
 * 先登记的清理后执行：中转端先关，再放行挂住的 apply，最后关假管理端。
 */
async function setupUpgrade(opts: { upgrade?: boolean; behavior?: ApplyBehavior; idleMs?: number } = {}): Promise<UpEnv> {
  const mgr = await startDirectManager();
  const parent = makeTempDir('agent-upgrade');
  const staging = path.join(parent, 'staging');
  mkdirSync(staging);
  const fake = fakeApply(staging, opts.behavior);
  cleanups.add(() => fake.release());
  const upgrade: UpgradeOptions | undefined =
    opts.upgrade === false ? undefined : { stagingDir: staging, apply: fake.apply, ...(opts.idleMs === undefined ? {} : { idleMs: opts.idleMs }) };
  const agent = await startTestAgent(
    { port: mgr.port, ca: mgr.ca, agentToken: () => FAKE_AGENT_TOKEN },
    { claude: loadRecording('single'), ...(upgrade === undefined ? {} : { upgrade }) },
  );
  cleanups.add(() => agent.close());
  await waitUntil(() => mgr.links.length >= 1, RECONNECT_DEADLINE_MS, 'agent link');
  const env: UpEnv = {
    agent,
    links: mgr.links,
    get link() {
      return mgr.links[mgr.links.length - 1]!;
    },
    staging,
    parent,
    fake,
  };
  return env;
}

const files = (e: UpEnv): string[] => readdirSync(e.staging).sort();

/** 以 cid mgr 调一个升级方法，返回原始响应帧。 */
const mgr = (e: UpEnv, method: string, params?: unknown): Promise<ReceivedFrame> => rpc(e.link, RESERVED_CID, method, params);

async function mgrOk(e: UpEnv, method: string, params?: unknown): Promise<any> {
  const res = await mgr(e, method, params);
  expect(res.error, `${method} failed: ${JSON.stringify(res.error)}`).toBeUndefined();
  return res.result;
}

/** 断言是 UPGRADE_FAILED、原因是 reason，错误里不含包的内容（MARKER 原文和它的 base64）。 */
function expectUpgradeFailed(res: ReceivedFrame, reason: string): void {
  expect(res.result, 'unexpectedly succeeded').toBeUndefined();
  expect(res.error?.code).toBe('UPGRADE_FAILED');
  expect(res.error?.data?.reason).toBe(reason);
  const s = JSON.stringify(res.error);
  expect(s).not.toContain(MARKER);
  expect(s).not.toContain(Buffer.from(MARKER, 'utf8').toString('base64').slice(0, 24));
}

async function expectFails(e: UpEnv, method: string, params: unknown, reason: string): Promise<void> {
  expectUpgradeFailed(await mgr(e, method, params), reason);
}

const begin = (e: UpEnv, pkg: Buffer, over: Record<string, unknown> = {}) =>
  mgrOk(e, 'agent.upgrade.begin', { version: VERSION, size: pkg.length, sha256: sha256(pkg), ...over });

const chunkParams = (offset: number, bytes: Buffer) => ({ offset, data: bytes.toString('base64') });

/** 按 CHUNK 大小顺序发完 pkg，断言每次的 received 是累计字节数。 */
async function sendAll(e: UpEnv, pkg: Buffer, from = 0): Promise<void> {
  for (let off = from; off < pkg.length; off += CHUNK) {
    const part = pkg.subarray(off, Math.min(off + CHUNK, pkg.length));
    expect(await mgrOk(e, 'agent.upgrade.chunk', chunkParams(off, part))).toEqual({ received: off + part.length });
  }
}

/** 收包期间：暂存目录里只有一个以 .part 结尾的文件。 */
function expectOnePart(e: UpEnv): void {
  const f = files(e);
  expect(f, `staging: ${JSON.stringify(f)}`).toHaveLength(1);
  expect(f[0]!.endsWith('.part')).toBe(true);
}

/** 暂存目录的父目录里只有 makeTempDir 的 pid 文件和 staging（没有写到暂存目录外面去）。 */
function expectNothingOutsideStaging(e: UpEnv): void {
  expect(readdirSync(e.parent).sort()).toEqual([PID_FILE, 'staging'].sort());
}

// ---------------------------------------------------------------------------------------------------------------

describe('agent-upgrade / 升级包分块传给中转端并校验 / 正常传完', () => {
  test('begin、按顺序的全部 chunk、commit 都成功；apply 被调用一次，文件内容和发出的逐字节相同，版本是 begin 里的版本', async () => {
    const e = await setupUpgrade();
    const pkg = makePackage(3 * CHUNK + 12345);
    expect(await begin(e, pkg)).toEqual({});
    await sendAll(e, pkg);
    expectOnePart(e);
    expect(await mgrOk(e, 'agent.upgrade.commit', {})).toEqual({});

    expect(e.fake.calls).toHaveLength(1);
    const call = e.fake.calls[0]!;
    expect(call.version).toBe(VERSION);
    expect(call.content.equals(pkg)).toBe(true);
    // 交给 apply 的文件：暂存目录里的 <版本>.tar，此时 .part 已经改名，没有别的文件
    expect(path.resolve(path.dirname(call.tarPath))).toBe(path.resolve(e.staging));
    expect(path.basename(call.tarPath)).toBe(`${VERSION}.tar`);
    expect(call.stagingFiles).toEqual([`${VERSION}.tar`]);
    expectNothingOutsideStaging(e);
  });

  test('一块就传完（包比一块小）也成功', async () => {
    const e = await setupUpgrade();
    const pkg = makePackage(1000);
    await begin(e, pkg);
    expect(await mgrOk(e, 'agent.upgrade.chunk', chunkParams(0, pkg))).toEqual({ received: 1000 });
    expect(await mgrOk(e, 'agent.upgrade.commit', {})).toEqual({});
    expect(e.fake.calls).toHaveLength(1);
    expect(e.fake.calls[0]!.content.equals(pkg)).toBe(true);
  });
});

describe('agent-upgrade / 升级包分块传给中转端并校验 / 内容被改过', () => {
  test('begin 报的 SHA-256 和实际内容对不上：commit 回 UPGRADE_FAILED / bad_package；apply 没被调用；暂存目录里没有留下这个包', async () => {
    const e = await setupUpgrade();
    const pkg = makePackage(2 * CHUNK + 7);
    const tampered = Buffer.from(pkg);
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
    // 报的是原包的 SHA-256，传的是改过一个字节的内容
    await begin(e, pkg);
    await sendAll(e, tampered);
    await expectFails(e, 'agent.upgrade.commit', {}, 'bad_package');
    expect(e.fake.calls).toHaveLength(0);
    expect(files(e)).toEqual([]);
    expectNothingOutsideStaging(e);
  });

  test('收到的字节比 begin 报的大小少就 commit：回 bad_package；apply 没被调用；暂存目录里没有留下这个包', async () => {
    const e = await setupUpgrade();
    const pkg = makePackage(2000);
    await begin(e, pkg);
    expect(await mgrOk(e, 'agent.upgrade.chunk', chunkParams(0, pkg.subarray(0, 1000)))).toEqual({ received: 1000 });
    await expectFails(e, 'agent.upgrade.commit', {}, 'bad_package');
    expect(e.fake.calls).toHaveLength(0);
    expect(files(e)).toEqual([]);
  });
});

describe('agent-upgrade / 升级包分块传给中转端并校验 / 偏移不对', () => {
  test('已经收到 1000 字节，offset 为 2000 的 chunk 回 UPGRADE_FAILED / bad_offset；已收到的字节数不变', async () => {
    const e = await setupUpgrade();
    const pkg = makePackage(3000);
    await begin(e, pkg);
    expect(await mgrOk(e, 'agent.upgrade.chunk', chunkParams(0, pkg.subarray(0, 1000)))).toEqual({ received: 1000 });
    await expectFails(e, 'agent.upgrade.chunk', chunkParams(2000, pkg.subarray(2000, 3000)), 'bad_offset');
    // 已收到的仍是 1000：从 1000 接着发照常收下，最后整包校验通过
    expect(await mgrOk(e, 'agent.upgrade.chunk', chunkParams(1000, pkg.subarray(1000, 2000)))).toEqual({ received: 2000 });
    expect(await mgrOk(e, 'agent.upgrade.chunk', chunkParams(2000, pkg.subarray(2000, 3000)))).toEqual({ received: 3000 });
    expect(await mgrOk(e, 'agent.upgrade.commit', {})).toEqual({});
    expect(e.fake.calls).toHaveLength(1);
    expect(e.fake.calls[0]!.content.equals(pkg)).toBe(true);
  });

  test('重发已经收过的偏移（offset 0）也回 bad_offset，已收到的字节数不变', async () => {
    const e = await setupUpgrade();
    const pkg = makePackage(2000);
    await begin(e, pkg);
    await mgrOk(e, 'agent.upgrade.chunk', chunkParams(0, pkg.subarray(0, 1000)));
    await expectFails(e, 'agent.upgrade.chunk', chunkParams(0, pkg.subarray(0, 1000)), 'bad_offset');
    expect(await mgrOk(e, 'agent.upgrade.chunk', chunkParams(1000, pkg.subarray(1000)))).toEqual({ received: 2000 });
  });
});

describe('agent-upgrade / 升级包分块传给中转端并校验 / 超过报的大小', () => {
  test('begin 报 1000，累计发来超过 1000 字节：回 UPGRADE_FAILED / too_large', async () => {
    const e = await setupUpgrade();
    const pkg = makePackage(1100);
    await begin(e, pkg.subarray(0, 1000), { size: 1000 });
    expect(await mgrOk(e, 'agent.upgrade.chunk', chunkParams(0, pkg.subarray(0, 600)))).toEqual({ received: 600 });
    await expectFails(e, 'agent.upgrade.chunk', chunkParams(600, pkg.subarray(600, 1100)), 'too_large');
    expect(e.fake.calls).toHaveLength(0);
  });

  test('begin 报 1000，第一块就是 1001 字节：回 too_large', async () => {
    const e = await setupUpgrade();
    const pkg = makePackage(1001);
    await begin(e, pkg.subarray(0, 1000), { size: 1000 });
    await expectFails(e, 'agent.upgrade.chunk', chunkParams(0, pkg), 'too_large');
    expect(e.fake.calls).toHaveLength(0);
  });

  test('正好补到 1000 字节不算超过', async () => {
    const e = await setupUpgrade();
    const pkg = makePackage(1000);
    await begin(e, pkg);
    await mgrOk(e, 'agent.upgrade.chunk', chunkParams(0, pkg.subarray(0, 600)));
    expect(await mgrOk(e, 'agent.upgrade.chunk', chunkParams(600, pkg.subarray(600)))).toEqual({ received: 1000 });
  });
});

describe('agent-upgrade / 升级包分块传给中转端并校验 / 没有 begin', () => {
  test('没调用过 begin：chunk、commit 都回 UPGRADE_FAILED / not_started；apply 没被调用，暂存目录里没有文件', async () => {
    const e = await setupUpgrade();
    await expectFails(e, 'agent.upgrade.chunk', chunkParams(0, makePackage(100)), 'not_started');
    await expectFails(e, 'agent.upgrade.commit', {}, 'not_started');
    expect(e.fake.calls).toHaveLength(0);
    expect(files(e)).toEqual([]);
  });
});

describe('agent-upgrade / 升级包分块传给中转端并校验 / 已经在升级', () => {
  test('一次升级已经 commit（apply 已返回、脚本在执行），又调用 begin：回 UPGRADE_FAILED / busy；apply 仍只被调用一次', async () => {
    const e = await setupUpgrade();
    const pkg = makePackage(1000);
    await begin(e, pkg);
    await sendAll(e, pkg);
    expect(await mgrOk(e, 'agent.upgrade.commit', {})).toEqual({});
    const other = makePackage(500);
    await expectFails(e, 'agent.upgrade.begin', { version: 'fedcba9876543210', size: other.length, sha256: sha256(other) }, 'busy');
    expect(e.fake.calls).toHaveLength(1);
  });

  test('commit 之后 apply 还没返回（挂住）时调用 begin：回 busy；放行后 commit 回 {}', async () => {
    const e = await setupUpgrade({ behavior: 'hang' });
    const pkg = makePackage(1000);
    await begin(e, pkg);
    await sendAll(e, pkg);
    const commitP = mgr(e, 'agent.upgrade.commit', {});
    await waitUntil(() => e.fake.calls.length === 1, DISCARD_DEADLINE_MS, 'apply called');
    await expectFails(e, 'agent.upgrade.begin', { version: VERSION, size: pkg.length, sha256: sha256(pkg) }, 'busy');
    e.fake.release();
    const res = await commitP;
    expect(res.error, JSON.stringify(res.error)).toBeUndefined();
    expect(res.result).toEqual({});
    expect(e.fake.calls).toHaveLength(1);
  });

  test('收包期间（begin 之后、commit 之前）再 begin：回 busy；原来的收包不受影响', async () => {
    const e = await setupUpgrade();
    const pkg = makePackage(2000);
    await begin(e, pkg);
    await mgrOk(e, 'agent.upgrade.chunk', chunkParams(0, pkg.subarray(0, 1000)));
    await expectFails(e, 'agent.upgrade.begin', { version: VERSION, size: pkg.length, sha256: sha256(pkg) }, 'busy');
    expectOnePart(e);
    expect(await mgrOk(e, 'agent.upgrade.chunk', chunkParams(1000, pkg.subarray(1000)))).toEqual({ received: 2000 });
    expect(await mgrOk(e, 'agent.upgrade.commit', {})).toEqual({});
    expect(e.fake.calls[0]!.content.equals(pkg)).toBe(true);
  });

  test('apply 抛错（升级脚本没起来）：commit 回 UPGRADE_FAILED / script_failed；之后可以重新 begin', async () => {
    const e = await setupUpgrade({ behavior: 'throw' });
    const pkg = makePackage(1000);
    await begin(e, pkg);
    await sendAll(e, pkg);
    await expectFails(e, 'agent.upgrade.commit', {}, 'script_failed');
    expect(e.fake.calls).toHaveLength(1);
    expect(await begin(e, pkg)).toEqual({});
  });
});

describe('agent-upgrade / 升级包分块传给中转端并校验 / 这台中转端不支持升级', () => {
  test('没给 upgrade（没有升级脚本）：begin 回 UPGRADE_FAILED / unsupported；chunk、commit、abort 也都回 unsupported', async () => {
    const e = await setupUpgrade({ upgrade: false });
    const pkg = makePackage(1000);
    await expectFails(e, 'agent.upgrade.begin', { version: VERSION, size: pkg.length, sha256: sha256(pkg) }, 'unsupported');
    await expectFails(e, 'agent.upgrade.chunk', chunkParams(0, pkg), 'unsupported');
    await expectFails(e, 'agent.upgrade.commit', {}, 'unsupported');
    await expectFails(e, 'agent.upgrade.abort', {}, 'unsupported');
    expect(e.fake.calls).toHaveLength(0);
    expect(files(e)).toEqual([]);
  });
});

describe('agent-upgrade / 升级包分块传给中转端并校验 / 参数不合规', () => {
  const pkg = makePackage(1000);
  const valid = { version: VERSION, size: pkg.length, sha256: sha256(pkg) };
  const cases: [string, Record<string, unknown>][] = [
    ['版本是 ../x', { ...valid, version: '../x' }],
    ['版本是 16 个字符的路径（../../0123456789）', { ...valid, version: '../../0123456789' }],
    ['大小是 0', { ...valid, size: 0 }],
    ['大小超过 64 MiB', { ...valid, size: 64 * 1024 * 1024 + 1 }],
    ['SHA-256 是 63 个十六进制字符', { ...valid, sha256: valid.sha256.slice(1) }],
    ['SHA-256 含非十六进制字符', { ...valid, sha256: `${valid.sha256.slice(1)}z` }],
  ];

  test.each(cases)('%s：回 BAD_REQUEST，没有建任何文件；之后 chunk 回 not_started（这次 begin 没有生效）', async (_name, params) => {
    const e = await setupUpgrade();
    const res = await mgr(e, 'agent.upgrade.begin', params);
    expect(res.result).toBeUndefined();
    expect(res.error?.code).toBe('BAD_REQUEST');
    expect(files(e)).toEqual([]);
    expectNothingOutsideStaging(e);
    await expectFails(e, 'agent.upgrade.chunk', chunkParams(0, pkg), 'not_started');
    expect(e.fake.calls).toHaveLength(0);
  });
});

describe('wire-protocol / 升级方法的参数（中转端 begin 之后）', () => {
  test('合规的 chunk：begin 之后 offset 为 0、data 解出来 262144 字节的 chunk 回 {"received":262144}', async () => {
    const e = await setupUpgrade();
    const pkg = makePackage(2 * 262144);
    await begin(e, pkg);
    expect(await mgrOk(e, 'agent.upgrade.chunk', chunkParams(0, pkg.subarray(0, 262144)))).toEqual({ received: 262144 });
  });

  test('chunk 太大：data 解出来超过 1048576 字节回 BAD_REQUEST，已收到的字节数不变', async () => {
    const e = await setupUpgrade();
    const pkg = makePackage(4 * 1048576);
    await begin(e, pkg);
    expect(await mgrOk(e, 'agent.upgrade.chunk', chunkParams(0, pkg.subarray(0, 1000)))).toEqual({ received: 1000 });
    const res = await mgr(e, 'agent.upgrade.chunk', chunkParams(1000, pkg.subarray(1000, 1000 + 1048577)));
    expect(res.result).toBeUndefined();
    expect(res.error?.code).toBe('BAD_REQUEST');
    // 已收到的仍是 1000
    expect(await mgrOk(e, 'agent.upgrade.chunk', chunkParams(1000, pkg.subarray(1000, 2000)))).toEqual({ received: 2000 });
  });

  test('data 不是 base64（***）：回 BAD_REQUEST，已收到的字节数不变', async () => {
    const e = await setupUpgrade();
    const pkg = makePackage(2000);
    await begin(e, pkg);
    const res = await mgr(e, 'agent.upgrade.chunk', { offset: 0, data: '***' });
    expect(res.error?.code).toBe('BAD_REQUEST');
    expect(await mgrOk(e, 'agent.upgrade.chunk', chunkParams(0, pkg.subarray(0, 1000)))).toEqual({ received: 1000 });
  });
});

describe('agent-upgrade / 升级包分块传给中转端并校验 / 传到一半断了', () => {
  test('begin 之后传了一部分，管理端断开连接：中转端丢掉收到的部分，暂存目录里没有文件；重连后可以重新 begin 并传完', async () => {
    const e = await setupUpgrade();
    const pkg = makePackage(3 * CHUNK);
    await begin(e, pkg);
    await mgrOk(e, 'agent.upgrade.chunk', chunkParams(0, pkg.subarray(0, CHUNK)));
    expectOnePart(e); // 前提：收到的部分在暂存目录里

    const first = e.link;
    first.conn.ws.terminate();
    await waitUntil(() => files(e).length === 0, DISCARD_DEADLINE_MS, 'partial package discarded');
    expect(e.fake.calls).toHaveLength(0);

    await waitUntil(() => e.links.length >= 2 && e.link.conn.isOpen, RECONNECT_DEADLINE_MS, 'agent reconnect');
    expect(e.link).not.toBe(first);
    expect(await begin(e, pkg)).toEqual({});
    await sendAll(e, pkg);
    expect(await mgrOk(e, 'agent.upgrade.commit', {})).toEqual({});
    expect(e.fake.calls).toHaveLength(1);
    expect(e.fake.calls[0]!.content.equals(pkg)).toBe(true);
  });
});

describe('agent-upgrade / 升级包分块传给中转端并校验：begin 之后 idleMs 没有 commit（决策 9）', () => {
  test('idleMs 到期：丢掉收到一半的包，暂存目录里没有文件；之后可以重新 begin', async () => {
    const e = await setupUpgrade({ idleMs: 300 });
    const pkg = makePackage(2000);
    await begin(e, pkg);
    await mgrOk(e, 'agent.upgrade.chunk', chunkParams(0, pkg.subarray(0, 1000)));
    expectOnePart(e);
    await waitUntil(() => files(e).length === 0, DISCARD_DEADLINE_MS, 'partial package discarded after idleMs');
    expect(e.fake.calls).toHaveLength(0);
    expect(await begin(e, pkg)).toEqual({});
  });
});

describe('agent-upgrade / 升级包分块传给中转端并校验：abort（决策 9）', () => {
  test('abort 回 {}，丢掉收到一半的包；之后 commit 回 not_started，apply 没被调用；可以重新 begin', async () => {
    const e = await setupUpgrade();
    const pkg = makePackage(2000);
    await begin(e, pkg);
    await mgrOk(e, 'agent.upgrade.chunk', chunkParams(0, pkg.subarray(0, 1000)));
    expect(await mgrOk(e, 'agent.upgrade.abort', {})).toEqual({});
    expect(files(e)).toEqual([]);
    await expectFails(e, 'agent.upgrade.commit', {}, 'not_started');
    expect(e.fake.calls).toHaveLength(0);
    expect(await begin(e, pkg)).toEqual({});
  });
});

describe('wire-protocol / 管理端专用的方法和保留的 cid / 使用端调不到升级的方法', () => {
  const pkg = makePackage(1000);
  const params: Record<string, unknown> = {
    'agent.upgrade.begin': { version: VERSION, size: pkg.length, sha256: sha256(pkg) },
    'agent.upgrade.chunk': chunkParams(0, pkg),
    'agent.upgrade.commit': {},
    'agent.upgrade.abort': {},
  };

  test('cid 为 c3 的 begin、chunk、commit、abort 都回 UNKNOWN_METHOD；暂存目录里没有文件，apply 没被调用', async () => {
    const e = await setupUpgrade();
    for (const method of ['agent.upgrade.begin', 'agent.upgrade.chunk', 'agent.upgrade.commit', 'agent.upgrade.abort']) {
      const res = await rpc(e.link, 'c3', method, params[method]);
      expect(res.result, method).toBeUndefined();
      expect(res.error?.code, method).toBe('UNKNOWN_METHOD');
      expect(files(e), method).toEqual([]);
    }
    expect(e.fake.calls).toHaveLength(0);
    // c3 的 begin 没有生效：以 mgr 发 chunk 仍是 not_started
    await expectFails(e, 'agent.upgrade.chunk', chunkParams(0, pkg), 'not_started');
    expectNothingOutsideStaging(e);
  });

  test('管理端 begin 之后，cid 为 c3 的 chunk、commit、abort 回 UNKNOWN_METHOD，不影响管理端这次收包', async () => {
    const e = await setupUpgrade();
    await begin(e, pkg);
    for (const method of ['agent.upgrade.chunk', 'agent.upgrade.commit', 'agent.upgrade.abort']) {
      const res = await rpc(e.link, 'c3', method, params[method]);
      expect(res.error?.code, method).toBe('UNKNOWN_METHOD');
    }
    expect(e.fake.calls).toHaveLength(0);
    // 管理端的收包还从 0 开始、还在：chunk 从 0 收下，commit 成功
    expect(await mgrOk(e, 'agent.upgrade.chunk', chunkParams(0, pkg))).toEqual({ received: pkg.length });
    expect(await mgrOk(e, 'agent.upgrade.commit', {})).toEqual({});
    expect(e.fake.calls).toHaveLength(1);
  });
});
