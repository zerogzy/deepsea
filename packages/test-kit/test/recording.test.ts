// 录制旁路（design.md 决策 15）：用 node 写的假 claude 代替真实 claude，不消耗订阅。
import type { ChildProcess } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, expectTypeOf, test } from 'vitest';
import { trackChild } from '../src/processes.ts';
import { createRecordingSpawn, LineSplitter } from '../src/recording.ts';
import { makeTempDir } from '../src/temp.ts';

/** 假 claude：每读到一行回一行 `echo:<原文>`，并往 stderr 写一行；读到 `quit` 退出码 3。 */
const FAKE_CLAUDE = `
const rl = require('node:readline').createInterface({ input: process.stdin });
process.stderr.write('fake stderr\\n');
rl.on('line', (l) => {
  if (l === 'quit') process.exit(3);
  process.stdout.write('echo:' + l + '\\n');
});
`;

interface Rec {
  kind?: string;
  dir?: string;
  line?: string;
  t?: number;
  code?: unknown;
  args?: string[];
}

/** 经录制旁路启动假 claude，返回子进程和录完后的文件路径。 */
function startRecorded(dir: string): { child: ChildProcess; file: Promise<string> } {
  let onFinished!: (file: string) => void;
  const file = new Promise<string>((resolve) => (onFinished = resolve));
  const child = createRecordingSpawn({ dir, onFinished })({
    command: process.execPath,
    args: ['-e', FAKE_CLAUDE],
    env: { ...process.env, DEEPSEA_FAKE_SECRET_ENV: 'should-not-be-recorded' },
    signal: new AbortController().signal,
  });
  return { child: trackChild(child), file };
}

function readRecords(file: string): Rec[] {
  return readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Rec);
}

describe('createRecordingSpawn', () => {
  test('返回值能直接作为 SDK 的 spawnClaudeCodeProcess', () => {
    expectTypeOf(createRecordingSpawn({ dir: '' })).toExtend<NonNullable<Options['spawnClaudeCodeProcess']>>();
  });

  test('SDK 一侧照常收发；双方的每一行和退出码都按顺序记下来', async () => {
    const dir = makeTempDir('rec');
    const { child, file: done } = startRecorded(dir);

    const replies = createInterface({ input: child.stdout! });
    const got: string[] = [];
    replies.on('line', (l) => got.push(l));
    const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));

    child.stdin!.write('{"type":"user","text":"你好"}\n');
    child.stdin!.write('second');
    child.stdin!.write('\nquit\n');
    expect(await exited).toBe(3);
    const file = await done;

    expect(got).toEqual(['echo:{"type":"user","text":"你好"}', 'echo:second']);
    const recs = readRecords(file);
    expect(recs[0]).toEqual({ kind: 'meta', format: 1, args: ['-e', FAKE_CLAUDE] });
    const io = recs.filter((r) => r.dir !== undefined).map((r) => `${r.dir}:${r.line}`);
    expect(io.filter((l) => l.startsWith('in:'))).toEqual(['in:{"type":"user","text":"你好"}', 'in:second', 'in:quit']);
    expect(io.filter((l) => l.startsWith('out:'))).toEqual(['out:echo:{"type":"user","text":"你好"}', 'out:echo:second']);
    expect(io).toContain('err:fake stderr');
    expect(recs.at(-1)).toMatchObject({ kind: 'exit', code: 3 });
    const times = recs.filter((r) => r.t !== undefined).map((r) => r.t!);
    expect(times).toEqual([...times].sort((a, b) => a - b));
  });

  test('不记录环境变量；目录按需创建', async () => {
    const dir = path.join(makeTempDir('rec'), 'recordings');
    const { child, file: done } = startRecorded(dir);
    child.stdin!.end('quit\n');
    const file = await done;
    expect(readFileSync(file, 'utf8')).not.toContain('should-not-be-recorded');
    expect(readdirSync(dir)).toEqual([path.basename(file)]);
    // 文件和目录的权限位在 recording.linux.test.ts 里检查。
  });

  test('启动失败时记下错误码，不记错误信息', async () => {
    const dir = makeTempDir('rec');
    const file = await new Promise<string>((resolve) => {
      const child = createRecordingSpawn({ dir, onFinished: resolve })({
        command: path.join(dir, 'no-such-claude'),
        args: [],
        env: {},
        signal: new AbortController().signal,
      });
      child.on('error', () => {});
    });
    const recs = readRecords(file);
    expect(recs.at(-1)).toMatchObject({ kind: 'spawn_error', code: 'ENOENT' });
    expect(readFileSync(file, 'utf8')).not.toContain('no-such-claude');
  });
});

describe('LineSplitter', () => {
  test('跨块的多字节字符和 \\r\\n 都正确切分，结尾没有换行的最后一段也交出', () => {
    const lines: string[] = [];
    const s = new LineSplitter((l) => lines.push(l));
    const bytes = Buffer.from('你好\r\nab\nc', 'utf8');
    s.push(bytes.subarray(0, 1));
    s.push(bytes.subarray(1, 5));
    s.push(bytes.subarray(5));
    s.end();
    expect(lines).toEqual(['你好', 'ab', 'c']);
  });
});
