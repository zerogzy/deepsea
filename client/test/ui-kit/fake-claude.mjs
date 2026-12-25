// 假的 claude 命令行（p1c design.md 决策 14），装在沙箱的 bin/claude 里，由 node 运行：
//   node fake-claude.mjs <参数...>
// 环境变量（由 bin/claude 这个 sh 脚本设好）：
//   DEEPSEA_FAKE_CLAUDE_FIXTURES  录制目录（packages/test-kit/fixtures/claude-cli）
//   DEEPSEA_FAKE_CLAUDE_LOG       调用记录 claude-calls.jsonl
//
// - 按参数找录制：参数个数相同、逐个相等；录制里是 UUID 的位置，实际参数也是 UUID 就算相等（对话 ID 每次不同）。
// - 匹配到：按录制顺序回放。录制里的一行 in 表示"这时等 stdin 来一行"（stdin 已经结束就不等）；
//   out 写到 stdout，err 写到 stderr，exit 以录制的退出码结束。不按录制的时间间隔等待。
//   录制里的 control_request 的 request_id 换成实际收到的，回应里的 request_id 跟着换。
// - 匹配不到：以 2 退出，stderr 写明参数。
// - 每次调用结束前，把参数和收到的 stdin 追加一行到 DEEPSEA_FAKE_CLAUDE_LOG，供断言。
import { appendFileSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const args = process.argv.slice(2);
const fixturesDir = process.env.DEEPSEA_FAKE_CLAUDE_FIXTURES;
const logFile = process.env.DEEPSEA_FAKE_CLAUDE_LOG;

let stdinText = '';
const stdinLines = [];
let stdinEnded = false;
let wake = null;
let partial = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  stdinText += chunk;
  partial += chunk;
  let i;
  while ((i = partial.indexOf('\n')) >= 0) {
    stdinLines.push(partial.slice(0, i).replace(/\r$/, ''));
    partial = partial.slice(i + 1);
  }
  wake?.();
});
process.stdin.on('end', () => {
  if (partial !== '') stdinLines.push(partial);
  partial = '';
  stdinEnded = true;
  wake?.();
});
process.stdin.on('error', () => {
  stdinEnded = true;
  wake?.();
});

/** 等 stdin 的下一行；stdin 已结束且没有剩下的行时返回 undefined。 */
async function nextStdinLine() {
  for (;;) {
    if (stdinLines.length > 0) return stdinLines.shift();
    if (stdinEnded) return undefined;
    await new Promise((r) => {
      wake = r;
    });
    wake = null;
  }
}

function argsMatch(recorded, actual) {
  if (recorded.length !== actual.length) return false;
  return recorded.every((r, i) => r === actual[i] || (UUID.test(r) && UUID.test(actual[i])));
}

function loadFixtures() {
  const out = [];
  for (const name of readdirSync(fixturesDir).sort()) {
    if (!name.endsWith('.jsonl')) continue;
    const lines = readFileSync(path.join(fixturesDir, name), 'utf8')
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => JSON.parse(l));
    const meta = lines[0];
    if (meta?.kind !== 'meta' || !Array.isArray(meta.args)) continue;
    out.push({ name, args: meta.args, records: lines.slice(1) });
  }
  return out;
}

function writeOut(stream, text) {
  return new Promise((resolve) => stream.write(`${text}\n`, () => resolve()));
}

function logCall(fixture, code) {
  if (logFile === undefined || logFile === '') return;
  appendFileSync(logFile, `${JSON.stringify({ args, stdin: stdinText, fixture, code })}\n`);
}

async function main() {
  if (fixturesDir === undefined || fixturesDir === '') {
    process.stderr.write('fake claude: DEEPSEA_FAKE_CLAUDE_FIXTURES is not set\n');
    logCall(null, 2);
    process.exitCode = 2;
    return;
  }
  const fixture = loadFixtures().find((f) => argsMatch(f.args, args));
  if (fixture === undefined) {
    process.stderr.write(`fake claude: no recording matches args ${JSON.stringify(args)}\n`);
    logCall(null, 2);
    process.exitCode = 2;
    process.stdin.destroy();
    return;
  }
  /** 录制里的 request_id → 实际收到的。 */
  const ids = new Map();
  let code = 0;
  for (const rec of fixture.records) {
    if (rec.dir === 'in') {
      const got = await nextStdinLine();
      if (got === undefined) continue;
      try {
        const want = JSON.parse(rec.line);
        const actual = JSON.parse(got);
        if (typeof want?.request_id === 'string' && typeof actual?.request_id === 'string') ids.set(want.request_id, actual.request_id);
      } catch {
        // 不是 JSON 的输入（提示词）不用换 ID
      }
    } else if (rec.dir === 'out' || rec.dir === 'err') {
      let line = rec.line;
      if (ids.size > 0) {
        try {
          const msg = JSON.parse(line);
          const inner = msg?.response;
          if (msg?.type === 'control_response' && typeof inner?.request_id === 'string' && ids.has(inner.request_id)) {
            inner.request_id = ids.get(inner.request_id);
            line = JSON.stringify(msg);
          }
        } catch {
          // 原样输出
        }
      }
      await writeOut(rec.dir === 'out' ? process.stdout : process.stderr, line);
    } else if (rec.kind === 'exit') {
      code = typeof rec.code === 'number' ? rec.code : 1;
      break;
    }
  }
  logCall(fixture.name, code);
  process.exitCode = code;
  process.stdin.destroy();
}

setImmediate(() => {
  main().catch((err) => {
    process.stderr.write(`fake claude: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
    process.stdin.destroy();
  });
});
