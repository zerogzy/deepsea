import { describe, expect, test } from 'vitest';
import {
  ciWait,
  FIND_TIMEOUT_MS,
  formatDuration,
  formatJobs,
  layoutFailures,
  splitFailedLog,
  summarizeJobLog,
  type CiDeps,
  type CommandResult,
  type Job,
} from './ci-wait.ts';

const SHA = 'abcdef1234567890abcdef1234567890abcdef12';
const ok = (stdout: string): CommandResult => ({ status: 0, stdout, stderr: '' });

function job(name: string, conclusion: string | null, secs = 30): Job {
  return {
    name,
    status: conclusion === null ? 'in_progress' : 'completed',
    conclusion,
    startedAt: '2026-12-24T01:00:00Z',
    completedAt: conclusion === null ? null : new Date(Date.parse('2026-12-24T01:00:00Z') + secs * 1000).toISOString(),
  };
}

interface Script {
  /** 依次返回给 gh run list 的运行列表；用完后一直返回最后一个。 */
  lists: { databaseId: number; headSha: string; status: string }[][];
  /** 依次返回给 gh run view --json 的结果。 */
  views: { status: string; conclusion: string | null; url: string; jobs: Job[] }[];
  failedLog?: CommandResult[];
  branch?: string;
  localSha?: CommandResult;
}

function fake(s: Script) {
  let clock = 0;
  const calls: string[][] = [];
  const printed: string[] = [];
  const logs = new Map<string, string>();
  const sleeps: number[] = [];
  let listN = 0;
  let viewN = 0;
  let logN = 0;
  const deps: CiDeps = {
    gh: (args) => {
      calls.push(args);
      if (args[1] === 'list') return ok(JSON.stringify(s.lists[Math.min(listN++, s.lists.length - 1)]));
      if (args.includes('--log-failed')) return s.failedLog?.[Math.min(logN++, s.failedLog.length - 1)] ?? ok('');
      return ok(JSON.stringify(s.views[Math.min(viewN++, s.views.length - 1)]));
    },
    git: (args) => {
      calls.push(['git', ...args]);
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return ok(`${s.branch ?? 'fix/x'}\n`);
      return s.localSha ?? ok(`${SHA}\n`);
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    writeLog: (name, text) => {
      logs.set(name, text);
      return `.dev/tmp/${name}`;
    },
    print: (l) => printed.push(l),
  };
  return { deps, calls, printed, logs, sleeps };
}

const URL = 'https://github.com/zerogzy/deepsea/actions/runs/7';

describe('ciWait', () => {
  test('当前分支、本地最新提交的运行；还没出现就隔 5 秒再查；全部成功以 0 退出', async () => {
    const f = fake({
      lists: [[{ databaseId: 1, headSha: 'other', status: 'completed' }], [], [{ databaseId: 7, headSha: SHA, status: 'queued' }]],
      views: [
        { status: 'in_progress', conclusion: null, url: URL, jobs: [job('typecheck', 'success', 20), job('host (1)', null)] },
        { status: 'completed', conclusion: 'success', url: URL, jobs: [job('typecheck', 'success', 20), job('host (1)', 'success', 125)] },
      ],
    });
    expect(await ciWait([], f.deps)).toBe(0);
    expect(f.calls).toContainEqual(['git', 'rev-parse', '--verify', 'refs/heads/fix/x^{commit}']);
    const list = f.calls.find((c) => c[1] === 'list')!;
    expect(list).toEqual(expect.arrayContaining(['--branch', 'fix/x', '-R', 'zerogzy/deepsea', '--workflow', 'test.yml']));
    expect(f.sleeps).toEqual([5000, 5000, 15000]);
    expect(f.printed).toEqual([
      'fix/x @ abcdef1：运行 7，等它结束…',
      'typecheck  success    20s',
      'host (1)   success    2m05s',
      'CI 通过：2 个 job 全部成功',
    ]);
  });

  test('给了分支就用那个分支的本地最新提交；同一提交有几次运行取最新的', async () => {
    const f = fake({
      lists: [[3, 9, 5].map((id) => ({ databaseId: id, headSha: SHA, status: 'completed' }))],
      views: [{ status: 'completed', conclusion: 'success', url: URL, jobs: [job('a', 'success')] }],
    });
    expect(await ciWait(['main'], f.deps)).toBe(0);
    expect(f.calls).toContainEqual(['git', 'rev-parse', '--verify', 'refs/heads/main^{commit}']);
    expect(f.calls.some((c) => c[0] === 'git' && c[2] === '--abbrev-ref')).toBe(false);
    expect(f.calls.find((c) => c[1] === 'view')![2]).toBe('9');
  });

  test('2 分钟内没出现运行：以 2 退出', async () => {
    const f = fake({ lists: [[]], views: [] });
    expect(await ciWait([], f.deps)).toBe(2);
    expect(f.sleeps.reduce((a, b) => a + b, 0)).toBe(FIND_TIMEOUT_MS);
    expect(f.printed).toEqual(['ci:wait: 等了 120 秒，fix/x 上还没有 abcdef1 的运行（推送了吗？）']);
  });

  test('有失败的 job：以 1 退出，写下完整日志，只打印失败用例的名字、信息和位置', async () => {
    const log = [
      'host (2)\tRun pnpm test:host\t2026-12-24T01:02:03.1234567Z  ✓ a.test.ts',
      'host (2)\tRun pnpm test:host\t2026-12-24T01:02:03.2Z ⎯⎯ Failed Tests 1 ⎯⎯',
      'host (2)\tRun pnpm test:host\t2026-12-24T01:02:03.3Z  FAIL  integration m/x.int.test.ts > 需求 / 场景',
      'host (2)\tRun pnpm test:host\t2026-12-24T01:02:03.4Z AssertionError: expected [ 1 ] to deeply equal []',
      'host (2)\tRun pnpm test:host\t2026-12-24T01:02:03.5Z  ❯ m/x.int.test.ts:529:53',
      'host (2)\tRun pnpm test:host\t2026-12-24T01:02:03.6Z ⎯⎯⎯⎯',
      'host (2)\tRun pnpm test:host\t2026-12-24T01:02:03.7Z ##[error]Process completed with exit code 1.',
      'typecheck\tRun pnpm typecheck\t2026-12-24T01:02:03.8Z agent/src/a.ts(1,2): error TS2322: bad',
      'secrets\tRun pnpm scan:secrets\t2026-12-24T01:02:03.9Z ##[error]Process completed with exit code 1.',
      'secrets\tRun pnpm scan:secrets\t2026-12-24T01:02:04.0Z scan:secrets: 发现 1 处疑似凭据',
    ].join('\n');
    const f = fake({
      lists: [[{ databaseId: 7, headSha: SHA, status: 'completed' }]],
      views: [
        {
          status: 'completed',
          conclusion: 'failure',
          url: URL,
          jobs: [job('typecheck', 'failure'), job('host (2)', 'failure'), job('linux', 'success'), job('secrets', 'failure')],
        },
      ],
      failedLog: [{ status: 1, stdout: '', stderr: 'log not ready' }, ok(log)],
    });
    expect(await ciWait([], f.deps)).toBe(1);
    expect(f.logs.get('ci-7-failed.log')).toBe(log);
    expect(f.printed.slice(5)).toEqual([
      `CI 没通过（failure）：${URL}`,
      'typecheck：',
      '  ✗ TS2322',
      '    bad（agent/src/a.ts:1:2）',
      'host (2)：',
      '  ✗ m/x.int.test.ts > 需求 / 场景',
      '    AssertionError: expected [ 1 ] to deeply equal []（m/x.int.test.ts:529:53）',
      'secrets：',
      '  scan:secrets: 发现 1 处疑似凭据',
      '完整日志 .dev/tmp/ci-7-failed.log',
    ]);
  });

  test('跳过的（skipped）和 neutral 的 job 不算失败', async () => {
    const f = fake({
      lists: [[{ databaseId: 7, headSha: SHA, status: 'completed' }]],
      views: [
        {
          status: 'completed',
          conclusion: 'success',
          url: URL,
          jobs: [job('a', 'success'), job('b', 'skipped', 0), job('c', 'neutral')],
        },
      ],
    });
    expect(await ciWait([], f.deps)).toBe(0);
    expect(f.printed[f.printed.length - 1]).toBe('CI 通过：3 个 job 全部成功（其中 2 个是 skipped 或 neutral）');
    expect(f.calls.some((c) => c.includes('--log-failed'))).toBe(false);
  });

  test('运行被取消（有新推送）也算没通过', async () => {
    const f = fake({
      lists: [[{ databaseId: 7, headSha: SHA, status: 'completed' }]],
      views: [{ status: 'completed', conclusion: 'cancelled', url: URL, jobs: [job('a', 'cancelled')] }],
      failedLog: [ok('')],
    });
    expect(await ciWait([], f.deps)).toBe(1);
    expect(f.printed).toContain(`CI 没通过（cancelled）：${URL}`);
    expect(f.printed).toContain('取不到失败日志，用 gh run view --log-failed 手动看');
  });

  test('参数不对、detached HEAD、本地没有这个分支、gh 出错：以 2 退出', async () => {
    const base = { lists: [[]], views: [] };
    expect(await ciWait(['a', 'b'], fake(base).deps)).toBe(2);
    expect(await ciWait(['--watch'], fake(base).deps)).toBe(2);
    const detached = fake({ ...base, branch: 'HEAD' });
    expect(await ciWait([], detached.deps)).toBe(2);
    expect(detached.printed[0]).toContain('detached HEAD');
    const noBranch = fake({ ...base, localSha: { status: 128, stdout: '', stderr: 'fatal: Needed a single revision' } });
    expect(await ciWait(['nope'], noBranch.deps)).toBe(2);
    expect(noBranch.printed[0]).toBe('ci:wait: 找本地分支 nope 失败：fatal: Needed a single revision');
    const ghDown = fake(base);
    ghDown.deps.gh = () => ({ status: 1, stdout: '', stderr: 'HTTP 401: Bad credentials' });
    expect(await ciWait([], ghDown.deps)).toBe(2);
    expect(ghDown.printed[0]).toBe('ci:wait: gh run list 失败：HTTP 401: Bad credentials');
  });
});

test('formatDuration 和 formatJobs', () => {
  expect(formatDuration({ startedAt: '2026-12-24T01:00:00Z', completedAt: '2026-12-24T01:00:42Z' })).toBe('42s');
  expect(formatDuration({ startedAt: '2026-12-24T01:00:00Z', completedAt: '2026-12-24T01:05:16Z' })).toBe('5m16s');
  expect(formatDuration({ startedAt: '2026-12-24T01:00:00Z', completedAt: null })).toBe('-');
  expect(formatDuration({ startedAt: 'garbage', completedAt: 'x' })).toBe('-');
  expect(formatJobs([job('ab', 'success', 1), job('abcd', 'skipped', 0)])).toEqual(['ab    success    1s', 'abcd  skipped    0s']);
});

test('splitFailedLog：按 job 分开，去掉时间戳，续行原样保留', () => {
  const log = 'j1\ts\t﻿2026-12-24T01:00:00.1Z a\nj1\ts\tcont\nj2\ts\t2026-12-24T01:00:00Z b\nno tabs\n';
  expect([...splitFailedLog(log)]).toEqual([
    ['j1', 'a\ncont'],
    ['j2', 'b'],
  ]);
});

test('summarizeJobLog：解析不出用例也没有错误行时取末尾几行，每行一条', () => {
  expect(summarizeJobLog('a\nb\nc\nd\n')).toEqual([['  b'], ['  c'], ['  d']]);
});

describe('layoutFailures', () => {
  const entry = (n: number): string[] => [`  ✗ t${n}`, `    msg${n}`];
  test('每个 job 最多 3 条，放不下的计数；至少放下第一条', () => {
    const jobs = [
      { name: 'a', entries: [1, 2, 3, 4].map(entry) },
      { name: 'b', entries: [5].map(entry) },
    ];
    expect(layoutFailures(jobs, 100)).toEqual(['a：', ...entry(1), ...entry(2), ...entry(3), 'b：', ...entry(5), '…另有 1 条没列出，见完整日志']);
    expect(layoutFailures(jobs, 6)).toEqual(['a：', ...entry(1), ...entry(2), '…另有 3 条没列出，见完整日志']);
    expect(layoutFailures(jobs, 0)).toEqual(['a：', ...entry(1), '…另有 4 条没列出，见完整日志']);
    expect(layoutFailures([], 10)).toEqual([]);
  });
});

test('ciWait：8 个 job 全挂、每个好几个失败时，总输出仍不超过 20 行；^[ 形式的彩色日志照样解析', async () => {
  const names = ['secrets', 'typecheck', 'host (1)', 'host (2)', 'host (3)', 'ui (1)', 'ui (2)', 'linux'];
  const log = names
    .flatMap((n) =>
      [1, 2, 3, 4].flatMap((i) => [
        `${n}\tRun\t2026-12-24T01:00:00.0Z ^[[41m^[[1m FAIL ^[[22m^[[49m ^[[30m^[[45m unit ^[[49m^[[39m a${i}.test.ts^[[2m > ^[[22m用例${i}`,
        `${n}\tRun\t2026-12-24T01:00:00.0Z ^[[31m^[[1mAssertionError^[[22m: 坏了${i}^[[39m`,
        `${n}\tRun\t2026-12-24T01:00:00.0Z ^[[36m ^[[2m❯^[[22m a${i}.test.ts:^[[2m${i}:1^[[22m^[[39m`,
        `${n}\tRun\t2026-12-24T01:00:00.0Z ^[[31m^[[2m⎯⎯⎯⎯⎯⎯^[[22m^[[39m`,
      ]),
    )
    .join('\n');
  const f = fake({
    lists: [[{ databaseId: 7, headSha: SHA, status: 'completed' }]],
    views: [{ status: 'completed', conclusion: 'failure', url: URL, jobs: names.map((n) => job(n, 'failure')) }],
    failedLog: [ok(log)],
  });
  expect(await ciWait([], f.deps)).toBe(1);
  expect(f.printed.length).toBeLessThanOrEqual(20);
  expect(f.printed).toContain('  ✗ a1.test.ts > 用例1');
  expect(f.printed).toContain('    AssertionError: 坏了1（a1.test.ts:1:1）');
  expect(f.printed.at(-2)).toMatch(/^…另有 \d+ 条没列出，见完整日志$/);
  expect(f.printed.at(-1)).toBe('完整日志 .dev/tmp/ci-7-failed.log');
});
