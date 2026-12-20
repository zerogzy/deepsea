import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { killTrackedChildren, spawnTracked } from '../src/processes.ts';
import { isProcessAlive } from '../src/temp.ts';

function readLine(stream: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl >= 0) resolve(buf.slice(0, nl));
    });
    stream.on('error', reject);
  });
}

test('结束登记的子进程时，它启动的孙进程一并结束（整个进程组）', async () => {
  const child = spawnTracked('bash', ['-c', 'sleep 100 & echo $!; wait'], { stdio: ['ignore', 'pipe', 'ignore'] });
  const grandchild = Number(await readLine(child.stdout!));
  expect(isProcessAlive(grandchild)).toBe(true);
  // 孙进程和子进程在同一个进程组里，组号就是子进程的 PID。
  const stat = readFileSync(`/proc/${grandchild}/stat`, 'utf8');
  const pgid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]);
  expect(pgid).toBe(child.pid);

  await killTrackedChildren();

  // 孙进程被 init 收养后回收，可能需要一点时间。
  const deadline = Date.now() + 2000;
  while (isProcessAlive(grandchild) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  expect(isProcessAlive(grandchild)).toBe(false);
});
