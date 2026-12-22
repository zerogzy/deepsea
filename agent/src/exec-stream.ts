// exec.stream RPC（规格 agent-exec「流式执行命令」「流式执行的超时」，p1b-files-and-streams design.md 决策 5）。
//
// - 启动方式和 exec 相同（exec.ts）：`<shell> <shellArgs...> <command>`，命令作为单个参数；Linux 上自成进程组。
//   cwd 不存在或不是目录、shell 启动失败：抛 RpcFailure(EXEC_FAILED)，打开的 RPC 失败，不发流帧。
// - stdin 写入后关闭；没给时立即关闭。
// - stdout、stderr 的数据交给 stream.write（stderr 用 DATA_STDERR），两路共用一个流的额度；write 没完成时
//   暂停读对应的管道，子进程写满管道后自然停下。不设总量上限。
// - 结束：进程退出、两路管道都读完、数据都发出去之后，stream.end({exitCode, signal, timedOut})。
// - timeoutMs：不给就不超时；给了的话到时向整个进程组发 SIGKILL，送完已产生的输出，END 的 timedOut 为 true。
// - 取消、使用端断开、和管理端断开、违规（stream 的收尾回调）：向整个进程组发 SIGKILL，进程结束后只收尾，
//   不再发帧（终止帧由 StreamManager 发）。
// - 打开时被取消（打开中收到 CANCEL）：进程已经启动的，结束它，RPC 以 CANCELLED 失败。
// 返回 {}：打开成功。
import type { ParamsOf, ResultOf } from '@moor/protocol';
import type { ExecOptions } from './exec.ts';
import type { StreamHandle } from './streams.ts';

export type ExecStreamOptions = Pick<ExecOptions, 'shell' | 'shellArgs'>;

/** 打开一个执行流。stream 是处理函数一开始就登记好的流（方向 'out'）。 */
export async function runExecStream(
  params: ParamsOf<'exec.stream'>,
  stream: StreamHandle,
  options: ExecStreamOptions,
): Promise<ResultOf<'exec.stream'>> {
  void params;
  void stream;
  void options;
  throw new Error('not implemented');
}
