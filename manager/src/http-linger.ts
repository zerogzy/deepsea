// 请求体超限、回 413 之后的"延迟关闭"（p2-manager 第 1 轮审查 A5；子账号接口和后台接口共用）。
//
// 413 带 connection: close 发出后，http 模块在响应写完时调 socket.destroySoon()：发出 FIN 后立即关掉句柄。
// 这时对端往往还在发请求体（分块发送、没有 Content-Length 的客户端要等收到响应才停），关掉的句柄再收到数据，
// 内核回 RST，对端可能还没读到 413 就被重置（Windows 上会丢掉已收到、没读的数据）。
// 这里把这一条连接的 destroySoon 换成：只关写方向（FIN），继续读掉对端发来的数据，对端关了或 LINGER_MS 后再销毁。
import type { Socket } from 'node:net';

/** 发出 FIN 后最多再等这么久，对端还没关就销毁。 */
export const LINGER_MS = 2000;

/** 在发出 413 之前调。 */
export function lingerOnClose(socket: Socket): void {
  socket.destroySoon = function (this: Socket): void {
    if (this.writable) this.end();
    const timer = setTimeout(() => this.destroy(), LINGER_MS);
    timer.unref();
    this.once('close', () => clearTimeout(timer));
    // 读掉对端后面发来的数据，不让它堆在缓冲区里
    this.resume();
  };
}
