// agent-exec 场景测试共用的小工具。只用 exec.ts、connection.ts 的接口定义和 test-kit。
import { expect } from 'vitest';
import type { ExecResult, ParamsOf } from '@deepsea/protocol';
import { MAX_ID_LENGTH } from '@deepsea/protocol';
import { RpcFailure } from '../../../src/connection.ts';
import { runExec } from '../../../src/exec.ts';
import type { ExecOptions } from '../../../src/exec.ts';
import { testShell } from '../../../../packages/test-kit/src/index.ts';

/** 用本机测试 shell 执行（宿主机是 Git Bash 加 -c，Linux 是 /bin/bash 加 -lc）。 */
export function execWithTestShell(
  params: ParamsOf<'exec'>,
  extra: Omit<ExecOptions, 'shell' | 'shellArgs'> = {},
): Promise<ExecResult> {
  const sh = testShell();
  return runExec(params, { shell: sh.path, shellArgs: sh.args, ...extra });
}

/** 断言 promise 被拒绝，错误是 RpcFailure 且错误码是 EXEC_FAILED。返回这个错误，便于继续断言。 */
export async function expectExecFailed(p: Promise<unknown>): Promise<RpcFailure> {
  const outcome = await p.then(
    (value) => ({ ok: true as const, value }),
    (err: unknown) => ({ ok: false as const, err }),
  );
  expect(outcome.ok, '应当被拒绝，实际成功返回').toBe(false);
  const err = (outcome as { ok: false; err: unknown }).err;
  expect(err).toBeInstanceOf(RpcFailure);
  expect((err as RpcFailure).error.code).toBe('EXEC_FAILED');
  return err as RpcFailure;
}

export function utf8Bytes(s: string): number {
  return Buffer.byteLength(s, 'utf8');
}

/** 中转端发出的响应帧按最长请求 ID 编码后的字节数（design.md 决策 10，exec.ts 注释里的帧形状）。 */
export function responseFrameBytes(result: ExecResult): number {
  return utf8Bytes(JSON.stringify({ ch: 'rpc', id: 'a'.repeat(MAX_ID_LENGTH), result }));
}
