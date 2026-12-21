// 录制文件脱敏（design.md 决策 15）：
//   node scripts/redact-recording.ts --claude-json <.claude.json> --credentials <.credentials.json> <原始录制.jsonl> <输出.jsonl>
// 第一层：从录制账号的两个文件读出真实值（OAuth token、邮箱、账号和组织 ID、组织名、userID 等 8 个字符以上的值），精确替换；
// 第二层：按格式把会话 ID、邮箱和形似 token 的字符串换成占位符。规则见 packages/test-kit/src/redact.ts。
// 脱敏后再用两层规则扫描一遍，还有残留就报错，不写输出。输出文件已存在时报错，不覆盖。
// 读出的真实值只在内存里，不打印、不写文件，错误信息里也不带。
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AccountFileError, findSecrets, loadAccountValues, redactRecording } from '../packages/test-kit/src/redact.ts';

const USAGE =
  '用法：node scripts/redact-recording.ts --claude-json <.claude.json> --credentials <.credentials.json> <原始录制.jsonl> <输出.jsonl>';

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

function main(): void {
  const args = process.argv.slice(2);
  const options = new Map<string, string>();
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--claude-json' || a === '--credentials') {
      const v = args[++i];
      if (v === undefined || options.has(a)) fail(`参数不对\n${USAGE}`);
      options.set(a, v);
    } else if (a.startsWith('-')) {
      fail(`参数不对\n${USAGE}`);
    } else {
      positional.push(a);
    }
  }
  const claudeJson = options.get('--claude-json');
  const credentials = options.get('--credentials');
  if (positional.length !== 2 || claudeJson === undefined || credentials === undefined) fail(`参数不对\n${USAGE}`);
  const [input, output] = positional as [string, string];

  if (!existsSync(input)) fail(`找不到输入文件 ${input}`);
  if (existsSync(output)) fail(`输出文件 ${output} 已存在，不覆盖；确认要替换就先删掉它`);
  if (path.resolve(output) === realpathSync(input)) fail('输出和输入是同一个文件');

  for (const f of [claudeJson, credentials]) if (!existsSync(f)) fail(`找不到账号文件 ${f}`);
  let accountValues: string[];
  try {
    accountValues = loadAccountValues(readFileSync(claudeJson, 'utf8'), readFileSync(credentials, 'utf8'));
  } catch (err) {
    if (err instanceof AccountFileError) fail(`账号文件不对：${err.message}`);
    throw err;
  }

  let redacted: string;
  try {
    redacted = redactRecording(readFileSync(input, 'utf8'), accountValues);
  } catch (err) {
    // 只报错误类型，不报 message：JSON 解析错误的 message 里会带上原文片段。
    fail(`输入不是合法的录制文件（${err instanceof Error ? err.name : 'Error'}）`, 1);
  }
  if (redacted === '') fail('输入文件是空的', 1);

  const leftovers = findSecrets(redacted, accountValues);
  if (leftovers.length > 0) {
    // 不打印残留的内容本身，只给出个数和所在行号，由人打开输出前的原始文件核对。
    const lines = new Set<number>();
    redacted.split('\n').forEach((l, i) => {
      if (findSecrets(l, accountValues).length > 0) lines.add(i + 1);
    });
    // 只有把流式分片拼起来才看得出的残留，单看哪一条记录都找不到。
    const where = lines.size > 0 ? `在第 ${[...lines].join('、')} 条记录` : '在拼起来的流式分片里（单看每条记录找不到）';
    fail(`脱敏后仍有 ${leftovers.length} 处形似凭据的字符串，${where}，没有写输出`, 1);
  }

  writeFileSync(output, redacted, { flag: 'wx' });
  console.log(`已写出 ${output}`);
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
