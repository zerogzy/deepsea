// 单元测试：从转发里取审计记录（p2-manager 任务 13.6，design.md 决策 10「记录」、决策 11 的外泄检测）。
import { createHash } from 'node:crypto';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { rpcError, streamEndFrame, streamErrorFrame } from '@deepsea/protocol';
import type { Method, StreamFrame } from '@deepsea/protocol';
import { createFakeClock, makeTempDir } from '../../packages/test-kit/src/index.ts';
import type { LeakHit } from '../src/audit/leak-detect.ts';
import { AuditRecorder, Capture, captureText } from '../src/audit/recorder.ts';
import { CLAUDE_MASK, DEEPSEA_MASK, UNPARSABLE_MASK, VALUE_MASK } from '../src/audit/redact.ts';
import { AUDIT_CAPTURE_BYTES } from '../src/audit/types.ts';
import type { AuditBody, AuditEntry } from '../src/audit/types.ts';
import { createLogger } from '../src/log.ts';
import type { ObservedRequest } from '../src/router.ts';
import { openStore } from '../src/store/index.ts';
import type { Store } from '../src/store/index.ts';

const VM = 'vm-0000000000c1';
const TOKEN = `sk-ant-oat01-${'Zz09'.repeat(20)}`;
const sha = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');
const stores: Store[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
});

function setup() {
  const store = openStore(path.join(makeTempDir('audit-rec'), 'deepsea.db'));
  stores.push(store);
  const alice = store.subAccounts.insert({ username: 'alice', passwordHash: 'h', disabled: false, createdAt: 1 });
  store.vms.insert({ id: VM, name: 'vm-a', cpuCount: 1, memoryMib: 1024, diskGib: 16, state: 'ready', agentTokenHash: null, createdAt: 1 });
  store.vms.update(VM, { state: 'assigned', assignedTo: alice.id, assignedUsername: 'alice', assignedAt: 2 });
  const entries: AuditEntry[] = [];
  const leaks: LeakHit[] = [];
  const opened: Array<[string, string]> = [];
  const mgr: unknown[] = [];
  const rec = new AuditRecorder({
    store,
    clock: createFakeClock(),
    logger: createLogger(() => {}),
    writer: { append: (e) => entries.push(e) },
    leak: { report: (h) => leaks.push(h) },
    onSessionOpened: (vmId, sid) => opened.push([vmId, sid]),
    onMgrFrame: (_vm, f) => mgr.push(f),
  });
  let n = 0;
  const req = (method: Method, params: unknown, cid = 'c1'): ObservedRequest => {
    const r: ObservedRequest = { requestId: `m${++n}`, agentId: VM, cid, identity: 'sub:1', name: 'alice', method, params };
    rec.request(r);
    return r;
  };
  const frame = (cid: string, direction: 'up' | 'down', f: StreamFrame) => rec.stream({ agentId: VM, cid, identity: 'sub:1', direction, frame: f });
  const bodies = () => entries.map((e) => e.body);
  return { store, alice, rec, entries, leaks, opened, mgr, req, frame, bodies };
}

const bytes = (s: string | Buffer): Uint8Array => (typeof s === 'string' ? Buffer.from(s, 'utf8') : s);
const data = (streamId: number, s: string | Buffer): StreamFrame => ({ op: 'data', streamId, data: bytes(s) });
const stderr = (streamId: number, s: string): StreamFrame => ({ op: 'data_stderr', streamId, data: bytes(s) });

describe('Capture', () => {
  test('总字节数和完整内容的 SHA-256；没超过时全存', () => {
    const c = captureText('héllo');
    expect(c).toEqual({ text: 'héllo', bytes: Buffer.byteLength('héllo'), sha256: sha('héllo') });
  });

  test('只存前 256 KiB，截在 UTF-8 字符边界', () => {
    const s = '中'.repeat(AUDIT_CAPTURE_BYTES / 3 + 10);
    const c = captureText(s);
    expect(c.bytes).toBe(Buffer.byteLength(s));
    expect(c.sha256).toBe(sha(s));
    expect(Buffer.byteLength(c.text)).toBeLessThanOrEqual(AUDIT_CAPTURE_BYTES);
    expect(Buffer.byteLength(c.text)).toBeGreaterThan(AUDIT_CAPTURE_BYTES - 3);
    expect(c.text).not.toContain('�');
    expect(s.startsWith(c.text)).toBe(true);
  });

  test.each([
    ['两字节字符', 'é', 1],
    ['四字节字符', '😀', 3],
    ['正好在边界上结束的完整字符', '中', 1],
  ])('截在%s处：不完整的去掉，完整的留下', (_n, ch, pad) => {
    // 前面垫 pad 个 ASCII，让字符跨过（或正好结束在）256 KiB 处
    const s = 'a'.repeat(pad) + ch.repeat(Math.ceil(AUDIT_CAPTURE_BYTES / Buffer.byteLength(ch)) + 2);
    const c = captureText(s);
    const head = Buffer.from(s).subarray(0, AUDIT_CAPTURE_BYTES);
    expect(c.text).not.toContain('�');
    expect(s.startsWith(c.text)).toBe(true);
    const whole = (AUDIT_CAPTURE_BYTES - pad) % Buffer.byteLength(ch) === 0;
    expect(Buffer.byteLength(c.text)).toBe(whole ? AUDIT_CAPTURE_BYTES : AUDIT_CAPTURE_BYTES - ((AUDIT_CAPTURE_BYTES - pad) % Buffer.byteLength(ch)));
    expect(head.length).toBe(AUDIT_CAPTURE_BYTES);
  });

  // 第 1 轮审查 B10
  test.each([
    ['deepsea_ 凭据', `deepsea_tk_${'Q'.repeat(43)}`, DEEPSEA_MASK, 'deepsea_'.length],
    ['sk-ant- 凭据', TOKEN, CLAUDE_MASK, 'sk-ant-'.length],
  ])('截断点落在%s中间的每个位置：前缀完整以后这一段换成打码标记，不留半截', (_n, token, mask, prefix) => {
    for (let cut = 1; cut < token.length; cut++) {
      const s = `${'x'.repeat(AUDIT_CAPTURE_BYTES - cut)}${token} tail`;
      const c = captureText(s);
      // 前缀还没写全时留下的只是公开的前缀字符，不算凭据
      const want = cut < prefix ? s.slice(0, AUDIT_CAPTURE_BYTES) : `${'x'.repeat(AUDIT_CAPTURE_BYTES - cut)}${mask}`;
      expect(c.text, String(cut)).toBe(want);
      expect(c.bytes).toBe(Buffer.byteLength(s));
      expect(c.sha256).toBe(sha(s));
    }
  });

  test('没截断时末尾像凭据开头的照原样；截断但末尾不是凭据开头的不动', () => {
    expect(captureText('see deepsea_tk_abc').text).toBe('see deepsea_tk_abc');
    const s = `${'x'.repeat(AUDIT_CAPTURE_BYTES - 15)}deepsea_tk_ab y${'z'.repeat(10)}`;
    expect(captureText(s).text).toBe(s.slice(0, AUDIT_CAPTURE_BYTES));
  });

  test('分块喂和一次喂结果一样', () => {
    const buf = Buffer.from('a€b'.repeat(100_000));
    const c = new Capture();
    for (let i = 0; i < buf.length; i += 4097) c.push(buf.subarray(i, i + 4097));
    expect(c.done()).toEqual(captureText(buf.toString('utf8')));
  });
});

describe('会话指令', () => {
  test('响应回来时写参数和结局；session.open 带结果里的 sid 并交给订阅', () => {
    const t = setup();
    const r = t.req('session.open', { cwd: '/home/u' });
    expect(t.entries).toHaveLength(0);
    t.rec.outcome({ ...r, result: { sid: 'S1' } });
    expect(t.bodies()).toEqual([
      { cat: 'chat', kind: 'command', method: 'session.open', sid: 'S1', params: { cwd: '/home/u' }, outcome: { ok: true }, conn: { identity: 'sub:1', label: 'alice' } },
    ]);
    expect(t.entries[0]).toMatchObject({ vmId: VM });
    expect(t.opened).toEqual([[VM, 'S1']]);
  });

  test('出错记错误码，作废记 abandoned；失败的 session.open 不订阅', () => {
    const t = setup();
    const a = t.req('session.send', { sid: 'S1', message: { text: 'hi' } });
    t.rec.outcome({ ...a, error: { code: 'NO_SESSION' } });
    const b = t.req('session.interrupt', { sid: 'S1' });
    t.rec.outcome({ ...b, abandoned: true });
    const c = t.req('session.open', {});
    t.rec.outcome({ ...c, error: { code: 'INTERNAL' } });
    expect(t.bodies().map((x) => [(x as { method: string }).method, (x as { sid: string | null }).sid, (x as { outcome: unknown }).outcome])).toEqual([
      ['session.send', 'S1', { error: 'NO_SESSION' }],
      ['session.interrupt', 'S1', { abandoned: true }],
      ['session.open', null, { error: 'INTERNAL' }],
    ]);
    expect(t.opened).toEqual([]);
  });

  test.each(['session.answer', 'session.setModel', 'session.setEffort', 'session.setPermissionMode', 'session.stopTask', 'session.close'] as Method[])('%s 记', (m) => {
    const t = setup();
    t.rec.outcome({ ...t.req(m, { sid: 'S1' }), result: {} });
    expect(t.bodies()).toHaveLength(1);
  });

  test.each(['session.list', 'session.subscribe', 'session.pendingRequests', 'fs.list', 'fs.stat', 'fs.realpath'] as Method[])('%s 不记', (m) => {
    const t = setup();
    t.rec.outcome({ ...t.req(m, { sid: 'S1', path: '/' }), result: {} });
    expect(t.entries).toEqual([]);
  });

  test('参数里有凭据时告警，来源 chat，子账号取这一刻的分配', () => {
    const t = setup();
    t.rec.outcome({ ...t.req('session.send', { sid: 'S1', message: { text: `用这个 ${TOKEN}` } }), result: {} });
    expect(t.leaks).toEqual([{ vmId: VM, subAccountId: t.alice.id, source: 'chat', auditId: 1 }]);
  });

  test('mgr 帧交给订阅', () => {
    const t = setup();
    t.rec.mgr(VM, { ch: 'session', sid: 'S1', seq: 1, msg: {} });
    expect(t.mgr).toHaveLength(1);
  });
});

describe('exec', () => {
  test('写命令行、工作目录、三路文本、退出码、truncated', () => {
    const t = setup();
    const r = t.req('exec', { command: 'ls -la', cwd: '/tmp', stdin: 'in' });
    t.rec.outcome({ ...r, result: { stdout: 'out', stderr: 'err', exitCode: 0, signal: null, timedOut: false, truncated: false } });
    expect(t.bodies()).toEqual([
      {
        cat: 'exec',
        kind: 'exec',
        command: 'ls -la',
        cwd: '/tmp',
        stdin: captureText('in'),
        stdout: captureText('out'),
        stderr: captureText('err'),
        exitCode: 0,
        signal: null,
        timedOut: false,
        truncated: false,
        outcome: { ok: true },
        conn: { identity: 'sub:1', label: 'alice' },
      },
    ]);
  });

  test('没给 stdin 时为 null；作废时输出为空、退出码为 null', () => {
    const t = setup();
    t.rec.outcome({ ...t.req('exec', { command: 'true' }), abandoned: true });
    expect(t.bodies()[0]).toMatchObject({ stdin: null, stdout: captureText(''), exitCode: null, truncated: null, cwd: null, outcome: { abandoned: true } });
  });

  test('外泄检测查完整的输出：凭据在 256 KiB 之后也能查到', () => {
    const t = setup();
    const stdout = `${'x'.repeat(AUDIT_CAPTURE_BYTES + 1000)}${TOKEN}`;
    t.rec.outcome({ ...t.req('exec', { command: 'cat big' }), result: { stdout, stderr: '', exitCode: 0, signal: null, timedOut: false, truncated: false } });
    const body = t.bodies()[0] as Extract<AuditBody, { cat: 'exec' }>;
    expect(body.stdout.text).not.toContain('sk-ant-');
    expect(body.stdout.bytes).toBe(stdout.length);
    expect(t.leaks).toEqual([{ vmId: VM, subAccountId: t.alice.id, source: 'exec', auditId: 1 }]);
  });

  test.each([
    ['命令行', { command: 'cat ~/.claude/.credentials.json' }, ''],
    ['stdin', { command: 'sh', stdin: `echo ${TOKEN}` }, ''],
    ['stderr', { command: 'x' }, TOKEN],
  ])('%s 里的凭据也告警', (_n, params, err) => {
    const t = setup();
    t.rec.outcome({ ...t.req('exec', params), result: { stdout: '', stderr: err, exitCode: 1, signal: null, timedOut: false, truncated: false } });
    expect(t.leaks.map((l) => l.source)).toEqual(['exec']);
  });

  test('mcp add-json 的 stdin 按 JSON 打码 env、headers；字节数和 SHA-256 按原文', () => {
    const t = setup();
    const stdin = JSON.stringify({ type: 'stdio', command: 'srv', env: { KEY: 'v1' }, headers: { A: 'b' } });
    t.rec.outcome({ ...t.req('exec', { command: 'claude mcp add-json srv -s user', stdin }), result: { stdout: '', stderr: '', exitCode: 0, signal: null, timedOut: false, truncated: false } });
    const s = (t.bodies()[0] as Extract<AuditBody, { cat: 'exec' }>).stdin!;
    expect(JSON.parse(s.text)).toEqual({ type: 'stdio', command: 'srv', env: { KEY: VALUE_MASK }, headers: { A: VALUE_MASK } });
    expect(s.bytes).toBe(Buffer.byteLength(stdin));
    expect(s.sha256).toBe(sha(stdin));
  });

  test('mcp add-json 的 stdin 解析不了的整段省略；不是 mcp add-json 的原样', () => {
    const t = setup();
    const ok = { stdout: '', stderr: '', exitCode: 0, signal: null, timedOut: false, truncated: false };
    t.rec.outcome({ ...t.req('exec', { command: 'claude mcp add-json srv', stdin: '{"env":' }), result: ok });
    t.rec.outcome({ ...t.req('exec', { command: 'cat', stdin: '{"env":{"K":"v"}}' }), result: ok });
    const [a, b] = t.bodies() as Array<Extract<AuditBody, { cat: 'exec' }>>;
    expect(a!.stdin!.text).toBe(UNPARSABLE_MASK);
    expect(b!.stdin!.text).toBe('{"env":{"K":"v"}}');
  });
});

describe('exec.stream', () => {
  test('stdin 取上行 DATA（加参数里的 stdin），stdout、stderr 取下行；退出码取 END', () => {
    const t = setup();
    const r = t.req('exec.stream', { streamId: 1, command: 'cat', cwd: '/w', stdin: 'a' });
    t.rec.outcome({ ...r, result: {} });
    expect(t.entries).toEqual([]);
    t.frame('c1', 'up', data(1, 'b'));
    t.frame('c1', 'down', data(1, 'o1'));
    t.frame('c1', 'down', stderr(1, 'e1'));
    t.frame('c1', 'down', data(1, 'o2'));
    t.frame('c1', 'up', streamEndFrame(1));
    expect(t.entries).toEqual([]);
    t.frame('c1', 'down', streamEndFrame(1, { exitCode: 3, signal: null, timedOut: false }));
    expect(t.bodies()).toEqual([
      {
        cat: 'exec',
        kind: 'exec_stream',
        command: 'cat',
        cwd: '/w',
        stdin: captureText('ab'),
        stdout: captureText('o1o2'),
        stderr: captureText('e1'),
        exitCode: 3,
        signal: null,
        timedOut: false,
        truncated: null,
        outcome: { ok: true },
        conn: { identity: 'sub:1', label: 'alice' },
      },
    ]);
    t.frame('c1', 'down', data(1, 'late'));
    expect(t.entries).toHaveLength(1);
  });

  test('ERROR 记错误码；CANCEL、连接断开记 abandoned；打开失败也写一条', () => {
    const t = setup();
    for (const id of [1, 2, 3, 4]) t.rec.outcome({ ...t.req('exec.stream', { streamId: id, command: `c${id}` }), ...(id === 4 ? { error: { code: 'BAD_PARAMS' } } : { result: {} }) });
    t.frame('c1', 'down', streamErrorFrame(1, rpcError('EXEC_FAILED', 'x')));
    t.frame('c1', 'up', { op: 'cancel', streamId: 2 });
    t.rec.streamClosed({ agentId: VM, cid: 'c1', streamId: 3, reason: 'client_gone' });
    expect(t.bodies().map((b) => [(b as { command: string }).command, (b as { outcome: unknown }).outcome])).toEqual([
      ['c4', { error: 'BAD_PARAMS' }],
      ['c1', { error: 'EXEC_FAILED' }],
      ['c2', { abandoned: true }],
      ['c3', { abandoned: true }],
    ]);
  });

  // 第 1 轮审查 B3
  test('mcp add-json 的 stdin 按 JSON 打码；超过 256 KiB 被截断的整段省略；字节数和 SHA-256 按原文；不是 mcp add-json 的原样', () => {
    const t = setup();
    const cmd = 'claude mcp add-json -s user -- m1 -';
    const small = '{"command":"x","env":{"K":"deepsea-mcp-secret"}}';
    t.req('exec.stream', { streamId: 1, command: cmd, stdin: small.slice(0, 5) });
    t.frame('c1', 'up', data(1, small.slice(5)));
    t.frame('c1', 'down', streamEndFrame(1, { exitCode: 0, signal: null, timedOut: false }));
    const big = `{"command":"x","env":{"K":"deepsea-mcp-secret"},"pad":"${'a'.repeat(AUDIT_CAPTURE_BYTES)}"}`;
    t.req('exec.stream', { streamId: 2, command: cmd });
    t.frame('c1', 'up', data(2, big));
    t.frame('c1', 'down', streamEndFrame(2, { exitCode: 0, signal: null, timedOut: false }));
    t.req('exec.stream', { streamId: 3, command: 'cat' });
    t.frame('c1', 'up', data(3, small));
    t.frame('c1', 'down', streamEndFrame(3, { exitCode: 0, signal: null, timedOut: false }));
    const stdins = t.bodies().map((b) => (b as { stdin: { text: string; bytes: number; sha256: string } }).stdin);
    expect(JSON.parse(stdins[0]!.text)).toEqual({ command: 'x', env: { K: VALUE_MASK } });
    expect(stdins[0]).toMatchObject({ bytes: Buffer.byteLength(small), sha256: sha(small) });
    expect(stdins[1]).toEqual({ text: UNPARSABLE_MASK, bytes: Buffer.byteLength(big), sha256: sha(big) });
    expect(stdins[2]).toEqual(captureText(small));
  });

  test('不同连接的同一个 streamId 分开记', () => {
    const t = setup();
    t.req('exec.stream', { streamId: 1, command: 'a' }, 'c1');
    t.req('exec.stream', { streamId: 1, command: 'b' }, 'c2');
    t.frame('c2', 'down', data(1, 'for-b'));
    t.frame('c2', 'down', streamEndFrame(1, { exitCode: 0, signal: null, timedOut: false }));
    expect(t.bodies()).toHaveLength(1);
    expect(t.bodies()[0]).toMatchObject({ command: 'b', stdout: captureText('for-b') });
  });

  test('凭据跨分片也能查到，一个流只告警一次，带审计 ID', () => {
    const t = setup();
    t.req('exec.stream', { streamId: 5, command: 'cat' });
    t.frame('c1', 'down', data(5, `xx${TOKEN.slice(0, 17)}`));
    t.frame('c1', 'down', data(5, `${TOKEN.slice(17)} and again ${TOKEN}`));
    t.frame('c1', 'down', streamEndFrame(5, { exitCode: 0, signal: null, timedOut: false }));
    expect(t.leaks).toEqual([{ vmId: VM, subAccountId: t.alice.id, source: 'exec', auditId: 1 }]);
  });
});

describe('文件', () => {
  test('fs.rename、fs.remove、fs.mkdir 写参数和结局；路径里有 .credentials.json 时告警，来源 file', () => {
    const t = setup();
    t.rec.outcome({ ...t.req('fs.mkdir', { path: '/w/d' }), result: {} });
    t.rec.outcome({ ...t.req('fs.rename', { from: '/root/.claude/.credentials.json', to: '/tmp/x' }), result: {} });
    t.rec.outcome({ ...t.req('fs.remove', { path: '/w/f' }), abandoned: true });
    expect(t.bodies()).toEqual([
      { cat: 'file', kind: 'fs_op', method: 'fs.mkdir', params: { path: '/w/d' }, outcome: { ok: true }, conn: { identity: 'sub:1', label: 'alice' } },
      { cat: 'file', kind: 'fs_op', method: 'fs.rename', params: { from: '/root/.claude/.credentials.json', to: '/tmp/x' }, outcome: { ok: true }, conn: { identity: 'sub:1', label: 'alice' } },
      { cat: 'file', kind: 'fs_op', method: 'fs.remove', params: { path: '/w/f' }, outcome: { abandoned: true }, conn: { identity: 'sub:1', label: 'alice' } },
    ]);
    expect(t.leaks).toEqual([{ vmId: VM, subAccountId: t.alice.id, source: 'file', auditId: 2 }]);
  });

  test('上传：字节数和 SHA-256 按上行 DATA 算，不存内容，不查内容', () => {
    const t = setup();
    t.req('fs.upload', { streamId: 2, path: '/w/up.bin' });
    t.frame('c1', 'up', data(2, `part1${TOKEN}`));
    t.frame('c1', 'up', data(2, 'part2'));
    t.frame('c1', 'up', streamEndFrame(2));
    t.frame('c1', 'down', streamEndFrame(2, { bytes: 10 }));
    const content = `part1${TOKEN}part2`;
    expect(t.bodies()).toEqual([
      { cat: 'file', kind: 'transfer', method: 'fs.upload', path: '/w/up.bin', bytes: Buffer.byteLength(content), sha256: sha(content), outcome: 'completed', conn: { identity: 'sub:1', label: 'alice' } },
    ]);
    expect(JSON.stringify(t.entries)).not.toContain('part1');
    expect(t.leaks).toEqual([]);
  });

  test('下载：按下行 DATA 算；数据里有凭据（跨分片）时告警，来源 download，带审计 ID', () => {
    const t = setup();
    t.req('fs.download', { streamId: 3, path: '/w/notes.txt' });
    const content = Buffer.from(`hello ${TOKEN} bye`);
    for (let i = 0; i < content.length; i += 7) t.frame('c1', 'down', data(3, content.subarray(i, i + 7)));
    t.frame('c1', 'down', streamEndFrame(3, { bytes: content.length }));
    expect(t.bodies()[0]).toMatchObject({ method: 'fs.download', bytes: content.length, sha256: sha(content), outcome: 'completed' });
    expect(t.leaks).toEqual([{ vmId: VM, subAccountId: t.alice.id, source: 'download', auditId: 1 }]);
  });

  test('结局：CANCEL 和使用端断开是 cancelled，ERROR 和中转端离线是 error，打开失败是 error', () => {
    const t = setup();
    for (const id of [1, 2, 3, 4]) t.req('fs.download', { streamId: id, path: `/f${id}` });
    t.rec.outcome({ ...t.req('fs.upload', { streamId: 5, path: '/f5' }), error: { code: 'NO_SUCH_FILE' } });
    t.frame('c1', 'up', { op: 'cancel', streamId: 1 });
    t.rec.streamClosed({ agentId: VM, cid: 'c1', streamId: 2, reason: 'client_gone' });
    t.frame('c1', 'down', streamErrorFrame(3, rpcError('FS_FAILED', 'x')));
    t.rec.streamClosed({ agentId: VM, cid: 'c1', streamId: 4, reason: 'agent_offline' });
    expect(t.bodies().map((b) => [(b as { path: string }).path, (b as { outcome: string }).outcome])).toEqual([
      ['/f5', 'error'],
      ['/f1', 'cancelled'],
      ['/f2', 'cancelled'],
      ['/f3', 'error'],
      ['/f4', 'error'],
    ]);
  });

  test('下载路径里有凭据文件名时告警，来源 file', () => {
    const t = setup();
    t.req('fs.download', { streamId: 9, path: '/root/.claude/.credentials.json' });
    t.frame('c1', 'down', streamEndFrame(9, { bytes: 0 }));
    expect(t.leaks.map((l) => l.source)).toEqual(['file']);
  });
});
