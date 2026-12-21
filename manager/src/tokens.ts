// 接入 token：生成、求哈希、固定时间比较（design.md 决策 11）。
// 配置里只存 SHA-256 哈希（64 位小写十六进制）；明文只由 dev-init 生成一次，写进各端自己的 token 文件。
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const TOKEN_HASH_PATTERN = /^[0-9a-f]{64}$/;

/** 新 token：32 个随机字节，base64url 编码（43 个字符）。 */
export function generateToken(): string {
  return randomBytes(32).toString('base64url');
}

/** token 的 SHA-256，小写十六进制。 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * 收到的 token 是否和配置里的哈希一致。先求收到的 token 的哈希，再对两个等长的摘要做固定时间比较，
 * 比较耗时和 token 内容、长度都无关。哈希格式不对（配置写错）时返回 false。
 */
export function tokenMatches(token: string, tokenSha256: string): boolean {
  if (!TOKEN_HASH_PATTERN.test(tokenSha256)) return false;
  const got = createHash('sha256').update(token, 'utf8').digest();
  return timingSafeEqual(got, Buffer.from(tokenSha256, 'hex'));
}

/**
 * 在一组哈希里找和 token 匹配的那一项。每一项都比较，不提前退出，耗时不随匹配位置变化。
 * 返回匹配项的下标，没有匹配返回 -1。
 */
export function findTokenIndex(token: string, hashes: readonly string[]): number {
  let found = -1;
  for (let i = 0; i < hashes.length; i++) {
    if (tokenMatches(token, hashes[i]!) && found === -1) found = i;
  }
  return found;
}

/**
 * 从 Authorization 头里取出 Bearer token。头缺失、不是 Bearer、token 为空时返回 undefined。
 * 方案名按 RFC 7235 不分大小写。
 */
export function bearerToken(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  const m = /^Bearer +(\S+)\s*$/i.exec(header);
  return m === null ? undefined : m[1];
}
