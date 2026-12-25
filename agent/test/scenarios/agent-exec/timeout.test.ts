// 场景测试：agent-exec / 命令超时后整组结束。
// "子进程一并结束"依赖 Linux 进程组，放在 timeout.linux.test.ts；这里只测和平台无关的部分。
import { beforeEach, describe, expect, test } from 'vitest';
import { decodeAtAgent, EXEC_DEFAULT_TIMEOUT_MS, EXEC_MAX_TIMEOUT_MS, FORWARDED_FRAME_MAX_BYTES, parseParams } from '@deepsea/protocol';
import { makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import { execWithTestShell } from './helpers.ts';

let dir: string;
beforeEach(() => {
  dir = makeTempDir('agentexec');
});

describe('agent-exec / 命令超时后整组结束', () => {
  test('agent-exec / 命令超时后整组结束 / 命令超时（宿主机，不检查子进程）：约 0.5 秒返回 timedOut，带超时前的输出', async () => {
    // 只用 bash 内建命令空转，不启动子进程：Windows 上超时只结束 shell 本身（design.md 决策 10），
    // 有子进程会留在宿主机上。$SECONDS 限制空转最多 30 秒，即使没被结束也会自己退出。
    const command = 'echo before; echo early >&2; while [ $SECONDS -lt 30 ]; do :; done; echo after';
    const start = Date.now();
    const r = await execWithTestShell({ command, cwd: dir, timeoutMs: 500 });
    const elapsed = Date.now() - start;

    expect(r.timedOut).toBe(true);
    expect(r.stdout).toBe('before\n');
    expect(r.stderr).toBe('early\n');
    expect(elapsed).toBeGreaterThanOrEqual(450);
    expect(elapsed).toBeLessThan(3000);
  });

  test('agent-exec / 命令超时后整组结束（补充）：没超时的命令 timedOut 为 false', async () => {
    const r = await execWithTestShell({ command: 'echo quick', cwd: dir, timeoutMs: 5000 });
    expect(r.timedOut).toBe(false);
    expect(r.stdout).toBe('quick\n');
  });

  test('agent-exec / 命令超时后整组结束（补充）：timeoutMs 默认 60 秒、最大 10 分钟', () => {
    expect(EXEC_DEFAULT_TIMEOUT_MS).toBe(60_000);
    expect(EXEC_MAX_TIMEOUT_MS).toBe(10 * 60_000);
  });

  test('agent-exec / 命令超时后整组结束（规则）：timeoutMs 超出最大值返回 BAD_REQUEST', () => {
    const over = parseParams('exec', { command: 'echo hi', timeoutMs: EXEC_MAX_TIMEOUT_MS + 1 });
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.error.code).toBe('BAD_REQUEST');

    const atMax = parseParams('exec', { command: 'echo hi', timeoutMs: EXEC_MAX_TIMEOUT_MS });
    expect(atMax.ok).toBe(true);
  });

  test('agent-exec / 命令超时后整组结束（规则）：经管理端转发来的 exec 请求 timeoutMs 超出最大值时，解码阶段即回 BAD_REQUEST', () => {
    const raw = JSON.stringify({
      ch: 'rpc',
      id: 'r1',
      cid: 'c1',
      method: 'exec',
      params: { command: 'echo hi', timeoutMs: EXEC_MAX_TIMEOUT_MS + 1 },
    });
    const decoded = decodeAtAgent({ data: raw, binary: false }, { maxBytes: FORWARDED_FRAME_MAX_BYTES });
    // 参数不合法的请求回错误给请求方，而不是当作合法请求交给 runExec。
    expect(decoded.kind).toBe('reply');
    if (decoded.kind === 'reply') {
      expect(decoded.id).toBe('r1');
      expect(decoded.error.code).toBe('BAD_REQUEST');
    }
  });
});
