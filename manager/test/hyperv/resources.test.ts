// 单元测试：端到端资源的命名、残留选择、收尾选择和锁（resources.ts，design.md 决策 10）。
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { makeTempDir, PID_FILE } from '../../../packages/test-kit/src/index.ts';
import type { OpName } from '../../src/hyperv/validate.ts';
import type { OpRunner } from '../../src/hyperv/vms.ts';
import {
  acquireHyperVLock,
  decideLock,
  LOCK_DIR_NAME,
  NO_PID_STALE_MS,
  liveRunIds,
  resourceName,
  runIdOf,
  selectOwn,
  selectStale,
  SHARED_SWITCH,
  teardownRun,
} from './resources.ts';
import type { HyperVResource } from './resources.ts';

const vm = (name: string): HyperVResource => ({ kind: 'vm', name });
const sw = (name: string): HyperVResource => ({ kind: 'switch', name });

describe('命名', () => {
  test('deepsea-test-<运行编号>-<标签>，能解析回运行编号', () => {
    expect(resourceName('router', 'abc123')).toBe('deepsea-test-abc123-router');
    expect(runIdOf('deepsea-test-abc123-router')).toBe('abc123');
    expect(runIdOf('deepsea-test-abc123-build-agent')).toBe('abc123');
  });
  test('不符合 VM 名规则时抛错', () => {
    // 'deepsea-test-abc123-' 是 20 个字符，名字最长 63
    expect(resourceName('x'.repeat(43), 'abc123')).toHaveLength(63);
    expect(() => resourceName('x'.repeat(44), 'abc123')).toThrow(/not a valid vm name/);
    expect(() => resourceName('Bad', 'abc123')).toThrow(/not a valid vm name/);
  });
  test('解析不出运行编号的', () => {
    for (const n of ['deepsea-test-ab-x', 'deepsea-test-abc123', 'deepsea-build-abc123-agent', 'my-vm']) expect(runIdOf(n), n).toBeUndefined();
  });
  test('共用交换机的名字形式上像 `shared` 这个运行编号：所以选择时要单独排除它', () => {
    expect(runIdOf(SHARED_SWITCH)).toBe('shared');
  });
});

describe('selectStale', () => {
  const all = [
    vm('deepsea-test-dead01-a'),
    vm('deepsea-test-live01-a'),
    vm('prod-vm'),
    vm('deepsea-build-0123456789abcdef-agent'),
    sw('deepsea-test-dead01-sw'),
    sw('deepsea-test-live01-sw'),
    sw(SHARED_SWITCH),
    sw('Default Switch'),
    vm('deepsea-test-x'),
  ];
  test('运行编号的进程还活着的跳过', () => {
    const picked = selectStale(all, new Set(['live01']));
    expect(picked.map((r) => r.name)).not.toContain('deepsea-test-live01-a');
    expect(picked.map((r) => r.name)).not.toContain('deepsea-test-live01-sw');
  });
  test('不带 deepsea-test- 前缀的不选', () => {
    const names = selectStale(all, new Set()).map((r) => r.name);
    for (const n of ['prod-vm', 'deepsea-build-0123456789abcdef-agent', 'Default Switch']) expect(names).not.toContain(n);
  });
  test('共用交换机 deepsea-test-shared-sw 不选', () => {
    expect(selectStale(all, new Set()).map((r) => r.name)).not.toContain(SHARED_SWITCH);
    // 即使"shared"碰巧像一个运行编号，也不选
    expect(selectStale([sw(SHARED_SWITCH)], new Set())).toEqual([]);
  });
  test('选中的：死掉的运行编号的 VM 和交换机，VM 在前；解析不出运行编号的不碰', () => {
    expect(selectStale(all, new Set(['live01']))).toEqual([vm('deepsea-test-dead01-a'), sw('deepsea-test-dead01-sw')]);
    expect(selectStale([sw('deepsea-test-dead01-sw'), vm('deepsea-test-dead01-a')], new Set())).toEqual([vm('deepsea-test-dead01-a'), sw('deepsea-test-dead01-sw')]);
  });
});

describe('selectOwn', () => {
  test('只选本次运行的，共用交换机除外，VM 在前', () => {
    const all = [sw('deepsea-test-run001-sw'), vm('deepsea-test-run001-a'), vm('deepsea-test-run002-a'), sw(SHARED_SWITCH), vm('other')];
    expect(selectOwn(all, 'run001')).toEqual([vm('deepsea-test-run001-a'), sw('deepsea-test-run001-sw')]);
  });
});

describe('liveRunIds', () => {
  test('按临时目录的 pid 文件判断', () => {
    const tmp = makeTempDir('res-tmp');
    const mk = (name: string, pid?: string) => {
      mkdirSync(path.join(tmp, name));
      if (pid !== undefined) writeFileSync(path.join(tmp, name, PID_FILE), pid);
    };
    mk('deepsea-test-alive1-hyperv-x1', '111');
    mk('deepsea-test-dead01-hyperv-x2', '222');
    mk('deepsea-test-nopid1-hyperv-x3');
    mk('deepsea-test-junk01-hyperv-x4', 'abc');
    mk('other-dir', '111');
    expect(liveRunIds(tmp, (pid) => pid === 111)).toEqual(new Set(['alive1']));
  });
});

describe('teardownRun', () => {
  test('按 listVms、listSwitches 的结果删本次运行的，先删 VM', async () => {
    const calls: [OpName, Record<string, unknown>][] = [];
    const run: OpRunner = async (op, params) => {
      calls.push([op, params]);
      if (op === 'listVms') return [{ name: 'deepsea-test-run001-a' }, { name: 'deepsea-test-run002-a' }];
      if (op === 'listSwitches') return [{ name: 'deepsea-test-run001-sw' }, { name: SHARED_SWITCH }];
      return null;
    };
    const removed = await teardownRun(run, 'run001');
    expect(removed).toEqual([vm('deepsea-test-run001-a'), sw('deepsea-test-run001-sw')]);
    expect(calls.slice(2)).toEqual([
      ['removeVm', { name: 'deepsea-test-run001-a' }],
      ['removeSwitch', { switchName: 'deepsea-test-run001-sw' }],
    ]);
  });

  test('一个删不掉时接着删后面的，最后一起报错；名字不合规则的跳过', async () => {
    const calls: [OpName, Record<string, unknown>][] = [];
    const run: OpRunner = async (op, params) => {
      calls.push([op, params]);
      if (op === 'listVms') return [{ name: 'deepsea-test-run001-a' }, { name: 'deepsea-test-run001-My VM' }, { name: 'deepsea-test-run001-b' }];
      if (op === 'listSwitches') return [{ name: 'deepsea-test-run001-sw' }];
      if (op === 'removeVm' && params.name === 'deepsea-test-run001-a') throw new Error('timeout');
      return null;
    };
    const lines: string[] = [];
    const err = await teardownRun(run, 'run001', (l) => lines.push(l)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AggregateError);
    expect((err as AggregateError).errors).toHaveLength(1);
    expect(calls.slice(2)).toEqual([
      ['removeVm', { name: 'deepsea-test-run001-a' }],
      ['removeVm', { name: 'deepsea-test-run001-b' }],
      ['removeSwitch', { switchName: 'deepsea-test-run001-sw' }],
    ]);
    expect(lines.some((l) => l.includes('skipping') && l.includes('My VM'))).toBe(true);
  });
});

describe('锁', () => {
  test('decideLock', () => {
    expect(decideLock({ exists: false })).toBe('try');
    expect(decideLock({ exists: true, pid: undefined, alive: false, ageMs: 0 })).toBe('wait');
    expect(decideLock({ exists: true, pid: undefined, alive: false, ageMs: NO_PID_STALE_MS })).toBe('wait');
    expect(decideLock({ exists: true, pid: undefined, alive: false, ageMs: NO_PID_STALE_MS + 1 })).toBe('break');
    expect(decideLock({ exists: true, pid: 5, alive: true, ageMs: 10 * NO_PID_STALE_MS })).toBe('wait');
    expect(decideLock({ exists: true, pid: 5, alive: false, ageMs: 0 })).toBe('break');
  });

  test('锁目录里一直没有 pid 文件（持有者建完目录就崩溃）：超过期限后打破，拿到', async () => {
    const dir = makeTempDir('res-lock');
    const lockPath = path.join(dir, LOCK_DIR_NAME);
    mkdirSync(lockPath);
    const old = new Date(Date.now() - NO_PID_STALE_MS - 5_000);
    utimesSync(lockPath, old, old);
    const lock = await acquireHyperVLock({ dir, pid: 9, timeoutMs: 1000, pollMs: 10, isAlive: () => true });
    expect(readFileSync(path.join(lock.path, PID_FILE), 'utf8')).toBe('9');
    lock.release();
  });

  test('另一个进程正在打破旧锁（次级锁在）：不删旧锁，接着等', async () => {
    const dir = makeTempDir('res-lock');
    const lockPath = path.join(dir, LOCK_DIR_NAME);
    mkdirSync(lockPath);
    writeFileSync(path.join(lockPath, PID_FILE), '777');
    mkdirSync(`${lockPath}.break`);
    await expect(acquireHyperVLock({ dir, pid: 1, timeoutMs: 50, pollMs: 10, isAlive: () => false })).rejects.toThrow(/held by pid 777/);
    expect(readFileSync(path.join(lockPath, PID_FILE), 'utf8')).toBe('777');
    expect(existsSync(`${lockPath}.break`)).toBe(true);
  });

  test('打破锁的进程崩溃、次级锁留了很久：删掉次级锁，再打破旧锁，拿到', async () => {
    const dir = makeTempDir('res-lock');
    const lockPath = path.join(dir, LOCK_DIR_NAME);
    mkdirSync(lockPath);
    writeFileSync(path.join(lockPath, PID_FILE), '777');
    mkdirSync(`${lockPath}.break`);
    const old = new Date(Date.now() - NO_PID_STALE_MS - 5_000);
    utimesSync(`${lockPath}.break`, old, old);
    const lock = await acquireHyperVLock({ dir, pid: 9, timeoutMs: 1000, pollMs: 10, isAlive: () => false });
    expect(readFileSync(path.join(lock.path, PID_FILE), 'utf8')).toBe('9');
    expect(existsSync(`${lockPath}.break`)).toBe(false);
    lock.release();
  });

  test('拿到次级锁后重读：旧锁已经换成活着的持有者，就不删', async () => {
    // 第一次读时持有者 777 已死；打破前重读时，锁已被活着的 888 拿走（模拟另一个进程抢先打破并拿到）
    const dir = makeTempDir('res-lock');
    const lockPath = path.join(dir, LOCK_DIR_NAME);
    mkdirSync(lockPath);
    writeFileSync(path.join(lockPath, PID_FILE), '777');
    let swapped = false;
    const isAlive = (p: number): boolean => {
      if (p === 777 && !swapped) {
        swapped = true;
        writeFileSync(path.join(lockPath, PID_FILE), '888');
        return false;
      }
      return p === 888;
    };
    await expect(acquireHyperVLock({ dir, pid: 1, timeoutMs: 50, pollMs: 10, isAlive })).rejects.toThrow(/held by pid 888/);
    expect(readFileSync(path.join(lockPath, PID_FILE), 'utf8')).toBe('888');
  });

  test('拿到锁时建固定目录、写 pid 文件；释放后目录没了', async () => {
    const dir = makeTempDir('res-lock');
    const lock = await acquireHyperVLock({ dir, pid: 4242, isAlive: () => true });
    expect(lock.path).toBe(path.join(dir, LOCK_DIR_NAME));
    expect(readFileSync(path.join(lock.path, PID_FILE), 'utf8')).toBe('4242');
    lock.release();
    expect(existsSync(lock.path)).toBe(false);
  });

  test('被活着的进程占着：等到期限后失败，信息里有占用者的 PID；锁目录不动', async () => {
    const dir = makeTempDir('res-lock');
    mkdirSync(path.join(dir, LOCK_DIR_NAME));
    writeFileSync(path.join(dir, LOCK_DIR_NAME, PID_FILE), '777');
    await expect(acquireHyperVLock({ dir, pid: 1, timeoutMs: 50, pollMs: 10, isAlive: (p) => p === 777 })).rejects.toThrow(/held by pid 777/);
    expect(readFileSync(path.join(dir, LOCK_DIR_NAME, PID_FILE), 'utf8')).toBe('777');
  });

  test('占用者进程不在了：删掉旧锁，拿到', async () => {
    const dir = makeTempDir('res-lock');
    mkdirSync(path.join(dir, LOCK_DIR_NAME));
    writeFileSync(path.join(dir, LOCK_DIR_NAME, PID_FILE), '777');
    const lock = await acquireHyperVLock({ dir, pid: 9, isAlive: () => false });
    expect(readFileSync(path.join(lock.path, PID_FILE), 'utf8')).toBe('9');
    lock.release();
  });

  test('等的过程中占用者释放了：拿到', async () => {
    const dir = makeTempDir('res-lock');
    const first = await acquireHyperVLock({ dir, pid: 1, isAlive: () => true });
    setTimeout(() => first.release(), 50);
    const second = await acquireHyperVLock({ dir, pid: 2, timeoutMs: 2000, pollMs: 10, isAlive: () => true });
    expect(readFileSync(path.join(second.path, PID_FILE), 'utf8')).toBe('2');
    second.release();
  });

  test('只释放自己的锁：pid 文件已经换成别人的就不删', async () => {
    const dir = makeTempDir('res-lock');
    const lock = await acquireHyperVLock({ dir, pid: 1, isAlive: () => true });
    writeFileSync(path.join(lock.path, PID_FILE), '2');
    lock.release();
    expect(existsSync(lock.path)).toBe(true);
  });
});
