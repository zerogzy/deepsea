// 中转端的版本和最近一次升级的结果（p3b-vm-access design.md 决策 9；agent-upgrade「中转端报告自己的版本」）。
//
// - 版本：包的根目录下的 VERSION 文件，一行 16 个小写十六进制字符。VM 里包装在 /opt/deepsea/agent-<版本>/，这个文件在
//   agent/src/ 的上两级；从源码目录运行时那里没有这个文件，版本为 null。内容不合规（路径、太长、大写）也为 null。
// - 最近一次升级：VM 里升级脚本写的 /var/lib/deepsea/upgrade/last.json，形如
//   {"version":"<16 位>","ok":true|false,"reason":null|"<原因码>","at":"<ISO 时间>"}；没有或读不懂为 null。
// 这些值只用来显示和决定要不要升级，不参与任何安全判断：VM 里的文件子账号都能改。
import { closeSync, fstatSync, openSync, readSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_VERSION_PATTERN } from '@deepsea/protocol';
import type { LastUpgrade } from '@deepsea/protocol';

/** 包根目录下的 VERSION（相对本文件 ../../VERSION）。 */
export const DEFAULT_VERSION_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../VERSION');
/** 升级脚本写结果的位置。 */
export const DEFAULT_LAST_UPGRADE_FILE = '/var/lib/deepsea/upgrade/last.json';
/** 握手成功后写自己版本的文件（升级脚本据此判断新版本连上了）。目录由 systemd 的 RuntimeDirectory 建。 */
export const DEFAULT_CONNECTED_FILE = '/run/deepsea-agent/connected';

/** 读版本文件。文件不在、读不了或内容不是 16 个小写十六进制字符（可带一个结尾换行）时返回 null。 */
export function readAgentVersion(file: string = DEFAULT_VERSION_FILE): string | null {
  const text = readSmallFile(file, 64);
  if (text === null) return null;
  const v = text.endsWith('\n') ? text.slice(0, -1) : text;
  return AGENT_VERSION_PATTERN.test(v) ? v : null;
}

/** last.json 最多读多少字节：正常的只有一百来字节，VM 里谁都能改这个文件，读之前先限大小。 */
const MAX_LAST_UPGRADE_BYTES = 4096;
const REASON_PATTERN = /^[a-z_]{1,64}$/;

/** 读最近一次升级的结果，规则见文件头。 */
export function readLastUpgrade(file: string = DEFAULT_LAST_UPGRADE_FILE): LastUpgrade | null {
  const text = readSmallFile(file, MAX_LAST_UPGRADE_BYTES);
  if (text === null) return null;
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const { version, ok, reason, at } = v as Record<string, unknown>;
  if (typeof version !== 'string' || !AGENT_VERSION_PATTERN.test(version)) return null;
  if (typeof ok !== 'boolean') return null;
  if (reason !== null && (typeof reason !== 'string' || !REASON_PATTERN.test(reason))) return null;
  if (typeof at !== 'string' || at.length > 64 || Number.isNaN(Date.parse(at))) return null;
  return { version, ok, reason, at };
}

/** 读一个普通文件的 UTF-8 内容；不在、不是普通文件、超过 max 字节、读失败时返回 null。 */
function readSmallFile(file: string, max: number): string | null {
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > max) return null;
    const buf = Buffer.alloc(max + 1);
    let n = 0;
    for (;;) {
      const r = readSync(fd, buf, n, buf.length - n, null);
      if (r === 0) break;
      n += r;
      if (n > max) return null;
    }
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/**
 * 握手成功时把版本写进 file（先写临时文件再改名）。version 为 null、目录不存在、写失败时什么都不做，不抛错。
 */
export function writeConnectedMarker(file: string, version: string | null): void {
  if (version === null) return;
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, `${version}\n`, { mode: 0o644 });
    renameSync(tmp, file);
  } catch {
    // 目录不存在（不在 systemd 下运行）或写不了：升级脚本等不到标记就会退回，这里不报错
  }
}
