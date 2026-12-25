// 录制 claude 命令行的输出（p1c-desktop-client design.md 决策 14「录制」、任务 2.3）。
// 只在开发 VM 里、经用户同意后运行（用到 VM 的 Claude 登录，会消耗少量订阅额度）。
//   node scripts/record-claude-cli.ts --out-dir <目录> [--claude <claude 路径>]
// 参数不对、或者不在开发 VM（Linux、主机名 moor-dev、非 root）里时退出码 2。
//
// 每条命令录成一个文件，格式和录制旁路（packages/test-kit/src/recording.ts）相同，供 scripts/redact-recording.ts
// 脱敏、界面测试的假 claude 命令行回放：
//   {"kind":"meta","format":1,"args":[...],"command":"claude ...","recordedAt":"<ISO 时间>","claudeVersion":"<版本>","config":"vm-login|temp"}
//   {"t":0,"dir":"in","line":"..."}   stdin 的每一行
//   {"t":5,"dir":"out","line":"..."}  stdout 的每一行；err 是 stderr
//   {"t":9,"kind":"exit","code":0,"signal":null}
// 录下的原始文件未脱敏，只留在 VM 里（放在 ~/deepsea-recordings-raw 下）。
//
// 命令和参数照使用端要用的（design.md 决策 8、9；claude-remote 9a6ab65 main.js 的对应函数）：
// 用 VM 的登录（config 为 vm-login）：
//   title    -p --no-session-persistence --model haiku --output-format json，提示词走 stdin（claude:title）
//   context  -p --no-session-persistence --output-format json --resume <对话 ID>，stdin 为 /context（claude:context）
//   models   -p --no-session-persistence --input-format stream-json --output-format stream-json --verbose
//            --permission-prompt-tool stdio，stdin 一条 initialize 控制请求（claude:models）
//   btw      照 askBtw 的参数，加 --resume <对话 ID> --fork-session --model haiku，问题走 stdin
// 先用 -p --session-id 开一个一轮的对话（seed，不录），context 和 btw 接它。
// 用临时的 CLAUDE_CONFIG_DIR（config 为 temp），不改 VM 的真实配置：
//   version     --version
//   mcp-add     mcp add-json -s user -- deepsea-mcp -，stdin 为带 env 的 stdio 配置（决策 9）
//   mcp-list    mcp list
//   mcp-remove  mcp remove -s user deepsea-mcp
//   plugin-list plugin list --json
// 录制前后各取一次 ~/.claude.json 里 mcpServers 的哈希，不同就以 1 退出（任务 2.3 的验证）。
//
// P2 的七项（p2-manager design.md 决策 18「录制」），按名字选，`p2` 表示全部七项：
// 用临时的 CLAUDE_CONFIG_DIR（config 为 temp），不登录成功：
//   auth-login-incomplete   auth login --claudeai，等到授权链接后写入不含 # 的 code，录到"不完整"的提示后结束进程
//   auth-login-rejected     auth login --claudeai，等到授权链接后写入 deepsea-test-AbCd#EfGh，录到退出码 1
//   auth-status-logged-out  auth status --json，loggedIn 为 false
//   auth-logout             auth logout，没登录时退出；断言退出码为 0、stdout 里有 logged out
// 用开发 VM 原有的登录（config 为 vm-login），只读，不耗额度：
//   auth-status             auth status --json，loggedIn 为 true
//   mcp-list-vm             mcp list，环境里去掉 ENABLE_CLAUDEAI_MCP_SERVERS
//   quota                   请求一次额度接口，存成 quota.json（{kind:'quota', status, body, ...}）；access token 只在内存里，不写、不打印
// auth-login-* 先断言 stdout 或 stderr 里出现了合格的授权链接，没出现就判这次录制无效、以 1 退出。
// 不给名字时录 P1c 的那一套（`p1c`）。名字不认识时以 2 退出。
// 录制前后各取一次 VM 登录的 .credentials.json 里订阅登录（claudeAiOauth）的哈希，不同就以 1 退出（p2-manager 任务 2.1）。
// 只比 claudeAiOauth：实测 `claude mcp list` 每次都会改写同一个文件里插件 MCP 的 mcpOAuth 项（2026-12-23，claude 2.1.330），
// 那是 claude 自己的行为，和订阅登录无关；文件其余部分变了只打印提示。
// 录制脚本自己结束的进程（auth-login-incomplete），退出记录带 killed: true，回放时一直等到被结束（replay.ts）。
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { LineSplitter } from '../packages/test-kit/src/recording.ts';

const DEV_VM_HOSTNAME = 'moor-dev';
const TIMEOUT_MS = 180_000;
const USAGE = '用法：node scripts/record-claude-cli.ts --out-dir <目录> [--claude <claude 路径>] [p1c | p2 | <P2 的项目名>...]';

const P2_ITEMS = [
  'auth-login-incomplete',
  'auth-login-rejected',
  'auth-status-logged-out',
  'auth-logout',
  'auth-status',
  'mcp-list-vm',
  'quota',
] as const;
type P2Item = (typeof P2_ITEMS)[number];

/** 录 auth-login-rejected 时写入的 code：格式对（含 #），但不是真的，claude 会拒绝。 */
const REJECTED_CODE = 'deepsea-test-AbCd#EfGh';
/** 录 auth-login-incomplete 时写入的 code：不含 #，claude 提示不完整。 */
const INCOMPLETE_CODE = 'deepsea-test-incomplete';
const OAUTH_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';

/** 解析位置参数：返回要录的 P1c 套和 P2 项目；有不认识的名字时返回 undefined。 */
function parseItems(names: string[]): { p1c: boolean; p2: Set<P2Item> } | undefined {
  if (names.length === 0) return { p1c: true, p2: new Set() };
  const out = { p1c: false, p2: new Set<P2Item>() };
  for (const n of names) {
    if (n === 'p1c') out.p1c = true;
    else if (n === 'p2') for (const i of P2_ITEMS) out.p2.add(i);
    else if ((P2_ITEMS as readonly string[]).includes(n)) out.p2.add(n as P2Item);
    else return undefined;
  }
  return out;
}

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g;

/**
 * 一行里有没有合格的授权链接（p2-manager design.md 决策 12）：https，主机 claude.ai 或 claude.com，
 * 路径 /oauth/authorize 或 /cai/oauth/authorize，redirect_uri 如果有，不指向本机。
 */
function hasSignInLink(line: string): boolean {
  for (const m of line.replace(ANSI, '').matchAll(/https:\/\/[^\s"'<>]+/g)) {
    let u: URL;
    try {
      u = new URL(m[0]);
    } catch {
      continue;
    }
    if (!['claude.ai', 'claude.com'].includes(u.hostname)) continue;
    if (!['/oauth/authorize', '/cai/oauth/authorize'].includes(u.pathname)) continue;
    const redirect = u.searchParams.get('redirect_uri');
    if (redirect !== null) {
      let host = '';
      try {
        host = new URL(redirect).hostname;
      } catch {
        continue;
      }
      if (['localhost', '127.0.0.1', '[::1]'].includes(host)) continue;
    }
    return true;
  }
  return false;
}

/** 旁问的附加系统提示，照 claude-remote askBtw。 */
const BTW_APPEND =
  '这是用户在对话进行中插问的一个旁支问题。只根据已有的对话内容和你的知识简短回答，不要调用任何工具，也不要继续之前的任务。';

/** 添加 MCP 时经 stdin 交给 claude 的配置：env 的值是测试用的假凭据（desktop-client「MCP 凭据不经命令行、不回传」）。 */
const MCP_CONFIG = JSON.stringify({ type: 'stdio', command: 'node', args: ['server.js'], env: { API_KEY: 'deepsea-mcp-secret' } });

interface Captured {
  code: number | null;
  signal: NodeJS.Signals | null;
  records: string[];
}

function checkEnvironment(): string | undefined {
  if (process.platform !== 'linux') return `只能在开发 VM（Linux）里运行，当前平台是 ${process.platform}`;
  if (process.getuid?.() === 0) return '不能以 root 运行';
  if (os.hostname() !== DEV_VM_HOSTNAME) return `只能在开发 VM（主机名 ${DEV_VM_HOSTNAME}）里运行，当前主机名是 ${os.hostname()}`;
  return undefined;
}

/** 交互式录制时的回调：每收到一行输出调一次，可以往 stdin 写一行，或结束进程。 */
type Interact = (dir: 'out' | 'err', line: string, ctl: { write(line: string): void; kill(): void }) => void;

/**
 * 运行一次 claude，逐行记下 stdin、stdout、stderr。等 exit，不等 close（docs/lessons.md）。
 * 给了 interact 时 stdin 保持打开，由回调按输出写入；否则一次写完 stdin 就关上。
 */
function capture(
  claude: string,
  args: string[],
  stdin: string,
  opts: { cwd: string; env: NodeJS.ProcessEnv; interact?: Interact },
): Promise<Captured> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const records: string[] = [];
    const rec = (dir: 'in' | 'out' | 'err', line: string) => records.push(JSON.stringify({ t: Date.now() - start, dir, line }));
    for (const line of stdin.split('\n')) if (line !== '') rec('in', line);
    const child = spawn(claude, args, { cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let killed = false;
    const ctl = {
      write(line: string) {
        rec('in', line);
        child.stdin.write(`${line}\n`);
      },
      kill() {
        killed = true;
        child.kill('SIGTERM');
      },
    };
    const onLine = (dir: 'out' | 'err') => (l: string) => {
      rec(dir, l);
      opts.interact?.(dir, l, ctl);
    };
    const out = new LineSplitter(onLine('out'));
    const err = new LineSplitter(onLine('err'));
    child.stdout.on('data', (c: Buffer) => out.push(c));
    child.stderr.on('data', (c: Buffer) => err.push(c));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`claude ${args[0] ?? ''} 超过 ${TIMEOUT_MS} ms`));
    }, TIMEOUT_MS);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      // exit 之后 stdout 里可能还有没读完的数据：等两个流都结束再收尾
      let pending = 2;
      const done = () => {
        if (--pending > 0) return;
        out.end();
        err.end();
        records.push(JSON.stringify({ t: Date.now() - start, kind: 'exit', code, signal, ...(killed ? { killed: true } : {}) }));
        resolve({ code, signal, records });
      };
      if (child.stdout.readableEnded) done();
      else child.stdout.once('end', done);
      if (child.stderr.readableEnded) done();
      else child.stderr.once('end', done);
    });
    // 进程先退出时写 stdin 会报 EPIPE：吞掉，退出记录里已有结果。
    child.stdin.on('error', () => {});
    if (opts.interact === undefined) child.stdin.end(stdin);
    else if (stdin !== '') child.stdin.write(stdin);
  });
}

function sha256File(file: string): string {
  return existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : 'missing';
}

/** .credentials.json 里订阅登录 claudeAiOauth 的哈希。内容只在这里解析，不打印。 */
function subscriptionLoginDigest(file: string): string {
  if (!existsSync(file)) return 'missing';
  try {
    const j = JSON.parse(readFileSync(file, 'utf8')) as { claudeAiOauth?: unknown };
    return createHash('sha256').update(JSON.stringify(j.claudeAiOauth ?? null)).digest('hex');
  } catch {
    return 'unreadable';
  }
}

/** 把一次录制的 stdout 拼起来解析成 JSON 对象；不是对象时返回 undefined。 */
function stdoutJson(c: Captured): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(outLines(c).join('\n'));
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function mcpServersDigest(): string {
  const file = path.join(os.homedir(), '.claude.json');
  if (!existsSync(file)) return 'missing';
  const j = JSON.parse(readFileSync(file, 'utf8')) as { mcpServers?: unknown };
  return createHash('sha256').update(JSON.stringify(j.mcpServers ?? null)).digest('hex');
}

function outLines(c: Captured): string[] {
  return c.records.map((r) => JSON.parse(r) as { dir?: string; line?: string }).filter((r) => r.dir === 'out').map((r) => r.line ?? '');
}

async function main(): Promise<void> {
  let values;
  let positionals: string[] = [];
  try {
    ({ values, positionals } = parseArgs({ options: { 'out-dir': { type: 'string' }, claude: { type: 'string' } }, strict: true, allowPositionals: true }));
  } catch {
    values = undefined;
  }
  const items = parseItems(positionals);
  if (values === undefined || values['out-dir'] === undefined || items === undefined) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  const envError = checkEnvironment();
  if (envError !== undefined) {
    console.error(`record-claude-cli: ${envError}`);
    process.exitCode = 2;
    return;
  }
  const claude = values.claude ?? path.join(os.homedir(), '.npm-global', 'bin', 'claude');
  const outDir = path.resolve(values['out-dir']);
  mkdirSync(outDir, { recursive: true, mode: 0o700 });

  const before = mcpServersDigest();
  const credentialsFile = path.join(vmConfigDir(process.env), '.credentials.json');
  const credentialsBefore = sha256File(credentialsFile);
  const loginBefore = subscriptionLoginDigest(credentialsFile);
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'deepsea-cli-'));
  const tempConfig = mkdtempSync(path.join(os.tmpdir(), 'deepsea-cli-config-'));
  try {
    const loginEnv = { ...process.env };
    const tempEnv = { ...process.env, CLAUDE_CONFIG_DIR: tempConfig };
    const version = (await capture(claude, ['--version'], '', { cwd, env: tempEnv })).records;
    const versionText = version
      .map((r) => JSON.parse(r) as { dir?: string; line?: string })
      .find((r) => r.dir === 'out')
      ?.line?.trim();
    if (!versionText) throw new Error('claude --version 没有输出');
    const recordedAt = new Date().toISOString();

    const save: Save = (name, args, config, c) => {
      const meta = { kind: 'meta', format: 1, args, command: ['claude', ...args].join(' '), recordedAt, claudeVersion: versionText, config };
      const file = path.join(outDir, `${name}.jsonl`);
      writeFileSync(file, `${[JSON.stringify(meta), ...c.records].join('\n')}\n`, { mode: 0o600 });
      console.log(`[${name}] exit=${c.code} out-lines=${outLines(c).length} -> ${file}`);
    };
    const run: Run = async (name, args, stdin, config, expectCode = 0) => {
      const c = await capture(claude, args, stdin, { cwd, env: config === 'temp' ? tempEnv : loginEnv });
      if (c.code !== expectCode) throw new Error(`${name} 以 ${c.code} 退出（应为 ${expectCode}）`);
      save(name, args, config, c);
      return c;
    };

    if (items.p1c) await recordP1c({ claude, cwd, loginEnv, run, save, version, tempConfig });
    if (items.p2.size > 0) await recordP2({ claude, cwd, loginEnv, tempEnv, save, items: items.p2, outDir, recordedAt, versionText });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(tempConfig, { recursive: true, force: true });
  }
  const after = mcpServersDigest();
  if (after !== before) throw new Error('录制前后 ~/.claude.json 的 mcpServers 不同');
  console.log('[check] ~/.claude.json 的 mcpServers 和录制前相同');
  if (subscriptionLoginDigest(credentialsFile) !== loginBefore) throw new Error('录制前后 VM 登录的 .credentials.json 里的订阅登录（claudeAiOauth）不同');
  console.log('[check] VM 登录的 .credentials.json 里的订阅登录和录制前相同');
  if (sha256File(credentialsFile) !== credentialsBefore) console.log('[note] .credentials.json 的其他部分变了（claude mcp list 会改写插件 MCP 的 mcpOAuth）');
}

type Save = (name: string, args: string[], config: 'vm-login' | 'temp', c: Captured) => void;
type Run = (name: string, args: string[], stdin: string, config: 'vm-login' | 'temp', expectCode?: number) => Promise<Captured>;

/** P1c 的那一套（p1c-desktop-client 任务 2.3），会消耗少量订阅额度。 */
async function recordP1c(o: {
  claude: string;
  cwd: string;
  loginEnv: NodeJS.ProcessEnv;
  run: Run;
  save: Save;
  version: string[];
  tempConfig: string;
}): Promise<void> {
  const { claude, cwd, loginEnv, run, save, version, tempConfig } = o;
  // seed：开一个一轮的对话，context 和 btw 接它（不录）
  const seedId = randomUUID();
  const seed = await capture(claude, ['-p', '--session-id', seedId, '--model', 'haiku', '--output-format', 'json'], 'Reply with exactly the word: pong', {
    cwd,
    env: loginEnv,
  });
  if (seed.code !== 0) throw new Error(`seed 以 ${seed.code} 退出`);

  const title = await run(
    'title',
    ['-p', '--no-session-persistence', '--model', 'haiku', '--output-format', 'json'],
    '给下面这段对话起一个简短的中文标题（不超过 14 个字，不要标点和引号），只输出标题本身。\n\n用户：帮我写一个读取 CSV 文件的 Python 脚本\n\n助手：好的，可以用 csv 模块逐行读取。',
    'vm-login',
  );
  if (!outLines(title).some((l) => l.includes('"result"'))) throw new Error('title 的输出里没有 result');

  const context = await run('context', ['-p', '--no-session-persistence', '--output-format', 'json', '--resume', seedId], '/context', 'vm-login');
  if (!outLines(context).some((l) => l.includes('"result"'))) throw new Error('context 的输出里没有 result');

  const initReq = `${JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } })}\n`;
  const models = await run(
    'models',
    ['-p', '--no-session-persistence', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--permission-prompt-tool', 'stdio'],
    initReq,
    'vm-login',
  );
  if (!outLines(models).some((l) => l.includes('"models"'))) throw new Error('models 的输出里没有模型列表');

  const btw = await run(
    'btw',
    [
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--no-session-persistence',
      '--tools',
      '',
      '--append-system-prompt',
      BTW_APPEND,
      '--resume',
      seedId,
      '--fork-session',
      '--model',
      'haiku',
    ],
    'deepsea-side-question: what single word did you reply with?',
    'vm-login',
  );
  if (!outLines(btw).some((l) => l.includes('"type":"result"'))) throw new Error('btw 的输出里没有 result');

  // 临时配置目录
  save('version', ['--version'], 'temp', { code: 0, signal: null, records: version });
  await run('mcp-add', ['mcp', 'add-json', '-s', 'user', '--', 'deepsea-mcp', '-'], MCP_CONFIG, 'temp');
  const tempJson = path.join(tempConfig, '.claude.json');
  if (!existsSync(tempJson) || !readFileSync(tempJson, 'utf8').includes('deepsea-mcp-secret')) {
    throw new Error('mcp add-json 之后临时配置里没有这台服务器的 env（stdin 没被读进去）');
  }
  await run('mcp-list', ['mcp', 'list'], '', 'temp');
  await run('mcp-remove', ['mcp', 'remove', '-s', 'user', 'deepsea-mcp'], '', 'temp');
  await run('plugin-list', ['plugin', 'list', '--json'], '', 'temp');
}

/** P2 的七项（p2-manager design.md 决策 18「录制」），不登录成功、不耗额度。 */
async function recordP2(o: {
  claude: string;
  cwd: string;
  loginEnv: NodeJS.ProcessEnv;
  tempEnv: NodeJS.ProcessEnv;
  save: Save;
  items: Set<P2Item>;
  outDir: string;
  recordedAt: string;
  versionText: string;
}): Promise<void> {
  const { claude, cwd, loginEnv, save, items, outDir } = o;
  // 授权时不让 claude 打开浏览器：BROWSER 指向什么都不做的 true。
  const tempEnv = { ...o.tempEnv, BROWSER: '/bin/true' };

  /**
   * 录一次 auth login：看到合格的授权链接后写入 code，再由 until 判断什么时候结束。
   * 没看到链接就判这次录制无效（lessons「实测 claude 的探测脚本先断言进入了要测的状态」）。
   */
  const login = async (name: P2Item, code: string, until: (line: string) => boolean): Promise<Captured> => {
    const args = ['auth', 'login', '--claudeai'];
    let linkSeen = false;
    let reached = false;
    const c = await capture(claude, args, '', {
      cwd,
      env: tempEnv,
      interact: (_dir, line, ctl) => {
        if (!linkSeen && hasSignInLink(line)) {
          linkSeen = true;
          ctl.write(code);
        } else if (linkSeen && !reached && until(line)) {
          reached = true;
          if (name === 'auth-login-incomplete') ctl.kill();
        }
      },
    });
    if (!linkSeen) throw new Error(`${name}：输出里没有合格的授权链接，录制无效`);
    if (name === 'auth-login-incomplete' && !reached) throw new Error(`${name}：没有出现"code 不完整"的提示，录制无效`);
    if (name === 'auth-login-rejected' && c.code !== 1) throw new Error(`${name} 以 ${c.code} 退出（应为 1）`);
    save(name, args, 'temp', c);
    return c;
  };

  if (items.has('auth-login-incomplete')) {
    await login('auth-login-incomplete', INCOMPLETE_CODE, (l) => /doesn.t look like the full code/i.test(l));
  }
  if (items.has('auth-login-rejected')) await login('auth-login-rejected', REJECTED_CODE, () => false);

  const status = async (name: P2Item, env: NodeJS.ProcessEnv, config: 'vm-login' | 'temp', loggedIn: boolean) => {
    const args = ['auth', 'status', '--json'];
    const c = await capture(claude, args, '', { cwd, env });
    const j = stdoutJson(c);
    if (j?.loggedIn !== loggedIn) throw new Error(`${name}：stdout 不是 loggedIn 为 ${loggedIn} 的 JSON`);
    save(name, args, config, c);
  };
  if (items.has('auth-status-logged-out')) await status('auth-status-logged-out', tempEnv, 'temp', false);
  if (items.has('auth-logout')) {
    const args = ['auth', 'logout'];
    const c = await capture(claude, args, '', { cwd, env: tempEnv });
    // 先断言进入了要录的状态：以 0 退出、输出里有 logged out（没登录时 claude 也这样回）
    if (c.code !== 0) throw new Error(`auth-logout 以 ${c.code} 退出（应为 0）`);
    if (!outLines(c).some((l) => /logged out/i.test(l))) throw new Error('auth-logout：stdout 里没有 "logged out"，录制无效');
    save('auth-logout', args, 'temp', c);
  }
  if (items.has('auth-status')) await status('auth-status', loginEnv, 'vm-login', true);
  if (items.has('mcp-list-vm')) {
    const env = { ...loginEnv };
    delete env.ENABLE_CLAUDEAI_MCP_SERVERS;
    const args = ['mcp', 'list'];
    const c = await capture(claude, args, '', { cwd, env });
    if (c.code !== 0) throw new Error(`mcp-list-vm 以 ${c.code} 退出（应为 0）`);
    save('mcp-list-vm', args, 'vm-login', c);
  }
  if (items.has('quota')) await recordQuota(loginEnv, outDir, o.recordedAt, o.versionText);
}

/** VM 登录的配置目录：环境里的 CLAUDE_CONFIG_DIR，没有就是 ~/.claude。 */
function vmConfigDir(env: NodeJS.ProcessEnv): string {
  return env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude');
}

/**
 * 请求一次额度接口（请求头照 orca cb8c17e9 claude-oauth-usage-request.ts），回应存成 quota.json。
 * access token 只在这个函数的局部变量里，不写文件、不打印；错误信息是固定的文字。
 */
async function recordQuota(env: NodeJS.ProcessEnv, outDir: string, recordedAt: string, claudeVersion: string): Promise<void> {
  let token: unknown;
  try {
    const creds = JSON.parse(readFileSync(path.join(vmConfigDir(env), '.credentials.json'), 'utf8')) as { claudeAiOauth?: { accessToken?: unknown } };
    token = creds.claudeAiOauth?.accessToken;
  } catch {
    throw new Error('quota：读不出 VM 登录的 .credentials.json');
  }
  if (typeof token !== 'string' || token === '') throw new Error('quota：.credentials.json 里没有 access token');
  let res: Response;
  try {
    res = await fetch(OAUTH_USAGE_URL, {
      headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': 'claude-code/2.1.0' },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error('quota：请求额度接口失败（网络）');
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new Error(`quota：额度接口回应 ${res.status}，不是 JSON`);
  }
  if (res.status !== 200) throw new Error(`quota：额度接口回应 ${res.status}`);
  const file = path.join(outDir, 'quota.json');
  writeFileSync(file, `${JSON.stringify({ kind: 'quota', format: 1, url: OAUTH_USAGE_URL, recordedAt, claudeVersion, config: 'vm-login', status: res.status, body }, null, 2)}\n`, {
    mode: 0o600,
  });
  console.log(`[quota] status=${res.status} -> ${file}`);
}

process.exitCode = 1;
setImmediate(() => {
  main().then(
    () => {
      if (process.exitCode === 1) process.exitCode = 0;
    },
    (err: unknown) => {
      console.error(`record-claude-cli: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    },
  );
});
