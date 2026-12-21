// 场景测试：agent-exec / 执行一条命令。
// 宿主机上用 Git Bash 跑（design.md 决策 3）；命令只在本测试的临时目录里读写。
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, test } from 'vitest';
import { makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import { runExec } from '../../../src/exec.ts';
import { execWithTestShell, expectExecFailed } from './helpers.ts';

let dir: string;
beforeEach(() => {
  dir = makeTempDir('agentexec');
});

describe('agent-exec / 执行一条命令', () => {
  test('agent-exec / 执行一条命令 / 执行成功：echo hi', async () => {
    const r = await execWithTestShell({ command: 'echo hi', cwd: dir });
    expect(r.exitCode).toBe(0);
    expect(r.signal).toBeNull();
    expect(r.stdout).toBe('hi\n');
    expect(r.timedOut).toBe(false);
    expect(r.truncated).toBe(false);
  });

  test('agent-exec / 执行一条命令 / 命令以非 0 退出：RPC 成功返回，exitCode 3，stderr 为 oops', async () => {
    const r = await execWithTestShell({ command: 'echo oops >&2; exit 3', cwd: dir });
    expect(r.exitCode).toBe(3);
    expect(r.stderr).toBe('oops\n');
    expect(r.stdout).toBe('');
    expect(r.timedOut).toBe(false);
    expect(r.truncated).toBe(false);
  });

  test('agent-exec / 执行一条命令 / 传入标准输入：cat 读到 abc', async () => {
    const r = await execWithTestShell({ command: 'cat', stdin: 'abc', cwd: dir });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('abc');
  });

  test('agent-exec / 执行一条命令 / 传入标准输入（补充）：没给 stdin 时命令立即读到 EOF，不会挂住', async () => {
    // exec.ts 接口说明：没给 stdin 时 stdin 立即关闭。给一个短超时，挂住会表现为 timedOut。
    const r = await execWithTestShell({ command: 'cat; echo end', cwd: dir, timeoutMs: 5000 });
    expect(r.timedOut).toBe(false);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('end\n');
  });

  test('agent-exec / 执行一条命令 / 传入标准输入（补充）：stdin 里的多字节字符原样传给命令', async () => {
    const r = await execWithTestShell({ command: 'cat', stdin: '中文\n第二行', cwd: dir });
    expect(r.stdout).toBe('中文\n第二行');
  });

  test('agent-exec / 执行一条命令 / 工作目录不存在：返回 EXEC_FAILED', async () => {
    const missing = path.join(dir, 'no-such-dir');
    const err = await expectExecFailed(execWithTestShell({ command: 'echo hi', cwd: missing }));
    // errors.ts：错误响应里不得出现文件路径。
    expect(err.error.message).not.toContain(missing);
    expect(err.error.message).not.toContain('no-such-dir');
  });

  test('agent-exec / 执行一条命令 / 工作目录不存在（补充）：cwd 是文件而不是目录时同样返回 EXEC_FAILED', async () => {
    const file = path.join(dir, 'a-file');
    writeFileSync(file, 'x');
    await expectExecFailed(execWithTestShell({ command: 'echo hi', cwd: file }));
  });

  test('agent-exec / 执行一条命令（补充）：命令在给定的 cwd 里执行', async () => {
    const r = await execWithTestShell({ command: 'echo here > marker.txt', cwd: dir });
    expect(r.exitCode).toBe(0);
    expect(readFileSync(path.join(dir, 'marker.txt'), 'utf8')).toBe('here\n');
  });

  test('agent-exec / 执行一条命令（补充）：命令作为单个参数交给 shell，引号和特殊字符不被改写', async () => {
    const command = `printf '%s|%s' "a'b\\"c" 'x;y $HOME_NOT_EXPANDED'`;
    const r = await execWithTestShell({ command, cwd: dir });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe(`a'b"c|x;y $HOME_NOT_EXPANDED`);
  });

  test('agent-exec / 执行一条命令（补充）：shell 启动失败时返回 EXEC_FAILED', async () => {
    const badShell = path.join(dir, 'no-such-shell.exe');
    expect(existsSync(badShell)).toBe(false);
    await expectExecFailed(runExec({ command: 'echo hi', cwd: dir }, { shell: badShell, shellArgs: ['-c'] }));
  });
});
