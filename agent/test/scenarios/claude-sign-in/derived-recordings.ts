// claude-sign-in 场景测试共用的、在真实录制上改出的回放脚本（不是测试文件）。中转端和管理端的场景测试都用它。
// 只依赖 test-kit 的回放，不依赖中转端实现。
//
// 依据（故障脚本必须注明它基于哪份真实录制、改了什么、为什么）：
// - 真实录制只有 auth-login-incomplete、auth-login-rejected（和由 rejected 改出的 auth-login-link-localhost），
//   没有授权成功的录制：真的授权成功要消耗真实账号，录制脚本不做（p2-manager design.md 决策 18）。
// - 这里的每个脚本都在 auth-login-rejected 或 auth-login-incomplete 上改，改动写在各函数的注释里。
// - 故障注入的 exit、hold 要放在录制的 err 行（第 6 行）之前，而 withFaults 只接受 out 行的行号；
//   回放本身对 err 行同样执行故障（replay.ts 的 pump 对 out 和命令行回放的 err 行一视同仁），所以这里直接写 faults 字段。
import { loadCliRecording } from '../../../../packages/test-kit/src/index.ts';
import type { CliReplay, RecordLine, ReplayProcess, ReplayScript } from '../../../../packages/test-kit/src/index.ts';

/** 录制里授权链接的查询部分（脱敏后的固定假值）：日志、数据目录里都不该出现。 */
export const LINK_QUERY = 'moor-test-query';
/** auth-login-rejected、auth-login-incomplete 打出的授权链接。 */
export const RECORDED_LINK = `https://claude.ai/oauth/authorize?${LINK_QUERY}`;
/** secondLinkScript 打出的链接。 */
export const SECOND_LINK = `https://claude.ai/oauth/authorize?${LINK_QUERY}-2`;
/** otherLinkFirstScript 先打出的、不合格的链接。 */
export const OTHER_LINK = 'https://example.invalid/oauth/authorize?x=1';

/** 录制第 n 行（文件行号）。 */
function lineAt(script: ReplayScript, fileLine: number): RecordLine {
  const l = script.lines.find((x) => x.fileLine === fileLine);
  if (l === undefined) throw new Error(`${script.name}: no line ${fileLine}`);
  return l;
}

export function rejectedScript(): ReplayScript {
  return loadCliRecording('auth-login-rejected');
}

export function incompleteScript(): ReplayScript {
  return loadCliRecording('auth-login-incomplete');
}

export function linkLocalhostScript(): ReplayScript {
  return loadCliRecording('auth-login-link-localhost');
}

/**
 * 授权成功。基于 auth-login-rejected：收到 code（第 5 行 in）之后、打出 "That code wasn't accepted"（第 6 行 err）之前，
 * 以退出码 0 退出。真的 claude 授权成功时也是收到 code 后自己以 0 退出（规格 claude-sign-in「提交 code」）。
 */
export function successScript(): ReplayScript {
  const base = rejectedScript();
  return { ...base, name: 'auth-login-success（基于 auth-login-rejected）', faults: [{ kind: 'exit', beforeLine: 6, code: 0 }] };
}

/**
 * 提交后一直等，直到测试放行再给结果。基于 auth-login-rejected：在第 6 行（err，"That code wasn't accepted"）之前 hold，
 * 放行后照录制以 1 退出。用来让第一次 submit 停在"等结果"上。
 */
export function heldRejectedScript(until: Promise<void>): ReplayScript {
  const base = rejectedScript();
  return { ...base, name: 'auth-login-rejected-held（基于 auth-login-rejected）', faults: [{ kind: 'hold', beforeLine: 6, until }] };
}

/**
 * 先打出别的链接。基于 auth-login-rejected：在真实链接（第 4 行）前面多打一行 OTHER_LINK（主机不是 claude.ai / claude.com），
 * 其余不变。规格 claude-sign-in「识别授权链接」的"先打出别的链接"。
 */
export function otherLinkFirstScript(): ReplayScript {
  const base = rejectedScript();
  const l4 = lineAt(base, 4);
  const extra: RecordLine = { fileLine: 101, t: l4.t, dir: 'out', line: OTHER_LINK };
  const lines: RecordLine[] = [];
  for (const l of base.lines) {
    if (l.fileLine === 4) lines.push(extra);
    lines.push(l);
  }
  return { ...base, name: 'auth-login-other-link-first（基于 auth-login-rejected）', lines };
}

/**
 * 第二次启动打出的链接和第一次不同。基于 auth-login-rejected：把第 4 行的链接换成 SECOND_LINK（查询部分多一个 -2），
 * 用来区分"再点一次开始授权"返回的是新进程的链接。
 */
export function secondLinkScript(): ReplayScript {
  const base = rejectedScript();
  return {
    ...base,
    name: 'auth-login-second-link（基于 auth-login-rejected）',
    lines: base.lines.map((l) => (l.fileLine === 4 ? { ...l, line: SECOND_LINK } : l)),
  };
}

/**
 * code 不完整的提示出现两次。基于 auth-login-incomplete：真的 claude 打出提示后继续等 code（录制录到提示后由录制脚本结束进程），
 * 这里把第 5 行（in）和第 6 行（err，提示）再接一遍，表示第二次写进来的 code 也收到、也再提示一次；之后照录制一直等到被结束。
 */
export function incompleteTwiceScript(): ReplayScript {
  const base = incompleteScript();
  const in5 = lineAt(base, 5);
  const err6 = lineAt(base, 6);
  const lines: RecordLine[] = [];
  for (const l of base.lines) {
    lines.push(l);
    if (l.fileLine === 6) {
      lines.push({ ...in5, fileLine: 105 });
      lines.push({ ...err6, fileLine: 106 });
    }
  }
  return { ...base, name: 'auth-login-incomplete-twice（基于 auth-login-incomplete）', lines };
}

/** 按启动顺序依次用 scripts 里的第 n 份（每份一个 createCliReplay），超出时用最后一份。 */
export function cliSequence(replays: CliReplay[]): CliReplay {
  const spawns: CliReplay['spawns'] = [];
  const errors: string[] = [];
  let n = 0;
  return {
    spawn(args, options) {
      const r = replays[Math.min(n++, replays.length - 1)]!;
      const proc = r.spawn(args, options);
      spawns.push(r.spawns[r.spawns.length - 1]!);
      return proc;
    },
    spawns,
    get errors() {
      return [...errors, ...replays.flatMap((r) => r.errors)];
    },
  };
}

/** 回放进程已经结束（被结束或自己退出）。 */
export function procEnded(proc: ReplayProcess): boolean {
  return proc.killed || proc.exitCode !== null || proc.signalCode !== null;
}
