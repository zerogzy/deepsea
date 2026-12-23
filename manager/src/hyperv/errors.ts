// Hyper-V 编排的错误（p3a-vm-infra design.md 决策 2）。
//
// 错误信息里不写参数的值（尤其是 token）：参数错误只写参数名，PowerShell 的错误只写操作名、错误码和退出码。

/** runner.ps1 回报的错误码，加上 TS 一侧自己产生的 timeout。 */
export type HyperVErrorCode = 'bad_param' | 'exists' | 'not_found' | 'permission' | 'hyperv' | 'timeout';

export const HYPERV_ERROR_CODES: readonly HyperVErrorCode[] = ['bad_param', 'exists', 'not_found', 'permission', 'hyperv', 'timeout'];

/** 参数不合格。在调用任何 Hyper-V 命令之前抛出；message 只写参数名和规则，不写值。 */
export class HyperVParamError extends Error {
  override name = 'HyperVParamError';
  readonly code = 'bad_param' as const;
  /** 不合格的参数名，例如 "name"、"vlan"、"token"。 */
  readonly param: string;
  /** 违反了哪条规则，不含参数的值。 */
  readonly rule: string;

  constructor(param: string, rule: string) {
    super(`invalid parameter ${param}: ${rule}`);
    this.param = param;
    this.rule = rule;
  }
}

export interface HyperVOpErrorExtra {
  /** PowerShell 进程的退出码；进程没退出（超时被结束）时为 null；没有进程时省略。 */
  exitCode?: number | null;
  /** runner 回报 bad_param 时的参数名。 */
  param?: string;
}

/** 一次 Hyper-V 操作失败（PowerShell 回报的错误、进程异常退出、超时、输出不是合法的 JSON）。 */
export class HyperVOpError extends Error {
  override name = 'HyperVOpError';
  /** 操作名，例如 "createVm"。 */
  readonly op: string;
  readonly code: HyperVErrorCode;
  readonly exitCode: number | null | undefined;
  readonly param: string | undefined;

  /** detail 是说明，不能含 stdin 的内容。 */
  constructor(op: string, code: HyperVErrorCode, detail: string, extra: HyperVOpErrorExtra = {}) {
    const parts = [`hyperv op ${op} failed (${code})`];
    if (extra.exitCode !== undefined) parts.push(`exit code ${extra.exitCode}`);
    if (extra.param !== undefined) parts.push(`param ${extra.param}`);
    super(`${parts.join(', ')}: ${detail}`);
    this.op = op;
    this.code = code;
    this.exitCode = extra.exitCode;
    this.param = extra.param;
  }
}
