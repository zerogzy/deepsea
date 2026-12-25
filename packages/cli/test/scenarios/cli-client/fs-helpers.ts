// 文件和流式执行场景测试共用的小工具（不是测试文件）。
//
// - 远端和本地的文件都放在 makeTempDir 建的临时目录（deepsea-test- 前缀）里的子目录 work：makeTempDir 会在目录里
//   放一个 PID 文件，用子目录才能断言"目录里没有别的文件"（没有留下临时文件）。
// - 测试中转端跑在测试进程里，"远端"就是本机：中转端的 homeDir 指到远端的临时目录，远端路径用正斜杠的绝对路径，
//   在宿主机和 Linux 上都能用（Windows 上 Node 认正斜杠），最后一段按 / 分隔取得。
import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { makeTempDir } from '../../../../test-kit/src/index.ts';
import type { TcpProxy } from '../../../../test-kit/src/index.ts';

/** 新的空目录（临时目录里的 work 子目录）。 */
export function workDir(label: string): string {
  const dir = path.join(makeTempDir(label), 'work');
  mkdirSync(dir);
  return dir;
}

/** 本机路径写成正斜杠，作为远端路径传给 CLI。 */
export function remotePath(p: string): string {
  return p.replace(/\\/g, '/');
}

/** 写一个随机内容的文件，返回内容。 */
export function writeRandomFile(file: string, bytes: number): Buffer {
  const data = randomBytes(bytes);
  writeFileSync(file, data);
  return data;
}

/** 目录里的名字，排好序。 */
export function names(dir: string): string[] {
  return readdirSync(dir).sort();
}

export const MiB = 1024 * 1024;

/**
 * 可以"卡住"中转端到管理端方向的 TCP 代理（端口由系统分配），实现 test-kit 的 TcpProxy 接口，交给 startTestAgent 的 via。
 * - upstreamBytes()：已经从中转端转发到管理端的字节数；
 * - holdAfter(n)：从中转端转发到管理端的字节数达到 n 之后不再转发（暂停读中转端那一侧的 socket），
 *   用来让下载确定地停在中途；
 * - release()：取消 holdAfter，把卡住期间攒下的数据按顺序转发出去，恢复读中转端那一侧；
 * - dropAll()：断开所有连接（中转端离线）。
 */
export interface GateProxy extends TcpProxy {
  upstreamBytes(): number;
  holdAfter(limit: number): void;
  /** 是否已经因为 holdAfter 卡住。 */
  holding(): boolean;
  release(): void;
}

export async function startGateProxy(targetPort: number): Promise<GateProxy> {
  let forwarded = 0;
  let limit: number | undefined;
  let held = false;
  let blackholed = false;
  const pairs = new Set<[net.Socket, net.Socket]>();
  /** 每条连接卡住时的放行函数：转发攒下的数据，恢复读。 */
  const releasers = new Set<() => void>();
  const server = net.createServer((inbound) => {
    const outbound = net.connect(targetPort, '127.0.0.1');
    const pair: [net.Socket, net.Socket] = [inbound, outbound];
    pairs.add(pair);
    const pending: Buffer[] = [];
    const releaser = (): void => {
      for (const d of pending.splice(0)) {
        forwarded += d.length;
        outbound.write(d);
      }
      inbound.resume();
    };
    releasers.add(releaser);
    const cleanup = (): void => {
      pairs.delete(pair);
      releasers.delete(releaser);
      inbound.destroy();
      outbound.destroy();
    };
    inbound.on('data', (d: Buffer) => {
      if (blackholed) return;
      if (held || (limit !== undefined && forwarded >= limit)) {
        held = true;
        pending.push(d);
        inbound.pause();
        return;
      }
      forwarded += d.length;
      outbound.write(d);
    });
    outbound.on('data', (d: Buffer) => {
      if (!blackholed) inbound.write(d);
    });
    inbound.on('end', () => outbound.end());
    outbound.on('end', () => inbound.end());
    inbound.on('error', cleanup);
    outbound.on('error', cleanup);
    inbound.on('close', cleanup);
    outbound.on('close', cleanup);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  const dropAll = (): void => {
    for (const [a, b] of [...pairs]) {
      a.destroy();
      b.destroy();
    }
    pairs.clear();
  };
  return {
    port,
    connections: () => pairs.size,
    blackhole: () => {
      blackholed = true;
    },
    restore: () => {
      blackholed = false;
    },
    dropAll,
    upstreamBytes: () => forwarded,
    holdAfter: (n: number) => {
      limit = n;
    },
    holding: () => held,
    release: () => {
      limit = undefined;
      held = false;
      for (const r of [...releasers]) r();
    },
    async close() {
      dropAll();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
