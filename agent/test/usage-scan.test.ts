// UsageScanner：遍历、缓存、跨文件去重、按（UTC 日期、模型）汇总和上限（design.md 决策 14）。
import { mkdirSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { makeTempDir } from '../../packages/test-kit/src/index.ts';
import { UNKNOWN_MODEL, USAGE_MAX_LINE_CHARS, USAGE_MAX_MODEL_NAME, USAGE_MAX_MODELS_PER_DAY, USAGE_REPORT_DAYS, UsageScanner } from '../src/usage/scan.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const NOW = Date.parse('2026-12-20T12:00:00.000Z');

function configDir(): string {
  const dir = makeTempDir('usage-scan');
  dirs.push(dir);
  mkdirSync(path.join(dir, 'projects'));
  return dir;
}

interface TurnSpec {
  id?: string;
  requestId?: string;
  timestamp?: string;
  model?: string | null;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

function record(t: TurnSpec): string {
  return JSON.stringify({
    type: 'assistant',
    timestamp: t.timestamp ?? '2026-12-01T10:00:00.000Z',
    requestId: t.requestId ?? `req_${t.id ?? 'x'}`,
    message: {
      id: t.id ?? 'msg_x',
      ...(t.model === null ? {} : { model: t.model ?? 'claude-opus-4-6' }),
      usage: {
        input_tokens: t.input ?? 0,
        output_tokens: t.output ?? 0,
        cache_read_input_tokens: t.cacheRead ?? 0,
        cache_creation_input_tokens: t.cacheWrite ?? 0,
      },
    },
  });
}

function writeTranscript(file: string, turns: TurnSpec[], extraLines: string[] = []): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, [...extraLines, ...turns.map(record)].join('\n') + '\n');
}

function scanner(dir: string, now = NOW): UsageScanner {
  return new UsageScanner({ configDir: dir, now: () => now });
}

test('按（UTC 日期、模型）汇总四类 token，美元逐条估算再加', async () => {
  const dir = configDir();
  writeTranscript(path.join(dir, 'projects', 'p1', 's1.jsonl'), [
    { id: 'a', input: 1_000_000, output: 0 },
    { id: 'b', input: 0, output: 1_000_000, timestamp: '2026-12-01T23:59:59.000Z' },
    { id: 'c', input: 10, model: 'claude-sonnet-4-6', cacheRead: 5, cacheWrite: 7 },
    { id: 'd', input: 3, timestamp: '2026-12-02T00:00:00.000Z' },
  ]);
  const days = await scanner(dir).scan();
  expect(days).toEqual([
    { day: '2026-12-01', model: 'claude-opus-4-6', inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: expect.closeTo(30, 9) },
    {
      day: '2026-12-01',
      model: 'claude-sonnet-4-6',
      inputTokens: 10,
      outputTokens: 0,
      cacheReadTokens: 5,
      cacheWriteTokens: 7,
      costUsd: expect.closeTo((10 * 3 + 5 * 0.3 + 7 * 3.75) / 1_000_000, 12),
    },
    { day: '2026-12-02', model: 'claude-opus-4-6', inputTokens: 3, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: expect.closeTo(15 / 1_000_000, 12) },
  ]);
});

test('价格表里没有的模型 costUsd 为 null，没有模型名的记在 unknown 上', async () => {
  const dir = configDir();
  writeTranscript(path.join(dir, 'projects', 'p', 's.jsonl'), [
    { id: 'a', input: 5, model: 'claude-opus-9-9' },
    { id: 'b', input: 6, model: null },
  ]);
  const days = await scanner(dir).scan();
  expect(days).toEqual([
    { day: '2026-12-01', model: 'claude-opus-9-9', inputTokens: 5, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null },
    { day: '2026-12-01', model: UNKNOWN_MODEL, inputTokens: 6, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: null },
  ]);
});

test('同一条回应在一个文件里出现多次、或复制到几个文件里，只算一次，各项取最大', async () => {
  const dir = configDir();
  writeTranscript(path.join(dir, 'projects', 'p', 'a.jsonl'), [
    { id: 'm1', input: 10, output: 1 },
    { id: 'm1', input: 10, output: 50 },
  ]);
  // fork、接续把历史复制到另一个文件（另一个目录里也一样）。
  writeTranscript(path.join(dir, 'projects', 'q', 'b.jsonl'), [
    { id: 'm1', input: 12, output: 3 },
    { id: 'm2', input: 1 },
  ]);
  const days = await scanner(dir).scan();
  expect(days).toHaveLength(1);
  expect(days[0]).toMatchObject({ inputTokens: 13, outputTokens: 50 });
});

test('子目录（subagents）里的会话记录也扫；坏行、别的类型、非 .jsonl 文件跳过', async () => {
  const dir = configDir();
  writeTranscript(path.join(dir, 'projects', 'p', 's', 'subagents', 'agent-1.jsonl'), [{ id: 'a', input: 4 }], [
    '{not json',
    JSON.stringify({ type: 'user', message: { content: 'assistant' } }),
    '',
  ]);
  writeFileSync(path.join(dir, 'projects', 'p', 'notes.txt'), record({ id: 'z', input: 100 }));
  const days = await scanner(dir).scan();
  expect(days).toEqual([expect.objectContaining({ inputTokens: 4 })]);
});

test('不跟符号链接（目录链接和文件链接），不进 node_modules', async () => {
  const dir = configDir();
  const outside = makeTempDir('usage-outside');
  dirs.push(outside);
  writeTranscript(path.join(outside, 'elsewhere', 'x.jsonl'), [{ id: 'out', input: 1000 }]);
  writeTranscript(path.join(dir, 'projects', 'p', 's.jsonl'), [{ id: 'in', input: 1 }]);
  writeTranscript(path.join(dir, 'projects', 'p', 'node_modules', 'pkg', 'n.jsonl'), [{ id: 'nm', input: 50 }]);
  // Windows 上目录链接建成 junction（不要管理员权限），Linux 上忽略类型参数。
  symlinkSync(path.join(outside, 'elsewhere'), path.join(dir, 'projects', 'linked-dir'), 'junction');
  let fileLink = true;
  try {
    symlinkSync(path.join(outside, 'elsewhere', 'x.jsonl'), path.join(dir, 'projects', 'p', 'linked.jsonl'), 'file');
  } catch (err) {
    // Windows 上没有开发者模式时建不了文件符号链接，只能测目录链接这一半。
    if (process.platform !== 'win32') throw err;
    fileLink = false;
  }
  const s = scanner(dir);
  const days = await s.scan();
  expect(days).toEqual([expect.objectContaining({ inputTokens: 1 })]);
  expect(s.cachedFiles).toBe(1);
  if (process.platform !== 'win32') expect(fileLink).toBe(true);
});

test('没变的文件不重新解析；改了的、新加的重新解析；删掉的从缓存去掉', async () => {
  const dir = configDir();
  const a = path.join(dir, 'projects', 'p', 'a.jsonl');
  const b = path.join(dir, 'projects', 'p', 'b.jsonl');
  writeTranscript(a, [{ id: 'a1', input: 1 }]);
  writeTranscript(b, [{ id: 'b1', input: 2 }]);
  const s = scanner(dir);
  await s.scan();
  expect(s.lastParsed).toBe(2);
  expect(s.cachedFiles).toBe(2);

  const again = await s.scan();
  expect(s.lastParsed).toBe(0);
  expect(again[0]).toMatchObject({ inputTokens: 3 });

  writeTranscript(a, [{ id: 'a1', input: 1 }, { id: 'a2', input: 10 }]);
  const c = path.join(dir, 'projects', 'p', 'c.jsonl');
  writeTranscript(c, [{ id: 'c1', input: 100 }]);
  unlinkSync(b);
  const third = await s.scan();
  expect(s.lastParsed).toBe(2);
  expect(s.cachedFiles).toBe(2);
  expect(third[0]).toMatchObject({ inputTokens: 111 });
});

test('大小不变、修改时间变了的文件也重新解析', async () => {
  const dir = configDir();
  const a = path.join(dir, 'projects', 'p', 'a.jsonl');
  writeTranscript(a, [{ id: 'a1', input: 1 }]);
  utimesSync(a, new Date(NOW - 60_000), new Date(NOW - 60_000));
  const s = scanner(dir);
  expect((await s.scan())[0]).toMatchObject({ inputTokens: 1 });
  writeTranscript(a, [{ id: 'a1', input: 7 }]);
  utimesSync(a, new Date(NOW), new Date(NOW));
  const again = await s.scan();
  expect(s.lastParsed).toBe(1);
  expect(again[0]).toMatchObject({ inputTokens: 7 });
});

test('只返回最近 USAGE_REPORT_DAYS 天（含今天）', async () => {
  const dir = configDir();
  const firstDay = new Date(NOW - (USAGE_REPORT_DAYS - 1) * 86_400_000).toISOString().slice(0, 10);
  const dayBefore = new Date(NOW - USAGE_REPORT_DAYS * 86_400_000).toISOString().slice(0, 10);
  writeTranscript(path.join(dir, 'projects', 'p', 's.jsonl'), [
    { id: 'old', input: 1, timestamp: `${dayBefore}T23:59:59.000Z` },
    { id: 'first', input: 2, timestamp: `${firstDay}T00:00:00.000Z` },
  ]);
  const days = await scanner(dir).scan();
  expect(days).toEqual([expect.objectContaining({ day: firstDay, inputTokens: 2 })]);
});

test('晚于今天加 1 天的不报（第 1 轮审查 C8）', async () => {
  const dir = configDir();
  // NOW 是 2026-12-20
  writeTranscript(path.join(dir, 'projects', 'p', 's.jsonl'), [
    { id: 'today', input: 1, timestamp: '2026-12-20T23:59:59.000Z' },
    { id: 'tomorrow', input: 2, timestamp: '2026-12-21T23:59:59.999Z' },
    { id: 'after', input: 4, timestamp: '2026-12-22T00:00:00.000Z' },
    { id: 'far', input: 8, timestamp: '2099-01-01T00:00:00.000Z' },
    { id: 'max', input: 16, timestamp: '+275760-09-13T00:00:00.000Z' },
  ]);
  const days = await scanner(dir).scan();
  expect(days.map((d) => [d.day, d.inputTokens])).toEqual([
    ['2026-12-20', 1],
    ['2026-12-21', 2],
  ]);
});

test('单行超过上限的跳过这一行，前后的行照常（第 1 轮审查 C7）', async () => {
  const dir = configDir();
  const file = path.join(dir, 'projects', 'p', 's.jsonl');
  mkdirSync(path.dirname(file), { recursive: true });
  // 超长的行本身是一条合格的记录（多出来的长度在一个字段里）：不跳过的话会被算进去
  const long = JSON.parse(record({ id: 'long', input: 100 })) as Record<string, unknown>;
  long.pad = 'x'.repeat(USAGE_MAX_LINE_CHARS);
  writeFileSync(file, [record({ id: 'before', input: 1 }), JSON.stringify(long), record({ id: 'after', input: 2 })].join('\n') + '\n');
  const days = await scanner(dir).scan();
  expect(days).toEqual([expect.objectContaining({ inputTokens: 3 })]);
});

test('正好上限长度的行照常解析', async () => {
  const dir = configDir();
  const file = path.join(dir, 'projects', 'p', 's.jsonl');
  mkdirSync(path.dirname(file), { recursive: true });
  const base = JSON.parse(record({ id: 'edge', input: 5 })) as Record<string, unknown>;
  base.pad = '';
  const overhead = JSON.stringify(base).length;
  base.pad = 'x'.repeat(USAGE_MAX_LINE_CHARS - overhead);
  const line = JSON.stringify(base);
  expect(line.length).toBe(USAGE_MAX_LINE_CHARS);
  writeFileSync(file, `${line}\n`);
  expect(await scanner(dir).scan()).toEqual([expect.objectContaining({ inputTokens: 5 })]);
});

test('没有 projects 目录时返回空', async () => {
  const dir = makeTempDir('usage-empty');
  dirs.push(dir);
  expect(await scanner(dir).scan()).toEqual([]);
});

test('模型名过长或含控制字符的记在 unknown；一天超过上限个模型时多出来的并进 unknown', async () => {
  const dir = configDir();
  const turns: TurnSpec[] = [
    { id: 'long', input: 1, model: 'claude-opus-4-6' + 'x'.repeat(USAGE_MAX_MODEL_NAME) },
    { id: 'ctl', input: 2, model: 'claude\nopus' },
  ];
  for (let i = 0; i < USAGE_MAX_MODELS_PER_DAY + 2; i++) {
    turns.push({ id: `m${i}`, input: 10, model: `model-${String(i).padStart(3, '0')}` });
  }
  writeTranscript(path.join(dir, 'projects', 'p', 's.jsonl'), turns);
  const days = await scanner(dir).scan();
  expect(days).toHaveLength(USAGE_MAX_MODELS_PER_DAY + 1);
  const unknown = days.find((d) => d.model === UNKNOWN_MODEL);
  expect(unknown).toMatchObject({ inputTokens: 1 + 2 + 2 * 10, costUsd: null });
  expect(days.map((d) => d.model)).not.toContain(`model-${String(USAGE_MAX_MODELS_PER_DAY).padStart(3, '0')}`);
  expect(days.every((d) => d.model.length <= USAGE_MAX_MODEL_NAME)).toBe(true);
});

test('token 合计封顶在 Number.MAX_SAFE_INTEGER', async () => {
  const dir = configDir();
  const big = Number.MAX_SAFE_INTEGER - 1;
  writeTranscript(path.join(dir, 'projects', 'p', 's.jsonl'), [
    { id: 'a', input: big },
    { id: 'b', input: big },
  ]);
  const days = await scanner(dir).scan();
  expect(days[0]!.inputTokens).toBe(Number.MAX_SAFE_INTEGER);
});
