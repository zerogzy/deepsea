// 后台的设置项（p2-manager design.md 决策 7「设置」，规格 admin-console「设置项」）。
//
// 存在 settings 表里，一项一行，键是下面的点分名字，值是 JSON。init 写入默认值；读的时候没有的项用默认值补上。
// 监听和证书相关的项（RESTART_KEYS）改了要重启管理端才生效，其余立即生效。
// admin.host 固定为 127.0.0.1，不能改（规格「后台只监听本机」）。
import net from 'node:net';
import path from 'node:path';
import { MAX_FRAME_BYTES } from '@deepsea/protocol';
import { DEFAULT_LIMITS } from './config.ts';
import { SWITCH_REF_PATTERN } from './hyperv/validate.ts';

export interface Settings {
  'agentEntry.host': string;
  'agentEntry.port': number;
  /** 中转端入口证书 SAN 里 deepsea-manager 之外的主机名。 */
  'agentEntry.extraHostnames': string[];
  /** 中转端入口的来源限制（p3b-vm-access 决策 6）：vm-network 只接受 VM 网络来的连接，any 不限制。立即生效。 */
  'agentEntry.allowFrom': 'vm-network' | 'any';
  /** 每个来源地址每分钟的子账号登录、改密码尝试次数（p3b-vm-access 决策 8），1 到 600，立即生效。 */
  'login.ipAttemptsPerMinute': number;
  'clientEntry.host': string;
  'clientEntry.port': number;
  /** 使用端入口证书 SAN 里 localhost、127.0.0.1 之外的主机名。 */
  'clientEntry.hostnames': string[];
  'admin.host': '127.0.0.1';
  'admin.port': number;
  /** 审计保留天数，1 到 3650。 */
  'audit.retentionDays': number;
  /** 规则同 session-idle-reclaim：0 到 2147483647 的整数，0 表示永不。 */
  'reclaim.idleMs': number;
  'reclaim.unattendedMs': number;
  'limits.client.bytesPerSec': number;
  'limits.client.bytesBurst': number;
  'limits.client.framesPerSec': number;
  'limits.client.framesBurst': number;
  'limits.client.maxConnections': number;
  /** serve 在 Windows 上用不用 Hyper-V 的实现（p3b-vm-access 决策 2），改了要重启。 */
  'hyperv.enabled': boolean;
  /** VM 根目录（p3b-vm-access 决策 2）：空字符串是 <数据目录>\vms，否则是绝对路径。改了要重启；有未销毁的 VM 时不能改。 */
  'hyperv.vmRoot': string;
  /** 镜像缓存目录：空字符串是 <数据目录>\images，否则是绝对路径。改了要重启。 */
  'hyperv.imageCache': string;
  /** 上行交换机名（路由 VM 的上行网卡接它），改了要重启。 */
  'hyperv.uplinkSwitch': string;
  /** 自动升级中转端（p3b-vm-access 决策 9），立即生效。关掉后仍能在后台手动升级。 */
  'upgrade.auto': boolean;
  /** 每天几点备份（p3b-vm-access 决策 12），0 到 23，本地时间。立即生效（重排下一次）。 */
  'backup.hour': number;
  /** 备份保留天数，1 到 365。 */
  'backup.keepDays': number;
  /** 备份目录：空字符串是 <数据目录>\backups，否则是绝对路径。 */
  'backup.dir': string;
}

export type SettingKey = keyof Settings;

export const DEFAULT_SETTINGS: Readonly<Settings> = {
  'agentEntry.host': '0.0.0.0',
  'agentEntry.port': 8443,
  'agentEntry.extraHostnames': [],
  'agentEntry.allowFrom': 'vm-network',
  'login.ipAttemptsPerMinute': 10,
  'clientEntry.host': '0.0.0.0',
  'clientEntry.port': 8444,
  'clientEntry.hostnames': [],
  'admin.host': '127.0.0.1',
  'admin.port': 8440,
  'audit.retentionDays': 180,
  'reclaim.idleMs': 1_800_000,
  'reclaim.unattendedMs': 86_400_000,
  'limits.client.bytesPerSec': DEFAULT_LIMITS.client.bytesPerSec,
  'limits.client.bytesBurst': DEFAULT_LIMITS.client.bytesBurst,
  'limits.client.framesPerSec': DEFAULT_LIMITS.client.framesPerSec,
  'limits.client.framesBurst': DEFAULT_LIMITS.client.framesBurst,
  'limits.client.maxConnections': DEFAULT_LIMITS.client.maxConnections,
  'hyperv.enabled': true,
  'hyperv.vmRoot': '',
  'hyperv.imageCache': '',
  'hyperv.uplinkSwitch': 'Default Switch',
  'upgrade.auto': true,
  'backup.hour': 3,
  'backup.keepDays': 14,
  'backup.dir': '',
};

export const SETTING_KEYS = Object.keys(DEFAULT_SETTINGS) as SettingKey[];

/** 改了要重启管理端才生效的项：监听地址、端口和证书的主机名。 */
export const RESTART_KEYS: ReadonlySet<SettingKey> = new Set<SettingKey>([
  'agentEntry.host',
  'agentEntry.port',
  'agentEntry.extraHostnames',
  'clientEntry.host',
  'clientEntry.port',
  'clientEntry.hostnames',
  'admin.port',
  'hyperv.enabled',
  'hyperv.vmRoot',
  'hyperv.imageCache',
  'hyperv.uplinkSwitch',
]);

/** 中转端入口证书固定带的主机名。 */
export const AGENT_ENTRY_HOSTNAME = 'deepsea-manager';

/** 证书 SAN 里一个主机名：域名（字母、数字、- 组成的标签，用 . 隔开）或 IP 地址，最长 253 个字符。 */
const DNS_NAME = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
/** 主机名列表最多多少项。 */
export const MAX_HOSTNAMES = 32;
/** 回收时长和 setInterval 的上限。 */
const MAX_TIMER_MS = 2 ** 31 - 1;

function isHostname(v: unknown): boolean {
  return typeof v === 'string' && (net.isIP(v) !== 0 || DNS_NAME.test(v));
}

const isInt = (v: unknown, min: number, max: number): boolean => typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
const isPositive = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v) && v > 0;
const isPort = (v: unknown): boolean => isInt(v, 0, 65535);
/** 监听地址：IP 地址。 */
const isListenHost = (v: unknown): boolean => typeof v === 'string' && net.isIP(v) !== 0;
/** Hyper-V 的两个目录：规则同备份目录。 */
const isAbsDirOrEmpty = (v: unknown): boolean => isBackupDir(v);
/** 交换机名：和 Hyper-V 编排校验 switchRef 的规则一样（hyperv/validate.ts），能存下的名字装网络时也能用。 */
const SWITCH_REF_RE = new RegExp(SWITCH_REF_PATTERN);
const isSwitchName = (v: unknown): boolean => typeof v === 'string' && SWITCH_REF_RE.test(v);
/** 备份目录：空字符串（默认目录），或绝对路径（Windows 上是 X:\ 或 \\server\ 开头的），最长 1024 个字符，不含 NUL。 */
const isBackupDir = (v: unknown): boolean =>
  v === '' ||
  (typeof v === 'string' &&
    v.length <= 1024 &&
    !v.includes('\0') &&
    (process.platform === 'win32' ? /^(?:[A-Za-z]:[\\/]|\\\\[^\\/])/.test(v) : path.isAbsolute(v)));
const isHostnameList = (v: unknown): boolean => Array.isArray(v) && v.length <= MAX_HOSTNAMES && v.every(isHostname);

const VALIDATORS: { readonly [K in SettingKey]: (v: unknown) => boolean } = {
  'agentEntry.host': isListenHost,
  'agentEntry.port': isPort,
  'agentEntry.extraHostnames': isHostnameList,
  'agentEntry.allowFrom': (v) => v === 'vm-network' || v === 'any',
  'login.ipAttemptsPerMinute': (v) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 600,
  'clientEntry.host': isListenHost,
  'clientEntry.port': isPort,
  'clientEntry.hostnames': isHostnameList,
  'admin.host': (v) => v === '127.0.0.1',
  'admin.port': isPort,
  'audit.retentionDays': (v) => isInt(v, 1, 3650),
  'reclaim.idleMs': (v) => isInt(v, 0, MAX_TIMER_MS),
  'reclaim.unattendedMs': (v) => isInt(v, 0, MAX_TIMER_MS),
  'limits.client.bytesPerSec': isPositive,
  // 字节的最大积累量不小于帧大小上限，一条合法的最大帧总能通过（gateway-routing「每条连接的接收速率有上限」）
  'limits.client.bytesBurst': (v) => isPositive(v) && (v as number) >= MAX_FRAME_BYTES,
  'limits.client.framesPerSec': isPositive,
  'limits.client.framesBurst': (v) => isPositive(v) && (v as number) >= 1,
  'limits.client.maxConnections': (v) => isInt(v, 1, 1_000_000),
  'hyperv.enabled': (v) => typeof v === 'boolean',
  'hyperv.vmRoot': isAbsDirOrEmpty,
  'hyperv.imageCache': isAbsDirOrEmpty,
  'hyperv.uplinkSwitch': isSwitchName,
  'upgrade.auto': (v) => typeof v === 'boolean',
  'backup.hour': (v) => isInt(v, 0, 23),
  'backup.keepDays': (v) => isInt(v, 1, 365),
  'backup.dir': isBackupDir,
};

export function isSettingKey(key: string): key is SettingKey {
  return Object.hasOwn(VALIDATORS, key);
}

/** 一项设置的值合不合规（后台改设置时回 400 bad_setting 用）。 */
export function isValidSetting(key: SettingKey, value: unknown): boolean {
  return VALIDATORS[key](value);
}

/**
 * 把 settings 表里读出的值补全成 Settings：没有的项、不认识的键忽略，不合规的值（库被手改过）用默认值。
 * 所以 admin.host 不管库里写的是什么，都是 127.0.0.1。
 */
export function resolveSettings(stored: Record<string, unknown>): Settings {
  const out = { ...DEFAULT_SETTINGS } as Record<SettingKey, unknown>;
  for (const key of SETTING_KEYS) {
    if (!Object.hasOwn(stored, key)) continue;
    const v = stored[key];
    if (isValidSetting(key, v)) out[key] = Array.isArray(v) ? [...v] : v;
  }
  return out as unknown as Settings;
}

function dedupe(list: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const h of list) {
    const k = h.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(h);
  }
  return out;
}

/** 中转端入口证书的 SAN：deepsea-manager 加 agentEntry.extraHostnames，去重（不分大小写），保持顺序。 */
export function agentEntryHostnames(s: Settings): string[] {
  return dedupe([AGENT_ENTRY_HOSTNAME, ...s['agentEntry.extraHostnames']]);
}

/** 使用端入口证书的 SAN：clientEntry.hostnames 加 localhost、127.0.0.1，去重（不分大小写），保持顺序。 */
export function clientEntryHostnames(s: Settings): string[] {
  return dedupe([...s['clientEntry.hostnames'], 'localhost', '127.0.0.1']);
}
