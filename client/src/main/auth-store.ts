// 登录信息的保存（p1c design.md 决策 3；p2-manager design.md 决策 17，规格 desktop-client「记住登录的凭据加密保存」）。
//
// - 文件是数据目录下的 auth.json：网关地址、CA 证书 PEM、用户名、记住登录的凭据的到期时间，以及
//   safeStorage.encryptString(凭据) 的 base64（refreshEnc）。密码从不保存；
// - safeStorage.isEncryptionAvailable() 为 false 时不存 refreshEnc（下次启动重新要求登录）；
// - 写文件后 chmodSync(0o600)（Windows 上无害）；先写临时文件再改名，读的一方不会读到半截；
// - 退出登录、凭据被拒绝时删掉 refreshEnc、expiresAt，地址、CA 和用户名留着，登录页预先填好；
// - P1c 的旧格式（有 tokenEnc、没有 username）读到时当作没登录：load 时把 tokenEnc 删掉重写，地址和 CA 留着；
// - 凭据原文只在内存里，不写进文件、日志和错误信息。

import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** 主进程 safeStorage 里用到的部分（测试注入假的）。 */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

/** 读出来的登录信息。 */
export interface SavedAuth {
  /** 网关地址，wss://<主机>:<端口>/client。 */
  url: string;
  /** CA 证书 PEM；登录时没选 CA 文件为 null。 */
  caPem: string | null;
  /** 用户名；旧格式的文件里没有，为空串。 */
  username: string;
  /** 解密后的记住登录的凭据；没保存或解不开时为 null（要重新登录）。 */
  refreshToken: string | null;
  /** 凭据的到期时间（ISO）；没有凭据时为 null。 */
  expiresAt: string | null;
}

export interface AuthToSave {
  url: string;
  caPem: string | null;
  username: string;
  refreshToken: string;
  expiresAt: string;
}

export interface AuthStore {
  /** 读 auth.json；文件不存在或格式不对时返回 null。旧格式的文件删掉 token 字段后按没登录返回。 */
  load(): SavedAuth | null;
  /** 保存登录信息；tokenSaved 为 false 表示系统加密存储不可用、没存凭据。 */
  save(auth: AuthToSave): { tokenSaved: boolean };
  /** 删掉凭据和到期时间，保留地址、CA 和用户名。没有文件时什么也不做。 */
  clearToken(): void;
}

export const AUTH_FILE = 'auth.json';

export interface AuthStoreOptions {
  /** 数据目录（app.getPath('userData')）。 */
  dir: string;
  safeStorage: SafeStorageLike;
  /** 改权限，默认 fs.chmodSync（测试注入，Windows 上看不出权限位）。 */
  chmod?: (file: string, mode: number) => void;
}

/** auth.json 的内容。refreshEnc 是 safeStorage 加密后的 base64；tokenEnc 是 P1c 旧格式留下的，读到就删。 */
interface AuthFile {
  url: string;
  ca: string | null;
  username: string;
  expiresAt?: string;
  refreshEnc?: string;
  tokenEnc?: string;
}

function parseFile(text: string): AuthFile | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.url !== 'string' || r.url === '') return null;
  if (r.ca !== null && typeof r.ca !== 'string') return null;
  if (r.username !== undefined && typeof r.username !== 'string') return null;
  for (const k of ['expiresAt', 'refreshEnc', 'tokenEnc'] as const) {
    if (r[k] !== undefined && typeof r[k] !== 'string') return null;
  }
  const out: AuthFile = { url: r.url, ca: r.ca as string | null, username: (r.username as string | undefined) ?? '' };
  if (typeof r.expiresAt === 'string') out.expiresAt = r.expiresAt;
  if (typeof r.refreshEnc === 'string') out.refreshEnc = r.refreshEnc;
  if (typeof r.tokenEnc === 'string') out.tokenEnc = r.tokenEnc;
  return out;
}

export function createAuthStore(options: AuthStoreOptions): AuthStore {
  const file = path.join(options.dir, AUTH_FILE);
  const chmod = options.chmod ?? chmodSync;
  const read = (): AuthFile | null => {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      return null;
    }
    return parseFile(text);
  };
  const write = (content: AuthFile): void => {
    // 先写临时文件再改名：读的一方不会读到半截；mode 只对新建的文件生效，写完再 chmod（lessons）
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(content), { mode: 0o600 });
      chmod(tmp, 0o600);
      renameSync(tmp, file);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
    chmod(file, 0o600);
  };
  /** 只留地址、CA 和用户名。 */
  const withoutToken = (c: AuthFile): AuthFile => ({ url: c.url, ca: c.ca, username: c.username });
  return {
    load() {
      const content = read();
      if (content === null) return null;
      if (content.tokenEnc !== undefined) {
        // P1c 的旧格式：客户端 token 已经不能用了，删掉，按没登录处理
        write(withoutToken(content));
        return { url: content.url, caPem: content.ca, username: content.username, refreshToken: null, expiresAt: null };
      }
      let refreshToken: string | null = null;
      if (content.refreshEnc !== undefined) {
        try {
          if (options.safeStorage.isEncryptionAvailable()) refreshToken = options.safeStorage.decryptString(Buffer.from(content.refreshEnc, 'base64'));
        } catch {
          // 解不开（换了 Windows 账号、文件被改过）：当作没存，重新登录
          refreshToken = null;
        }
        if (refreshToken === '') refreshToken = null;
      }
      return {
        url: content.url,
        caPem: content.ca,
        username: content.username,
        refreshToken,
        expiresAt: refreshToken === null ? null : (content.expiresAt ?? null),
      };
    },
    save(auth) {
      const content: AuthFile = { url: auth.url, ca: auth.caPem, username: auth.username };
      let tokenSaved = false;
      if (options.safeStorage.isEncryptionAvailable()) {
        content.refreshEnc = options.safeStorage.encryptString(auth.refreshToken).toString('base64');
        content.expiresAt = auth.expiresAt;
        tokenSaved = true;
      }
      write(content);
      return { tokenSaved };
    },
    clearToken() {
      if (!existsSync(file)) return;
      const content = read();
      if (content === null) {
        // 格式不对的文件里可能还有凭据：整个删掉
        rmSync(file, { force: true });
        return;
      }
      if (content.refreshEnc === undefined && content.tokenEnc === undefined && content.expiresAt === undefined) return;
      write(withoutToken(content));
    },
  };
}
