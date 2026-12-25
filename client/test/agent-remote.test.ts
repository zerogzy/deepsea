// AgentRemote 的单元测试（tasks 9.4）：用假的 DeepSeaClient 记下每个方法发出的 RPC。
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { canonicalTmpdir } from '../../packages/test-kit/src/index.ts';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RpcCallError, type ClientStatus, type DeepSeaClient } from '../../packages/client-core/src/index.ts';
import { AgentRemote, CLAUDE_PATH_PREFIX, TIMED_OUT_NOTE, TRUNCATED_NOTE, UnusableLocalNameError } from '../src/main/agent-remote.ts';

interface Call {
  method: string;
  params: unknown;
}

type Handler = (params: any) => unknown;

function fsError(reason: string): RpcCallError {
  return new RpcCallError('FS_FAILED', reason, { reason });
}

class FakeClient {
  connected = true;
  calls: Call[] = [];
  handlers: Record<string, Handler> = {};
  listeners = new Set<(s: ClientStatus) => void>();
  uploads: { path: string; overwrite: boolean | undefined; bytes: Buffer }[] = [];
  /** 每次 upload 收到的本地数据流。 */
  uploadSources: AsyncIterable<Uint8Array>[] = [];
  downloads: Record<string, Buffer | Error> = {};
  execStreams: { params: unknown; stdout: PassThrough; stderr: PassThrough; finish(r: unknown): void; fail(e: Error): void; cancelled: boolean }[] = [];
  closed = false;

  onStatus(l: (s: ClientStatus) => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  emit(s: ClientStatus): void {
    for (const l of this.listeners) l(s);
  }
  async waitConnected(): Promise<void> {}
  async call(method: string, params: unknown, options?: { timeoutMs?: number }): Promise<unknown> {
    this.calls.push({ method, params });
    if (options?.timeoutMs !== undefined) this.calls.at(-1)!.params = { ...(params as object), __timeoutMs: options.timeoutMs };
    const h = this.handlers[method];
    if (h === undefined) throw new Error(`没有处理 ${method}`);
    return h(params);
  }
  async execStream(params: unknown) {
    this.calls.push({ method: 'exec.stream', params });
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let finish!: (r: unknown) => void;
    let fail!: (e: Error) => void;
    const result = new Promise((res, rej) => {
      finish = res;
      fail = rej;
    });
    const rec = { params, stdout, stderr, finish, fail, cancelled: false };
    this.execStreams.push(rec);
    return { stdout, stderr, result, closed: Promise.resolve(), cancel: () => (rec.cancelled = true) };
  }
  async download(p: string) {
    this.calls.push({ method: 'fs.download', params: { path: p } });
    const d = this.downloads[p];
    if (d === undefined) throw fsError('not_found');
    if (d instanceof Error) {
      const data = new PassThrough();
      data.write('half');
      let rej!: (e: Error) => void;
      const result = new Promise<{ bytes: number }>((_r, j) => (rej = j));
      result.catch(() => {});
      setTimeout(() => {
        data.destroy(d);
        rej(d);
      }, 10);
      return { size: 100, mtimeMs: 0, data, result, closed: Promise.resolve(), cancel: () => {} };
    }
    return { size: d.length, mtimeMs: 0, data: Readable.from([d]), result: Promise.resolve({ bytes: d.length }), closed: Promise.resolve(), cancel: () => {} };
  }
  upload(p: string, source: AsyncIterable<Uint8Array>, options?: { overwrite?: boolean; onProgress?: (b: number) => void }) {
    this.calls.push({ method: 'fs.upload', params: { path: p, overwrite: options?.overwrite } });
    this.uploadSources.push(source);
    const result = (async () => {
      // 打开阶段就失败（已存在、FS_FAILED、断线）：client-core 不读 source
      const open = this.handlers['fs.upload.open'];
      if (open !== undefined) await open({ path: p, overwrite: options?.overwrite });
      const parts: Buffer[] = [];
      for await (const c of source) parts.push(Buffer.from(c));
      const bytes = Buffer.concat(parts);
      const h = this.handlers['fs.upload'];
      if (h !== undefined) await h({ path: p, overwrite: options?.overwrite });
      this.uploads.push({ path: p, overwrite: options?.overwrite, bytes });
      options?.onProgress?.(bytes.length);
      return { bytes: bytes.length };
    })();
    return { result, closed: Promise.resolve(), cancel: () => {} };
  }
  async close(): Promise<void> {
    this.closed = true;
  }
  methods(): string[] {
    return this.calls.map((c) => c.method);
  }
}

function make(): { fake: FakeClient; remote: AgentRemote } {
  const fake = new FakeClient();
  const remote = new AgentRemote({ client: fake as unknown as DeepSeaClient });
  return { fake, remote };
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(canonicalTmpdir(), 'deepsea-test-agent-remote-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('exec', () => {
  it('映射到 exec，带上 stdin 和较长的 RPC 期限', async () => {
    const { fake, remote } = make();
    fake.handlers.exec = () => ({ exitCode: 0, signal: null, stdout: 'hi\n', stderr: '', timedOut: false, truncated: false });
    expect(await remote.exec('echo hi', 'in')).toEqual({ out: 'hi\n', err: '', code: 0 });
    expect(fake.calls).toEqual([{ method: 'exec', params: { command: 'echo hi', stdin: 'in', __timeoutMs: 70_000 } }]);
  });

  it('不给 stdin 时不发 stdin 字段', async () => {
    const { fake, remote } = make();
    fake.handlers.exec = () => ({ exitCode: 3, signal: null, stdout: '', stderr: 'bad', timedOut: false, truncated: false });
    expect(await remote.exec('false')).toEqual({ out: '', err: 'bad', code: 3 });
    expect(fake.calls[0]!.params).not.toHaveProperty('stdin');
  });

  it('exitCode 为 null 时 code 为 -1', async () => {
    const { fake, remote } = make();
    fake.handlers.exec = () => ({ exitCode: null, signal: 'SIGKILL', stdout: '', stderr: '', timedOut: false, truncated: false });
    expect((await remote.exec('x')).code).toBe(-1);
  });

  it('truncated 时 err 末尾加说明', async () => {
    const { fake, remote } = make();
    fake.handlers.exec = () => ({ exitCode: 0, signal: null, stdout: 'a', stderr: 'warn', timedOut: false, truncated: true });
    expect((await remote.exec('x')).err).toBe(`warn\n${TRUNCATED_NOTE}`);
    fake.handlers.exec = () => ({ exitCode: 0, signal: null, stdout: 'a', stderr: '', timedOut: false, truncated: true });
    expect((await remote.exec('x')).err).toBe(TRUNCATED_NOTE);
  });

  it('timedOut 时 err 末尾加说明', async () => {
    const { fake, remote } = make();
    fake.handlers.exec = () => ({ exitCode: null, signal: 'SIGKILL', stdout: '', stderr: 'e\n', timedOut: true, truncated: false });
    expect(await remote.exec('x')).toEqual({ out: '', err: `e\n${TIMED_OUT_NOTE}`, code: -1 });
  });

  it('没有客户端时报错，不发请求', async () => {
    const remote = new AgentRemote();
    await expect(remote.exec('x')).rejects.toThrow('还没有登录');
  });
});

describe('execStream', () => {
  it('映射到 exec.stream，转发输出，先 exit 再 close', async () => {
    const { fake, remote } = make();
    const s = await remote.execStream('tail -f x', 'in');
    expect(fake.calls).toEqual([{ method: 'exec.stream', params: { command: 'tail -f x', stdin: 'in' } }]);
    const events: string[] = [];
    s.on('data', (b: Buffer) => events.push(`out:${b.toString()}`));
    (s as unknown as { stderr: { on(e: string, f: (b: Buffer) => void): void } }).stderr.on('data', (b) => events.push(`err:${b.toString()}`));
    const closed = new Promise<void>((r) => s.on('close', (code: number) => (events.push(`close:${code}`), r())));
    s.on('exit', (code: number) => events.push(`exit:${code}`));
    const h = fake.execStreams[0]!;
    h.stdout.write('a');
    h.stderr.write('b');
    h.finish({ exitCode: null, signal: 'SIGTERM' });
    await new Promise((r) => setTimeout(r, 10));
    h.stdout.end();
    h.stderr.end();
    await closed;
    expect(events).toEqual(['out:a', 'err:b', 'exit:-1', 'close:-1']);
  });

  it('close() 取消流；结果失败时以 -1 结束', async () => {
    const { fake, remote } = make();
    const s = await remote.execStream('x');
    s.close();
    const h = fake.execStreams[0]!;
    expect(h.cancelled).toBe(true);
    const closed = new Promise<number>((r) => s.on('close', r));
    h.fail(new Error('closed'));
    h.stdout.destroy();
    h.stderr.destroy();
    expect(await closed).toBe(-1);
  });
});

describe('文件操作', () => {
  it('homeDir 映射到 fs.realpath(".") 并缓存，resolve 展开 ~', async () => {
    const { fake, remote } = make();
    fake.handlers['fs.realpath'] = () => ({ path: '/home/u' });
    expect(await remote.homeDir()).toBe('/home/u');
    expect(await remote.resolve('~/a/b')).toBe('/home/u/a/b');
    expect(await remote.resolve('~')).toBe('/home/u');
    expect(await remote.resolve('/abs')).toBe('/abs');
    expect(fake.calls).toEqual([{ method: 'fs.realpath', params: { path: '.' } }]);
  });

  it('homeDir 失败时不缓存；换客户端后重新取', async () => {
    const { fake, remote } = make();
    fake.handlers['fs.realpath'] = () => {
      throw new Error('boom');
    };
    await expect(remote.homeDir()).rejects.toThrow('boom');
    fake.handlers['fs.realpath'] = () => ({ path: '/home/u' });
    expect(await remote.homeDir()).toBe('/home/u');
    const other = new FakeClient();
    other.handlers['fs.realpath'] = () => ({ path: '/home/v' });
    remote.setClient(other as unknown as DeepSeaClient);
    expect(await remote.homeDir()).toBe('/home/v');
  });

  it('mkdirp、mkdir、rename、remove 映射到对应的 fs RPC', async () => {
    const { fake, remote } = make();
    for (const m of ['fs.mkdir', 'fs.rename', 'fs.remove']) fake.handlers[m] = () => ({});
    await remote.mkdirp('/a/b');
    await remote.mkdir('/a/c');
    await remote.rename('/a/c', '/a/d');
    await remote.remove('/a/d');
    expect(fake.calls).toEqual([
      { method: 'fs.mkdir', params: { path: '/a/b', recursive: true } },
      { method: 'fs.mkdir', params: { path: '/a/c' } },
      { method: 'fs.rename', params: { from: '/a/c', to: '/a/d' } },
      { method: 'fs.remove', params: { path: '/a/d', recursive: true } },
    ]);
  });

  it('list 映射到 fs.list：去掉隐藏文件，文件夹在前，按修改时间从新到旧', async () => {
    const { fake, remote } = make();
    fake.handlers['fs.list'] = () => ({
      entries: [
        { name: 'old.txt', type: 'file', size: 1, mtimeMs: 1000, atimeMs: 1 },
        { name: '.hidden', type: 'file', size: 1, mtimeMs: 9000, atimeMs: 1 },
        { name: 'new.txt', type: 'file', size: 2, mtimeMs: 5000, atimeMs: 1 },
        { name: 'sub', type: 'dir', size: 0, mtimeMs: 10, atimeMs: 1 },
      ],
      truncated: false,
      omitted: 0,
    });
    const list = await remote.list('/w');
    expect(list.map((e) => e.name)).toEqual(['sub', 'new.txt', 'old.txt']);
    expect(list[1]).toEqual({ name: 'new.txt', path: '/w/new.txt', isDir: false, size: 2, mtime: 5000, atime: 1 });
    expect(fake.calls).toEqual([{ method: 'fs.list', params: { path: '/w' } }]);
  });

  it('stat 映射到 fs.stat，时间换成秒', async () => {
    const { fake, remote } = make();
    fake.handlers['fs.stat'] = () => ({ type: 'dir', size: 0, mtimeMs: 5500, atimeMs: 2000 });
    const st = await remote.stat('/w');
    expect(st.isDirectory()).toBe(true);
    expect(st.isFile()).toBe(false);
    expect(st.mtime).toBe(5);
    expect(fake.calls).toEqual([{ method: 'fs.stat', params: { path: '/w' } }]);
  });

  it('walk 递归 fs.list，包括隐藏文件，跳过符号链接', async () => {
    const { fake, remote } = make();
    const tree: Record<string, unknown[]> = {
      '/r': [
        { name: 'a', type: 'dir', size: 0, mtimeMs: 0, atimeMs: 0 },
        { name: '.f', type: 'file', size: 3, mtimeMs: 0, atimeMs: 0 },
        { name: 'ln', type: 'symlink', size: 0, mtimeMs: 0, atimeMs: 0 },
      ],
      '/r/a': [{ name: 'g', type: 'file', size: 4, mtimeMs: 0, atimeMs: 0 }],
    };
    fake.handlers['fs.list'] = (p: { path: string }) => ({ entries: tree[p.path], truncated: false, omitted: 0 });
    expect(await remote.walk('/r')).toEqual([
      { rel: 'a', isDir: true, size: 0 },
      { rel: 'a/g', isDir: false, size: 4 },
      { rel: '.f', isDir: false, size: 3 },
    ]);
  });
});

describe('上传', () => {
  it('upload 建目录、同名时换名字、不覆盖', async () => {
    const { fake, remote } = make();
    const local = path.join(dir, 'r.txt');
    writeFileSync(local, 'hello');
    const existing = new Set(['/up/r.txt', '/up/r(1).txt']);
    fake.handlers['fs.mkdir'] = () => ({});
    fake.handlers['fs.stat'] = (p: { path: string }) => {
      if (existing.has(p.path)) return { type: 'file', size: 1, mtimeMs: 0, atimeMs: 0 };
      throw fsError('not_found');
    };
    const progress: [number, number][] = [];
    expect(await remote.upload(local, '/up', (d, t) => progress.push([d, t]))).toBe('/up/r(2).txt');
    expect(fake.methods()).toEqual(['fs.mkdir', 'fs.stat', 'fs.stat', 'fs.stat', 'fs.upload']);
    expect(fake.uploads).toEqual([{ path: '/up/r(2).txt', overwrite: false, bytes: Buffer.from('hello') }]);
    expect(progress).toEqual([[5, 5]]);
  });

  it('upload 时名字被别人抢先占了（exists），换名字重试', async () => {
    const { fake, remote } = make();
    const local = path.join(dir, 'r.txt');
    writeFileSync(local, 'x');
    const existing = new Set<string>();
    fake.handlers['fs.mkdir'] = () => ({});
    fake.handlers['fs.stat'] = (p: { path: string }) => {
      if (existing.has(p.path)) return { type: 'file', size: 1, mtimeMs: 0, atimeMs: 0 };
      throw fsError('not_found');
    };
    fake.handlers['fs.upload'] = (p: { path: string }) => {
      if (!existing.has(p.path)) {
        existing.add(p.path);
        if (p.path === '/up/r.txt') throw fsError('exists');
      }
    };
    expect(await remote.upload(local, '/up')).toBe('/up/r(1).txt');
  });

  it('上传在打开阶段失败：本地文件的流被关掉，不留着文件句柄', async () => {
    const { fake, remote } = make();
    const local = path.join(dir, 'r.txt');
    writeFileSync(local, 'x');
    fake.handlers['fs.upload.open'] = () => {
      throw fsError('io');
    };
    await expect(remote.uploadFile(local, '/up/r.txt')).rejects.toThrow();
    expect(fake.uploadSources).toHaveLength(1);
    expect((fake.uploadSources[0] as Readable).destroyed).toBe(true);
  });

  it('VM 那边还在打开时本地文件打不开：上传报失败，不变成未捕获的异常', async () => {
    const { fake, remote } = make();
    const local = path.join(dir, 'gone.txt');
    writeFileSync(local, 'x');
    fake.handlers['fs.upload.open'] = async () => {
      // 替身在 put 同步调用 upload 时就走到这里，本地流还没开始打开：此时删掉文件，等流报出打开失败再让 VM 那边"打开成功"。
      // 只看 errored，不挂 error 监听：挂了就替被测代码挡住了未捕获的异常
      const src = fake.uploadSources[0] as Readable;
      rmSync(local);
      while (src.errored === null) await new Promise((resolve) => setTimeout(resolve, 5));
    };
    await expect(remote.uploadFile(local, '/up/gone.txt')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(fake.uploads).toHaveLength(0);
  });

  it('上传成功后本地文件的流也已关掉', async () => {
    const { fake, remote } = make();
    const local = path.join(dir, 'r.txt');
    writeFileSync(local, 'x');
    await remote.uploadFile(local, '/up/r.txt');
    expect((fake.uploadSources[0] as Readable).destroyed).toBe(true);
  });

  it('stat 的其他错误不当成"不存在"', async () => {
    const { fake, remote } = make();
    const local = path.join(dir, 'r.txt');
    writeFileSync(local, 'x');
    fake.handlers['fs.mkdir'] = () => ({});
    fake.handlers['fs.stat'] = () => {
      throw fsError('permission_denied');
    };
    await expect(remote.upload(local, '/up')).rejects.toThrow('permission_denied');
    expect(fake.uploads).toEqual([]);
  });

  it('uploadFile 覆盖写到给定路径', async () => {
    const { fake, remote } = make();
    const local = path.join(dir, 's.md');
    writeFileSync(local, 'skill');
    await remote.uploadFile(local, '/home/u/.claude/skills/s.md');
    expect(fake.uploads).toEqual([{ path: '/home/u/.claude/skills/s.md', overwrite: true, bytes: Buffer.from('skill') }]);
  });
});

describe('下载', () => {
  it('download 映射到 fs.download，写到本机并报进度', async () => {
    const { fake, remote } = make();
    fake.downloads['/w/a.txt'] = Buffer.from('content');
    const local = path.join(dir, 'a.txt');
    const progress: [number, number][] = [];
    await remote.download('/w/a.txt', local, (d, t) => progress.push([d, t]));
    expect(readFileSync(local, 'utf8')).toBe('content');
    expect(progress.at(-1)).toEqual([7, 7]);
  });

  it('本机不能用的文件名：下载前就报错，不发请求，不写文件', async () => {
    const { fake, remote } = make();
    fake.downloads['/w/a:b.txt'] = Buffer.from('x');
    const local = path.join(dir, 'out.txt');
    await expect(remote.download('/w/a:b.txt', local)).rejects.toBeInstanceOf(UnusableLocalNameError);
    expect(fake.calls).toEqual([]);
    expect(existsSync(local)).toBe(false);
  });

  it('assertUsableLocalName：按 VM 上的文件名查，不发请求（弹保存框之前用）', () => {
    const { fake, remote } = make();
    expect(() => remote.assertUsableLocalName('/w/con.txt')).toThrow(UnusableLocalNameError);
    expect(() => remote.assertUsableLocalName('/w/a:b.txt')).toThrow('文件名「a:b.txt」在这台电脑上不能用');
    expect(() => remote.assertUsableLocalName('/w/ok.txt')).not.toThrow();
    expect(fake.calls).toEqual([]);
  });

  it('下载中途出错时删掉写了一半的文件', async () => {
    const { fake, remote } = make();
    fake.downloads['/w/a.txt'] = new Error('closed');
    const local = path.join(dir, 'a.txt');
    await expect(remote.download('/w/a.txt', local)).rejects.toThrow('closed');
    expect(existsSync(local)).toBe(false);
  });

  it('downloadDir 有任何一个名字不能用就一个文件也不写', async () => {
    const { fake, remote } = make();
    const tree: Record<string, unknown[]> = {
      '/r': [
        { name: 'ok.txt', type: 'file', size: 1, mtimeMs: 0, atimeMs: 0 },
        { name: 'sub', type: 'dir', size: 0, mtimeMs: 0, atimeMs: 0 },
      ],
      '/r/sub': [{ name: 'CON', type: 'file', size: 1, mtimeMs: 0, atimeMs: 0 }],
    };
    fake.handlers['fs.list'] = (p: { path: string }) => ({ entries: tree[p.path], truncated: false, omitted: 0 });
    fake.downloads['/r/ok.txt'] = Buffer.from('1');
    const out = path.join(dir, 'out');
    await expect(remote.downloadDir('/r', out)).rejects.toBeInstanceOf(UnusableLocalNameError);
    expect(fake.methods()).not.toContain('fs.download');
    expect(existsSync(out)).toBe(false);
  });

  it('downloadDir 把整个目录下到本机', async () => {
    const { fake, remote } = make();
    const tree: Record<string, unknown[]> = {
      '/r': [
        { name: 'a.txt', type: 'file', size: 2, mtimeMs: 0, atimeMs: 0 },
        { name: 'sub', type: 'dir', size: 0, mtimeMs: 0, atimeMs: 0 },
      ],
      '/r/sub': [{ name: 'b.txt', type: 'file', size: 3, mtimeMs: 0, atimeMs: 0 }],
    };
    fake.handlers['fs.list'] = (p: { path: string }) => ({ entries: tree[p.path], truncated: false, omitted: 0 });
    fake.downloads['/r/a.txt'] = Buffer.from('aa');
    fake.downloads['/r/sub/b.txt'] = Buffer.from('bbb');
    const out = path.join(dir, 'out');
    expect(await remote.downloadDir('/r', out)).toEqual({ files: 2, bytes: 5 });
    expect(readFileSync(path.join(out, 'sub', 'b.txt'), 'utf8')).toBe('bbb');
    expect(readdirSync(out).sort()).toEqual(['a.txt', 'sub']);
  });
});

describe('连接状态', () => {
  it('跟着客户端的状态变化发 state；退出登录后为 closed', async () => {
    const { fake, remote } = make();
    expect(remote.state).toBe('connected');
    const seen: string[] = [];
    remote.on('state', (s: { state: string }) => seen.push(s.state));
    fake.emit({ type: 'disconnected' } as ClientStatus);
    expect(seen.length).toBeGreaterThan(0);
    await remote.disconnect();
    expect(fake.closed).toBe(true);
    expect(remote.state).toBe('closed');
    // 旧客户端的状态不再影响
    const before = seen.length;
    fake.emit({ type: 'connected' } as ClientStatus);
    expect(seen.length).toBe(before);
  });
});

describe('CLAUDE_PATH_PREFIX', () => {
  it('把 ~/.local/bin 和 ~/.npm-global/bin 放到 PATH 前面，不读 ~/.claude-env', () => {
    expect(CLAUDE_PATH_PREFIX).toBe('export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:$PATH"');
    expect(CLAUDE_PATH_PREFIX).not.toContain('claude-env');
  });
});
