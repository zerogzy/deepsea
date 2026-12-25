// 流式执行超时后，已经产生、因流控还没送出的输出要送完（规格 agent-exec「流式执行的超时」；统一审查第 1 轮 F-agent-1）。
// 只在 Linux 上跑：要确定地让数据停在管道里——命令先写满一个额度窗口（512 KiB），使用端不补额度，中转端停下不读管道；
// 再多写的 105000 字节由中转端读到、还没发出的一块（64 KiB）和管道（64 KiB）装下，写的一方不阻塞，在超时被结束之前已经全部
// 写完（命令写完后建一个标记文件，测试以它为前提）。Windows 上管道缓冲
// 更小，写的一方可能阻塞，被结束后数据本来就没产生。
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { STREAM_WINDOW_BYTES, parseStreamEndPayload } from '@deepsea/protocol';
import type { AgentStreamFrame } from '@deepsea/protocol';
import { makeTempDir, testShell } from '../../packages/test-kit/src/index.ts';
import { runExecStream } from '../src/exec-stream.ts';
import { StreamManager } from '../src/streams.ts';

const dirs: string[] = [];
const pidFiles: string[] = [];
afterEach(() => {
  // 只结束测试自己起的孤儿进程（按它写下的 PID）
  for (const f of pidFiles.splice(0)) {
    try {
      const pid = Number(readFileSync(f, 'utf8').trim());
      // 0、负数会打到整个进程组，只认正常的 PID（统一审查第 3 轮 F3-1、S3-1）
      if (Number.isInteger(pid) && pid > 1) process.kill(pid, 'SIGKILL');
    } catch {
      // 已经因管道断开退出了（PID 文件先写临时文件再改名，读不到写了一半的内容，不会 kill(0)）
    }
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** 跑一个流，断言管道里已经产生的输出全部送到。 */
async function runOnce(): Promise<void> {
  const frames: AgentStreamFrame[] = [];
  const m = new StreamManager({
    send: (f) => {
      frames.push(f);
      return true;
    },
    backlog: () => 0,
  });
  const sentBytes = (): number => frames.reduce((n, f) => n + (f.op === 'data' ? f.data.byteLength : 0), 0);
  const total = STREAM_WINDOW_BYTES + 105000;
  const dir = makeTempDir('execto');
  dirs.push(dir);
  const marker = path.join(dir, 'written');
  const h = m.register('c1', 1, 'out');
  const sh = testShell();
  const command = `head -c ${total} /dev/zero && : > '${marker}'; sleep 5`;
  expect(await runExecStream({ streamId: 1, command, timeoutMs: 800 }, h, { shell: sh.path, shellArgs: sh.args })).toEqual({});
  m.opened('c1', 1);
  // 超时（0.8 秒）之后再过 2 秒多（超过 1 秒的兜底）才补额度
  await new Promise((r) => setTimeout(r, 3000));
  // 前提：命令在被结束之前已经写完了全部输出；发满了一个窗口就停下，还有数据没发
  expect(existsSync(marker), '命令在超时之前没写完，输入不符合场景').toBe(true);
  expect(sentBytes()).toBe(STREAM_WINDOW_BYTES);
  let credited = 0;
  const deadline = Date.now() + 5000;
  while (!frames.some((f) => f.op === 'end' || f.op === 'error') && Date.now() < deadline) {
    const grant = sentBytes() - credited;
    if (grant > 0) {
      m.handleFrame({ cid: 'c1', op: 'credit', streamId: 1, credit: grant });
      credited += grant;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  expect(sentBytes()).toBe(total);
  const end = frames.find((f) => f.op === 'end');
  expect(end, JSON.stringify(frames.map((f) => f.op))).toBeDefined();
  expect(parseStreamEndPayload((end as { payload: Uint8Array }).payload)).toMatchObject({ ok: true, value: { timedOut: true } });
}

test('超时之后过了不止 1 秒才补额度：管道里已经产生的输出全部送到，END 的 timedOut 为 true', async () => {
  // 数据有没有停在管道里取决于读的时机，同时跑 3 个流，修复前至少一个会少数据的机会更大
  await Promise.all([runOnce(), runOnce(), runOnce()]);
}, 30_000);

// 统一审查第 2 轮 F2-server-1、S2-1（design.md 决策 5「超时后的兜底」）
test('超时后有逃出进程组的孤儿一直在写：超时 10 秒后断开管道，流以 timedOut 结束', async () => {
  const frames: AgentStreamFrame[] = [];
  const m = new StreamManager({
    send: (f) => {
      frames.push(f);
      return true;
    },
    backlog: () => 0,
  });
  const dir = makeTempDir('execorphan');
  dirs.push(dir);
  const pidFile = path.join(dir, 'pid');
  pidFiles.push(pidFile);
  const h = m.register('c1', 1, 'out');
  const sh = testShell();
  // setsid 让孤儿自成会话、不在命令的进程组里，SIGKILL 杀不到它；它每 50 ms 写一行，拿着 stdout
  const command = `setsid sh -c 'echo $$ > "${pidFile}.tmp" && mv "${pidFile}.tmp" "${pidFile}"; while :; do echo x; sleep 0.05; done' & sleep 100`;
  const startedAt = Date.now();
  expect(await runExecStream({ streamId: 1, command, timeoutMs: 500 }, h, { shell: sh.path, shellArgs: sh.args })).toEqual({});
  m.opened('c1', 1);
  let credited = 0;
  let dataAfterTimeout = false;
  const deadline = startedAt + 20_000;
  const sentBytes = (): number => frames.reduce((n, f) => n + (f.op === 'data' ? f.data.byteLength : 0), 0);
  while (!frames.some((f) => f.op === 'end' || f.op === 'error') && Date.now() < deadline) {
    const grant = sentBytes() - credited;
    if (grant > 0) {
      m.handleFrame({ cid: 'c1', op: 'credit', streamId: 1, credit: grant });
      credited += grant;
      if (Date.now() - startedAt > 2000) dataAfterTimeout = true;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  const elapsed = Date.now() - startedAt;
  // 前提：孤儿确实活过了超时，并且超时之后还一直有输出（只靠空闲 1 秒的兜底断不开）
  expect(existsSync(pidFile), '孤儿进程没起来，输入不符合场景').toBe(true);
  expect(dataAfterTimeout, '超时之后没有持续的输出，输入不符合场景').toBe(true);
  const end = frames.find((f) => f.op === 'end');
  expect(end, `${elapsed} ms: ${JSON.stringify(frames.slice(-3).map((f) => f.op))}`).toBeDefined();
  expect(parseStreamEndPayload((end as { payload: Uint8Array }).payload)).toMatchObject({ ok: true, value: { timedOut: true } });
  expect(elapsed).toBeGreaterThanOrEqual(10_000);
}, 30_000);
