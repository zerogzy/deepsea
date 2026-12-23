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
// 录下的原始文件未脱敏，只留在 VM 里（放在 ~/moor-recordings-raw 下）。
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
//   mcp-add     mcp add-json -s user -- moor-mcp -，stdin 为带 env 的 stdio 配置（决策 9）
//   mcp-list    mcp list
//   mcp-remove  mcp remove -s user moor-mcp
//   plugin-list plugin list --json
// 录制前后各取一次 ~/.claude.json 里 mcpServers 的哈希，不同就以 1 退出（任务 2.3 的验证）。
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { LineSplitter } from '../packages/test-kit/src/recording.ts';

const DEV_VM_HOSTNAME = 'moor-dev';
const TIMEOUT_MS = 180_000;
const USAGE = '用法：node scripts/record-claude-cli.ts --out-dir <目录> [--claude <claude 路径>]';

/** 旁问的附加系统提示，照 claude-remote askBtw。 */
const BTW_APPEND =
  '这是用户在对话进行中插问的一个旁支问题。只根据已有的对话内容和你的知识简短回答，不要调用任何工具，也不要继续之前的任务。';

/** 添加 MCP 时经 stdin 交给 claude 的配置：env 的值是测试用的假凭据（desktop-client「MCP 凭据不经命令行、不回传」）。 */
const MCP_CONFIG = JSON.stringify({ type: 'stdio', command: 'node', args: ['server.js'], env: { API_KEY: 'moor-mcp-secret' } });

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

/** 运行一次 claude，逐行记下 stdin、stdout、stderr。等 exit，不等 close（docs/lessons.md）。 */
function capture(claude: string, args: string[], stdin: string, opts: { cwd: string; env: NodeJS.ProcessEnv }): Promise<Captured> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const records: string[] = [];
    const rec = (dir: 'in' | 'out' | 'err', line: string) => records.push(JSON.stringify({ t: Date.now() - start, dir, line }));
    for (const line of stdin.split('\n')) if (line !== '') rec('in', line);
    const child = spawn(claude, args, { cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = new LineSplitter((l) => rec('out', l));
    const err = new LineSplitter((l) => rec('err', l));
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
        records.push(JSON.stringify({ t: Date.now() - start, kind: 'exit', code, signal }));
        resolve({ code, signal, records });
      };
      if (child.stdout.readableEnded) done();
      else child.stdout.once('end', done);
      if (child.stderr.readableEnded) done();
      else child.stderr.once('end', done);
    });
    child.stdin.end(stdin);
  });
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
  try {
    ({ values } = parseArgs({ options: { 'out-dir': { type: 'string' }, claude: { type: 'string' } }, strict: true, allowPositionals: false }));
  } catch {
    values = undefined;
  }
  if (values === undefined || values['out-dir'] === undefined) {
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
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'moor-cli-'));
  const tempConfig = mkdtempSync(path.join(os.tmpdir(), 'moor-cli-config-'));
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

    const save = (name: string, args: string[], config: 'vm-login' | 'temp', c: Captured) => {
      const meta = { kind: 'meta', format: 1, args, command: ['claude', ...args].join(' '), recordedAt, claudeVersion: versionText, config };
      const file = path.join(outDir, `${name}.jsonl`);
      writeFileSync(file, `${[JSON.stringify(meta), ...c.records].join('\n')}\n`, { mode: 0o600 });
      console.log(`[${name}] exit=${c.code} out-lines=${outLines(c).length} -> ${file}`);
    };
    const run = async (name: string, args: string[], stdin: string, config: 'vm-login' | 'temp', expectCode = 0) => {
      const c = await capture(claude, args, stdin, { cwd, env: config === 'temp' ? tempEnv : loginEnv });
      if (c.code !== expectCode) throw new Error(`${name} 以 ${c.code} 退出（应为 ${expectCode}）`);
      save(name, args, config, c);
      return c;
    };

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
      'moor-side-question: what single word did you reply with?',
      'vm-login',
    );
    if (!outLines(btw).some((l) => l.includes('"type":"result"'))) throw new Error('btw 的输出里没有 result');

    // 临时配置目录
    save('version', ['--version'], 'temp', { code: 0, signal: null, records: version });
    await run('mcp-add', ['mcp', 'add-json', '-s', 'user', '--', 'moor-mcp', '-'], MCP_CONFIG, 'temp');
    const tempJson = path.join(tempConfig, '.claude.json');
    if (!existsSync(tempJson) || !readFileSync(tempJson, 'utf8').includes('moor-mcp-secret')) {
      throw new Error('mcp add-json 之后临时配置里没有这台服务器的 env（stdin 没被读进去）');
    }
    await run('mcp-list', ['mcp', 'list'], '', 'temp');
    await run('mcp-remove', ['mcp', 'remove', '-s', 'user', 'moor-mcp'], '', 'temp');
    await run('plugin-list', ['plugin', 'list', '--json'], '', 'temp');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(tempConfig, { recursive: true, force: true });
  }
  const after = mcpServersDigest();
  if (after !== before) throw new Error('录制前后 ~/.claude.json 的 mcpServers 不同');
  console.log('[check] ~/.claude.json 的 mcpServers 和录制前相同');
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
