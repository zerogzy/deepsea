// 从 vitest 和 tsc 的输出里只取失败的用例名、断言信息和位置（fix/dev-scripts），pnpm check 和 pnpm ci:wait 共用。
// 完整输出由调用方写进 .dev/tmp/，这里只挑出要打印的几行。
//
// vitest 默认报告器在末尾的 "Failed Tests" / "Failed Suites" 段里，每个失败是这样一块：
//    FAIL  <层> <文件> > <describe> > <用例>        （同一个错误的几个用例会连写几行 FAIL）
//   AssertionError: expected 1 to be 2 // Object.is equality
//   ...
//    ❯ <文件>:<行>:<列>
//   ⎯⎯⎯⎯⎯⎯⎯⎯
// 未处理的错误是 "⎯⎯ Unhandled Rejection ⎯⎯" 这样的标题后跟错误和位置。
// tsc 的错误是 `<文件>(<行>,<列>): error TSxxxx: <信息>`，或 pretty 格式的 `<文件>:<行>:<列> - error TSxxxx: <信息>`。

export interface Failure {
  name: string;
  message: string;
  /** `<文件>:<行>:<列>`；没找到时为 null。 */
  location: string | null;
}

// ANSI 转义序列：颜色、光标移动等。`gh run view --log-failed` 把 ESC 写成字面的 `^[`，两种都去掉。
const ANSI_RE = /(?:\u001b|\^\[)\[[0-9;?]*[ -/]*[@-~]/g;

export function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, '');
}

const SEPARATOR_RE = /^\s*⎯{3,}/;
const FAIL_RE = /^\s*FAIL\s+(.+?)\s*$/;
const LOCATION_RE = /^\s*❯\s+(\S+?:\d+:\d+)\s*$/;
const UNHANDLED_RE = /^\s*⎯+\s*(Unhandled (?:Error|Rejection))\s*⎯+\s*$/;
const SUMMARY_RE = /^\s*(?:Test Files|Tests|Start at|Duration)\s/;

/** 去掉 FAIL 行里打头的层名（彩色输出是 `unit`，无色输出是 `|unit|`），只留文件和用例名。 */
function failName(rest: string): string {
  return rest.replace(/^(?:\|[a-z0-9-]+\||[a-z0-9-]+)\s+(?=\S*[/\\.])/, '');
}

export function parseVitestFailures(output: string): Failure[] {
  const lines = stripAnsi(output).replace(/\r\n/g, '\n').split('\n');
  const out: Failure[] = [];
  const seen = new Set<string>();
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const fail = FAIL_RE.exec(line);
    const unhandled = UNHANDLED_RE.exec(line);
    if (fail === null && unhandled === null) {
      i++;
      continue;
    }
    const names: string[] = [];
    if (fail !== null) {
      while (i < lines.length) {
        const m = FAIL_RE.exec(lines[i]!);
        if (m === null) break;
        names.push(failName(m[1]!));
        i++;
      }
    } else {
      names.push(unhandled![1]!);
      i++;
    }
    let message = '';
    let location: string | null = null;
    while (i < lines.length) {
      const l = lines[i]!;
      if (SEPARATOR_RE.test(l) || FAIL_RE.test(l) || SUMMARY_RE.test(l)) break;
      const loc = LOCATION_RE.exec(l);
      if (loc !== null && location === null) location = loc[1]!;
      else if (message === '' && l.trim() !== '' && loc === null) message = l.trim();
      i++;
    }
    for (const name of names) {
      const key = `${name}\u0000${location ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ name, message, location });
    }
  }
  return out;
}

const TSC_PLAIN_RE = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/;
const TSC_PRETTY_RE = /^(.+?):(\d+):(\d+) - error (TS\d+): (.*)$/;

export function parseTscErrors(output: string): Failure[] {
  const out: Failure[] = [];
  for (const raw of stripAnsi(output).replace(/\r\n/g, '\n').split('\n')) {
    const line = raw.trim();
    const m = TSC_PLAIN_RE.exec(line) ?? TSC_PRETTY_RE.exec(line);
    if (m === null) continue;
    out.push({ name: m[4]!, message: m[5]!, location: `${m[1]}:${m[2]}:${m[3]}` });
  }
  return out;
}

const MAX_MESSAGE = 160;

function clip(s: string): string {
  return s.length > MAX_MESSAGE ? `${s.slice(0, MAX_MESSAGE)}…` : s;
}

/** 每个失败两行：用例名，缩进的信息和位置。超过 limit 个的只写个数。 */
export function formatFailures(failures: readonly Failure[], limit: number, indent = ''): string[] {
  const out: string[] = [];
  for (const f of failures.slice(0, limit)) {
    out.push(`${indent}✗ ${f.name}`);
    const where = f.location === null ? '' : `（${f.location}）`;
    out.push(`${indent}  ${clip(f.message === '' ? '（没有错误信息）' : f.message)}${where}`);
  }
  if (failures.length > limit) out.push(`${indent}…另有 ${failures.length - limit} 个失败，见完整日志`);
  return out;
}

/** 解析不出失败时，取输出末尾的几行非空行。 */
export function tailLines(output: string, count: number): string[] {
  return stripAnsi(output)
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() !== '')
    .slice(-count);
}
