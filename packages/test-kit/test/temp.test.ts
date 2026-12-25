import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { getRunId } from '../src/run.ts';
import { canonicalTmpdir, cleanupStaleTempDirs, isProcessAlive, makeTempDir, PID_FILE, removeRunTempDirs } from '../src/temp.ts';

/** 启动一个立即退出的子进程，返回一个已经不存在的 PID。 */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
  await new Promise((resolve) => child.once('exit', resolve));
  const pid = child.pid;
  if (pid === undefined) throw new Error('子进程没有 PID');
  // 极少数情况下 PID 会被立刻复用；真被复用时这个断言会提示，而不是让后面的测试莫名失败。
  expect(isProcessAlive(pid)).toBe(false);
  return pid;
}

/** 在 root 下造一个目录，可选写入 pid 文件。 */
function fakeDir(root: string, name: string, pid?: number | string): string {
  const dir = path.join(root, name);
  mkdirSync(dir);
  writeFileSync(path.join(dir, 'data.txt'), 'x');
  if (pid !== undefined) writeFileSync(path.join(dir, PID_FILE), String(pid));
  return dir;
}

describe('isProcessAlive', () => {
  test('当前进程是活的', () => {
    expect(isProcessAlive(process.pid)).toBe(true);
  });

  test('已经退出的进程不是活的', async () => {
    await deadPid();
  });
});

describe('makeTempDir', () => {
  test('目录名带 deepsea-test-<运行编号>- 前缀，pid 文件记录运行主进程', () => {
    const dir = makeTempDir('Gate Way!');
    const name = path.basename(dir);
    expect(name.startsWith(`deepsea-test-${getRunId()}-gateway-`)).toBe(true);
    const pid = Number(readFileSync(path.join(dir, PID_FILE), 'utf8'));
    expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
    expect(isProcessAlive(pid)).toBe(true);
  });

  test('默认放在规范路径下：realpath 之后不变（Windows 上不是 8.3 短名）', () => {
    const dir = makeTempDir('canon');
    expect(realpathSync.native(dir)).toBe(dir);
    expect(path.dirname(dir)).toBe(canonicalTmpdir());
  });
});

describe('cleanupStaleTempDirs', () => {
  test('进程已不在的残留目录被删除，进程还在的不碰', async () => {
    // 所有假目录都放在本测试自己的临时目录里，不碰系统临时目录里别人的东西。
    const root = makeTempDir('cleanup');
    const dead = await deadPid();

    const staleDir = fakeDir(root, 'deepsea-test-aaaaaa1-x-1', dead);
    const liveDir = fakeDir(root, 'deepsea-test-bbbbbb2-x-1', process.pid);

    const result = cleanupStaleTempDirs({ root });

    expect(existsSync(staleDir)).toBe(false);
    expect(existsSync(liveDir)).toBe(true);
    expect(existsSync(path.join(liveDir, 'data.txt'))).toBe(true);
    expect(result.removed).toEqual([staleDir]);
    expect(result.kept).toContain(liveDir);
  });

  test('没有 deepsea-test- 前缀的目录一律不碰，即使 pid 文件指向已退出的进程', async () => {
    const root = makeTempDir('cleanup');
    const dead = await deadPid();
    const other = fakeDir(root, 'someone-else', dead);
    const almost = fakeDir(root, 'deepsea-tes-xx', dead);

    cleanupStaleTempDirs({ root });

    expect(existsSync(other)).toBe(true);
    expect(existsSync(almost)).toBe(true);
  });

  test('没有 pid 文件或 pid 文件内容不对的不碰（可能刚建好还没写入）', () => {
    const root = makeTempDir('cleanup');
    const noPid = fakeDir(root, 'deepsea-test-cccccc3-x-1');
    const badPid = fakeDir(root, 'deepsea-test-dddddd4-x-1', 'not-a-pid');
    const zeroPid = fakeDir(root, 'deepsea-test-eeeeee5-x-1', '0');

    const result = cleanupStaleTempDirs({ root, isAlive: () => false });

    expect(existsSync(noPid)).toBe(true);
    expect(existsSync(badPid)).toBe(true);
    expect(existsSync(zeroPid)).toBe(true);
    expect(result.removed).toEqual([]);
  });

  test('同名的普通文件不当作目录处理', () => {
    const root = makeTempDir('cleanup');
    const file = path.join(root, 'deepsea-test-ffffff6-file');
    writeFileSync(file, '123');

    cleanupStaleTempDirs({ root, isAlive: () => false });

    expect(existsSync(file)).toBe(true);
  });

  test('判断存活用的是 pid 文件里的 PID', () => {
    const root = makeTempDir('cleanup');
    const a = fakeDir(root, 'deepsea-test-gggggg7-x-1', 111);
    const b = fakeDir(root, 'deepsea-test-hhhhhh8-x-1', 222);
    const asked: number[] = [];

    cleanupStaleTempDirs({
      root,
      isAlive: (pid) => {
        asked.push(pid);
        return pid === 222;
      },
    });

    expect(asked.sort()).toEqual([111, 222]);
    expect(existsSync(a)).toBe(false);
    expect(existsSync(b)).toBe(true);
  });
});

describe('链接不会把删除带到目录外', () => {
  // Windows 上建 junction 不需要管理员权限；其他平台上 'junction' 类型被忽略，建的是目录符号链接。

  test('顶层是 deepsea-test-* 名字的链接时不删，也不删链接指向的目录', async () => {
    const root = makeTempDir('link');
    const outside = fakeDir(root, 'outside', await deadPid());
    const link = path.join(root, 'deepsea-test-iiiiii9-link-1');
    symlinkSync(outside, link, 'junction');

    cleanupStaleTempDirs({ root, isAlive: () => false });
    removeRunTempDirs('iiiiii9', root);

    expect(existsSync(link)).toBe(true);
    expect(existsSync(path.join(outside, 'data.txt'))).toBe(true);
  });

  test('残留目录里有指向外部的链接时，只删链接本身，外部的文件还在', async () => {
    const root = makeTempDir('link');
    const sentinelDir = path.join(root, 'sentinel');
    mkdirSync(sentinelDir);
    writeFileSync(path.join(sentinelDir, 'keep.txt'), 'keep');

    const stale = fakeDir(root, 'deepsea-test-jjjjjj1-x-1', await deadPid());
    symlinkSync(sentinelDir, path.join(stale, 'escape'), 'junction');
    const staleRun = makeTempDir('x', { root, runId: 'kkkkkk2' });
    symlinkSync(sentinelDir, path.join(staleRun, 'escape'), 'junction');

    cleanupStaleTempDirs({ root });
    removeRunTempDirs('kkkkkk2', root);

    expect(existsSync(stale)).toBe(false);
    expect(existsSync(staleRun)).toBe(false);
    expect(readFileSync(path.join(sentinelDir, 'keep.txt'), 'utf8')).toBe('keep');
  });
});

describe('removeRunTempDirs', () => {
  test('只删除指定运行编号的目录，前缀相近的别的运行不碰', () => {
    const root = makeTempDir('remove');
    const mine = makeTempDir('a', { root, runId: 'run111' });
    const mine2 = makeTempDir('b', { root, runId: 'run111' });
    const other = makeTempDir('a', { root, runId: 'run1112' });

    const removed = removeRunTempDirs('run111', root);

    expect(removed.sort()).toEqual([mine, mine2].sort());
    expect(existsSync(mine)).toBe(false);
    expect(existsSync(other)).toBe(true);
  });
});
