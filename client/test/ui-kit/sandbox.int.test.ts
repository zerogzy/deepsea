// 界面测试沙箱：假 claude 命令行和 python3 转发（p1c design.md 决策 14）。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { makeTempDir } from '../../../packages/test-kit/src/index.ts';
import { assertSandboxPython, CLAUDE_CLI_FIXTURES, claudeCalls, prepareSandbox, runInSandbox } from './index.ts';

function fixtureOut(name: string): string[] {
  return readFileSync(path.join(CLAUDE_CLI_FIXTURES, name), 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as { dir?: string; line?: string })
    .filter((r) => r.dir === 'out')
    .map((r) => r.line!);
}

describe('python3 转发', () => {
  test('沙箱里 python3 的 expanduser(~) 落在沙箱目录', () => {
    const sb = prepareSandbox(makeTempDir('uisandbox'));
    expect(() => assertSandboxPython(sb)).not.toThrow();
    const r = runInSandbox(sb, `python3 -c "import os;print(os.path.expanduser('~'))"`);
    expect(path.resolve(r.stdout.trim())).toBe(sb.home);
  });

  test('USERPROFILE 不在沙箱时 assertSandboxPython 判无效', () => {
    const sb = prepareSandbox(makeTempDir('uisandbox'));
    const elsewhere = makeTempDir('uielsewhere');
    const shellArgs = sb.shellArgs.map((a) => (a.startsWith('USERPROFILE=') ? `USERPROFILE=${elsewhere}` : a.startsWith('HOME=') ? `HOME=${elsewhere}` : a));
    expect(() => assertSandboxPython({ ...sb, shellArgs })).toThrow(/不在沙箱/);
  });
});

describe('假 claude 命令行', () => {
  test('匹配不到参数时以 2 退出，写明参数，并记下调用', () => {
    const sb = prepareSandbox(makeTempDir('uisandbox'));
    const r = runInSandbox(sb, 'claude --no-such-flag x');
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('no recording matches args ["--no-such-flag","x"]');
    expect(claudeCalls(sb)).toEqual([{ args: ['--no-such-flag', 'x'], stdin: '', fixture: null, code: 2 }]);
  });

  test('按参数回放录制的输出和退出码', () => {
    const sb = prepareSandbox(makeTempDir('uisandbox'));
    const r = runInSandbox(sb, 'claude --version');
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('2.1.330 (Claude Code)\n');
    expect(claudeCalls(sb)).toEqual([{ args: ['--version'], stdin: '', fixture: 'version.jsonl', code: 0 }]);
  });

  test('录制里是 UUID 的参数匹配任意 UUID；记下实际的参数和 stdin', () => {
    const sb = prepareSandbox(makeTempDir('uisandbox'));
    const id = '12345678-1234-4123-8123-123456789abc';
    const r = runInSandbox(sb, `claude -p --no-session-persistence --output-format json --resume ${id}`, '/context\n');
    expect(r.status).toBe(0);
    expect(r.stdout.trim().split('\n')).toEqual(fixtureOut('context.jsonl'));
    const [call] = claudeCalls(sb);
    expect(call).toMatchObject({ fixture: 'context.jsonl', code: 0, stdin: '/context\n' });
    expect(call!.args.at(-1)).toBe(id);
    // 不是 UUID 的位置仍然要逐字相等
    expect(runInSandbox(sb, 'claude -p --no-session-persistence --output-format json --resume not-a-uuid').status).toBe(2);
  });

  test('控制请求的回应换成实际收到的 request_id', () => {
    const sb = prepareSandbox(makeTempDir('uisandbox'));
    const req = JSON.stringify({ type: 'control_request', request_id: 'deepsea-req-7', request: { subtype: 'initialize' } });
    const r = runInSandbox(
      sb,
      'claude -p --no-session-persistence --input-format stream-json --output-format stream-json --verbose --permission-prompt-tool stdio',
      `${req}\n`,
    );
    expect(r.status).toBe(0);
    const res = JSON.parse(r.stdout.trim()) as { type: string; response: { request_id: string; response: { models: unknown[] } } };
    expect(res.type).toBe('control_response');
    expect(res.response.request_id).toBe('deepsea-req-7');
    expect(res.response.response.models.length).toBeGreaterThan(0);
  });

  test('录制里等 stdin 的地方，stdin 已结束就不等', () => {
    const sb = prepareSandbox(makeTempDir('uisandbox'));
    const r = runInSandbox(sb, 'claude -p --no-session-persistence --model haiku --output-format json < /dev/null');
    expect(r.status).toBe(0);
    expect(r.stdout.trim().split('\n')).toEqual(fixtureOut('title.jsonl'));
  });
});
