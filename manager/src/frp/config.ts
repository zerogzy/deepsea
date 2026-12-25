// 公网入口的配置：校验、存取、token 文件和 frpc 的配置文件（p3b-vm-access design.md 决策 7「配置」「frpc 的配置文件」；
// 规格 public-entry「在后台配置公网入口」「frp 的 token 不落到别处」）。
//
// - 地址、两个端口和启用开关存在 settings 表的内部键 PUBLIC_ENTRY_KEY 里（不是后台的设置项，resolveSettings 不认识它）；
// - token 单独存成 <数据目录>\frp\token（写完 chmod 0600），不进数据库；
// - frpc 的配置文件 <数据目录>\frp\frpc.toml 每次启动 frpc 前重写。token 和状态接口的密码只写成模板
//   `{{ .Envs.FRP_TOKEN }}`、`{{ .Envs.FRP_ADMIN_PASSWORD }}`，值经环境变量交给 frpc。
// 地址和 token 的字符范围收紧到不可能出现引号、反斜杠和换行，免得被用来往配置文件里加东西。
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Store } from '../store/index.ts';

/** settings 表里存公网入口配置的内部键。 */
export const PUBLIC_ENTRY_KEY = 'publicEntry.config';
export const SERVER_ADDR_RE = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
export const TOKEN_RE = /^[A-Za-z0-9_.~+/=-]{1,256}$/;
/** 交给 frpc 的环境变量名。 */
export const FRP_TOKEN_ENV = 'FRP_TOKEN';
export const FRP_ADMIN_PASSWORD_ENV = 'FRP_ADMIN_PASSWORD';
/** frpc 状态接口的用户名。 */
export const FRP_ADMIN_USER = 'deepsea';
/** frpc 配置里代理的名字。 */
export const FRP_PROXY_NAME = 'deepsea-client';

/** 存起来的配置（没填过的项为 null）。 */
export interface PublicEntryConfig {
  enabled: boolean;
  serverAddr: string | null;
  serverPort: number | null;
  remotePort: number | null;
}

export const EMPTY_PUBLIC_ENTRY: PublicEntryConfig = { enabled: false, serverAddr: null, serverPort: null, remotePort: null };

/** PUT 的请求体：都可以不给，不给的项沿用已有的；token 不给时沿用已有的。 */
export interface PublicEntryUpdate {
  enabled?: boolean;
  serverAddr?: string;
  serverPort?: number;
  remotePort?: number;
  token?: string;
}

export type PublicEntryField = 'enabled' | 'serverAddr' | 'serverPort' | 'remotePort' | 'token';

const FIELDS: readonly PublicEntryField[] = ['enabled', 'serverAddr', 'serverPort', 'remotePort', 'token'];
const isPort = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 65535;

/**
 * 校验请求体并和已有的配置合起来。不认识的键、值不合规：返回出问题的 field（按请求里的顺序，第一个）。
 * 合起来以后 enabled 为真而地址、端口没填：field 是没填的那一项；从来没填过 token（hasToken 为假、请求里也没有）：field 为 token。
 */
export function mergePublicEntry(
  current: PublicEntryConfig,
  body: unknown,
  hasToken: boolean,
): { ok: true; config: PublicEntryConfig; token: string | undefined } | { ok: false; field: string } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { ok: false, field: 'body' };
  const next: PublicEntryConfig = { ...current };
  let token: string | undefined;
  for (const [key, v] of Object.entries(body as Record<string, unknown>)) {
    if (!(FIELDS as readonly string[]).includes(key)) return { ok: false, field: key };
    switch (key as PublicEntryField) {
      case 'enabled':
        if (typeof v !== 'boolean') return { ok: false, field: key };
        next.enabled = v;
        break;
      case 'serverAddr':
        if (typeof v !== 'string' || !SERVER_ADDR_RE.test(v)) return { ok: false, field: key };
        next.serverAddr = v;
        break;
      case 'serverPort':
        if (!isPort(v)) return { ok: false, field: key };
        next.serverPort = v;
        break;
      case 'remotePort':
        if (!isPort(v)) return { ok: false, field: key };
        next.remotePort = v;
        break;
      case 'token':
        if (typeof v !== 'string' || !TOKEN_RE.test(v)) return { ok: false, field: key };
        token = v;
        break;
    }
  }
  if (next.enabled) {
    if (next.serverAddr === null) return { ok: false, field: 'serverAddr' };
    if (next.serverPort === null) return { ok: false, field: 'serverPort' };
    if (next.remotePort === null) return { ok: false, field: 'remotePort' };
    if (!hasToken && token === undefined) return { ok: false, field: 'token' };
  }
  return { ok: true, config: next, token };
}

/** 存着的值不合规（手改了数据库）时按没填处理。 */
export function readPublicEntry(store: Store): PublicEntryConfig {
  const raw = store.settings.all()[PUBLIC_ENTRY_KEY];
  if (typeof raw !== 'object' || raw === null) return { ...EMPTY_PUBLIC_ENTRY };
  const r = raw as Record<string, unknown>;
  return {
    enabled: r['enabled'] === true,
    serverAddr: typeof r['serverAddr'] === 'string' && SERVER_ADDR_RE.test(r['serverAddr']) ? r['serverAddr'] : null,
    serverPort: isPort(r['serverPort']) ? r['serverPort'] : null,
    remotePort: isPort(r['remotePort']) ? r['remotePort'] : null,
  };
}

export function writePublicEntry(store: Store, config: PublicEntryConfig): void {
  store.settings.setMany({ [PUBLIC_ENTRY_KEY]: { ...config } });
}

/** token 文件的路径：<数据目录>\frp\token。 */
export function tokenPath(dataDir: string): string {
  return path.join(dataDir, 'frp', 'token');
}

/** 读 token；没有文件（或内容不合规）时为 undefined。 */
export function readToken(dataDir: string): string | undefined {
  let t: string;
  try {
    t = readFileSync(tokenPath(dataDir), 'utf8');
  } catch {
    return undefined;
  }
  return TOKEN_RE.test(t) ? t : undefined;
}

/** 写 token（先写临时文件再改名，chmod 0600）。 */
export function writeToken(dataDir: string, token: string): void {
  const file = tokenPath(dataDir);
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, token, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  chmodSync(file, 0o600);
}

/** frpc 配置文件的路径：<数据目录>\frp\frpc.toml。 */
export function frpcConfigPath(dataDir: string): string {
  return path.join(dataDir, 'frp', 'frpc.toml');
}

export interface FrpcConfigInput {
  serverAddr: string;
  serverPort: number;
  remotePort: number;
  /** 使用端入口实际监听的端口。 */
  localPort: number;
  /** frpc 状态接口的端口。 */
  adminPort: number;
}

/** frpc.toml 的内容（design 决策 7 的模板）。没有 token 和状态接口的密码：只写引用环境变量的模板。 */
export function renderFrpcConfig(input: FrpcConfigInput): string {
  // 写进文件之前再查一遍字符范围和端口，不靠调用方
  if (!SERVER_ADDR_RE.test(input.serverAddr)) throw new Error('renderFrpcConfig: bad serverAddr');
  for (const p of [input.serverPort, input.remotePort, input.localPort, input.adminPort]) {
    if (!isPort(p)) throw new Error('renderFrpcConfig: bad port');
  }
  return [
    `serverAddr = "${input.serverAddr}"`,
    `serverPort = ${input.serverPort}`,
    'loginFailExit = false',
    'auth.method = "token"',
    `auth.token = "{{ .Envs.${FRP_TOKEN_ENV} }}"`,
    'log.to = "console"',
    'log.level = "info"',
    'log.disablePrintColor = true',
    'webServer.addr = "127.0.0.1"',
    `webServer.port = ${input.adminPort}`,
    `webServer.user = "${FRP_ADMIN_USER}"`,
    `webServer.password = "{{ .Envs.${FRP_ADMIN_PASSWORD_ENV} }}"`,
    '',
    '[[proxies]]',
    `name = "${FRP_PROXY_NAME}"`,
    'type = "tcp"',
    'localIP = "127.0.0.1"',
    `localPort = ${input.localPort}`,
    `remotePort = ${input.remotePort}`,
    'transport.proxyProtocolVersion = "v2"',
    '',
  ].join('\n');
}

/** 对外地址：wss://<serverAddr>:<remotePort>/client；没填全时为 null。 */
export function publicUrl(config: PublicEntryConfig): string | null {
  if (config.serverAddr === null || config.remotePort === null) return null;
  return `wss://${config.serverAddr}:${config.remotePort}/client`;
}
