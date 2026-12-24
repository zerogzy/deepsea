// 录制文件脱敏（design.md 决策 15）：
//   node scripts/redact-recording.ts --claude-json <.claude.json> --credentials <.credentials.json> \
//     <原始录制.jsonl> <输出.jsonl> [<原始录制.jsonl> <输出.jsonl> ...] [--transcript <原始会话记录.jsonl> <输出.jsonl> ...]
// 第一层：从录制账号的两个文件读出真实值（OAuth token、邮箱、账号和组织 ID、组织名、userID 等 8 个字符以上的值），精确替换；
// 第二层：按格式把会话 ID、邮箱和形似 token 的字符串换成占位符。规则见 packages/test-kit/src/redact.ts。
// 一次给多对文件时共用一套占位符（p1c-desktop-client design.md 决策 14）：同一个 UUID 在录制和会话记录里换成同一个
// 占位 UUID，分叉的录制和它的会话记录才对得上。--transcript 后面的一对是 claude 的会话记录（每行一个 JSON），
// 其余是录制旁路写出的录制文件。--json 后面的一对是一个 JSON 文件（额度接口的回应 quota.json），按 JSON 值处理，写成一行。
// 录制里 stdout 拼起来是 `claude auth status --json` 的结构时，email、orgId、orgName 换成固定假值；
// claude.ai、claude.com 授权链接的查询部分换成固定假值（p2-manager design.md 决策 18，规则在 redact.ts）。
// 脱敏后再用两层规则扫描一遍，任何一个文件还有残留就报错，一个输出都不写。输出文件已存在时报错，不覆盖。
// 读出的真实值只在内存里，不打印、不写文件，错误信息里也不带。
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AccountFileError, findSecrets, loadAccountValues, redactRecording, redactTranscript, Redactor } from '../packages/test-kit/src/redact.ts';

const USAGE =
  '用法：node scripts/redact-recording.ts --claude-json <.claude.json> --credentials <.credentials.json> <原始录制.jsonl> <输出.jsonl> [<原始录制> <输出> ...] [--transcript <原始会话记录.jsonl> <输出.jsonl> ...] [--json <原始.json> <输出.json> ...]';

/** 带退出码的失败，由 main 外层转成 process.exitCode。 */
class Failure extends Error {
  readonly code: number;
  constructor(message: string, code: number) {
    super(message);
    this.code = code;
  }
}

function fail(message: string, code = 2): never {
  throw new Failure(message, code);
}

interface Job {
  input: string;
  output: string;
  kind: 'recording' | 'transcript' | 'json';
}

function parseCli(args: string[]): { claudeJson: string; credentials: string; jobs: Job[] } {
  const options = new Map<string, string>();
  const jobs: Job[] = [];
  const pending: string[] = [];
  const flushPending = () => {
    if (pending.length % 2 !== 0) fail(`参数不对\n${USAGE}`);
    for (let i = 0; i < pending.length; i += 2) jobs.push({ input: pending[i]!, output: pending[i + 1]!, kind: 'recording' });
    pending.length = 0;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--claude-json' || a === '--credentials') {
      const v = args[++i];
      if (v === undefined || options.has(a)) fail(`参数不对\n${USAGE}`);
      options.set(a, v);
    } else if (a === '--transcript' || a === '--json') {
      const input = args[++i];
      const output = args[++i];
      if (input === undefined || output === undefined || input.startsWith('-') || output.startsWith('-')) fail(`参数不对\n${USAGE}`);
      jobs.push({ input, output, kind: a === '--json' ? 'json' : 'transcript' });
    } else if (a.startsWith('-')) {
      fail(`参数不对\n${USAGE}`);
    } else {
      pending.push(a);
    }
  }
  flushPending();
  const claudeJson = options.get('--claude-json');
  const credentials = options.get('--credentials');
  if (jobs.length === 0 || claudeJson === undefined || credentials === undefined) fail(`参数不对\n${USAGE}`);
  return { claudeJson, credentials, jobs };
}

function main(): void {
  const { claudeJson, credentials, jobs } = parseCli(process.argv.slice(2));

  const outputs = new Set<string>();
  for (const { input, output } of jobs) {
    if (!existsSync(input)) fail(`找不到输入文件 ${input}`);
    if (existsSync(output)) fail(`输出文件 ${output} 已存在，不覆盖；确认要替换就先删掉它`);
    if (path.resolve(output) === realpathSync(input)) fail('输出和输入是同一个文件');
    if (outputs.has(path.resolve(output))) fail(`输出文件 ${output} 给了两次`);
    outputs.add(path.resolve(output));
  }

  for (const f of [claudeJson, credentials]) if (!existsSync(f)) fail(`找不到账号文件 ${f}`);
  let accountValues: string[];
  try {
    accountValues = loadAccountValues(readFileSync(claudeJson, 'utf8'), readFileSync(credentials, 'utf8'));
  } catch (err) {
    if (err instanceof AccountFileError) fail(`账号文件不对：${err.message}`);
    throw err;
  }

  const redactor = new Redactor(accountValues);
  const results: { output: string; text: string }[] = [];
  for (const { input, output, kind } of jobs) {
    let redacted: string;
    try {
      const raw = readFileSync(input, 'utf8');
      if (kind === 'transcript') redacted = redactTranscript(raw, accountValues, redactor);
      // 写成一行：扫描（findSecrets）按行解析 JSON，多行时只能按文本看，会把模型的 display_name 当成账号名。
      else if (kind === 'json') redacted = raw.trim() === '' ? '' : `${JSON.stringify(redactor.value(JSON.parse(raw)))}\n`;
      else redacted = redactRecording(raw, accountValues, redactor);
    } catch (err) {
      // 只报错误类型，不报 message：JSON 解析错误的 message 里会带上原文片段。
      const what = kind === 'transcript' ? '会话记录' : kind === 'json' ? 'JSON 文件' : '录制文件';
      fail(`${input} 不是合法的${what}（${err instanceof Error ? err.name : 'Error'}）`, 1);
    }
    if (redacted === '') fail(`输入文件 ${input} 是空的`, 1);

    const leftovers = findSecrets(redacted, accountValues);
    if (leftovers.length > 0) {
      // 不打印残留的内容本身，只给出个数和所在行号，由人打开输出前的原始文件核对。
      const lines = new Set<number>();
      redacted.split('\n').forEach((l, i) => {
        if (findSecrets(l, accountValues).length > 0) lines.add(i + 1);
      });
      // 只有把流式分片拼起来才看得出的残留，单看哪一条记录都找不到。
      const where = lines.size > 0 ? `在第 ${[...lines].join('、')} 条记录` : '在拼起来的流式分片里（单看每条记录找不到）';
      fail(`${input} 脱敏后仍有 ${leftovers.length} 处形似凭据的字符串，${where}，没有写输出`, 1);
    }
    results.push({ output, text: redacted });
  }

  for (const { output, text } of results) {
    writeFileSync(output, text, { flag: 'wx' });
    console.log(`已写出 ${output}`);
  }
}

// 不在模块加载阶段调用 process.exit：Windows 上的 Node 26.3 在 ESM 加载还没收尾时退出，
// 会触发 libuv 断言（UV_HANDLE_CLOSING），进程以 127 崩溃退出。等加载完再运行，只设退出码。
setImmediate(() => {
  try {
    main();
    process.exitCode = 0;
  } catch (err) {
    if (!(err instanceof Failure)) throw err;
    console.error(`redact-recording: ${err.message}`);
    process.exitCode = err.code;
  }
});
