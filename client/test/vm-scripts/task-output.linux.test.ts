// 「查看任务输出」在 VM（Linux）上实际跑的脚本：按会话和任务编号找输出文件、读大小和末尾（tasks 10.4）。
// 用 bash 直接跑 task-output.ts 生成的脚本，TMPDIR 指向测试自己的临时目录。
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeTempDir } from '../../../packages/test-kit/src/index.ts';
import type { Exec } from '../../src/main/task-output.ts';
import { readTaskOutput, TASK_OUTPUT_TAIL, taskFile } from '../../src/main/task-output.ts';

const SID = '0f6c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e2f';

function bashExec(tmpdir: string): Exec {
  return async (cmd) => ({ out: execFileSync('bash', ['-c', cmd], { env: { ...process.env, TMPDIR: tmpdir }, encoding: 'utf8' }) });
}

/** 按 claude 的布局放一个输出文件：<TMPDIR>/claude-<uid>/<目录>/<会话>/tasks/<任务>.output */
function placeOutput(tmpdir: string, taskId: string, content: string | Buffer): string {
  const dir = path.join(tmpdir, 'claude-1000', '-home-u-workspace', SID, 'tasks');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${taskId}.output`);
  writeFileSync(file, content);
  return file;
}

describe('任务输出脚本', () => {
  it('按会话和任务编号找到 TMPDIR 下的输出文件，读出大小和内容', async () => {
    const tmp = makeTempDir('taskout');
    const file = placeOutput(tmp, 'bx7k2m9', 'line1\nline2\n');
    const exec = bashExec(tmp);
    const f = await taskFile(exec, SID, 'bx7k2m9', null);
    expect(f).toBe(file);
    expect(await readTaskOutput(exec, f)).toEqual({ size: 12, text: 'line1\nline2\n' });
  });

  it('任务事件带了输出文件路径时直接用它', async () => {
    const tmp = makeTempDir('taskout');
    const file = placeOutput(tmp, 'b1234567', 'x');
    const exec: Exec = async () => {
      throw new Error('不该去找文件');
    };
    expect(await taskFile(exec, SID, 'b1234567', file)).toBe(file);
  });

  it('大输出只读最后 16000 字节，大小是整个文件的', async () => {
    const tmp = makeTempDir('taskout');
    const body = 'a'.repeat(50_000) + 'TAIL-' + 'z'.repeat(TASK_OUTPUT_TAIL - 5);
    const file = placeOutput(tmp, 'bbigout1', body);
    const r = await readTaskOutput(bashExec(tmp), file);
    expect(r.size).toBe(body.length);
    expect(r.text).toHaveLength(TASK_OUTPUT_TAIL);
    expect(r.text.startsWith('TAIL-')).toBe(true);
  });

  it('输出里有 --- 行、路径里有单引号和空格也读对', async () => {
    const tmp = path.join(makeTempDir('taskout'), "it's dir");
    mkdirSync(tmp);
    const file = placeOutput(tmp, 'bdash001', 'before\n---\nafter\n');
    const exec = bashExec(tmp);
    expect(await taskFile(exec, SID, 'bdash001', null)).toBe(file);
    expect(await readTaskOutput(exec, file)).toEqual({ size: 17, text: 'before\n---\nafter\n' });
  });

  it('文件不存在时报找不到；编号不合法时不跑脚本', async () => {
    const tmp = makeTempDir('taskout');
    await expect(taskFile(bashExec(tmp), SID, 'bmissing', null)).rejects.toThrow('找不到这个任务的输出');
    const never: Exec = async () => {
      throw new Error('不该跑脚本');
    };
    await expect(taskFile(never, SID, 'a;rm -rf ~', null)).rejects.toThrow('任务编号不合法');
    await expect(taskFile(never, '../../etc', 'bx7k2m9', null)).rejects.toThrow('找不到这个任务的输出');
    await expect(taskFile(never, SID, 'bx7k2m9', '/tmp/x/notes.txt')).rejects.toThrow('不该跑脚本');
  });
});
