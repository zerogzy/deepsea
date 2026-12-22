// 命令行参数和连接配置（约定见 main.ts 文件头）。token 只从 MOOR_TOKEN 或 --token-file 读，不接受命令行传入。
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { EFFORT_LEVELS, PERMISSION_MODES } from '@moor/protocol';
import type { EffortLevel, PermissionMode } from '@moor/protocol';

export class UsageError extends Error {
  override name = 'UsageError';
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
  | { kind: 'exec'; command: string }
  | { kind: 'sessions' };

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
  'usage: moor chat [--session <sid> | --resume <conversation id>] [--cwd <dir>] [--model <model>]',
  '                 [--permission-mode <mode>] [--effort <level>] [options]',
  '       moor exec [options] -- <command...>',
  '       moor sessions [options]',
  'options: --url <wss://host:port/client> (MOOR_URL), --ca <file> (MOOR_CA), --token-file <file> (or MOOR_TOKEN)',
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
  if (sub === 'exec') {
    // 命令必须放在 -- 之后，免得和选项混淆
    const dash = argv.indexOf('--');
    const words = dash < 0 ? [] : argv.slice(dash + 1);
    if (words.length === 0 || positionals.length !== 1 + words.length) throw new UsageError('exec needs a command after --');
    return { command: { kind: 'exec', command: words.join(' ') }, ...conn };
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
  else if (env['MOOR_TOKEN'] !== undefined && env['MOOR_TOKEN'].trim() !== '') token = env['MOOR_TOKEN'].trim();
  if (token === undefined || token === '') throw new UsageError('missing token (set MOOR_TOKEN or use --token-file)');
  if (/\s/.test(token)) throw new UsageError('token must be a single line without spaces');
  const url = args.url ?? env['MOOR_URL'];
  if (url === undefined || url === '') throw new UsageError('missing --url (or MOOR_URL)');
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new UsageError('invalid url');
  }
  if (u.protocol !== 'wss:') throw new UsageError('url must use wss://');
  const caFile = args.caFile ?? env['MOOR_CA'];
  if (caFile === undefined || caFile === '') throw new UsageError('missing --ca (or MOOR_CA)');
  const ca = readFile(caFile, 'ca');
  // 空文件或截断的文件：Node 会退回系统根证书（design.md 决策 14），所以必须报错
  if (!ca.includes('-----BEGIN CERTIFICATE-----')) throw new UsageError('ca file is not a PEM certificate');
  return { url, ca, token };
}
