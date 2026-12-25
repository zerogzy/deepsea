// 健康信息里依赖 Linux 的部分（只在 Linux 上跑，pnpm test:vm）：真实的 /proc/meminfo 和 statfs；`claude mcp list`
// 超时时整个进程组结束（文件末尾，第 1 轮审查 C6）。
// 依据：openspec/changes/p2-manager/specs/vm-health/spec.md「健康信息」的"取健康信息"（disk.totalBytes、memory.totalBytes 是
// 正整数，disk.freeBytes、memory.availableBytes 是不大于总量的非负整数）；design.md 决策 13（家目录的 statfs；Linux 读
// /proc/meminfo 的 MemAvailable）、决策 18「场景放在哪一层」（/proc/meminfo 和 statfs 放 *.linux.test.ts）。
//
// 做法：直接用 HealthMonitor，claude 命令行换成空的回放（不启动真的 claude，两条命令都以 1 退出，只看 disk、memory），
// 家目录用 deepsea-test- 临时目录，内存用默认的读法（真实的 /proc/meminfo）。另外自己读一遍 /proc/meminfo、statfs 对照
// 不随时间变的总量。
import { chmodSync, existsSync, readFileSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { createCliReplay, isProcessAlive, makeTempDir } from '../../packages/test-kit/src/index.ts';
import { realSpawnClaudeCli } from '../src/claude-cli.ts';
import { checkConnectors } from '../src/connectors.ts';
import { HealthMonitor } from '../src/health.ts';

const dirs: string[] = [];
const monitors: HealthMonitor[] = [];

afterEach(() => {
  for (const m of monitors.splice(0)) m.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function monitorFor(home: string): HealthMonitor {
  const cli = createCliReplay([]);
  const m = new HealthMonitor({
    spawnCli: cli.spawn,
    env: () => ({ ...process.env, ENABLE_CLAUDEAI_MCP_SERVERS: 'false' }),
    homeDir: home,
    claudeConfigDir: home,
    background: false,
  });
  monitors.push(m);
  return m;
}

/** /proc/meminfo 里某一项（kB）换成字节。 */
function meminfoBytes(key: string): number {
  const m = new RegExp(`^${key}:\\s+(\\d+)\\s*kB`, 'm').exec(readFileSync('/proc/meminfo', 'utf8'));
  if (m === null) throw new Error(`/proc/meminfo has no ${key}`);
  return Number(m[1]) * 1024;
}

describe('vm-health / 健康信息 / 取健康信息（Linux 的真实数字）', () => {
  test('disk、memory 的总量是正整数，剩余、可用是不大于总量的非负整数；总量和 /proc/meminfo、statfs 对得上', async () => {
    const home = makeTempDir('health-home');
    dirs.push(home);
    const h = await monitorFor(home).health();

    expect(h.disk).not.toBeNull();
    expect(h.memory).not.toBeNull();
    const { totalBytes: dt, freeBytes: df } = h.disk!;
    const { totalBytes: mt, availableBytes: ma } = h.memory!;
    for (const [label, v] of [
      ['disk.totalBytes', dt],
      ['memory.totalBytes', mt],
    ] as const) {
      expect(Number.isSafeInteger(v), `${label} 是整数`).toBe(true);
      expect(v, label).toBeGreaterThan(0);
    }
    for (const [label, v, total] of [
      ['disk.freeBytes', df, dt],
      ['memory.availableBytes', ma, mt],
    ] as const) {
      expect(Number.isSafeInteger(v), `${label} 是整数`).toBe(true);
      expect(v, label).toBeGreaterThanOrEqual(0);
      expect(v, `${label} 不大于总量`).toBeLessThanOrEqual(total);
    }

    // 内存总量是 /proc/meminfo 的 MemTotal；可用量读的是 MemAvailable（随时在变，只断言它在 0 和总量之间，且 /proc/meminfo 里有这一项）
    expect(mt).toBe(meminfoBytes('MemTotal'));
    expect(meminfoBytes('MemAvailable')).toBeGreaterThan(0);
    // 磁盘总量是家目录所在文件系统的 blocks × bsize
    const s = statfsSync(home);
    expect(dt).toBe(Number(s.blocks) * Number(s.bsize));
  });
});

// 第 1 轮审查 C6：`claude mcp list` 超时时，claude 和它起的子进程（MCP 服务器）一起结束。
// 假的 claude 是 deepsea-test- 临时目录里的 sh 脚本：起一个后台 sleep，先写临时文件再改名记下两个 PID，然后等着。
describe('vm-health / 检测 claude.ai 连接器 / 检测超时（补充第 1 轮审查 C6：整个进程组结束）', () => {
  const pidFiles: string[] = [];
  afterEach(() => {
    // 只结束测试自己起的、还活着的进程（按假 claude 写下的 PID）
    for (const f of pidFiles.splice(0)) {
      try {
        const pid = Number(readFileSync(f, 'utf8').trim());
        if (Number.isInteger(pid) && pid > 1 && isProcessAlive(pid)) process.kill(pid, 'SIGKILL');
      } catch {
        // 文件没写出来
      }
    }
  });

  async function waitUntil(cond: () => boolean, what: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!cond()) {
      if (Date.now() > deadline) throw new Error(`${what} did not happen within ${timeoutMs} ms`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  test('超时返回 null，claude 进程和它起的后台子进程都结束', async () => {
    const work = makeTempDir('connectors-linux');
    dirs.push(work);
    const script = path.join(work, 'fake-claude');
    const w = `'${work.replace(/'/g, `'\\''`)}'`;
    writeFileSync(
      script,
      [
        '#!/bin/sh',
        `W=${w}`,
        'sleep 300 &',
        'echo $! > "$W/child.pid.tmp" && mv "$W/child.pid.tmp" "$W/child.pid"',
        'echo $$ > "$W/self.pid.tmp" && mv "$W/self.pid.tmp" "$W/self.pid"',
        'wait',
        '',
      ].join('\n'),
      { mode: 0o700 },
    );
    chmodSync(script, 0o700);
    pidFiles.push(path.join(work, 'child.pid'), path.join(work, 'self.pid'));

    const result = checkConnectors({ spawnCli: realSpawnClaudeCli(script), env: { PATH: process.env.PATH }, timeoutMs: 1000 });
    await waitUntil(() => existsSync(path.join(work, 'self.pid')), 'fake claude wrote its pid', 1000);
    const self = Number(readFileSync(path.join(work, 'self.pid'), 'utf8').trim());
    const child = Number(readFileSync(path.join(work, 'child.pid'), 'utf8').trim());
    // 前提：超时之前两个进程都活着
    expect(self).not.toBe(child);
    expect(isProcessAlive(self)).toBe(true);
    expect(isProcessAlive(child)).toBe(true);

    expect(await result).toBeNull();
    await waitUntil(() => !isProcessAlive(self), 'fake claude ended', 1500);
    await waitUntil(() => !isProcessAlive(child), 'background child ended', 1500);
  });
});
