// 中转端整体（规格 agent-session、session-event-stream、agent-exec，design.md 决策 8、9、10）：
// 一条到管理端的连接（connection.ts）、一组会话（sessions.ts）、exec（exec.ts）。
//
// 会话：
// - session.open（p1a design.md 决策 1–3、8）：
//   - 带 resume 时，先找 Claude 对话 ID 相同的未结束会话（查完会话记录后再找一次），找到就返回它的 sid 和 attached: true，
//     不启动进程，忽略其他参数；resume 按小写比较；
//   - 检查 cwd（不存在或不是目录回 BAD_REQUEST，不启动 claude）；未给 cwd 时用 HOME；
//   - 带 resume 时用 findConversation(resume, cwd) 查会话记录，没有回 NO_SUCH_CONVERSATION（不带路径），不启动 claude；
//   - 生成全局唯一的 sid（UUID），启动一次 query()：prompt 是用户消息队列，options 带 cwd、model、effort、
//     新对话的 sessionId（中转端生成的 UUID）或接上的 resume、permissionMode（不带时显式 'auto'）加
//     allowDangerouslySkipPermissions、includePartialMessages、pathToClaudeCodeExecutable，以及测试时注入的
//     spawnClaudeCodeProcess；会话记录写进磁盘（SDK 默认）。新会话为 idle，返回 {sid, claudeSessionId, attached: false}。
//   - P1c（p1c design.md 决策 6、7）：每次启动都显式带默认系统提示（preset 加 appendSystemPrompt）、settingSources
//     和思考摘要；disabledSkills、disabledMcpServers 合成 disallowedTools（非空时才传）；参数在 schema 里校验，
//     不合法回 BAD_REQUEST、不启动 claude。appendSystemPrompt 和禁用列表记在会话上，休眠后以 resume 启动时原样带上。
//   - forkAt（只能和 resume 一起）：分叉。不接到已有会话上；先查原对话（没有回 NO_SUCH_CONVERSATION），
//     再查分叉点（找不到同样回 NO_SUCH_CONVERSATION，不带路径），以 forkSession、resumeSessionAt 启动；
//     回收时查到新对话已有记录就改用普通 resume。
// - session.send：sid 不存在回 NO_SUCH_SESSION，已结束回 SESSION_ENDED；消息进队列后回 {}，会话为 running。
//   读到 result 消息回到 idle。会话休眠之前的所有轮次用同一个 claude 进程；dormant 时以 resume 启动新进程
//   （p1a design.md 决策 4、5），回收进行中收到的消息等旧进程退出后交给新进程。
// - 空闲回收（p1a design.md 决策 4，时长来自 reclaim）：空闲满 idleMs，或者只在等回答、没人订阅满 unattendedMs
//   时结束 claude 进程，追加 {type:'deepsea_session_state',state:'dormant',reason:'idle'|'unattended'}；
//   无人值守的先作废待回答的请求。
// - session.answer（p1a design.md 决策 6）：回答 control_request；请求不存在或已结束回 NO_SUCH_REQUEST。
// - 控制指令（p1a design.md 决策 7）：session.setModel、setEffort、setPermissionMode、stopTask 交给 claude，最多等
//   controlTimeoutMs；超时、claude 拒绝回 CONTROL_FAILED（data.reason 为 timeout、rejected，message 不带 claude 的原文），
//   调用期间会话结束回 SESSION_ENDED。dormant 时前三个只记下设置、下次启动时带上，stopTask 回 CONTROL_FAILED
//   （no_process）；都不启动进程。
// - session.interrupt：running 时调用 query 的 interrupt()，最多等 interruptTimeoutMs；idle、dormant 时不中断，
//   状态不变。不存在回 NO_SUCH_SESSION，已结束回 SESSION_ENDED。
//   带 stopTasks: true（p1c design.md 决策 7）时，中断之后再逐个停掉在跑的后台任务，某个停失败照样停其余的，
//   最后报第一个失败的原因；idle 时只停任务；dormant 或回收中直接回 {}（没有进程，也就没有任务），不启动进程。
// - session.close：结束队列，等 claude 退出最多 closeTimeoutMs，超时强制结束；追加结束事件
//   {type:'deepsea_session_state',state:'ended',reason:'closed'}，之后 send、interrupt 回 SESSION_ENDED。
//   dormant 的会话没有进程要结束，直接追加结束事件。
//   对已结束的会话再 close 回 {}。
// - claude 进程意外退出（读循环结束或抛错，且没有调用过 close）：会话为 ended，追加结束事件，
//   reason 为 'claude_exited'；其他会话不受影响。
// - session.list：所有会话（含保留着的已结束会话，最多 16 个，见 sessions.ts）的 sid、state、lastSeq（还没有事件时为 0）、
//   claudeSessionId、pending；P1c 起还有 cwd、model、effort、permissionMode 和在跑的后台任务数 backgroundTasks。
// - session.pendingRequests（p1c，规格 session-approval「列出待回答的请求」）：只读，返回会话里每个待回答请求的
//   原始 control_request 事件，不算会话的活动；休眠或已结束的会话返回空数组，不存在回 NO_SUCH_SESSION。
//   事件被换成 deepsea_event_omitted 的请求已经作废，不在列表里。
// 事件：
// - claude 的每条消息按顺序编号（每个会话从 1 开始），放进每个会话一个的环形缓冲（eventBufferSize 条，默认 10000），
//   再推给这个会话的订阅者。放进缓冲之前：msg 嵌套超过 MAX_JSON_DEPTH - 1 层的换成
//   {type:'deepsea_event_omitted',reason:'too_deep'}；编码成事件帧（cid 按最长 ID 估）超过 MAX_FRAME_BYTES 的换成
//   {type:'deepsea_event_omitted',reason:'too_large',bytes:<原消息编码后的字节数>}。
// - session.subscribe(sid, afterSeq)：afterSeq 大于最新序号回 BAD_REQUEST；早于保留范围（afterSeq < 最早序号 - 1）
//   回 STREAM_GAP，data 为 {oldestSeq}。否则按发送积压分批补发 afterSeq 之后的事件，追上后把这条连接（cid）
//   登记为实时订阅者，再回响应（events.ts，design.md 决策 9）；同一 cid 重复订阅以最后一次为准。
// - 收到 client_gone(cid) 时取消该 cid 的全部订阅；与管理端的连接断开时取消全部订阅
//   （管理端重启后 cid 会被重新分配，旧订阅不能留到新连接上）。
// exec：交给 runExec，shell 和 shellArgs 来自选项；exec.stream 交给 runExecStream，同样的 shell。
// 管理端专用方法（mgr-methods.ts，p2-manager design.md 决策 9、15）：agent.logout 跑 `claude auth logout`；claude 命令行
// 由 spawnClaudeCli 启动（默认按 claudePath 真的启动，测试注入回放），关闭中转端时结束还在跑的命令行进程。
// 流（streams.ts）：流帧交给 StreamManager；使用端断开（client_gone）、和管理端断开时结束对应的流。
// 文件操作（files.ts）：fs.* 交给 files.ts，相对路径按 homeDir（默认 os.homedir()）解析；fs.download、fs.upload
// 和 exec.stream 一样在处理函数一开始登记流。
//
// 中转端入口（main.ts）不支持录制：录制只在开发 VM 上用 scripts/sdk-spike.ts 进行，
// 正式运行的中转端不会因为某个环境变量就把对话原文写到磁盘上（review.md 第 2 组第 1 轮的待办）。
import os from 'node:os';
import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import type { AgentUsageDay, BackoffOptions } from '@deepsea/protocol';
import { realSpawnClaudeCli } from './claude-cli.ts';
import type { CliProcess, SpawnClaudeCli } from './claude-cli.ts';
import { startAgentConnection } from './connection.ts';
import { createMgrHandlers } from './mgr-methods.ts';
import { SignInManager } from './sign-in/sign-in-manager.ts';
import { buildChildEnv, resolveClaudeConfigDir } from './child-env.ts';
import { HealthMonitor } from './health.ts';
import type { HealthTimeouts } from './health.ts';
import { readAgentVersion, writeConnectedMarker } from './version.ts';
import { UpgradeReceiver } from './upgrade.ts';
import type { UpgradeOptions } from './upgrade.ts';
import type { QuotaFetch } from './quota.ts';
import { UsageScanner } from './usage/scan.ts';
import type { SignInTimeouts } from './sign-in/sign-in-manager.ts';
import type { AgentConnection, AgentLogger } from './connection.ts';
import { runExec } from './exec.ts';
import { runExecStream } from './exec-stream.ts';
import { fsList, fsMkdir, fsRealpath, fsRemove, fsRename, fsStat, openDownload, openUpload } from './files.ts';
import type { FilesOptions } from './files.ts';
import { createFlowControl } from './flow-control.ts';
import { StreamManager } from './streams.ts';
import { DEFAULT_CONTROL_TIMEOUT_MS, DEFAULT_RECLAIM, SessionManager } from './sessions.ts';
import type { FindConversation, FindMessage, ReclaimOptions } from './sessions.ts';

export interface AgentOptions {
  /** wss://.../agent */
  managerUrl: string;
  ca: string;
  token: string;
  /** exec 用的 shell。 */
  shell: string;
  /** exec 的 shell 参数，默认 ['-lc']。 */
  shellArgs?: string[];
  /** claude 可执行文件；不给时由 SDK 自己查找。 */
  claudePath?: string;
  /** 测试时注入的模拟 claude（test-kit 的 createReplaySpawn）。 */
  spawnClaudeCodeProcess?: (options: SpawnOptions) => SpawnedProcess;
  /** 测试时注入的 claude 命令行回放（test-kit 的 createCliReplay().spawn，p2-manager design.md 决策 15）。 */
  spawnClaudeCli?: SpawnClaudeCli;
  /** Claude 授权（p2-manager design.md 决策 12）：期限（测试用短时长）、BROWSER 临时目录的父目录。 */
  signIn?: { timeouts?: Partial<SignInTimeouts>; browserParentDir?: string };
  /**
   * claude 的配置目录（p2-manager 决策 15），绝对路径。设了就放进子进程环境的 CLAUDE_CONFIG_DIR，读额度凭据也用它；
   * 没设时用继承来的 CLAUDE_CONFIG_DIR，再没有就用 ~/.claude。
   */
  claudeConfigDir?: string;
  /**
   * 健康信息（决策 13）：额度请求函数（测试注入）、后台检查的开关和间隔、各项的期限。
   * background 默认 false：后台检查会启动 `claude mcp list`、拿配置目录里的凭据请求额度接口，直接调 startAgent 的测试
   * 不该碰到这些；生产入口 main.ts 显式传 true。
   */
  health?: {
    fetchQuota?: QuotaFetch;
    background?: boolean;
    backgroundIntervalMs?: number;
    timeouts?: Partial<HealthTimeouts>;
    /** 版本文件（p3b-vm-access 决策 9），默认 version.ts 的 DEFAULT_VERSION_FILE。 */
    versionFile?: string;
    /** 最近一次升级的结果文件，默认 DEFAULT_LAST_UPGRADE_FILE。 */
    lastUpgradeFile?: string;
  };
  /**
   * 握手成功后把自己的版本写进这个文件（升级脚本据此判断新版本连上了，决策 9）。不给时不写；main.ts 给
   * DEFAULT_CONNECTED_FILE。版本为 null、目录不存在时不写，不报错。
   */
  connectedFile?: string;
  /**
   * 升级（p3b-vm-access 决策 9）：暂存目录和交给升级脚本的函数。不给时 agent.upgrade.* 都回 UPGRADE_FAILED（unsupported）；
   * main.ts 在 /usr/local/sbin/deepsea-agent-upgrade 存在时给出。
   */
  upgrade?: UpgradeOptions;
  eventBufferSize?: number;
  /** 中断的超时，默认 30000。 */
  interruptTimeoutMs?: number;
  /** 关闭时等 claude 退出的时间，默认 5000。 */
  closeTimeoutMs?: number;
  /** 控制指令等 claude 回应的期限，默认 30000（design.md 决策 7）。 */
  controlTimeoutMs?: number;
  /** 回收时长，省略的项取默认值（30 分钟、24 小时，design.md 决策 9）。 */
  reclaim?: Partial<ReclaimOptions>;
  /** 查会话记录；测试时注入，默认用 SDK（design.md 决策 3）。 */
  findConversation?: FindConversation;
  /** 查会话记录里的某条消息（分叉点）；测试时注入，默认用 SDK（p1c design.md 决策 6）。 */
  findMessage?: FindMessage;
  /** 文件操作的家目录（相对路径的基准），默认 os.homedir()；测试时注入临时目录（p1b design.md 决策 7）。 */
  homeDir?: string;
  heartbeat?: { intervalMs?: number; timeoutMs?: number };
  backoff?: Partial<BackoffOptions>;
  logger?: AgentLogger;
}

export interface Agent {
  readonly connection: AgentConnection;
  /** 关闭所有会话和到管理端的连接。 */
  close(): Promise<void>;
}

const NOOP_LOGGER: AgentLogger = { info: () => {}, warn: () => {}, error: () => {} };

export function startAgent(options: AgentOptions): Agent {
  const logger = options.logger ?? NOOP_LOGGER;
  let connection: AgentConnection | undefined;
  // 整个中转端共用的流控（p1b design.md 决策 10）：连接层按 client_flow 更新，client_gone、断开时清除
  const flow = createFlowControl(() => connection?.bufferedAmount ?? 0);
  // 子进程的环境（p2-manager 决策 15）：每次启动子进程时由当前的 process.env 算出，显式传给 SDK、exec 和 claude 命令行；
  // 不改 process.env
  const childEnv = (): Record<string, string | undefined> => buildChildEnv(process.env, options.claudeConfigDir);
  const sessions = new SessionManager({
    env: childEnv,
    ...(options.claudePath === undefined ? {} : { claudePath: options.claudePath }),
    ...(options.spawnClaudeCodeProcess === undefined ? {} : { spawnClaudeCodeProcess: options.spawnClaudeCodeProcess }),
    eventBufferSize: options.eventBufferSize ?? 10_000,
    interruptTimeoutMs: options.interruptTimeoutMs ?? 30_000,
    closeTimeoutMs: options.closeTimeoutMs ?? 5_000,
    controlTimeoutMs: options.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS,
    reclaim: { ...DEFAULT_RECLAIM, ...options.reclaim },
    ...(options.findConversation === undefined ? {} : { findConversation: options.findConversation }),
    ...(options.findMessage === undefined ? {} : { findMessage: options.findMessage }),
    sendEvent: (event) => {
      connection?.sendEvent(event);
    },
    flow,
    sendSubscriptionLost: (ctl) => {
      connection?.sendSubscriptionLost(ctl);
    },
    logger,
  });
  const shellArgs = options.shellArgs ?? ['-lc'];
  // 流（p1b design.md 决策 4）：处理函数一开始就同步登记；结果发出后由连接层通知 opened / openFailed
  const streams = new StreamManager({
    send: (frame) => connection?.sendStream(frame) ?? false,
    backlog: () => connection?.bufferedAmount ?? 0,
    logger,
  });
  const files: FilesOptions = { homeDir: options.homeDir ?? os.homedir() };
  // 还在跑的 claude 命令行进程：关闭中转端时结束它们
  const cliProcs = new Set<CliProcess>();
  const spawnCli = options.spawnClaudeCli ?? realSpawnClaudeCli(options.claudePath);
  const track = (proc: CliProcess): void => {
    cliProcs.add(proc);
    proc.once('exit', () => cliProcs.delete(proc));
  };
  const signIn = new SignInManager({
    spawnCli,
    env: childEnv,
    ...(options.signIn?.timeouts === undefined ? {} : { timeouts: options.signIn.timeouts }),
    ...(options.signIn?.browserParentDir === undefined ? {} : { browserParentDir: options.signIn.browserParentDir }),
    logger,
  });
  // 健康信息（决策 13）：连接器和额度在后台每 10 分钟查一次
  const health = new HealthMonitor({
    spawnCli,
    env: childEnv,
    homeDir: files.homeDir,
    claudeConfigDir: resolveClaudeConfigDir(process.env, options.claudeConfigDir),
    track,
    logger,
    ...(options.health?.fetchQuota === undefined ? {} : { fetchQuota: options.health.fetchQuota }),
    // 不给时不跑：只有 main.ts 显式打开（见 AgentOptions.health）
    background: options.health?.background ?? false,
    ...(options.health?.backgroundIntervalMs === undefined ? {} : { backgroundIntervalMs: options.health.backgroundIntervalMs }),
    ...(options.health?.timeouts === undefined ? {} : { timeouts: options.health.timeouts }),
    ...(options.health?.versionFile === undefined ? {} : { versionFile: options.health.versionFile }),
    ...(options.health?.lastUpgradeFile === undefined ? {} : { lastUpgradeFile: options.health.lastUpgradeFile }),
  });
  health.start();
  // 上报的用量（决策 14）：管理端每小时来取一次；同时来的几次共用一遍扫描
  const usageScanner = new UsageScanner({ configDir: resolveClaudeConfigDir(process.env, options.claudeConfigDir) });
  let usageScan: Promise<AgentUsageDay[]> | null = null;
  // 升级收包（p3b-vm-access 决策 9）：管理端连接断开时丢掉收到一半的包
  const upgrade = new UpgradeReceiver(options.upgrade, logger);
  const mgrHandlers = createMgrHandlers({
    upgrade,
    spawnCli,
    env: childEnv,
    signIn,
    health: () => health.health(),
    usage: () =>
      (usageScan ??= usageScanner.scan().finally(() => {
        usageScan = null;
      })),
    track,
    setReclaim: (r) => sessions.setReclaim(r),
  });
  connection = startAgentConnection({
    url: options.managerUrl,
    ca: options.ca,
    token: options.token,
    handlers: {
      'session.open': (p) => sessions.open(p ?? {}),
      'session.send': (p) => sessions.send(p),
      'session.interrupt': (p) => sessions.interrupt(p),
      'session.close': (p) => sessions.close(p),
      'session.answer': (p) => sessions.answer(p),
      'session.setModel': (p) => sessions.setModel(p),
      'session.setEffort': (p) => sessions.setEffort(p),
      'session.setPermissionMode': (p) => sessions.setPermissionMode(p),
      'session.stopTask': (p) => sessions.stopTask(p),
      'session.list': () => sessions.list(),
      'session.pendingRequests': (p) => sessions.pendingRequests(p),
      'session.subscribe': (p, ctx) => sessions.subscribe(p, ctx.cid),
      exec: (p) => runExec(p, { shell: options.shell, shellArgs, env: childEnv() }),
      // 流在处理函数一开始同步登记（register 在调用 runExecStream 之前求值）
      'exec.stream': (p, ctx) => runExecStream(p, streams.register(ctx.cid, p.streamId, 'out', ctx.openToken), { shell: options.shell, shellArgs, env: childEnv() }),
      'fs.download': (p, ctx) => openDownload(p, streams.register(ctx.cid, p.streamId, 'out', ctx.openToken), files),
      'fs.upload': (p, ctx) => openUpload(p, streams.register(ctx.cid, p.streamId, 'in', ctx.openToken), files),
      'fs.list': (p) => fsList(p, files),
      'fs.stat': (p) => fsStat(p, files),
      'fs.mkdir': (p) => fsMkdir(p, files),
      'fs.rename': (p) => fsRename(p, files),
      'fs.remove': (p) => fsRemove(p, files),
      'fs.realpath': (p) => fsRealpath(p, files),
    },
    mgrHandlers,
    onClientGone: (cid) => {
      streams.dropClient(cid);
      sessions.dropClient(cid);
      flow.forget(cid);
    },
    onClientFlow: (cid, paused) => flow.setPaused(cid, paused),
    onStreamFrame: (frame) => streams.handleFrame(frame),
    onStreamOpened: (cid, streamId, ok, openToken) =>
      ok ? streams.opened(cid, streamId, openToken) : streams.openFailed(cid, streamId, openToken),
    // 握手成功后写连上标记（p3b-vm-access 决策 9）：升级脚本据此判断新版本连上了。每次现读版本文件
    ...(options.connectedFile === undefined
      ? {}
      : { onConnected: () => writeConnectedMarker(options.connectedFile!, readAgentVersion(options.health?.versionFile)) }),
    onDisconnected: () => {
      upgrade.discard();
      streams.dropAll();
      sessions.dropAllSubscriptions();
      flow.forgetAll();
    },
    ...(options.heartbeat === undefined ? {} : { heartbeat: options.heartbeat }),
    ...(options.backoff === undefined ? {} : { backoff: options.backoff }),
    logger,
  });
  const conn = connection;
  let closing: Promise<void> | undefined;
  return {
    connection: conn,
    close() {
      closing ??= (async () => {
        health.close();
        upgrade.close();
        for (const proc of cliProcs) proc.kill('SIGKILL');
        await signIn.close();
        await sessions.closeAll();
        await conn.close();
      })();
      return closing;
    },
  };
}
