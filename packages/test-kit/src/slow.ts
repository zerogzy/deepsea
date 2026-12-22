// 慢的对端（p1b-files-and-streams design.md 决策 15）：反复暂停、恢复测试连接底层的 socket，模拟慢链路。
//
// 暂停期间 ws 收不到数据，内核接收缓冲填满后 TCP 背压挡住发送方，发送方的数据积在它自己的进程里
// （和 P0 send-buffer 场景测试的做法相同）。恢复后照常读。读的平均速度大致按 resumeMs / (resumeMs + pauseMs) 降低，
// 具体速度取决于内核缓冲，测试里不要按它算精确的吞吐，断言前先确认前提（例如积压确实超过了阈值）。
import type { Socket } from 'node:net';
import type { TestConnection } from './gateway.ts';

export interface ReadSlowlyOptions {
  /** 每轮恢复读取的毫秒数。 */
  resumeMs: number;
  /** 每轮暂停读取的毫秒数。 */
  pauseMs: number;
}

/** 测试连接底层的 socket（ws 的私有字段 _socket）。 */
export function underlyingSocket(conn: TestConnection): Socket {
  const s = (conn.ws as unknown as { _socket?: Socket | null })._socket;
  if (s === undefined || s === null) throw new Error('test connection has no underlying socket');
  return s;
}

/**
 * 开始慢读：先暂停 pauseMs，再恢复 resumeMs，如此反复。返回停止函数：调用后恢复正常读取，可以重复调用。
 * resumeMs、pauseMs 必须是正数。
 */
export function readSlowly(conn: TestConnection, options: ReadSlowlyOptions): () => void {
  const { resumeMs, pauseMs } = options;
  if (!(resumeMs > 0) || !(pauseMs > 0)) throw new RangeError('resumeMs and pauseMs must be positive');
  const sock = underlyingSocket(conn);
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const pause = (): void => {
    if (stopped) return;
    sock.pause();
    timer = setTimeout(resume, pauseMs);
  };
  const resume = (): void => {
    if (stopped) return;
    sock.resume();
    timer = setTimeout(pause, resumeMs);
  };
  pause();
  return () => {
    if (stopped) return;
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    sock.resume();
  };
}
