// 参数规则（p3a-vm-infra design.md 决策 3；vm-provisioning「建 VM 的参数先校验」）。
//
// 两处用同一套规则：
// - TS 一侧在调用任何 PowerShell 之前校验（validateCreateVmParams 等）；
// - runner.ps1 按 manager/hyperv/rules.json 再校验一次。rules.json 由 rulesJson() 生成，单元测试保证两边一致。
// 错误一律抛 HyperVParamError，信息只写参数名和规则，不写值。
import { X509Certificate } from 'node:crypto';
import { statSync } from 'node:fs';
import path from 'node:path';
import { HyperVParamError } from './errors.ts';
import { readVhdxVirtualSize } from './vhdx.ts';

/** VM 名、交换机名：同时能做 Hyper-V 的名字、目录名和主机名。 */
export const NAME_PATTERN = '^[a-z0-9][a-z0-9-]{0,62}$';
export const CPU_MIN = 1;
export const CPU_MAX = 64;
/** 内存下限，MiB。Hyper-V 要求内存是 2 MiB 的整数倍，所以还要是偶数。 */
export const MEMORY_MIN_MIB = 1024;
/** 磁盘上限，GiB：VHDX 最大 64 TiB。 */
export const DISK_MAX_GIB = 65536;
export const VLAN_MIN = 2;
export const VLAN_MAX = 4094;
/** managerUrl 只能是这个形状，端口另外检查 1–65535。 */
export const MANAGER_URL_PATTERN = '^wss://deepsea-manager:([1-9][0-9]{0,4})/agent$';
/**
 * token：1–512 个 base64url 字符（p3b-vm-access design.md 决策 14 的 A14）。P2 签发的 `deepsea_at_` 加 base64url 在范围内；
 * 只禁空白时 U+0085 这类字符经 YAML 会变样，所以收紧到不可能被 YAML、ISO 文件名或 shell 解释的字符。
 */
export const TOKEN_PATTERN = '^[A-Za-z0-9_-]{1,512}$';
/**
 * Windows 绝对路径：盘符加至少一段；每段不含 Windows 不允许的字符，
 * 也不含 PowerShell -Path 参数当通配符解释的 `[`、`]`、`*`、`?` 和转义字符反引号。
 * 段名为 `.` 或 `..` 另外拒绝（ABS_PATH_DOT_SEGMENT）。
 */
export const ABS_PATH_PATTERN = '^[A-Za-z]:(\\\\[^\\\\/:*?"<>|\\[\\]`\\x00-\\x1f]+)+$';
/** 路径里出现 `.` 或 `..` 段就拒绝（要求调用方给规范化过的路径）。 */
export const ABS_PATH_DOT_SEGMENT = '\\\\\\.{1,2}(\\\\|$)';
/** MAC 地址：12 位大写十六进制，不带分隔符（Hyper-V 的写法）。 */
export const MAC_PATTERN = '^[0-9A-F]{12}$';
/** 点分十进制的 IPv4，每段 0-255、不带前导零（路由 VM 的 dropAddresses，p3b-vm-access design.md 决策 5）。 */
export const IPV4_PATTERN = '^(?:(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])$';
/** 已有交换机的名字（上行交换机，如 `Default Switch`）：字母数字开头，只含字母、数字、空格、`.`、`_`、`(`、`)`、`-`。 */
export const SWITCH_REF_PATTERN = '^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,63}$';
/** 构建 VM 的串口命名管道名（不含 `\\.\pipe\` 前缀）。 */
export const PIPE_NAME_PATTERN = '^deepsea-[a-z0-9-]{1,80}$';
/** 构建时经虚拟键盘输入的文本：只允许小写字母和回车（只用来回答 `Continue with autoinstall?`）。 */
export const KEYBOARD_TEXT_PATTERN = '^[a-z\\r\\n]{1,16}$';
/** 正常关机的期限，秒。 */
export const GRACE_SEC_MIN = 1;
export const GRACE_SEC_MAX = 3600;

/** 一条参数规则。rules.json 里就是这个形状。 */
export type Rule =
  | { type: 'string'; pattern: string }
  | { type: 'int'; min: number; max: number; even?: boolean }
  | { type: 'bool' }
  | { type: 'path' }
  | { type: 'optPath' }
  | { type: 'pathList'; maxItems: number };

export const RULES = {
  name: { type: 'string', pattern: NAME_PATTERN },
  cpus: { type: 'int', min: CPU_MIN, max: CPU_MAX },
  memoryMiB: { type: 'int', min: MEMORY_MIN_MIB, max: 16 * 1024 * 1024, even: true },
  diskGiB: { type: 'int', min: 1, max: DISK_MAX_GIB },
  vlan: { type: 'int', min: VLAN_MIN, max: VLAN_MAX },
  graceSec: { type: 'int', min: GRACE_SEC_MIN, max: GRACE_SEC_MAX },
  path: { type: 'path' },
  /** 绝对路径，或空字符串表示没有。 */
  optPath: { type: 'optPath' },
  pathList: { type: 'pathList', maxItems: 4 },
  /** 已有交换机的名字，比如上行用的 `Default Switch`。 */
  switchRef: { type: 'string', pattern: SWITCH_REF_PATTERN },
  mac: { type: 'string', pattern: MAC_PATTERN },
  ipv4: { type: 'string', pattern: IPV4_PATTERN },
  pipeName: { type: 'string', pattern: PIPE_NAME_PATTERN },
  keyboardText: { type: 'string', pattern: KEYBOARD_TEXT_PATTERN },
  bool: { type: 'bool' },
} as const satisfies Record<string, Rule>;

export type RuleName = keyof typeof RULES;

/**
 * runner.ps1 接受的操作和每个操作的参数（参数名 → 规则名）。参数都是必填的，多给的参数也算错。
 * 新增操作要同时改这里、DeepSeaHyperV.psm1 和 rules.json。
 */
export const OPS = {
  createVm: {
    name: 'name',
    cpus: 'cpus',
    memoryMiB: 'memoryMiB',
    diskGiB: 'diskGiB',
    vlan: 'vlan',
    switchName: 'name',
    baseImage: 'path',
    vmRoot: 'path',
    seedPath: 'path',
  },
  startVm: { name: 'name' },
  stopVm: { name: 'name', graceSec: 'graceSec' },
  restartVm: { name: 'name', graceSec: 'graceSec' },
  removeVm: { name: 'name' },
  ejectSeed: { name: 'name' },
  getVmState: { name: 'name' },
  inspectVm: { name: 'name' },
  listVms: { prefix: 'name' },
  getSwitch: { switchName: 'name' },
  listSwitches: { prefix: 'name' },
  createSwitch: { switchName: 'name' },
  removeSwitch: { switchName: 'name' },
  /** 交换机上除了 exceptVm 这台 VM 之外还接着网卡就以 exists 失败（removeNetwork 删路由 VM 之前查，审查 R2-F-3）。 */
  checkSwitchFree: { switchName: 'name', exceptVm: 'name' },
  // p3b-vm-access 决策 2：交换机上在用的 access VLAN，返回 [{vmName, vlan}]
  listSwitchVlans: { switchName: 'name' },
  createRouterVm: {
    name: 'name',
    switchName: 'name',
    uplinkSwitch: 'switchRef',
    baseImage: 'path',
    vmRoot: 'path',
    seedPath: 'path',
    trunkMac: 'mac',
    uplinkMac: 'mac',
  },
  createBuildVm: {
    name: 'name',
    vmRoot: 'path',
    diskPath: 'path',
    /** 空字符串：新建 diskGiB 大小的空动态盘（第一阶段）；否则建以它为父盘的差分盘（第二阶段）。 */
    parentDisk: 'optPath',
    diskGiB: 'diskGiB',
    dvdPaths: 'pathList',
    pipeName: 'pipeName',
    cpus: 'cpus',
    memoryMiB: 'memoryMiB',
    switchName: 'switchRef',
  },
  typeText: { name: 'name', text: 'keyboardText' },
  convertVhd: { source: 'path', dest: 'path' },
  getVhd: { path: 'path' },
} as const satisfies Record<string, Record<string, RuleName>>;

export type OpName = keyof typeof OPS;

/** 建 VM 的参数（vm-provisioning「建 VM 的参数先校验」）。 */
export interface CreateVmParams {
  /** VM 名，也是主机名和 VM 目录名。 */
  name: string;
  cpus: number;
  memoryMiB: number;
  /** 系统盘大小，GiB；不小于黄金镜像的虚拟大小。 */
  diskGiB: number;
  /** VLAN 号，2–4094，由调用方分配。 */
  vlan: number;
  /** `wss://deepsea-manager:<端口>/agent`。 */
  managerUrl: string;
  /** 中转端信任的 CA 证书，PEM。 */
  caPem: string;
  /** 中转端的接入 token 明文。只写进 seed ISO，不交给 PowerShell。 */
  token: string;
  /** VM 接的交换机（网络安装建的 Private 交换机）。 */
  switchName: string;
  /** 黄金镜像（agent-<哈希>.vhdx）的绝对路径。 */
  baseImage: string;
  /** VM 根目录的绝对路径，已存在。VM 的文件放在 `<vmRoot>\<name>\`。 */
  vmRoot: string;
}

export interface ValidateOptions {
  /** 读黄金镜像的虚拟大小（字节）。默认读 VHDX 头（vhdx.ts）。测试可以换掉。 */
  imageVirtualSizeBytes?: (imagePath: string) => number;
}

/** 校验过的建 VM 参数：路径都已规范化成绝对路径，managerUrl 拆出了端口。 */
export interface ValidCreateVmParams extends CreateVmParams {
  relayPort: number;
}

/**
 * 校验建 VM 的参数，按 CreateVmParams 里字段的顺序检查，遇到第一个不合格的就抛 HyperVParamError。
 * 不启动任何进程；只读文件系统（路径是否存在、镜像的虚拟大小）。
 */
export function validateCreateVmParams(params: CreateVmParams, options: ValidateOptions = {}): ValidCreateVmParams {
  const name = validateName(params.name);
  const cpus = expectRule<number>('cpus', params.cpus, RULES.cpus, `integer ${CPU_MIN}-${CPU_MAX}`);
  const memoryMiB = expectRule<number>('memoryMiB', params.memoryMiB, RULES.memoryMiB, `even integer >= ${MEMORY_MIN_MIB}`);
  const diskGiB = expectRule<number>('diskGiB', params.diskGiB, RULES.diskGiB, `integer 1-${DISK_MAX_GIB}`);
  const vlan = validateVlan(params.vlan);
  const relayPort = validateManagerUrl(params.managerUrl);
  const caPem = validateCaPem(params.caPem);
  const token = validateToken(params.token);
  const switchName = validateName(params.switchName, 'switchName');
  const baseImage = validateExistingPath(params.baseImage, 'baseImage', 'file');
  const vmRoot = validateExistingPath(params.vmRoot, 'vmRoot', 'dir');
  const readSize = options.imageVirtualSizeBytes ?? readVhdxVirtualSize;
  let imageBytes: number;
  try {
    imageBytes = readSize(baseImage);
  } catch {
    throw new HyperVParamError('baseImage', 'must be a readable VHDX image');
  }
  if (diskGiB * GiB < imageBytes) throw new HyperVParamError('diskGiB', 'must not be smaller than the base image virtual size');
  return { name, cpus, memoryMiB, diskGiB, vlan, managerUrl: params.managerUrl, caPem, token, switchName, baseImage, vmRoot, relayPort };
}

const GiB = 1024 ** 3;

function expectRule<T>(param: string, value: unknown, rule: Rule, description: string): T {
  if (!checkRule(rule, value)) throw new HyperVParamError(param, `must be ${description}`);
  return value as T;
}

/** 校验单个 VM 名（开机、关机、删除等只给名字的操作用）。 */
export function validateName(value: unknown, param = 'name'): string {
  return expectRule(param, value, RULES.name, `a name matching ${NAME_PATTERN}`);
}

/** 校验 VLAN 号。 */
export function validateVlan(value: unknown, param = 'vlan'): number {
  return expectRule(param, value, RULES.vlan, `integer ${VLAN_MIN}-${VLAN_MAX}`);
}

/** 校验 managerUrl，返回端口。 */
export function validateManagerUrl(value: unknown, param = 'managerUrl'): number {
  const m = typeof value === 'string' ? fullMatch(MANAGER_URL_PATTERN, value) : null;
  const port = m === null ? NaN : Number(m[1]);
  if (!(port >= 1 && port <= 65535)) throw new HyperVParamError(param, 'must be wss://deepsea-manager:<port>/agent');
  return port;
}

/**
 * 校验 CA：恰好一张能被解析的 PEM 证书。
 * 块的正文只许 base64 字符和换行，所以夹着私钥或第二张证书的串（"证书 + PRIVATE KEY + 证书"）不合格：
 * 整串会原样写进 seed，私钥不能进 VM。
 */
export function validateCaPem(value: unknown, param = 'caPem'): string {
  if (typeof value !== 'string' || !/^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*$/.test(value)) {
    throw new HyperVParamError(param, 'must be a PEM certificate');
  }
  try {
    new X509Certificate(value);
  } catch {
    throw new HyperVParamError(param, 'must be a PEM certificate');
  }
  return value;
}

/** 校验 token：TOKEN_PATTERN。错误信息不含 token。 */
export function validateToken(value: unknown, param = 'token'): string {
  if (typeof value !== 'string' || fullMatch(TOKEN_PATTERN, value) === null) {
    throw new HyperVParamError(param, 'must be 1-512 characters from A-Z a-z 0-9 _ -');
  }
  return value;
}

/** 校验已存在的绝对路径（kind 是要求的类型），返回规范化后的路径。 */
export function validateExistingPath(value: unknown, param: string, kind: 'file' | 'dir'): string {
  if (typeof value !== 'string' || !path.win32.isAbsolute(value)) throw new HyperVParamError(param, 'must be an absolute path');
  const normalized = path.win32.resolve(value);
  if (!checkRule(RULES.path, normalized)) throw new HyperVParamError(param, 'contains characters that are not allowed');
  let st;
  try {
    st = statSync(normalized);
  } catch {
    throw new HyperVParamError(param, 'must exist');
  }
  if (kind === 'file' ? !st.isFile() : !st.isDirectory()) throw new HyperVParamError(param, `must be an existing ${kind === 'file' ? 'file' : 'directory'}`);
  return normalized;
}

/**
 * 按 OPS 表校验一个操作的参数：和 runner.ps1 做的检查完全相同（不查路径是否存在）。
 * 参数缺了、多了、类型或规则不对都抛 HyperVParamError。
 */
export function validateOpParams(op: OpName, params: Record<string, unknown>): void {
  const spec: Record<string, RuleName> | undefined = Object.hasOwn(OPS, op) ? OPS[op] : undefined;
  if (spec === undefined) throw new HyperVParamError('op', 'unknown operation');
  if (typeof params !== 'object' || params === null || Array.isArray(params)) throw new HyperVParamError('params', 'must be an object');
  for (const key of Object.keys(params)) {
    if (!Object.hasOwn(spec, key)) throw new HyperVParamError(key, 'unknown parameter');
  }
  for (const [key, ruleName] of Object.entries(spec)) {
    if (!Object.hasOwn(params, key)) throw new HyperVParamError(key, 'missing');
    if (!checkRule(RULES[ruleName], params[key])) throw new HyperVParamError(key, `does not match rule ${ruleName}`);
  }
}

/** 整个字符串匹配 pattern（不是部分匹配），返回匹配结果。runner.ps1 用同样的判定。 */
function fullMatch(pattern: string, value: string): RegExpExecArray | null {
  const m = new RegExp(pattern).exec(value);
  return m !== null && m.index === 0 && m[0].length === value.length ? m : null;
}

/** 按一条规则检查一个值（不查路径是否存在）。合格返回 true。 */
export function checkRule(rule: Rule, value: unknown): boolean {
  switch (rule.type) {
    case 'string':
      return typeof value === 'string' && fullMatch(rule.pattern, value) !== null;
    case 'int':
      return (
        typeof value === 'number' &&
        Number.isSafeInteger(value) &&
        value >= rule.min &&
        value <= rule.max &&
        (rule.even !== true || value % 2 === 0)
      );
    case 'bool':
      return typeof value === 'boolean';
    case 'path':
      return typeof value === 'string' && fullMatch(ABS_PATH_PATTERN, value) !== null && !new RegExp(ABS_PATH_DOT_SEGMENT).test(value);
    case 'optPath':
      return value === '' || checkRule({ type: 'path' }, value);
    case 'pathList':
      return Array.isArray(value) && value.length <= rule.maxItems && value.every((v) => checkRule({ type: 'path' }, v));
  }
}

/**
 * rules.json 的内容：`{ rules: RULES, ops: OPS, path: { pattern, dotSegment } }`，格式化成两个空格缩进、末尾换行的 JSON 文本。
 * path 是 path 类规则用的两个正则（ABS_PATH_PATTERN、ABS_PATH_DOT_SEGMENT）。
 */
export function rulesJson(): string {
  return `${JSON.stringify({ rules: RULES, ops: OPS, path: { pattern: ABS_PATH_PATTERN, dotSegment: ABS_PATH_DOT_SEGMENT } }, null, 2)}\n`;
}
