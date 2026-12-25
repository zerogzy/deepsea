// 镜像构建一个阶段的 Hyper-V 实现（p3a-vm-infra design.md 决策 7）。
//
// 1. runner 的 createBuildVm：第二代 VM 接 Default Switch，工作盘 `<workDir>\disk.vhdx`（第一阶段新建空盘，
//    第二阶段以 parentDisk 为父盘的差分盘），依次挂上 dvds，从第一张 DVD 启动；COM1 接命名管道
//    `\\.\pipe\deepsea-build-<VM 名>`。然后 startVm。
// 2. 连上串口管道（Hyper-V 在 VM 运行时才建管道，连不上就重试），全部输出追加到 serialLog，
//    带 `DEEPSEA-BUILD ` 前缀的行（去掉前缀）收进 markers。
// 3. answerAutoinstall 时：开机 ANSWER_DELAY_MS 后（避开 grub：grub 里按 e 会进编辑），每 ANSWER_INTERVAL_MS
//    经 typeText 输入 `yes` 加回车，直到看到 doneMarker；ANSWER_WINDOW_MS 内没看到就失败。
// 4. 看到 doneMarker 后等 VM 关机（getVmState 的 state 为 "Off"）；串口出现 `DEEPSEA-BUILD failed ...` 立即失败。
//    串口断开时查状态：还在运行（重启）就重新连，每次最多连 RECONNECT_MS，连不上再查状态；
//    已经关机（Off、OffCritical）、又没看到 doneMarker 就立即失败，不等到期限。
// 5. convertVhd 把工作盘合成独立的动态盘写到 outputDisk。
// 6. 不论成败，最后 removeVm 删掉构建 VM（not_found 不算错）。工作目录由调用方删。
//
// getVmState 操作的结果约定为 `{ state: string | null }`：Hyper-V 的状态名，VM 不存在时为 null。
import { appendFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { HyperVOpError } from '../errors.ts';
import { runnerOf } from '../vms.ts';
import type { OpRunner } from '../vms.ts';
import type { StageResult, StageRunner, StageSpec } from './build.ts';

export const BUILD_SWITCH = 'Default Switch';
export const BUILD_CPUS = 2;
export const BUILD_MEMORY_MIB = 4096;
export const ANSWER_DELAY_MS = 60_000;
export const ANSWER_INTERVAL_MS = 15_000;
export const ANSWER_WINDOW_MS = 40 * 60_000;
export const ANSWER_TEXT = 'yes\r';
export const POLL_MS = 5_000;
/** 串口断开后每次重连的期限：连不上就再查一次 VM 状态。 */
export const RECONNECT_MS = 30_000;
const PREFIX = 'DEEPSEA-BUILD ';

export interface HyperVStageOptions {
  runner?: OpRunner;
  /** 连串口管道，返回可读流。默认用 net.connect 重试到 deadline。 */
  openSerial?: (pipePath: string, deadline: number) => Promise<Readable>;
  answerDelayMs?: number;
  answerIntervalMs?: number;
  answerWindowMs?: number;
  pollMs?: number;
  reconnectMs?: number;
  log?: (line: string) => void;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 默认的串口连接：管道还没建出来（ENOENT）或忙（EBUSY）就隔 1 秒重试，到 deadline 为止。 */
export async function connectPipe(pipePath: string, deadline: number): Promise<Readable> {
  for (;;) {
    try {
      return await new Promise<net.Socket>((resolve, reject) => {
        const s = net.connect(pipePath);
        s.once('connect', () => {
          s.removeListener('error', reject);
          resolve(s);
        });
        s.once('error', reject);
      });
    } catch (err) {
      if (Date.now() + 1000 > deadline) throw new Error(`cannot connect to serial pipe ${pipePath}: ${(err as Error).message}`);
      await sleep(1000);
    }
  }
}

export function serialPipeName(vmName: string): string {
  return `deepsea-build-${vmName}`;
}

/** 收串口：按行切分（\n 或 \r），带前缀的行收进 markers，原文追加到日志。 */
class SerialWatch {
  readonly markers: string[] = [];
  private buf = '';
  private waiters: (() => void)[] = [];
  closed = true;

  private readonly logFile: string;

  constructor(logFile: string) {
    this.logFile = logFile;
  }

  /** 接上一条（新的）串口流。 */
  attach(stream: Readable): void {
    this.closed = false;
    stream.on('data', (chunk: Buffer) => this.push(chunk));
    const end = () => {
      this.closed = true;
      this.wake();
    };
    stream.on('end', end);
    stream.on('close', end);
    stream.on('error', end);
  }

  push(chunk: Buffer): void {
    appendFileSync(this.logFile, chunk);
    this.buf += chunk.toString('utf8');
    // \n 和单独的 \r 都算行尾：串口会丢字节，前一行的 \n 丢了时，下一条标记仍从新的一行开始（review.md 第 49 条）。
    // \r\n 切出一个空行，没有前缀，不影响
    let i: number;
    while ((i = this.buf.search(/[\r\n]/)) >= 0) {
      const line = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 1);
      const at = line.indexOf(PREFIX);
      if (at >= 0) this.markers.push(line.slice(at + PREFIX.length).trimEnd());
    }
    if (this.buf.length > 1 << 20) this.buf = this.buf.slice(-4096);
    this.wake();
  }

  private wake(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  /** 等到有新数据、流关闭或 ms 毫秒过去。 */
  async changed(ms: number): Promise<void> {
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, Math.max(0, ms));
      this.waiters.push(() => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  failed(): string | undefined {
    return this.markers.find((m) => m === 'failed' || m.startsWith('failed '));
  }
}

export function hypervStageRunner(options: HyperVStageOptions = {}): StageRunner {
  return async (spec: StageSpec): Promise<StageResult> => {
    const run = runnerOf(options.runner === undefined ? {} : { runner: options.runner });
    const log = options.log ?? (() => {});
    const openSerial = options.openSerial ?? connectPipe;
    const answerDelay = options.answerDelayMs ?? ANSWER_DELAY_MS;
    const answerInterval = options.answerIntervalMs ?? ANSWER_INTERVAL_MS;
    const answerWindow = options.answerWindowMs ?? ANSWER_WINDOW_MS;
    const pollMs = options.pollMs ?? POLL_MS;
    const reconnectMs = options.reconnectMs ?? RECONNECT_MS;
    const start = Date.now();
    const deadline = start + spec.timeoutMs;
    const diskPath = path.win32.join(spec.workDir, 'disk.vhdx');
    const pipeName = serialPipeName(spec.vmName);
    const doneMarker = spec.doneMarker.startsWith(PREFIX) ? spec.doneMarker.slice(PREFIX.length) : spec.doneMarker;
    appendFileSync(spec.serialLog, '');
    let stream: Readable | undefined;
    try {
      await run('createBuildVm', {
        name: spec.vmName,
        vmRoot: spec.workDir,
        diskPath,
        parentDisk: spec.parentDisk,
        diskGiB: spec.diskGiB,
        dvdPaths: spec.dvds,
        pipeName,
        cpus: BUILD_CPUS,
        memoryMiB: BUILD_MEMORY_MIB,
        switchName: BUILD_SWITCH,
      });
      await run('startVm', { name: spec.vmName });
      log(`build ${spec.vmName}: started, reading serial`);
      const pipePath = `\\\\.\\pipe\\${pipeName}`;
      const serial = new SerialWatch(spec.serialLog);
      stream = await openSerial(pipePath, deadline);
      serial.attach(stream);

      // 等 doneMarker。第一阶段同时定时回答 autoinstall。
      let nextAnswer = start + answerDelay;
      const doneBy = spec.answerAutoinstall ? Math.min(deadline, start + answerWindow) : deadline;
      while (!serial.markers.includes(doneMarker)) {
        const failed = serial.failed();
        if (failed !== undefined) throw new Error(`guest reported "${failed}"`);
        const now = Date.now();
        if (now >= doneBy) {
          throw new HyperVOpError(
            'build',
            'timeout',
            spec.answerAutoinstall ? 'autoinstall did not finish within the answer window' : `no "${spec.doneMarker}" before the deadline`,
          );
        }
        if (spec.answerAutoinstall && now >= nextAnswer) {
          await run('typeText', { name: spec.vmName, text: ANSWER_TEXT });
          nextAnswer = Date.now() + answerInterval;
        }
        if (serial.closed) {
          // 管道断了：标记可能在上面等 typeText 的时候随流结束前的数据一起到了，先再看一眼
          if (serial.markers.includes(doneMarker)) continue;
          // VM 重启时管道会断，状态仍是 Running，重新连；已经关机了（安装器或脚本出错后关机）就不会再有标记，立即失败，
          // 不必等到期限。断开时可能还是 Running、随后才变 Off（审查 R2-I-1）：每次最多连 reconnectMs，连不上就再查状态
          stream.destroy();
          for (;;) {
            const r = (await run('getVmState', { name: spec.vmName })) as { state?: unknown } | null;
            if (r?.state === 'Off' || r?.state === 'OffCritical') throw new Error(`vm powered off before "${spec.doneMarker}"`);
            try {
              stream = await openSerial(pipePath, Math.min(deadline, Date.now() + reconnectMs));
              break;
            } catch (err) {
              if (Date.now() >= deadline) throw err;
            }
          }
          serial.attach(stream);
        }
        const wait = spec.answerAutoinstall ? Math.min(nextAnswer, doneBy) - Date.now() : doneBy - Date.now();
        await serial.changed(Math.min(wait, pollMs));
      }
      log(`build ${spec.vmName}: "${spec.doneMarker}" seen, waiting for power off`);

      for (;;) {
        const failed = serial.failed();
        if (failed !== undefined) throw new Error(`guest reported "${failed}"`);
        const r = (await run('getVmState', { name: spec.vmName })) as { state?: unknown } | null;
        if (r?.state === 'Off') break;
        if (Date.now() >= deadline) throw new HyperVOpError('build', 'timeout', 'vm did not power off before the deadline');
        await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
      }
      log(`build ${spec.vmName}: powered off, converting disk`);
      spec.onConvert?.();
      await run('convertVhd', { source: diskPath, dest: spec.outputDisk });
      return { markers: [...serial.markers] };
    } finally {
      stream?.destroy();
      try {
        await run('removeVm', { name: spec.vmName });
      } catch (err) {
        if (!(err instanceof HyperVOpError && err.code === 'not_found')) log(`build ${spec.vmName}: cannot remove vm: ${(err as Error).message}`);
      }
    }
  };
}
