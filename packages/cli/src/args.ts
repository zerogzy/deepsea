// 命令行参数和连接配置（约定见 main.ts 文件头）。token 只从 DEEPSEA_TOKEN 或 --token-file 读，不接受命令行传入。
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { EFFORT_LEVELS, PERMISSION_MODES } from '@deepsea/protocol';
import { isUsableLocalName } from '@deepsea/client-core';
import type { EffortLevel, PermissionMode } from '@deepsea/protocol';

export class UsageError extends Error {
  override name = 'UsageError';
  /** 是否在错误之后打印用法。 */
  readonly showUsage: boolean;
  constructor(message: string, showUsage = true) {
    super(message);
    this.showUsage = showUsage;
  }
}

export type Command =
  | {
      kind: 'chat';
      session?: string;
      /** 按 Claude 对话 ID 接上旧对话。 */
      resume?: string;
      cwd?: string;
      model?: string;
      permissionMode?: PermissionMode;
      effort?: EffortLevel;
    }
  /** stream：exec --stream，用流式执行（p1b design.md 决策 14）。 */
  | { kind: 'exec'; command: string; stream?: true }
  | { kind: 'sessions' }
  | { kind: 'upload'; local: string; remote: string; overwrite: boolean }
  /** local：不给本地路径时是远端路径的最后一段（已经过 isUsableLocalName 校验），相对当前目录。 */
  | { kind: 'download'; remote: string; local: string; overwrite: boolean }
  | { kind: 'ls'; path: string };

export interface Connection {
  url: string;
  ca: string;
  token: string;
}

export interface ParsedArgs {
  command: Command;
  url?: string;
  caFile?: string;
  tokenFile?: string;
}

export const USAGE = [
  'usage: deepsea chat [--session <sid> | --resume <conversation id>] [--cwd <dir>] [--model <model>]',
  '                 [--permission-mode <mode>] [--effort <level>] [options]',
  '       deepsea exec [--stream] [options] -- <command...>',
  '       deepsea sessions [options]',
  '       deepsea upload [--overwrite] [options] <local file> <remote path>',
  '       deepsea download [--overwrite] [options] <remote path> [<local path>]',
  '       deepsea ls [options] <remote path>',
  'options: --url <wss://host:port/client> (DEEPSEA_URL), --ca <file> (DEEPSEA_CA), --token-file <file> (or DEEPSEA_TOKEN)',
].join('\n');

export function parseCliArgs(argv: string[]): ParsedArgs {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        url: { type: 'string' },
        ca: { type: 'string' },
        'token-file': { type: 'string' },
        session: { type: 'string' },
        cwd: { type: 'string' },
        model: { type: 'string' },
        resume: { type: 'string' },
        'permission-mode': { type: 'string' },
        effort: { type: 'string' },
        overwrite: { type: 'boolean' },
        stream: { type: 'boolean' },
      },
    });
  } catch {
    // parseArgs 的错误信息会回显参数值（可能是误传的 token），不往外传
    throw new UsageError('invalid arguments');
  }
  const { values, positionals } = parsed;
  const sub = positionals[0];
  const conn = {
    ...(values.url === undefined ? {} : { url: values.url }),
    ...(values.ca === undefined ? {} : { caFile: values.ca }),
    ...(values['token-file'] === undefined ? {} : { tokenFile: values['token-file'] }),
  };
  const mode = values['permission-mode'];
  const effort = values.effort;
  const chatOnly =
    values.session !== undefined ||
    values.cwd !== undefined ||
    values.model !== undefined ||
    values.resume !== undefined ||
    mode !== undefined ||
    effort !== undefined;
  if (sub === 'chat') {
    if (positionals.length !== 1) throw new UsageError('chat takes no positional arguments');
    if (values.session !== undefined && values.resume !== undefined) throw new UsageError('--session and --resume cannot be used together');
    // 取值不回显（用户可能把别的东西误传进来）
    if (mode !== undefined && !(PERMISSION_MODES as readonly string[]).includes(mode)) {
      throw new UsageError(`--permission-mode must be one of ${PERMISSION_MODES.join(', ')}`);
    }
    if (effort !== undefined && !(EFFORT_LEVELS as readonly string[]).includes(effort)) {
      throw new UsageError(`--effort must be one of ${EFFORT_LEVELS.join(', ')}`);
    }
    return {
      command: {
        kind: 'chat',
        ...(values.session === undefined ? {} : { session: values.session }),
        ...(values.resume === undefined ? {} : { resume: values.resume }),
        ...(values.cwd === undefined ? {} : { cwd: values.cwd }),
        ...(values.model === undefined ? {} : { model: values.model }),
        ...(mode === undefined ? {} : { permissionMode: mode as PermissionMode }),
        ...(effort === undefined ? {} : { effort: effort as EffortLevel }),
      },
      ...conn,
    };
  }
  if (chatOnly) throw new UsageError('--session, --resume, --cwd, --model, --permission-mode and --effort are only for chat');
  const overwrite = values.overwrite === true;
  if (values.overwrite !== undefined && sub !== 'upload' && sub !== 'download') throw new UsageError('--overwrite is only for upload and download');
  if (values.stream !== undefined && sub !== 'exec') throw new UsageError('--stream is only for exec');
  if (sub === 'exec') {
    // 命令必须放在 -- 之后，免得和选项混淆
    const dash = argv.indexOf('--');
    const words = dash < 0 ? [] : argv.slice(dash + 1);
    if (words.length === 0 || positionals.length !== 1 + words.length) throw new UsageError('exec needs a command after --');
    return { command: { kind: 'exec', command: words.join(' '), ...(values.stream === true ? { stream: true as const } : {}) }, ...conn };
  }
  if (sub === 'upload') {
    if (positionals.length !== 3) throw new UsageError('upload needs a local file and a remote path');
    return { command: { kind: 'upload', local: positionals[1]!, remote: positionals[2]!, overwrite }, ...conn };
  }
  if (sub === 'download') {
    if (positionals.length !== 2 && positionals.length !== 3) throw new UsageError('download needs a remote path and an optional local path');
    const remote = positionals[1]!;
    let local = positionals[2];
    if (local === undefined) {
      // 远端给的名字要写到本地（p1b design.md 决策 12）；不回显这个名字
      const name = remote.slice(remote.lastIndexOf('/') + 1);
      if (!isUsableLocalName(name)) throw new UsageError('remote name cannot be used as a local file name; give a local path', false);
      local = name;
    }
    return { command: { kind: 'download', remote, local, overwrite }, ...conn };
  }
  if (sub === 'ls') {
    if (positionals.length !== 2) throw new UsageError('ls needs a remote path');
    return { command: { kind: 'ls', path: positionals[1]! }, ...conn };
  }
  if (sub === 'sessions') {
    if (positionals.length !== 1) throw new UsageError('sessions takes no positional arguments');
    return { command: { kind: 'sessions' }, ...conn };
  }
  throw new UsageError('unknown command');
}

function readFile(file: string, role: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    throw new UsageError(`cannot read ${role} file`);
  }
}

/** 地址、CA、token。缺 token 时抛 UsageError('missing token ...')。错误信息不带 token。 */
export function resolveConnection(args: ParsedArgs, env: NodeJS.ProcessEnv): Connection {
  let token: string | undefined;
  if (args.tokenFile !== undefined) token = readFile(args.tokenFile, 'token').trim();
  else if (env['DEEPSEA_TOKEN'] !== undefined && env['DEEPSEA_TOKEN'].trim() !== '') token = env['DEEPSEA_TOKEN'].trim();
  if (token === undefined || token === '') throw new UsageError('missing token (set DEEPSEA_TOKEN or use --token-file)');
  if (/\s/.test(token)) throw new UsageError('token must be a single line without spaces');
  const url = args.url ?? env['DEEPSEA_URL'];
  if (url === undefined || url === '') throw new UsageError('missing --url (or DEEPSEA_URL)');
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new UsageError('invalid url');
  }
  if (u.protocol !== 'wss:') throw new UsageError('url must use wss://');
  const caFile = args.caFile ?? env['DEEPSEA_CA'];
  if (caFile === undefined || caFile === '') throw new UsageError('missing --ca (or DEEPSEA_CA)');
  const ca = readFile(caFile, 'ca');
  // 空文件或截断的文件：Node 会退回系统根证书（design.md 决策 14），所以必须报错
  if (!ca.includes('-----BEGIN CERTIFICATE-----')) throw new UsageError('ca file is not a PEM certificate');
  return { url, ca, token };
}
