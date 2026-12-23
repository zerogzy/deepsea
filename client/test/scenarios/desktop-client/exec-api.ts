// 第 12 组「经 exec 的 claude 功能」的接口（tasks 12.1，p1c design.md 决策 8、10），由主代理定。
// 实现之前 tsc 也要能过，所以经 execClaude() 动态加载 client/src/main/exec-claude.ts，按 ExecClaudeApi 调用；
// 实现之后导出的签名应与这里一致。
//
// - 参数 r 是 ExecRemote：AgentRemote 的 exec、execStream、toShell 三个方法（测试里用 new AgentRemote({ client }) 构造）；
// - genTitle      起标题：exec 运行 `claude -p --no-session-persistence --model haiku --output-format json`，
//                 提示词（含用户消息原文）只走 stdin；返回标题文字；
// - readContext   /context：exec 运行 `claude -p --no-session-persistence --output-format json --resume <claudeId>`，
//                 stdin 正好是 `/context`；返回 claude 输出的文字（result）；
// - startBtw      旁问：execStream；参数里有 -p、--no-session-persistence、--tools ''；started 且 claudeId 是 uuid 时
//                 带 --resume <claudeId> --fork-session；问题只走 stdin；onEvent 收到 text、done、closed 三种事件；
// - listModels    模型列表：exec 运行 claude（stream-json 输入输出，stdin 一条 initialize 控制请求），输出在 VM 上经管道交给
//                 MODELS_FILTER_SCRIPT（python）过滤，只打印 {"models":[...],"commands":[...]}；返回值里没有 account；
// - claudeVersion /status 用：只跑 `claude --version`；
// - changedFiles  一轮期间工作目录里新建、修改过的文件（和 main.js 原来的同名函数行为一样）。

/** AgentRemote 里经 exec 调 claude 用到的三个方法。 */
export interface ExecRemote {
  exec(command: string, stdin?: string): Promise<{ code: number; out: string; err: string }>;
  execStream(command: string, stdin?: string): Promise<ExecStream>;
  toShell(p: string): string;
}

/** execStream 的返回值：'data'（Buffer）、stderr 的 'data'、'close'，close() 结束命令。 */
export interface ExecStream {
  on(event: string, listener: (...args: any[]) => void): unknown;
  readonly stderr: { on(event: string, listener: (...args: any[]) => void): unknown };
  close(): void;
}

export interface ModelInfo {
  value: string;
  resolved: string;
  name: string;
  description: string;
  efforts: string[];
}

export interface CommandInfo {
  name: string;
  description: string;
  hint: string;
}

export type BtwEvent = { type: 'text'; text: string } | { type: 'done'; isError: boolean; text: string; cost: number } | { type: 'closed'; err: unknown };

export interface ChangedFile {
  rel: string;
  path: string;
  size: number;
  mtime: number;
}

export interface ExecClaudeApi {
  genTitle(r: ExecRemote, o: { wd: string; user: string; reply: string }): Promise<string>;
  readContext(r: ExecRemote, o: { wd: string; claudeId: string }): Promise<{ text: string }>;
  startBtw(
    r: ExecRemote,
    o: { wd: string; claudeId: string | null; started: boolean; question: string; model: string | null },
    onEvent: (e: BtwEvent) => void,
  ): Promise<{ close(): void }>;
  listModels(r: ExecRemote): Promise<{ models: ModelInfo[]; commands: CommandInfo[] }>;
  readonly MODELS_FILTER_SCRIPT: string;
  claudeVersion(r: ExecRemote): Promise<string>;
  changedFiles(r: ExecRemote, wd: string, sinceSec: number): Promise<ChangedFile[]>;
}

const MODULE = new URL('../../../src/main/exec-claude.ts', import.meta.url).href;

/** 加载 exec-claude.ts（还没实现时这里抛"找不到模块"）。 */
export async function execClaude(): Promise<ExecClaudeApi> {
  return (await import(/* @vite-ignore */ MODULE)) as ExecClaudeApi;
}
