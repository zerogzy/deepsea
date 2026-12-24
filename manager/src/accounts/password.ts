// 密码和用户名（p2-manager design.md 决策 4）。
//
// - 密码 8 到 128 个字符（按 Unicode 码点数），不限字符种类；用户名 3 到 32 个字符，^[A-Za-z0-9_.-]+$，
//   比较键是转小写后的值。
// - 哈希用 scrypt：N=32768、r=8、p=1，32 字节，16 字节随机盐，存成 `scrypt$15$8$1$<盐>$<哈希>`
//   （盐和哈希是 base64url），15 是 N 的以 2 为底的对数。用异步的 crypto.scrypt，maxmem 64 MiB，比较用 timingSafeEqual。
// - 同时进行的 scrypt 次数限制和排队（503 busy）在调用方（登录）做，这里不管。
// - 密码原文不进日志和错误信息。
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 128;
export const USERNAME_MIN = 3;
export const USERNAME_MAX = 32;
export const USERNAME_PATTERN = /^[A-Za-z0-9_.-]+$/;

const LOG_N = 15;
const R = 8;
const P = 1;
const KEY_LEN = 32;
const SALT_LEN = 16;
const MAXMEM = 64 * 1024 * 1024;
const PREFIX = `scrypt$${LOG_N}$${R}$${P}$`;

export function isValidPassword(password: string): boolean {
  if (typeof password !== 'string') return false;
  // 先按 UTF-16 长度粗筛，免得对超长字符串逐个数码点
  if (password.length > PASSWORD_MAX * 2) return false;
  const n = [...password].length;
  return n >= PASSWORD_MIN && n <= PASSWORD_MAX;
}

export function isValidUsername(username: string): boolean {
  return typeof username === 'string' && username.length >= USERNAME_MIN && username.length <= USERNAME_MAX && USERNAME_PATTERN.test(username);
}

/** 用户名的比较键：转小写。 */
export function usernameKey(username: string): string {
  return username.toLowerCase();
}

function derive(password: string, salt: Buffer, logN: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, KEY_LEN, { N: 2 ** logN, r, p, maxmem: MAXMEM }, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_LEN);
  const key = await derive(password, salt, LOG_N, R, P);
  return `${PREFIX}${salt.toString('base64url')}$${key.toString('base64url')}`;
}

/** 固定的假哈希：用户名不存在时拿它照样算一遍，耗时和存在时相近（决策 4）。 */
export const DUMMY_PASSWORD_HASH = `${PREFIX}${Buffer.alloc(SALT_LEN).toString('base64url')}$${Buffer.alloc(KEY_LEN).toString('base64url')}`;

const STORED = /^scrypt\$(\d{1,2})\$(\d{1,2})\$(\d{1,2})\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/;

/** 哈希格式不对时返回 false（不抛错）。只认本模块写出的参数，免得库被改后算一个巨大的 N。 */
export async function verifyPassword(stored: string, password: string): Promise<boolean> {
  const m = STORED.exec(stored);
  if (m === null) return false;
  const [logN, r, p] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (logN !== LOG_N || r !== R || p !== P) return false;
  const salt = Buffer.from(m[4]!, 'base64url');
  const expected = Buffer.from(m[5]!, 'base64url');
  if (salt.length !== SALT_LEN || expected.length !== KEY_LEN) return false;
  const key = await derive(password, salt, logN, r, p);
  return timingSafeEqual(key, expected);
}
