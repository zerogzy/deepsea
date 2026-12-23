// 登录信息的保存（p1c design.md 决策 3）。
//
// - 文件是数据目录下的 auth.json：网关地址、CA 证书 PEM，以及 safeStorage.encryptString(token) 的 base64；
// - safeStorage.isEncryptionAvailable() 为 false 时不存 token 字段（下次启动重新要求登录）；
// - 写文件后 chmodSync(0o600)（Windows 上无害）；先写临时文件再改名，读的一方不会读到半截；
// - 退出登录、自动连接被拒绝时删掉 token 字段，地址和 CA 留着，登录页预先填好；
// - token 原文只在内存里，不写进文件、日志和错误信息。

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
  /** 解密后的 token；没保存或解不开时为 null（要重新登录）。 */
  token: string | null;
}

export interface AuthToSave {
  url: string;
  caPem: string | null;
  token: string;
}

export interface AuthStore {
  /** 读 auth.json；文件不存在或格式不对时返回 null。 */
  load(): SavedAuth | null;
  /** 保存登录信息；tokenSaved 为 false 表示系统加密存储不可用、没存 token。 */
  save(auth: AuthToSave): { tokenSaved: boolean };
  /** 删掉 token 字段，保留地址和 CA。没有文件时什么也不做。 */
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

/** auth.json 的内容。tokenEnc 是 safeStorage 加密后的 base64。 */
interface AuthFile {
  url: string;
  ca: string | null;
  tokenEnc?: string;
}

function parseFile(text: string): AuthFile | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.url !== 'string' || r.url === '') return null;
  if (r.ca !== null && typeof r.ca !== 'string') return null;
  if (r.tokenEnc !== undefined && typeof r.tokenEnc !== 'string') return null;
  return { url: r.url, ca: r.ca, ...(r.tokenEnc === undefined ? {} : { tokenEnc: r.tokenEnc }) };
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
  return {
    load() {
      const content = read();
      if (content === null) return null;
      let token: string | null = null;
      if (content.tokenEnc !== undefined) {
        try {
          if (options.safeStorage.isEncryptionAvailable()) token = options.safeStorage.decryptString(Buffer.from(content.tokenEnc, 'base64'));
        } catch {
          // 解不开（换了 Windows 账号、文件被改过）：当作没存，重新登录
          token = null;
        }
        if (token === '') token = null;
      }
      return { url: content.url, caPem: content.ca, token };
    },
    save(auth) {
      const content: AuthFile = { url: auth.url, ca: auth.caPem };
      let tokenSaved = false;
      if (options.safeStorage.isEncryptionAvailable()) {
        content.tokenEnc = options.safeStorage.encryptString(auth.token).toString('base64');
        tokenSaved = true;
      }
      write(content);
      return { tokenSaved };
    },
    clearToken() {
      if (!existsSync(file)) return;
      const content = read();
      if (content === null) {
        // 格式不对的文件里可能还有 token：整个删掉
        rmSync(file, { force: true });
        return;
      }
      if (content.tokenEnc === undefined) return;
      write({ url: content.url, ca: content.ca });
    },
  };
}
