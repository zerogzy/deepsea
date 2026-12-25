// exec.stream RPC（规格 agent-exec「流式执行命令」「流式执行的超时」，p1b-files-and-streams design.md 决策 5）。
//
// - 启动方式和 exec 相同（exec.ts）：`<shell> <shellArgs...> <command>`，命令作为单个参数；Linux 上自成进程组。
//   cwd 不存在或不是目录、shell 启动失败：抛 RpcFailure(EXEC_FAILED)，打开的 RPC 失败，不发流帧。
// - stdin 写入后关闭；没给时立即关闭。
// - stdout、stderr 的数据交给 stream.write（stderr 用 DATA_STDERR），两路共用一个流的额度；write 没完成时
//   暂停读对应的管道，子进程写满管道后自然停下。不设总量上限。
// - 结束：进程退出、两路管道都读完、数据都发出去之后，stream.end({exitCode, signal, timedOut})。
// - timeoutMs：不给就不超时；给了的话到时向整个进程组发 SIGKILL，送完已产生的输出，END 的 timedOut 为 true。
//   还拿着管道的孤儿进程：管道空闲 1 秒、或者超时 10 秒后断开管道（见 PIPE_FALLBACK_MS、PIPE_HARD_LIMIT_MS）。
// - 取消、使用端断开、和管理端断开、违规（stream 的收尾回调）：向整个进程组发 SIGKILL，进程结束后只收尾，
//   不再发帧（终止帧由 StreamManager 发）。
// - 打开时被取消（打开中收到 CANCEL）：进程已经启动的，结束它，RPC 以 CANCELLED 失败。
// 返回 {}：打开成功。
import { spawn } from 'node:child_process';
import type { Readable } from 'node:stream';
import { stat } from 'node:fs/promises';
import os from 'node:os';
import { rpcError } from '@deepsea/protocol';
import type { ParamsOf, ResultOf } from '@deepsea/protocol';
import { RpcFailure } from './connection.ts';
import type { ExecOptions } from './exec.ts';
import type { StreamHandle } from './streams.ts';

export type ExecStreamOptions = Pick<ExecOptions, 'shell' | 'shellArgs' | 'env'>;

/**
 * Windows 上只能结束 shell 本身，留下的子进程（或 Linux 上自己 setsid 逃出进程组的）可能还拿着管道；超时后管道
 * 空闲这么久就直接断开（同 exec.ts）。"空闲"指没有正在发的数据、也没读到新数据：等额度、等积压下降期间不计时，
 * 免得丢掉已经产生、还没送完的输出（统一审查第 1 轮 F-agent-1）。
 */
const PIPE_FALLBACK_MS = 1000;
/** 超时后不论管道是否空闲，最多再等这么久就断开：一直在写的孤儿进程不能让流永远不结束（统一审查第 2 轮 F2-server-1、S2-1）。 */
const PIPE_HARD_LIMIT_MS = 10_000;

/** 打开一个执行流。stream 是处理函数一开始就登记好的流（方向 'out'）。 */
export async function runExecStream(
  params: ParamsOf<'exec.stream'>,
  stream: StreamHandle,
  options: ExecStreamOptions,
): Promise<ResultOf<'exec.stream'>> {
  const cwd = params.cwd ?? os.homedir();
  try {
    if (!(await stat(cwd)).isDirectory()) throw new Error('not a directory');
  } catch {
    // 不回显路径
    throw new RpcFailure(rpcError('EXEC_FAILED', 'cwd does not exist or is not a directory'));
  }
  // 查 cwd 期间被取消了就不启动
  stream.throwIfCancelled();

  const useGroup = process.platform !== 'win32';
  // 命令作为单个参数交给 shell，不经过任何拼接；Linux 上自成进程组，结束时整组结束
  const child = spawn(options.shell, [...(options.shellArgs ?? ['-lc']), params.command], {
    cwd,
    ...(options.env === undefined ? {} : { env: options.env }),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: useGroup,
    windowsHide: true,
  });
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', () => reject(new RpcFailure(rpcError('EXEC_FAILED', 'failed to start shell'))));
  });

  const kill = (): void => {
    try {
      if (useGroup && child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      else child.kill('SIGKILL');
    } catch {
      // 进程（组）已经不在了
    }
  };
  let timer: NodeJS.Timeout | undefined;
  let fallback: NodeJS.Timeout | undefined;
  let hardLimit: NodeJS.Timeout | undefined;
  const clearTimers = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    if (fallback !== undefined) clearTimeout(fallback);
    if (hardLimit !== undefined) clearTimeout(hardLimit);
  };
  const destroyPipes = (): void => {
    child.stdout?.destroy();
    child.stderr?.destroy();
  };
  // 取消、违规、使用端断开、和管理端断开：结束整个进程组，丢掉管道，不再发帧（终止帧由 StreamManager 负责）
  stream.onAbort(() => {
    clearTimers();
    kill();
    destroyPipes();
  });
  // 启动期间被取消：上面的收尾回调已经结束了进程，打开的 RPC 以 CANCELLED 失败
  stream.throwIfCancelled();

  let timedOut = false;
  /** 交给 stream.write、还没发完的块数。 */
  let writing = 0;
  let closed = false;
  const disarmFallback = (): void => {
    if (fallback !== undefined) clearTimeout(fallback);
    fallback = undefined;
  };
  /** 超时后管道空闲时开始计时（见 PIPE_FALLBACK_MS）。 */
  const armFallback = (): void => {
    disarmFallback();
    if (!timedOut || writing > 0 || closed) return;
    fallback = setTimeout(destroyPipes, PIPE_FALLBACK_MS);
  };
  if (params.timeoutMs !== undefined) {
    timer = setTimeout(() => {
      timedOut = true;
      kill();
      hardLimit = setTimeout(destroyPipes, PIPE_HARD_LIMIT_MS);
      armFallback();
    }, params.timeoutMs);
  }

  // 一路输出：读到一块就暂停这个管道，发完再接着读；两路共用这个流的额度
  const pump = (pipe: Readable, stderr: boolean): void => {
    pipe.on('data', (chunk: Buffer) => {
      pipe.pause();
      writing++;
      disarmFallback();
      void stream.write(chunk, { stderr }).then((ok) => {
        writing--;
        if (!ok) return;
        pipe.resume();
        armFallback();
      });
    });
    pipe.on('error', () => {
      // 管道被 destroy 时的错误，忽略
    });
  };
  pump(child.stdout!, false);
  pump(child.stderr!, true);
  child.stdin!.on('error', () => {
    // 命令不读 stdin 就退出时写入会 EPIPE，忽略
  });
  child.stdin!.end(params.stdin ?? '');

  // 进程退出、两路管道都读完后发 END；END 排在已经交给 write 的数据之后
  child.on('close', (code, signal) => {
    closed = true;
    clearTimers();
    if (stream.ended) return;
    void stream.end({ exitCode: code, signal: code === null ? (signal ?? null) : null, timedOut });
  });
  return {};
}
