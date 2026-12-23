import { describe, expect, test } from 'vitest';
import { changedFiles, runCheck, type CheckDeps, type CommandResult } from './check.ts';

describe('changedFiles', () => {
  test('改过的、新增的、已暂存的、未跟踪的都算；删掉的不算；改名取新名字', () => {
    const z = [
      ' M a/modified.ts',
      'M  a/staged.ts',
      'MM a/both.ts',
      'A  a/added.ts',
      'AM a/added-then-edited.ts',
      '?? a/untracked.ts',
      'R  a/new-name.ts',
      'a/old-name.ts',
      ' D a/deleted.ts',
      'D  a/staged-delete.ts',
      'AD a/added-then-deleted.ts',
      'UU a/conflict.ts',
      '',
    ].join('\0');
    expect(changedFiles(z)).toEqual([
      'a/modified.ts',
      'a/staged.ts',
      'a/both.ts',
      'a/added.ts',
      'a/added-then-edited.ts',
      'a/untracked.ts',
      'a/new-name.ts',
      'a/conflict.ts',
    ]);
  });

  test('工作区里的改名（Y 为 R）也跳过后面的原名项', () => {
    expect(changedFiles(' R a/new.ts\0a/old.ts\0 M a/next.ts\0')).toEqual(['a/new.ts', 'a/next.ts']);
  });

  test('路径里有空格和中文时原样保留；没有改动时为空', () => {
    expect(changedFiles(' M docs/有 空格.md\0')).toEqual(['docs/有 空格.md']);
    expect(changedFiles('')).toEqual([]);
  });
});

const ok = (stdout = ''): CommandResult => ({ status: 0, stdout, stderr: '' });

interface Fake {
  deps: CheckDeps;
  printed: string[];
  logged: string[];
  relatedCalls: string[][];
  typechecks: number;
}

function fake(opts: { status?: string; typecheck?: CommandResult; related?: CommandResult; gitStatusFails?: boolean } = {}): Fake {
  const f: Fake = { printed: [], logged: [], relatedCalls: [], typechecks: 0, deps: undefined as unknown as CheckDeps };
  f.deps = {
    git: (args) => {
      if (args[0] === 'status' && args[1] === '--porcelain=v1') {
        return opts.gitStatusFails ? { status: 128, stdout: '', stderr: 'fatal: not a git repository' } : ok(opts.status ?? '');
      }
      if (args[0] === 'status') return ok(' M a.ts\n?? b.ts\n');
      return ok(' a.ts | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)\n');
    },
    typecheck: () => {
      f.typechecks++;
      return opts.typecheck ?? ok();
    },
    testRelated: (args) => {
      f.relatedCalls.push(args);
      return opts.related ?? ok(' Test Files  1 passed (1)\n      Tests  3 passed (3)\n');
    },
    appendLog: (t) => f.logged.push(t),
    logPath: '.dev/tmp/check-x.log',
    print: (l) => f.printed.push(l),
  };
  return f;
}

describe('runCheck', () => {
  test('不带参数：取 git status 里的文件交给 test:related；通过时打印结果、status 和 diff --stat', () => {
    const f = fake({ status: ' M a.ts\0?? b.ts\0' });
    expect(runCheck([], f.deps)).toBe(0);
    expect(f.typechecks).toBe(1);
    expect(f.relatedCalls).toEqual([['a.ts', 'b.ts']]);
    expect(f.printed).toEqual([
      'check 通过：类型检查，单项测试 3 passed (3)（2 个文件，日志 .dev/tmp/check-x.log）',
      ' M a.ts',
      '?? b.ts',
      ' a.ts | 2 +-',
      ' 1 file changed, 1 insertion(+), 1 deletion(-)',
    ]);
    expect(f.logged.join('')).toContain('Tests  3 passed (3)');
  });

  test('带参数：原样交给 test:related，不看 git status', () => {
    const f = fake({ status: ' M other.ts\0' });
    expect(runCheck(['x.ts', '--', '-t', 'foo'], f.deps)).toBe(0);
    expect(f.relatedCalls).toEqual([['x.ts', '--', '-t', 'foo']]);
  });

  test('没有改动：只跑类型检查', () => {
    const f = fake();
    expect(runCheck([], f.deps)).toBe(0);
    expect(f.relatedCalls).toEqual([]);
    expect(f.printed[0]).toBe('check 通过：类型检查，没有改动的文件，未跑单项测试（0 个文件，日志 .dev/tmp/check-x.log）');
  });

  test('类型检查失败：不跑测试，以 1 退出，只打印错误和位置', () => {
    const f = fake({
      status: ' M a.ts\0',
      typecheck: { status: 2, stdout: "a.ts(3,5): error TS2304: Cannot find name 'y'.\n", stderr: '' },
    });
    expect(runCheck([], f.deps)).toBe(1);
    expect(f.relatedCalls).toEqual([]);
    expect(f.printed).toEqual([
      'check 失败：类型检查（完整日志 .dev/tmp/check-x.log）',
      '✗ TS2304',
      "  Cannot find name 'y'.（a.ts:3:5）",
    ]);
  });

  test('测试失败：以 1 退出，只打印失败的用例名、断言信息和位置，不打印 git 状态', () => {
    const out = [
      ' ✓ passing stuff',
      '⎯⎯⎯ Failed Tests 1 ⎯⎯⎯',
      ' FAIL  |unit| a.test.ts > 组 > 用例',
      'AssertionError: expected 1 to be 2',
      '- Expected',
      ' ❯ a.test.ts:7:3',
      '⎯⎯⎯⎯',
      ' Test Files  1 failed (1)',
    ].join('\n');
    const f = fake({ status: ' M a.ts\0', related: { status: 1, stdout: '', stderr: out } });
    expect(runCheck([], f.deps)).toBe(1);
    expect(f.printed).toEqual([
      'check 失败：单项测试（完整日志 .dev/tmp/check-x.log）',
      '✗ a.test.ts > 组 > 用例',
      '  AssertionError: expected 1 to be 2（a.test.ts:7:3）',
    ]);
  });

  test('测试失败但解析不出用例：打印输出末尾', () => {
    const f = fake({ status: ' M a.ts\0', related: { status: 1, stdout: 'x\ny\nStartup Error: boom\n', stderr: '' } });
    expect(runCheck([], f.deps)).toBe(1);
    expect(f.printed.slice(1)).toEqual(['没解析出失败的用例，输出末尾：', '  x', '  y', '  Startup Error: boom']);
  });

  test('test:related 的用法错误以 2 退出并转述', () => {
    const f = fake({ related: { status: 2, stdout: '', stderr: '路径不存在，HEAD 里也没有：nope.ts\n用法：…\n' } });
    expect(runCheck(['nope.ts'], f.deps)).toBe(2);
    expect(f.printed).toContain('  路径不存在，HEAD 里也没有：nope.ts');
  });

  test('git status 失败以 2 退出，不跑类型检查', () => {
    const f = fake({ gitStatusFails: true });
    expect(runCheck([], f.deps)).toBe(2);
    expect(f.typechecks).toBe(0);
  });

  test('改动很多时输出仍不超过 20 行，diff --stat 保留合计行', () => {
    const many = Array.from({ length: 30 }, (_, i) => ` M f${i}.ts`).join('\n');
    const stat = `${Array.from({ length: 30 }, (_, i) => ` f${i}.ts | 1 +`).join('\n')}\n 30 files changed, 30 insertions(+)\n`;
    const f = fake({ status: ' M a.ts\0' });
    const git = f.deps.git;
    f.deps.git = (args) => (args[0] === 'status' && args[1] === '--short' ? ok(many) : args[0] === 'diff' ? ok(stat) : git(args));
    expect(runCheck([], f.deps)).toBe(0);
    expect(f.printed.length).toBeLessThanOrEqual(20);
    expect(f.printed[f.printed.length - 1]).toBe(' 30 files changed, 30 insertions(+)');
    expect(f.printed).toContain('…另有 23 行，见日志');
  });
});
