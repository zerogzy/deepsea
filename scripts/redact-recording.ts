// 录制文件脱敏（design.md 决策 15）：
//   node scripts/redact-recording.ts <原始录制.jsonl> <输出.jsonl>
// 把会话 ID、账号信息（邮箱、组织 ID）和形似 token 的字符串换成占位符，规则见 packages/test-kit/src/redact.ts。
// 脱敏后再扫描一遍，还有残留就报错，不写输出。输出文件已存在时报错，不覆盖。
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { findSecrets, redactRecording } from '../packages/test-kit/src/redact.ts';

const USAGE = '用法：node scripts/redact-recording.ts <原始录制.jsonl> <输出.jsonl>';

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
  if (args.length !== 2 || args.some((a) => a.startsWith('-'))) fail(`参数不对\n${USAGE}`);
  const [input, output] = args as [string, string];

  if (!existsSync(input)) fail(`找不到输入文件 ${input}`);
  if (existsSync(output)) fail(`输出文件 ${output} 已存在，不覆盖；确认要替换就先删掉它`);
  if (path.resolve(output) === realpathSync(input)) fail('输出和输入是同一个文件');

  let redacted: string;
  try {
    redacted = redactRecording(readFileSync(input, 'utf8'));
  } catch (err) {
    // 只报错误类型，不报 message：JSON 解析错误的 message 里会带上原文片段。
    fail(`输入不是合法的录制文件（${err instanceof Error ? err.name : 'Error'}）`, 1);
  }
  if (redacted === '') fail('输入文件是空的', 1);

  const leftovers = findSecrets(redacted);
  if (leftovers.length > 0) {
    // 不打印残留的内容本身，只给出个数和所在行号，由人打开输出前的原始文件核对。
    const lines = new Set<number>();
    redacted.split('\n').forEach((l, i) => {
      if (findSecrets(l).length > 0) lines.add(i + 1);
    });
    fail(`脱敏后仍有 ${leftovers.length} 处形似凭据的字符串，在第 ${[...lines].join('、')} 条记录，没有写输出`, 1);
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
