// scripts/fetch-frp.ts 的主体（p3b-vm-access design.md 决策 7）：下载 frp 的 Windows 压缩包，压缩包和解出的文件各校验一次，
// 都对上才放进安装位置。测试注入下载函数、写死值和目录。
//
// - 安装位置里每个文件都在、哈希都对：什么都不做，退出 0，不下载；
// - 下载到临时文件，SHA-256 不是 expected.zip：退出 1，错误写明"压缩包校验失败"；
// - 用系统的 tar（参数数组，不经 shell）解到临时目录，每个文件的 SHA-256 再比一遍，有一个不对就退出 1、什么都不放进安装位置；
// - 都对上：先写到安装位置里的临时名再改名；
// - bestEffort：任何失败只打印一条警告，退出 0；
// - 不是 Windows：退出 0；环境变量 DEEPSEA_SKIP_FRP=1：退出 0。
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { sha256File } from '../../manager/src/hyperv/image/download.ts';
import type { Downloader } from '../../manager/src/hyperv/image/download.ts';
import { verifyBinary } from '../../manager/src/frp/binary.ts';
import type { FrpFile } from '../../manager/src/frp/binary.ts';

const execFileP = promisify(execFile);

export interface FetchFrpOptions {
  /** 安装位置（目录）。 */
  dest: string;
  url: string;
  expected: { zip: string; files: readonly FrpFile[] };
  download: Downloader;
  bestEffort?: boolean;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** tar 的路径，默认 Windows 自带的 %SystemRoot%\System32\tar.exe。 */
  tarPath?: string;
  /** 一行输出（警告、错误、结果）。 */
  log?: (line: string) => void;
}

/** 返回退出码：0 成功（或跳过、或 bestEffort 下失败），1 失败，2 用法不对。 */
export async function fetchFrp(options: FetchFrpOptions): Promise<number> {
  const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const env = options.env ?? process.env;
  if (env['DEEPSEA_SKIP_FRP'] === '1') {
    log('fetch-frp: DEEPSEA_SKIP_FRP=1，跳过');
    return 0;
  }
  if ((options.platform ?? process.platform) !== 'win32') return 0;
  try {
    await install(options, log);
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (options.bestEffort === true) {
      log(`fetch-frp: 警告：没装上 frp（${msg}）；公网入口要用时再跑一次 node scripts/fetch-frp.ts`);
      return 0;
    }
    log(`fetch-frp: ${msg}`);
    return 1;
  }
}

/** 某一步失败：消息写明是哪一步。 */
class StepError extends Error {}

async function install(options: FetchFrpOptions, log: (line: string) => void): Promise<void> {
  const { dest, expected } = options;
  // 已经装好：每个文件都在、哈希都对
  const present = await Promise.all(expected.files.map(async (f) => (await verifyBinary(path.join(dest, f.name), f.sha256)).ok));
  if (present.every(Boolean)) {
    log('fetch-frp: 已经装好，不用下载');
    return;
  }
  const work = await mkdtemp(path.join(os.tmpdir(), 'deepsea-fetch-frp-'));
  try {
    const zip = path.join(work, 'frp.zip');
    try {
      await options.download(options.url, zip);
    } catch (err) {
      throw new StepError(`下载失败：${err instanceof Error ? err.message : String(err)}`);
    }
    const zipHash = await sha256File(zip);
    if (zipHash !== expected.zip) throw new StepError(`压缩包校验失败：SHA-256 是 ${zipHash}，应为 ${expected.zip}`);
    const out = path.join(work, 'x');
    await mkdir(out);
    const tar = options.tarPath ?? path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe');
    try {
      // 参数数组，不经 shell；只取要的成员
      await execFileP(tar, ['-xf', zip, '-C', out, ...expected.files.map((f) => f.member)], { windowsHide: true });
    } catch (err) {
      throw new StepError(`解压失败：${err instanceof Error ? err.message : String(err)}`);
    }
    for (const f of expected.files) {
      const got = await verifyBinary(path.join(out, ...f.member.split('/')), f.sha256);
      if (!got.ok) throw new StepError(`解出的 ${f.name} 校验失败（${got.reason === 'missing' ? '压缩包里没有' : 'SHA-256 不对'}）`);
    }
    // 都对上了才放进安装位置：先写临时名再改名
    await mkdir(dest, { recursive: true });
    for (const f of expected.files) {
      const target = path.join(dest, f.name);
      const tmp = `${target}.${process.pid}.tmp`;
      await copyFile(path.join(out, ...f.member.split('/')), tmp);
      await rename(tmp, target);
    }
    log(`fetch-frp: 已装到 ${dest}`);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** 命令行参数：只认 --best-effort（最多一次）。不认识的参数返回 undefined（退出 2）。 */
export function parseFetchFrpArgs(argv: readonly string[]): { bestEffort: boolean } | undefined {
  if (argv.length === 0) return { bestEffort: false };
  if (argv.length === 1 && argv[0] === '--best-effort') return { bestEffort: true };
  return undefined;
}
