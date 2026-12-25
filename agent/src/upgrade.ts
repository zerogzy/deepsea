// 中转端这一侧的升级收包（p3b-vm-access design.md 决策 9「协议」；agent-upgrade「升级包分块传给中转端并校验」）。
//
// - begin：清掉暂存目录里上次留下的 .part，开一个新的；已经有一次升级在收包或在执行时回 busy；
// - chunk：offset 必须等于已经收到的字节数（bad_offset），累计不超过 begin 报的 size（too_large）；没有 begin 回 not_started；
// - commit：核对大小和 SHA-256（bad_package，删掉收到的包），改名成 <版本>.tar，调 apply；apply 返回（脚本已经起来）就回 {}，
//   apply 失败回 script_failed；
// - abort：丢掉收到一半的包；
// - begin 之后 idleMs（默认 10 分钟）没有 commit，或者管理端连接断开，就丢掉收到一半的包。
// 写入的路径只由暂存目录和校验过的版本拼出，不含对端给的其他字符串。没给 UpgradeOptions 时四个方法都回 unsupported。

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { Hash } from 'node:crypto';
import { closeSync, openSync, readdirSync, renameSync, rmSync, writeSync } from 'node:fs';
import path from 'node:path';
import { rpcError } from '@deepsea/protocol';
import type { UpgradeBeginParams, UpgradeChunkParams, UpgradeFailReason } from '@deepsea/protocol';
import { RpcFailure } from './connection.ts';
import type { AgentLogger } from './connection.ts';

export interface UpgradeOptions {
  /** 暂存目录（镜像里是 /var/lib/deepsea/upgrade，deepsea 可写）。 */
  stagingDir: string;
  /** 交给升级脚本：脚本起来了就返回；起不来时抛错。 */
  apply(tarPath: string, version: string): Promise<void>;
  /** begin 之后多久没有 commit 就丢掉收到的部分，默认 UPGRADE_IDLE_MS。测试用短时长。 */
  idleMs?: number;
}

/** begin 之后等 commit 的时长：10 分钟。 */
export const UPGRADE_IDLE_MS = 10 * 60_000;

/** 收包期间的临时文件名（固定，不含对端给的字符串）。 */
const PART_FILE = 'incoming.part';

function fail(reason: UpgradeFailReason): RpcFailure {
  return new RpcFailure(rpcError('UPGRADE_FAILED', 'upgrade failed', { reason }));
}

interface Receiving {
  version: string;
  size: number;
  sha256: string;
  received: number;
  hash: Hash;
  fd: number;
  timer: NodeJS.Timeout;
}

/**
 * 升级收包的状态机（文件头的规则）。没给 options 时四个方法都回 unsupported。
 * 同一时间只有一次：收包期间、apply 进行中、apply 成功后 idleMs 内（升级脚本在执行，随后会重启中转端）再 begin 都回 busy。
 */
export class UpgradeReceiver {
  readonly #o: UpgradeOptions | undefined;
  readonly #log: AgentLogger | undefined;
  #rx: Receiving | undefined;
  /** apply 进行中，或 apply 成功后的这段时间。 */
  #applying = false;
  #appliedTimer: NodeJS.Timeout | undefined;

  constructor(options: UpgradeOptions | undefined, logger?: AgentLogger) {
    this.#o = options;
    this.#log = logger;
  }

  #opts(): UpgradeOptions {
    if (this.#o === undefined) throw fail('unsupported');
    return this.#o;
  }

  #idleMs(): number {
    return this.#o?.idleMs ?? UPGRADE_IDLE_MS;
  }

  begin(p: UpgradeBeginParams): Record<string, never> {
    const o = this.#opts();
    if (this.#rx !== undefined || this.#applying) throw fail('busy');
    // 上次留下的 .part（中转端在收包中途被结束）先清掉
    rmSync(path.join(o.stagingDir, PART_FILE), { force: true });
    const fd = openSync(path.join(o.stagingDir, PART_FILE), 'wx', 0o600);
    const timer = setTimeout(() => {
      this.#log?.warn('upgrade_idle_discarded', {});
      this.discard();
    }, this.#idleMs());
    timer.unref?.();
    this.#rx = { version: p.version, size: p.size, sha256: p.sha256, received: 0, hash: createHash('sha256'), fd, timer };
    this.#log?.info('upgrade_begin', { version: p.version, size: p.size });
    return {};
  }

  chunk(p: UpgradeChunkParams): { received: number } {
    this.#opts();
    const rx = this.#rx;
    if (rx === undefined) throw fail('not_started');
    if (p.offset !== rx.received) throw fail('bad_offset');
    const data = Buffer.from(p.data, 'base64');
    if (rx.received + data.length > rx.size) throw fail('too_large');
    let written = 0;
    while (written < data.length) written += writeSync(rx.fd, data, written, data.length - written);
    rx.hash.update(data);
    rx.received += data.length;
    return { received: rx.received };
  }

  async commit(): Promise<Record<string, never>> {
    const o = this.#opts();
    const rx = this.#rx;
    if (rx === undefined) throw fail('not_started');
    const ok = rx.received === rx.size && rx.hash.digest('hex') === rx.sha256;
    this.#finish(rx);
    if (!ok) {
      rmSync(path.join(o.stagingDir, PART_FILE), { force: true });
      this.#log?.warn('upgrade_bad_package', { version: rx.version });
      throw fail('bad_package');
    }
    // 路径只由暂存目录和校验过的版本拼出；暂存目录里只留这一个包
    const tarPath = path.join(o.stagingDir, `${rx.version}.tar`);
    for (const name of readdirSync(o.stagingDir)) {
      if (name.endsWith('.tar') && name !== `${rx.version}.tar`) rmSync(path.join(o.stagingDir, name), { force: true });
    }
    renameSync(path.join(o.stagingDir, PART_FILE), tarPath);
    this.#applying = true;
    try {
      await o.apply(tarPath, rx.version);
    } catch (err) {
      this.#applying = false;
      rmSync(tarPath, { force: true });
      this.#log?.error('upgrade_script_failed', { version: rx.version, errorName: err instanceof Error ? err.name : typeof err });
      throw fail('script_failed');
    }
    this.#log?.info('upgrade_applied', { version: rx.version });
    // 脚本起来了：随后它会重启中转端。这段时间内不再受理新的升级
    this.#appliedTimer = setTimeout(() => {
      this.#applying = false;
      this.#appliedTimer = undefined;
    }, this.#idleMs());
    this.#appliedTimer.unref?.();
    return {};
  }

  abort(): Record<string, never> {
    this.#opts();
    this.discard();
    return {};
  }

  /** 丢掉收到一半的包（abort、到期、管理端连接断开）。apply 之后的状态不受影响。 */
  discard(): void {
    const rx = this.#rx;
    if (rx === undefined || this.#o === undefined) return;
    this.#finish(rx);
    rmSync(path.join(this.#o.stagingDir, PART_FILE), { force: true });
  }

  #finish(rx: Receiving): void {
    clearTimeout(rx.timer);
    try {
      closeSync(rx.fd);
    } catch {
      // 已关
    }
    this.#rx = undefined;
  }

  close(): void {
    this.discard();
    if (this.#appliedTimer !== undefined) clearTimeout(this.#appliedTimer);
  }
}

/** 镜像里的升级脚本和暂存目录（决策 9）。 */
export const UPGRADE_SCRIPT = '/usr/local/sbin/deepsea-agent-upgrade';
export const UPGRADE_STAGING_DIR = '/var/lib/deepsea/upgrade';
/** 等 systemd-run 把升级脚本起来的期限。 */
export const UPGRADE_START_TIMEOUT_MS = 30_000;

/**
 * 生产用的 apply：`sudo -n systemd-run --unit=deepsea-agent-upgrade --collect <脚本> <tar> <版本>`，让脚本跑在中转端的控制组之外
 * （重启服务时不会被一起结束）。systemd-run 不带 --wait，单元起来就返回；以 0 退出算成功，否则抛错（不带命令的输出）。
 */
export function systemdRunApply(script: string = UPGRADE_SCRIPT): UpgradeOptions['apply'] {
  return (tarPath, version) =>
    new Promise<void>((resolve, reject) => {
      const child = spawn('sudo', ['-n', 'systemd-run', '--unit=deepsea-agent-upgrade', '--collect', script, tarPath, version], {
        stdio: 'ignore',
      });
      const timer = setTimeout(() => child.kill('SIGKILL'), UPGRADE_START_TIMEOUT_MS);
      child.once('error', () => {
        clearTimeout(timer);
        reject(new Error('cannot start systemd-run'));
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error('systemd-run failed'));
      });
    });
}
