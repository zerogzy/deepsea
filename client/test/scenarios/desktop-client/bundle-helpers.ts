// 安装包自带连接信息、手选 CA 文件、换票据证书校验失败的场景测试（p3b-vm-access tasks.md 18.2）共用的准备：
//
// - testPems()：测试里生成的两张自签 CA（各带私钥，ECDSA P-256 PKCS#8 "PRIVATE KEY"）和一把 SEC1 格式的
//   "EC PRIVATE KEY"，都是假的、只在本次测试进程里；每个测试文件只生成一次；
// - pemLines()：PEM 文本里的每一行（去掉首尾空白、跳过空行），用来查"私钥正文的任何一行"；
// - filesWithAnyLine()：目录里（自己递归，跳过符号链接）含有其中任一行的文件；
// - writeConnectionFile()：把连接文件（对象按 JSON 写，字符串原样写）写进目录；
// - countingListener()：只数连接、什么也不回的 TCP 监听（127.0.0.1，端口 0），用来当"旧地址""ws:// 地址"；
// - switchableApi()：子账号 API 的替身，ticket 按 mode 抛 kind 为 tls / network 的 AccountApiError 或转给真的；
//   记下每次调用的 endpoint（base、ca）和结果；login、logout、changePassword 照常转给真的并计数；
// - countingCreateClient()：记下 createClient 的每次调用（url、ca），再交给真的 createClient；
// - fakeSafeStorage()：假的 safeStorage（加密就是加个前缀再 base64，测试里看得出不是明文就行）。
import { generateKeyPairSync } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { AccountApiError, accountApi, createClient } from '../../../../packages/client-core/src/index.ts';
import type { AccountEndpoint, AccountResult, ClientOptions, DeepSeaClient, TicketGrant } from '../../../../packages/client-core/src/index.ts';
import { generateCa } from '../../../../manager/src/tls.ts';
import type { CertAndKey } from '../../../../manager/src/tls.ts';
import type { SafeStorageLike } from '../../../src/main/auth-store.ts';
import type { AccountApiLike } from '../../../src/main/connection.ts';

export interface TestPems {
  /** 第一张测试 CA（证书和私钥）。 */
  caA: CertAndKey;
  /** 第二张测试 CA，和 caA 不同（"别的 CA""多张证书"用）。 */
  caB: CertAndKey;
  /** 一把 SEC1 格式的 EC 私钥（"-----BEGIN EC PRIVATE KEY-----"），和 caA、caB 都无关。 */
  ecKey: string;
  /**
   * 一把 PKCS#8 格式的 EC 私钥（"-----BEGIN PRIVATE KEY-----"），和 caA、caB 都无关。查"私钥的每一行都不在某段含证书的文本里"
   * 时用它或 ecKey，不用 caA.keyPem / caB.keyPem：EC 私钥 PEM 里带着公钥点，和它自己的证书的公钥字节相同，末尾几行可能正好是
   * 证书某一行的子串。
   */
  pkcs8Key: string;
}

let pems: Promise<TestPems> | undefined;

export function testPems(): Promise<TestPems> {
  pems ??= (async () => {
    const caA = await generateCa({ commonName: 'deepsea-test bundle CA A' });
    const caB = await generateCa({ commonName: 'deepsea-test bundle CA B' });
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const ecKey = privateKey.export({ format: 'pem', type: 'sec1' }).toString();
    const pkcs8Key = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
    return { caA, caB, ecKey, pkcs8Key };
  })();
  return pems;
}

/** PEM 文本里的每一行（去掉首尾空白，跳过空行）。 */
export function pemLines(pem: string): string[] {
  return pem
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '');
}

/** 目录里所有普通文件（自己递归，跳过符号链接）。 */
export function allFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const name of readdirSync(d)) {
      const p = path.join(d, name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) out.push(p);
    }
  };
  walk(dir);
  return out;
}

/** 目录里含有 lines 中任一行的文件，和它含有的那些行（按 UTF-8 和 UTF-16LE 两种编码按字节查）。 */
export function filesWithAnyLine(dir: string, lines: string[]): Array<{ file: string; lines: string[] }> {
  const hits: Array<{ file: string; lines: string[] }> = [];
  for (const file of allFiles(dir)) {
    const bytes = readFileSync(file);
    const found = lines.filter((l) => bytes.includes(Buffer.from(l, 'utf8')) || bytes.includes(Buffer.from(l, 'utf16le')));
    if (found.length > 0) hits.push({ file: path.relative(dir, file), lines: found });
  }
  return hits;
}

/** 把连接文件写进 dir/name：对象按 JSON 写，字符串原样写。返回文件路径。 */
export function writeConnectionFile(dir: string, content: string | Record<string, unknown>, name = 'deepsea-connection.json'): string {
  const file = path.join(dir, name);
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
}

export interface CountingListener {
  port: number;
  connections(): number;
  close(): Promise<void>;
}

/** 一个只数连接、什么也不回的 TCP 监听（127.0.0.1，端口 0）。 */
export async function countingListener(): Promise<CountingListener> {
  let n = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((s) => {
    n++;
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    s.on('error', () => {});
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    connections: () => n,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

export type TicketMode = 'pass' | 'tls' | 'network';

/** 一次换票据：什么时候、用的 endpoint、当时的 mode、结果（成功 / 失败的状态码 / 抛出的 AccountApiError 的 kind）。 */
export interface SwitchTicketCall {
  at: number;
  base: string;
  ca: string;
  mode: TicketMode;
  /** 还没回来时为 undefined。 */
  outcome?: { ok: true } | { ok: false; status: number } | { thrown: string };
}

export interface SwitchApi extends AccountApiLike {
  /** 之后的换票据怎么回：转给真的、抛 tls、抛 network。 */
  mode: TicketMode;
  readonly calls: Record<'login' | 'ticket' | 'logout' | 'changePassword', number>;
  readonly tickets: SwitchTicketCall[];
  /** login 调用时的 endpoint。 */
  readonly logins: Array<{ base: string; ca: string }>;
}

/** 替身抛出的错误信息（不含任何凭据）。 */
export const FAKE_TLS_MESSAGE = 'deepsea-test: fake certificate verification failure';
export const FAKE_NETWORK_MESSAGE = 'deepsea-test: fake network failure';

export function switchableApi(initial: TicketMode = 'pass'): SwitchApi {
  const calls = { login: 0, ticket: 0, logout: 0, changePassword: 0 };
  const tickets: SwitchTicketCall[] = [];
  const logins: Array<{ base: string; ca: string }> = [];
  const api: SwitchApi = {
    mode: initial,
    calls,
    tickets,
    logins,
    login: (ep, params) => {
      calls.login++;
      logins.push({ base: ep.base, ca: ep.ca });
      return accountApi.login(ep, params);
    },
    ticket: async (ep: AccountEndpoint, refreshToken: string): Promise<AccountResult<TicketGrant>> => {
      calls.ticket++;
      const call: SwitchTicketCall = { at: Date.now(), base: ep.base, ca: ep.ca, mode: api.mode };
      tickets.push(call);
      if (call.mode === 'tls') {
        call.outcome = { thrown: 'tls' };
        throw new AccountApiError('tls', FAKE_TLS_MESSAGE);
      }
      if (call.mode === 'network') {
        call.outcome = { thrown: 'network' };
        throw new AccountApiError('network', FAKE_NETWORK_MESSAGE);
      }
      try {
        const r = await accountApi.ticket(ep, refreshToken);
        call.outcome = r.ok ? { ok: true } : { ok: false, status: r.status };
        return r;
      } catch (err) {
        call.outcome = { thrown: err instanceof AccountApiError ? err.kind : 'other' };
        throw err;
      }
    },
    logout: (...a) => (calls.logout++, accountApi.logout(...a)),
    changePassword: (...a) => (calls.changePassword++, accountApi.changePassword(...a)),
  };
  return api;
}

export interface CountingCreateClient {
  readonly calls: Array<{ url: string; ca: string }>;
  readonly create: (options: ClientOptions) => DeepSeaClient;
}

/** 记下每次 createClient 的 url 和 ca，再交给真的 createClient。 */
export function countingCreateClient(): CountingCreateClient {
  const calls: Array<{ url: string; ca: string }> = [];
  return {
    calls,
    create: (options) => {
      calls.push({ url: options.url, ca: options.ca });
      return createClient(options);
    },
  };
}

const FAKE_ENC_PREFIX = 'deepsea-test-fake-enc:';

/** 假的 safeStorage：加密 = 前缀 + 原文，再由 auth-store 存成 base64。 */
export function fakeSafeStorage(): SafeStorageLike {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(FAKE_ENC_PREFIX + s, 'utf8'),
    decryptString: (b) => {
      const s = b.toString('utf8');
      if (!s.startsWith(FAKE_ENC_PREFIX)) throw new Error('deepsea-test: not encrypted by fakeSafeStorage');
      return s.slice(FAKE_ENC_PREFIX.length);
    },
  };
}
