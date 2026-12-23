// 第 13 组「Skill、MCP 和插件管理」「MCP 凭据不经命令行、不回传」在主进程里的接口（tasks 13.1，p1c design.md 决策 9、12），
// 由写场景测试的子代理提出、主代理确认。原来都写在 main.js 的 ipcMain.handle 里，集成层测不到；实现时挪进
// client/src/main/caps.ts，main.js 的 caps:*、cplugins:* 只做参数转发和 wrap。
// 实现之前 tsc 也要能过，所以经 capsApi() 动态加载，按 CapsApi 调用；实现之后导出的签名应与这里一致。
//
// - 参数 r：AgentRemote（测试里 new AgentRemote({ client })）；只用 exec 的函数收 ExecRemote，测试可以包一层记下输出；
// - CAPS_SCRIPT   VM 上读 MCP、Skill、插件列表的 python（`python3 - <工作目录>`，脚本走 stdin），输出一行 JSON：
//                 { mcp: McpEntry[], skills: SkillEntry[], plugins: string[] }；每个 MCP 的 env、headers 在 VM 上
//                 就换成只含键名的数组，值不离开 VM（决策 9）；
// - globalCaps    exec 跑 CAPS_SCRIPT，返回解析后的对象；
// - mcpAdd        名字照 ^[A-Za-z0-9_-]{1,64}$ 检查（不合法时在 exec 之前抛错）；配置拼成 JSON（stdio：
//                 {type:'stdio', command, args, env}；http/sse：{type, url, headers}），exec 运行
//                 `claude mcp add-json -s user -- <名字> -`，JSON 只走 stdin；失败时抛错，错误信息里 env、headers 的值
//                 换掉（claude 的输出可能回显配置）；
// - mcpRemove     名字检查同上；`cd <工作目录> && claude mcp remove -s <scope> <名字>`；
// - mcpStatus     `cd <工作目录> && claude mcp list`，按名字返回连接状态；
// - pluginList    `claude plugin list --json`；pluginAction 名字照原来的 PLUGIN_ID_RE 检查，不合法时在 exec 之前抛错；
// - skillAdd      src 是主进程自己的文件选择框选中的文件夹（或单个 SKILL.md）；Skill 名取文件夹名或 SKILL.md 的 name，
//                 为 `..`、以 `.` 开头、含路径分隔符或其他不合法字符时在上传之前抛错（13.0 的 S4）；上传到
//                 ~/.claude/skills/<名>/，返回名字；
// - skillRemove   名字检查同上，删 ~/.claude/skills/<名>。
import type { AgentRemote } from '../../../src/main/agent-remote.ts';
import type { ExecRemote } from './exec-api.ts';

/** 添加 MCP 的表单内容（和渲染层原来传给 caps:mcpAdd 的一样）。 */
export interface McpSpec {
  name: string;
  /** 不给时为 stdio。 */
  transport?: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

/** CAPS_SCRIPT 列出的一个 MCP 服务器：env、headers 只有键名。 */
export interface McpEntry {
  name: string;
  scope: 'user' | 'local' | 'project';
  config: {
    type?: string;
    command?: string;
    args?: string[];
    url?: string;
    /** env 的键名（没有 env 时为空数组或不给）。 */
    env?: string[];
    /** headers 的键名（没有 headers 时为空数组或不给）。 */
    headers?: string[];
    [k: string]: unknown;
  };
}

export interface SkillEntry {
  name: string;
  dir: string;
  description: string;
}

export interface GlobalCaps {
  mcp: McpEntry[];
  skills: SkillEntry[];
  plugins: string[];
}

export interface CapsApi {
  readonly CAPS_SCRIPT: string;
  globalCaps(r: ExecRemote, wd: string): Promise<GlobalCaps>;
  mcpAdd(r: ExecRemote, spec: McpSpec): Promise<void>;
  mcpRemove(r: ExecRemote, name: string, scope: 'user' | 'local' | 'project', wd: string): Promise<void>;
  mcpStatus(r: ExecRemote, wd: string): Promise<Record<string, { ok: boolean; text: string }>>;
  pluginList(r: ExecRemote, o?: { available?: boolean }): Promise<{ installed: Array<Record<string, unknown>>; available: Array<Record<string, unknown>> | null }>;
  pluginAction(r: ExecRemote, o: { action: 'install' | 'uninstall' | 'enable' | 'disable' | 'update'; id: string; scope?: 'user' | 'project' | 'local'; projectPath?: string }): Promise<{ out: string }>;
  skillAdd(r: AgentRemote, src: string): Promise<{ name: string }>;
  skillRemove(r: AgentRemote, dir: string): Promise<void>;
}

const MODULE = new URL('../../../src/main/caps.ts', import.meta.url).href;

/** 加载 caps.ts（还没实现时这里抛"找不到模块"）。 */
export async function capsApi(): Promise<CapsApi> {
  return (await import(/* @vite-ignore */ MODULE)) as CapsApi;
}
