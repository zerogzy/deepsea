// 下载并校验构建输入（vm-image「下载的安装介质和运行时先校验哈希」）。
//
// - 缓存里已有同名文件且 SHA-256 正确：直接用，不下载；
// - 缓存里的文件哈希不对：删掉，重新下载；
// - 下载先写到 `<名字>.part`，校验通过才改名成正式文件名；校验不通过删掉 .part，抛 ImageInputError，信息里有文件名。
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { DownloadItem } from './inputs.ts';

/** 把 url 的内容下载到 dest（覆盖）。可以注入，测试换成假的。 */
export type Downloader = (url: string, dest: string) => Promise<void>;

export class ImageInputError extends Error {
  override name = 'ImageInputError';
}

/** 文件的 SHA-256，小写十六进制。 */
export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

/** 连续这么久没收到数据（含等响应头）就中止下载。 */
export const DOWNLOAD_IDLE_MS = 60_000;

/**
 * 用 fetch 流式写到文件的下载函数，HTTP 状态不是 2xx 时抛错。
 * 连续 idleMs 没收到数据（等响应头也算）就中止并抛错：连接卡住时不会一直挂着，交给 ensureDownloaded 删 .part。
 */
export function createHttpDownload(options: { idleMs?: number } = {}): Downloader {
  const idleMs = options.idleMs ?? DOWNLOAD_IDLE_MS;
  return async (url, dest) => {
    const ac = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const arm = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => ac.abort(new Error(`download stalled: no data for ${idleMs} ms from ${url}`)), idleMs);
    };
    arm();
    try {
      const res = await fetch(url, { redirect: 'follow', signal: ac.signal });
      if (!res.ok || res.body === null) {
        await res.body?.cancel();
        throw new Error(`download failed: HTTP ${res.status} for ${url}`);
      }
      const body = Readable.fromWeb(res.body);
      body.on('data', arm);
      await pipeline(body, createWriteStream(dest), { signal: ac.signal });
    } catch (err) {
      // 中止时 fetch 和 pipeline 抛的是 AbortError，换成说明卡住了的那个错误
      if (ac.signal.aborted) throw ac.signal.reason as Error;
      throw err;
    } finally {
      clearTimeout(timer);
    }
  };
}

/** 默认的下载函数：createHttpDownload()，空闲超时 DOWNLOAD_IDLE_MS。 */
export const httpDownload: Downloader = createHttpDownload();

/**
 * 确保 `<downloadsDir>/<item.name>` 存在且哈希正确，返回它的路径。
 * download 默认是 httpDownload。
 */
export async function ensureDownloaded(item: DownloadItem, downloadsDir: string, download: Downloader = httpDownload): Promise<string> {
  if (item.name === '' || item.name !== path.basename(item.name) || item.name === '.' || item.name === '..') {
    throw new ImageInputError(`bad download name: ${JSON.stringify(item.name)}`);
  }
  mkdirSync(downloadsDir, { recursive: true });
  const dest = path.join(downloadsDir, item.name);
  if (existsSync(dest)) {
    if ((await sha256File(dest)) === item.sha256) return dest;
    rmSync(dest, { force: true });
  }
  const part = `${dest}.part`;
  rmSync(part, { force: true });
  try {
    await download(item.url, part);
  } catch (err) {
    rmSync(part, { force: true });
    throw new ImageInputError(`download of ${item.name} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  let actual: string;
  try {
    actual = await sha256File(part);
  } catch (err) {
    rmSync(part, { force: true });
    throw new ImageInputError(`cannot read downloaded ${item.name}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (actual !== item.sha256) {
    rmSync(part, { force: true });
    throw new ImageInputError(`sha256 mismatch for ${item.name}: expected ${item.sha256}, got ${actual}`);
  }
  renameSync(part, dest);
  return dest;
}
