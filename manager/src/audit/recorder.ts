// 从转发里取审计记录（p2-manager design.md 决策 10「记录」、决策 11 的外泄检测）：实现 router 的 RouterObserver。
//
// - 会话指令（COMMAND_METHODS）：结局（响应、作废）到时写一条：参数加结局；session.open 的带结果里的 sid，并交给审计订阅
//   去订阅这个会话。参数查外泄（来源 chat）。只读的 session.list、session.subscribe、session.pendingRequests 不记。
// - exec：响应回来时写命令行、工作目录、stdin、stdout、stderr、退出码、truncated；作废或出错时写结局，输出为空。
// - exec.stream：打开时记下参数；stdin 取使用端发来的 DATA（加上参数里的 stdin），stdout、stderr 取中转端的 DATA、
//   DATA_STDERR；退出码取 END；在 END、ERROR、CANCEL、打开失败或连接断开时写一条。
// - 三路文本各自只存前 AUDIT_CAPTURE_BYTES 字节（截在 UTF-8 字符边界；截断点上的半截凭据换成打码标记），
//   另记总字节数和完整内容的 SHA-256；外泄检测查完整
//   内容（流用 StreamScanner 跨分片查）。命令行含 mcp add-json 时 stdin 按 JSON 打码 env、headers（redact.ts）。
// - fs.rename、fs.remove、fs.mkdir：响应回来或作废时写路径和结局；路径查外泄（来源 file）。
// - fs.upload、fs.download：流结束时写路径、字节数、按转发的 DATA 帧算的 SHA-256、结局（completed、cancelled、error）；
//   不存内容。路径查外泄（来源 file），下载的数据用 StreamScanner 查（来源 download）。上传方向的数据不查。
// - 记录里的 sub 由 writer 按这一刻的分配关系填；告警的子账号同样取这一刻的。
import { createHash } from 'node:crypto';
import type { Hash } from 'node:crypto';
import type { ExecResult, Method, StreamFrame } from '@deepsea/protocol';
import type { Clock } from '../clock.ts';
import type { Logger } from '../log.ts';
import type { ObservedRequest, ObservedStreamClosed, RouterObserver } from '../router.ts';
import type { Store } from '../store/index.ts';
import { hasLeak, hasLeakDeep, StreamScanner } from './leak-detect.ts';
import type { LeakAlerter, LeakSource } from './leak-detect.ts';
import { isMcpAddJson, redactMcpStdin, redactTruncatedTail } from './redact.ts';
import { AUDIT_CAPTURE_BYTES } from './types.ts';
import type { AuditBody, AuditConn, CapturedText, CommandOutcome } from './types.ts';
import type { AuditWriter } from './writer.ts';

export const COMMAND_METHODS: ReadonlySet<Method> = new Set<Method>([
  'session.open',
  'session.send',
  'session.answer',
  'session.interrupt',
  'session.setModel',
  'session.setEffort',
  'session.setPermissionMode',
  'session.stopTask',
  'session.close',
]);
const FS_OPS: ReadonlySet<Method> = new Set<Method>(['fs.rename', 'fs.remove', 'fs.mkdir']);

/** 一路文本：前 AUDIT_CAPTURE_BYTES 字节、总字节数、完整内容的 SHA-256。 */
export class Capture {
  readonly #head: Buffer[] = [];
  #headBytes = 0;
  #bytes = 0;
  readonly #hash: Hash = createHash('sha256');

  push(data: Uint8Array): void {
    this.#bytes += data.byteLength;
    this.#hash.update(data);
    const room = AUDIT_CAPTURE_BYTES - this.#headBytes;
    if (room > 0) {
      const part = Buffer.from(data.subarray(0, Math.min(room, data.byteLength)));
      this.#head.push(part);
      this.#headBytes += part.length;
    }
  }

  done(): CapturedText {
    const head = Buffer.concat(this.#head);
    let end = head.length;
    // 截断时，最后一个字符不完整就整个去掉：找到它的首字节，按首字节算它该有几个字节
    if (this.#bytes > head.length && end > 0) {
      let lead = end - 1;
      while (lead > 0 && (head[lead]! & 0xc0) === 0x80) lead--;
      const b = head[lead]!;
      const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
      if (lead + need > end) end = lead;
    }
    let text = head.subarray(0, end).toString('utf8');
    // 截断点上的半截凭据也打码（第 1 轮审查 B10）
    if (this.#bytes > head.length) text = redactTruncatedTail(text);
    return { text, bytes: this.#bytes, sha256: this.#hash.digest('hex') };
  }
}

export function captureText(text: string): CapturedText {
  const c = new Capture();
  c.push(Buffer.from(text, 'utf8'));
  return c.done();
}

const emptyCapture = (): CapturedText => captureText('');

/**
 * exec.stream 收集到的 stdin 照 exec 的规则打码（第 1 轮审查 B3）：命令行含 mcp add-json 时按 JSON 打码存下的前一段
 * （超过上限被截断的一般解析不了，整段换成 [无法解析，已省略]；截掉的部分本来就不存）；字节数和哈希按原文。
 */
function redactStreamStdin(command: string, raw: CapturedText): CapturedText {
  if (raw.bytes === 0 || !isMcpAddJson(command)) return raw;
  return { ...captureText(redactMcpStdin(raw.text)), bytes: raw.bytes, sha256: raw.sha256 };
}

interface ExecStreamState {
  kind: 'exec';
  req: ObservedRequest;
  stdin: Capture;
  stdout: Capture;
  stderr: Capture;
  scanner: { out: StreamScanner; err: StreamScanner; in: StreamScanner };
}

interface TransferState {
  kind: 'transfer';
  req: ObservedRequest;
  method: 'fs.upload' | 'fs.download';
  path: string;
  bytes: number;
  hash: Hash;
  scanner: StreamScanner | null;
}

export interface AuditRecorderDeps {
  store: Store;
  clock: Clock;
  logger: Logger;
  writer: Pick<AuditWriter, 'append'>;
  leak: Pick<LeakAlerter, 'report'>;
  /** 转发的 session.open 成功（审计订阅去订阅这个会话）。 */
  onSessionOpened?: (vmId: string, sid: string) => void;
  /** cid 为 mgr 的帧（交给审计订阅）。 */
  onMgrFrame?: (vmId: string, frame: unknown) => void;
}

type Outcome = ObservedRequest & ({ result: unknown } | { error: { code: string } } | { abandoned: true });

const streamKey = (cid: string, streamId: number): string => `${cid}\n${streamId}`;

function outcomeOf(e: Outcome): CommandOutcome {
  if ('result' in e) return { ok: true };
  if ('error' in e) return { error: e.error.code };
  return { abandoned: true };
}

function connOf(r: ObservedRequest): AuditConn {
  return { identity: r.identity, label: r.name };
}

/** 流的 END、ERROR 载荷是 JSON；解析不了时为 null。 */
function payloadJson(p: Uint8Array): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(Buffer.from(p).toString('utf8'));
    return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export class AuditRecorder implements RouterObserver {
  readonly #d: AuditRecorderDeps;
  /** 打开中和已打开的流，按 `<cid>\n<streamId>`。 */
  readonly #streams = new Map<string, ExecStreamState | TransferState>();

  constructor(deps: AuditRecorderDeps) {
    this.#d = deps;
  }

  #write(vmId: string, body: AuditBody): number {
    return this.#d.writer.append({ at: this.#d.clock.now(), vmId, body });
  }

  #leak(vmId: string, source: LeakSource, auditId: number | null): void {
    const vm = this.#d.store.vms.get(vmId);
    this.#d.leak.report({ vmId, subAccountId: vm === undefined || vm.state === 'destroyed' ? null : vm.assignedTo, source, auditId });
  }

  request(e: ObservedRequest): void {
    if (e.method === 'exec.stream') {
      const p = e.params as { streamId: number; stdin?: string };
      const st: ExecStreamState = {
        kind: 'exec',
        req: e,
        stdin: new Capture(),
        stdout: new Capture(),
        stderr: new Capture(),
        scanner: { out: new StreamScanner(), err: new StreamScanner(), in: new StreamScanner() },
      };
      if (p.stdin !== undefined && p.stdin !== '') st.stdin.push(Buffer.from(p.stdin, 'utf8'));
      this.#streams.set(streamKey(e.cid, p.streamId), st);
    } else if (e.method === 'fs.upload' || e.method === 'fs.download') {
      const p = e.params as { streamId: number; path: string };
      this.#streams.set(streamKey(e.cid, p.streamId), {
        kind: 'transfer',
        req: e,
        method: e.method,
        path: p.path,
        bytes: 0,
        hash: createHash('sha256'),
        scanner: e.method === 'fs.download' ? new StreamScanner() : null,
      });
    }
  }

  outcome(e: Outcome): void {
    const m = e.method;
    if (COMMAND_METHODS.has(m)) this.#command(e);
    else if (m === 'exec') this.#exec(e);
    else if (FS_OPS.has(m)) this.#fsOp(e);
    else if (m === 'exec.stream' || m === 'fs.upload' || m === 'fs.download') {
      // 打开成功的等流结束；打开失败、作废的现在就写
      if ('result' in e) return;
      const k = streamKey(e.cid, (e.params as { streamId: number }).streamId);
      const st = this.#streams.get(k);
      if (st === undefined) return;
      this.#streams.delete(k);
      this.#finish(st, 'error' in e ? { error: e.error.code } : { abandoned: true });
    }
  }

  #command(e: Outcome): void {
    const p = (e.params ?? {}) as { sid?: unknown };
    let sid = typeof p.sid === 'string' ? p.sid : null;
    if (e.method === 'session.open' && 'result' in e) {
      const r = e.result as { sid?: unknown } | null;
      if (r !== null && typeof r === 'object' && typeof r.sid === 'string') sid = r.sid;
    }
    const id = this.#write(e.agentId, { cat: 'chat', kind: 'command', method: e.method, sid, params: e.params ?? {}, outcome: outcomeOf(e), conn: connOf(e) });
    if (hasLeakDeep(e.params)) this.#leak(e.agentId, 'chat', id);
    if (e.method === 'session.open' && 'result' in e && sid !== null) this.#d.onSessionOpened?.(e.agentId, sid);
  }

  #exec(e: Outcome): void {
    const p = e.params as { command: string; stdin?: string; cwd?: string };
    const stdinRaw = p.stdin;
    const stdin = stdinRaw === undefined ? null : captureText(isMcpAddJson(p.command) ? redactMcpStdin(stdinRaw) : stdinRaw);
    // 哈希和字节数按原文算（打码只影响存下来的文字）
    if (stdin !== null && stdinRaw !== undefined && isMcpAddJson(p.command)) {
      const raw = captureText(stdinRaw);
      stdin.bytes = raw.bytes;
      stdin.sha256 = raw.sha256;
    }
    const r = 'result' in e ? (e.result as ExecResult) : null;
    const id = this.#write(e.agentId, {
      cat: 'exec',
      kind: 'exec',
      command: p.command,
      cwd: p.cwd ?? null,
      stdin,
      stdout: r === null ? emptyCapture() : captureText(r.stdout),
      stderr: r === null ? emptyCapture() : captureText(r.stderr),
      exitCode: r?.exitCode ?? null,
      signal: r?.signal ?? null,
      timedOut: r?.timedOut ?? null,
      truncated: r?.truncated ?? null,
      outcome: outcomeOf(e),
      conn: connOf(e),
    });
    const texts = [p.command, stdinRaw ?? '', r?.stdout ?? '', r?.stderr ?? ''];
    if (texts.some(hasLeak)) this.#leak(e.agentId, 'exec', id);
  }

  #fsOp(e: Outcome): void {
    const id = this.#write(e.agentId, {
      cat: 'file',
      kind: 'fs_op',
      method: e.method as 'fs.rename' | 'fs.remove' | 'fs.mkdir',
      params: e.params ?? {},
      outcome: outcomeOf(e),
      conn: connOf(e),
    });
    if (hasLeakDeep(e.params)) this.#leak(e.agentId, 'file', id);
  }

  stream(e: { agentId: string; cid: string; identity: string; direction: 'up' | 'down'; frame: StreamFrame }): void {
    const k = streamKey(e.cid, e.frame.streamId);
    const st = this.#streams.get(k);
    if (st === undefined) return;
    const f = e.frame;
    if (st.kind === 'exec') {
      if (f.op === 'data' && e.direction === 'up') {
        st.stdin.push(f.data);
        st.scanner.in.push(f.data);
      } else if (f.op === 'data' && e.direction === 'down') {
        st.stdout.push(f.data);
        st.scanner.out.push(f.data);
      } else if (f.op === 'data_stderr') {
        st.stderr.push(f.data);
        st.scanner.err.push(f.data);
      } else if (f.op === 'end' && e.direction === 'down') {
        this.#streams.delete(k);
        this.#finish(st, { ok: true }, payloadJson(f.payload));
      } else if (f.op === 'error') {
        this.#streams.delete(k);
        const code = payloadJson(f.payload)?.code;
        this.#finish(st, { error: typeof code === 'string' ? code : 'ERROR' });
      } else if (f.op === 'cancel') {
        this.#streams.delete(k);
        this.#finish(st, { abandoned: true });
      }
      return;
    }
    const transferDir = st.method === 'fs.upload' ? 'up' : 'down';
    if (f.op === 'data' && e.direction === transferDir) {
      st.bytes += f.data.byteLength;
      st.hash.update(f.data);
      st.scanner?.push(f.data);
    } else if (f.op === 'end' && e.direction === 'down') {
      this.#streams.delete(k);
      this.#finish(st, { ok: true });
    } else if (f.op === 'error') {
      this.#streams.delete(k);
      this.#finish(st, { error: 'ERROR' });
    } else if (f.op === 'cancel') {
      this.#streams.delete(k);
      this.#finish(st, { abandoned: true });
    }
  }

  streamClosed(e: ObservedStreamClosed): void {
    const k = streamKey(e.cid, e.streamId);
    const st = this.#streams.get(k);
    if (st === undefined) return;
    this.#streams.delete(k);
    this.#finish(st, { abandoned: true }, null, e.reason);
  }

  mgr(agentId: string, frame: unknown): void {
    this.#d.onMgrFrame?.(agentId, frame);
  }

  #finish(st: ExecStreamState | TransferState, outcome: CommandOutcome, end: Record<string, unknown> | null = null, closed?: ObservedStreamClosed['reason']): void {
    const vmId = st.req.agentId;
    if (st.kind === 'exec') {
      const p = st.req.params as { command: string; cwd?: string };
      const stdin = redactStreamStdin(p.command, st.stdin.done());
      const stdout = st.stdout.done();
      const stderr = st.stderr.done();
      const id = this.#write(vmId, {
        cat: 'exec',
        kind: 'exec_stream',
        command: p.command,
        cwd: p.cwd ?? null,
        stdin: stdin.bytes === 0 ? null : stdin,
        stdout,
        stderr,
        exitCode: typeof end?.exitCode === 'number' ? end.exitCode : null,
        signal: typeof end?.signal === 'string' ? end.signal : null,
        timedOut: typeof end?.timedOut === 'boolean' ? end.timedOut : null,
        truncated: null,
        outcome,
        conn: connOf(st.req),
      });
      if (hasLeak(p.command) || st.scanner.out.found || st.scanner.err.found || st.scanner.in.found) this.#leak(vmId, 'exec', id);
      return;
    }
    const result: 'completed' | 'cancelled' | 'error' =
      'ok' in outcome ? 'completed' : 'error' in outcome ? 'error' : closed === 'agent_offline' ? 'error' : 'cancelled';
    const id = this.#write(vmId, {
      cat: 'file',
      kind: 'transfer',
      method: st.method,
      path: st.path,
      bytes: st.bytes,
      sha256: st.hash.digest('hex'),
      outcome: result,
      conn: connOf(st.req),
    });
    if (hasLeak(st.path)) this.#leak(vmId, 'file', id);
    if (st.scanner?.found === true) this.#leak(vmId, 'download', id);
  }
}
