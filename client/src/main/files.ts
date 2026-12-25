// 上传、下载里主进程自己的两步（p1c design.md 决策 12；规格「上传文件」「下载文件」；13.0 的 S3、S5）：
// - saveTemp：粘贴内容（没有本地路径）存成临时文件，名字来自渲染层，只能写在本次的临时目录里；
// - downloadDirInto：VM 上的文件夹下载到本地选的文件夹下，文件夹本身和里面每一项的名字都要在本机能用，否则一个文件也不写。
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isUsableLocalName } from '@deepsea/client-core';
import { UnusableLocalNameError } from './agent-remote.ts';
import type { AgentRemote } from './agent-remote.ts';

const MAX_TEMP_BYTES = 300 * 1024 * 1024;

/** 渲染层给的名字变成能用的单个文件名：路径分隔符和 Windows 不允许的字符换成 _，不能用的整个换成 file。 */
export function tempName(name: unknown): string {
  const s = String(name ?? '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 120).trim();
  return isUsableLocalName(s) ? s : 'file';
}

/** 在 root 下新建一个子目录，把 data 写成文件，返回路径（调用方再登记进上传白名单）。 */
export async function saveTemp(root: string, name: string, data: Uint8Array): Promise<{ path: string }> {
  const buf = Buffer.from(data ?? []);
  if (!buf.length) throw new Error('内容是空的');
  if (buf.length > MAX_TEMP_BYTES) throw new Error('超过 300MB，请先存到本地再拖进来');
  const dir = path.join(root, Date.now().toString(36) + randomBytes(4).toString('hex'));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, tempName(name));
  fs.writeFileSync(file, buf);
  return { path: file };
}

/** p 已存在时加 (1)、(2)… */
export function uniqueLocal(p: string): string {
  if (!fs.existsSync(p)) return p;
  const ext = path.extname(p);
  const base = p.slice(0, p.length - ext.length);
  for (let i = 1; ; i++) if (!fs.existsSync(`${base}(${i})${ext}`)) return `${base}(${i})${ext}`;
}

/** 把 VM 上的文件夹下载到 localParent 下，本地名字取 VM 上文件夹本身的名字。 */
export async function downloadDirInto(
  r: AgentRemote,
  remoteDir: string,
  localParent: string,
  onProgress?: (done: number, total: number, i: number, count: number) => void,
): Promise<{ localPath: string; files: number; bytes: number }> {
  const base = path.posix.basename(remoteDir);
  if (!isUsableLocalName(base)) throw new UnusableLocalNameError(base);
  const target = uniqueLocal(path.join(localParent, base));
  const stat = await r.downloadDir(remoteDir, target, onProgress);
  return { localPath: target, ...stat };
}
