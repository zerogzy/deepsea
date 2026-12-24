// 管理端专用方法（agent.*）的处理函数（p2-manager design.md 决策 9、15）。连接层解码时已核对 cid 为 mgr
// （protocol codec.ts：cid 不是 mgr 的回 UNKNOWN_METHOD，不执行），这里只管执行。
//
// - agent.logout：跑 `claude auth logout`，最多等 LOGOUT_TIMEOUT_MS。退出码 0 回 {}；退出码非 0、超时或没能启动回
//   EXEC_FAILED，message 是固定的文字，不带命令行的输出。
// - agent.setReclaim：两个时长已由协议层校验（0 到 MAX_RECLAIM_MS 的整数，不合法回 BAD_REQUEST、不到这里），
//   交给 setReclaim 立即换掉、对所有会话重算到期时刻，回 {}。
// - 其余方法（授权、健康、用量）在后面的组里加。
import { rpcError } from '@moor/protocol';
import { runClaudeCli } from './claude-cli.ts';
import type { CliProcess, SpawnClaudeCli } from './claude-cli.ts';
import { RpcFailure } from './connection.ts';
import type { ManagerHandlers } from './connection.ts';

/** 中转端等 `claude auth logout` 的期限，和管理端等 agent.logout 的一样长（MANAGER_METHOD_TIMEOUT_MS）。 */
export const LOGOUT_TIMEOUT_MS = 30_000;

export interface MgrMethodsDeps {
  spawnCli: SpawnClaudeCli;
  /** 交给 claude 命令行的环境变量。 */
  env: () => Record<string, string | undefined>;
  /** 每个启动了的命令行进程交给它（中转端关闭时结束还在跑的）。 */
  track?: (proc: CliProcess) => void;
  /** agent.setReclaim：换掉回收时长（SessionManager.setReclaim）。 */
  setReclaim?: (reclaim: { idleMs: number; unattendedMs: number }) => void;
}

export function createMgrHandlers(deps: MgrMethodsDeps): Partial<ManagerHandlers> {
  return {
    'agent.logout': async () => {
      const r = await runClaudeCli(deps.spawnCli, ['auth', 'logout'], {
        timeoutMs: LOGOUT_TIMEOUT_MS,
        env: deps.env(),
        ...(deps.track === undefined ? {} : { onSpawn: deps.track }),
      });
      if (r.code === 0 && !r.timedOut) return {};
      throw new RpcFailure(rpcError('EXEC_FAILED', r.timedOut ? 'claude auth logout timed out' : 'claude auth logout failed'));
    },
    ...(deps.setReclaim === undefined
      ? {}
      : {
          'agent.setReclaim': (p: { idleMs: number; unattendedMs: number }) => {
            deps.setReclaim!(p);
            return {};
          },
        }),
  };
}
