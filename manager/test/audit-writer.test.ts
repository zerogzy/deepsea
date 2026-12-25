// 单元测试：审计的写入、启动时恢复、读取和每日清理（p2-manager 任务 13.5，design.md 决策 10）。
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { createFakeClock, FAKE_CLOCK_START, makeTempDir } from '../../packages/test-kit/src/index.ts';
import { readRecords } from '../src/audit/query.ts';
import { AuditRetention, cutoffDay, msUntilNextPrune, pruneAudit } from '../src/audit/retention.ts';
import type { AuditBody, AuditRecord } from '../src/audit/types.ts';
import { AuditWriter, dayFile, isDay, listDays, utcDay } from '../src/audit/writer.ts';
import { createLogger } from '../src/log.ts';
import type { Logger } from '../src/log.ts';
import { openStore } from '../src/store/index.ts';
import type { Store } from '../src/store/index.ts';

const DAY = 24 * 60 * 60 * 1000;
const stores: Store[] = [];
const writers: AuditWriter[] = [];
afterEach(async () => {
  for (const w of writers.splice(0)) await w.close();
  for (const s of stores.splice(0)) s.close();
});

const gap = (n: number): AuditBody => ({ cat: 'chat', kind: 'gap', sid: 's1', fromSeq: n, toSeq: n });

function setup() {
  const root = makeTempDir('audit-unit');
  const store = openStore(path.join(root, 'deepsea.db'));
  stores.push(store);
  const clock = createFakeClock();
  const logs: string[] = [];
  const logger: Logger = createLogger((l) => logs.push(l));
  const dir = path.join(root, 'audit');
  const pending: number[] = [];
  const make = () => {
    const w = new AuditWriter({ dir, store, clock, logger, onPending: (n) => pending.push(n) });
    writers.push(w);
    return w;
  };
  return { root, dir, store, clock, logs, logger, pending, make };
}

function lines(file: string): AuditRecord[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as AuditRecord);
}

describe('utcDay、isDay、dayFile', () => {
  test('按 UTC 取日期；只接受 YYYY-MM-DD', () => {
    expect(utcDay(Date.parse('2026-12-24T23:59:59.999Z'))).toBe('2026-12-24');
    expect(utcDay(Date.parse('2026-12-25T00:00:00.000Z'))).toBe('2026-12-25');
    for (const bad of ['2026-1-01', '../2026-12-24', '2026-12-24/..', '2026-13-45x', '', '2026-12-24 ']) expect(isDay(bad)).toBe(false);
    expect(() => dayFile('/x', '../../etc')).toThrow();
  });
});

describe('AuditWriter', () => {
  test('ID 递增；记录带 v、id、at、vm、sub，一行一条，索引有偏移和长度', async () => {
    const { store, clock, make, dir } = setup();
    const w = make();
    const a = w.append({ at: clock.now(), vmId: null, body: gap(1) });
    const b = w.append({ at: clock.now(), vmId: null, body: gap(2) });
    expect(b).toBe(a + 1);
    await w.flush();
    const recs = lines(dayFile(dir, utcDay(clock.now())));
    expect(recs.map((r) => r.id)).toEqual([a, b]);
    expect(recs[0]).toMatchObject({ v: 1, id: a, at: new Date(clock.now()).toISOString(), cat: 'chat', kind: 'gap', vm: null, sub: null });
    const rows = store.auditIndex.query({ limit: 10 });
    expect(rows.map((r) => r.id)).toEqual([b, a]);
    expect(await readRecords(dir, rows)).toEqual([recs[1], recs[0]]);
  });

  // 第 1 轮审查 B5
  test('一条写到一半失败：记 audit_write_failed；下一条另起一行写，索引的偏移对，读得出来', async () => {
    const { store, clock, logger, logs, dir } = setup();
    let failNext = false;
    let opens = 0;
    const openFile = async (file: string, flags: string): Promise<FileHandle> => {
      opens++;
      const fh = await open(file, flags);
      return new Proxy(fh, {
        get(target, prop) {
          if (prop === 'appendFile' && failNext) {
            return async (data: string) => {
              failNext = false;
              await target.appendFile(data.slice(0, 7));
              throw Object.assign(new Error('deepsea-test no space'), { code: 'ENOSPC' });
            };
          }
          const v: unknown = Reflect.get(target, prop);
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      });
    };
    const w = new AuditWriter({ dir, store, clock, logger, openFile });
    writers.push(w);
    const a = w.append({ at: clock.now(), vmId: null, body: gap(1) });
    await w.flush();
    failNext = true;
    w.append({ at: clock.now(), vmId: null, body: gap(2) });
    await w.flush();
    expect(logs.some((l) => l.includes('"audit_write_failed"'))).toBe(true);
    const c = w.append({ at: clock.now(), vmId: null, body: gap(3) });
    await w.flush();
    // 失败后重新打开了一次
    expect(opens).toBe(2);
    const text = readFileSync(dayFile(dir, utcDay(clock.now())), 'utf8');
    const fileLines = text.split('\n');
    expect(fileLines).toHaveLength(4);
    expect(fileLines[3]).toBe('');
    expect(JSON.parse(fileLines[2]!)).toMatchObject({ id: c, fromSeq: 3 });
    const rows = store.auditIndex.query({ limit: 10 });
    expect(rows.map((r) => r.id)).toEqual([c, a]);
    const recs = await readRecords(dir, rows);
    expect(recs.map((r) => ('corrupt' in r ? 'corrupt' : (r as { fromSeq: number }).fromSeq))).toEqual([3, 1]);
  });

  test('跨 UTC 日期时写进新文件', async () => {
    const { make, dir } = setup();
    const w = make();
    const end =Date.parse('2026-12-24T23:59:59.999Z');
    w.append({ at: end, vmId: null, body: gap(1) });
    w.append({ at: end + 1, vmId: null, body: gap(2) });
    w.append({ at: end + 2, vmId: null, body: gap(3) });
    await w.flush();
    expect(listDays(dir)).toEqual(['2026-12-24', '2026-12-25']);
    expect(lines(dayFile(dir, '2026-12-24')).map((r) => (r as { fromSeq: number }).fromSeq)).toEqual([1]);
    expect(lines(dayFile(dir, '2026-12-25')).map((r) => (r as { fromSeq: number }).fromSeq)).toEqual([2, 3]);
  });

  test('vm 取名字，sub 取这一刻的分配；指定的 sub 优先；已销毁的 VM 不带 sub', async () => {
    const { store, clock, make, dir } = setup();
    const alice = store.subAccounts.insert({ username: 'alice', passwordHash: 'h', disabled: false, createdAt: 1 });
    store.vms.insert({ id: 'vm-000000000001', name: 'vm-a', cpuCount: 1, memoryMib: 1024, diskGib: 16, state: 'ready', agentTokenHash: null, createdAt: 1 });
    const w = make();
    w.append({ at: clock.now(), vmId: 'vm-000000000001', body: gap(1) });
    store.vms.update('vm-000000000001', { state: 'assigned', assignedTo: alice.id, assignedUsername: 'alice', assignedAt: 2 });
    w.append({ at: clock.now(), vmId: 'vm-000000000001', body: gap(2) });
    w.append({ at: clock.now(), vmId: 'vm-000000000001', body: gap(3), sub: { id: 99, name: 'other' } });
    store.vms.update('vm-000000000001', { state: 'destroyed' });
    w.append({ at: clock.now(), vmId: 'vm-000000000001', body: gap(4) });
    await w.flush();
    const recs = lines(dayFile(dir, utcDay(clock.now())));
    expect(recs.map((r) => r.vm)).toEqual(Array(4).fill({ id: 'vm-000000000001', name: 'vm-a' }));
    expect(recs.map((r) => r.sub)).toEqual([null, { id: alice.id, name: 'alice' }, { id: 99, name: 'other' }, null]);
    const rows = store.auditIndex.query({ subAccountId: alice.id, limit: 10 });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ vmId: 'vm-000000000001', vmName: 'vm-a', subAccountName: 'alice', sid: 's1' });
  });

  test('写进去之前所有字符串值打码', async () => {
    const { clock, make, dir } = setup();
    const w = make();
    const tok = `sk-ant-oat01-${'Q'.repeat(50)}`;
    w.append({ at: clock.now(), vmId: null, body: { cat: 'admin', kind: 'admin', actor: null, action: 'settings.update', target: null, detail: { note: tok }, outcome: 'ok' } });
    await w.flush();
    const text = readFileSync(dayFile(dir, utcDay(clock.now())), 'utf8');
    expect(text).not.toContain('sk-ant-');
    expect(text).toContain('[已打码:claude]');
  });

  test('pendingBytes：排进去时加上、写完减回 0，每次变化都通知', async () => {
    const { clock, make, pending } = setup();
    const w = make();
    w.append({ at: clock.now(), vmId: null, body: gap(1) });
    expect(w.pendingBytes).toBeGreaterThan(0);
    expect(pending[0]).toBe(w.pendingBytes);
    await w.flush();
    expect(w.pendingBytes).toBe(0);
    expect(pending[pending.length - 1]).toBe(0);
  });

  test('重新打开时 ID 接着数据库里用过的最大值', async () => {
    const { clock, make } = setup();
    const w1 = make();
    w1.append({ at: clock.now(), vmId: null, body: gap(1) });
    const last = w1.append({ at: clock.now(), vmId: null, body: gap(2) });
    await w1.close();
    const w2 = make();
    expect(w2.append({ at: clock.now(), vmId: null, body: gap(3) })).toBe(last + 1);
  });

  test('关闭后 append 不写', async () => {
    const { clock, make, dir, store } = setup();
    const w = make();
    await w.close();
    w.append({ at: clock.now(), vmId: null, body: gap(1) });
    await w.flush();
    expect(existsSync(dayFile(dir, utcDay(clock.now())))).toBe(false);
    expect(store.auditIndex.query({ limit: 10 })).toEqual([]);
  });
});

describe('启动时恢复', () => {
  test('索引之后完整的行补进索引；末尾半截行：追加换行，原有内容不变，之后的新记录照常可读', async () => {
    const { clock, make, dir, store } = setup();
    const w1 = make();
    const first = w1.append({ at: clock.now(), vmId: null, body: gap(1) });
    await w1.close();
    const file = dayFile(dir, utcDay(clock.now()));
    // 模拟上次写完文件、还没写索引就停了的一条，和写到一半的一条
    const lost = { v: 1, id: first + 1, at: new Date(clock.now()).toISOString(), cat: 'chat', kind: 'gap', sid: 's1', fromSeq: 2, toSeq: 2, vm: null, sub: null };
    appendFileSync(file, `${JSON.stringify(lost)}\n{"v":1,"id":${first + 2},"at":"20`);
    const before = readFileSync(file);

    const w2 = make();
    await w2.recover();
    const after = readFileSync(file);
    expect(after.subarray(0, before.length).equals(before)).toBe(true);
    expect(after.length).toBe(before.length + 1);
    expect(after[after.length - 1]).toBe(0x0a);
    expect(store.auditIndex.query({ limit: 10 }).map((r) => r.id)).toEqual([first + 1, first]);

    const next = w2.append({ at: clock.now(), vmId: null, body: gap(9) });
    expect(next).toBe(first + 2);
    await w2.flush();
    const rows = store.auditIndex.query({ limit: 10 });
    expect(rows.map((r) => r.id)).toEqual([next, first + 1, first]);
    const recs = await readRecords(dir, rows);
    expect(recs.map((r) => ('corrupt' in r ? 'corrupt' : (r as { fromSeq: number }).fromSeq))).toEqual([9, 2, 1]);
  });

  test('文件和索引一致时什么都不改', async () => {
    const { clock, make, dir } = setup();
    const w1 = make();
    w1.append({ at: clock.now(), vmId: null, body: gap(1) });
    await w1.close();
    const file = dayFile(dir, utcDay(clock.now()));
    const before = readFileSync(file);
    await make().recover();
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  test('没有审计文件时不报错', async () => {
    const { make } = setup();
    await expect(make().recover()).resolves.toBeUndefined();
  });
});

describe('readRecords', () => {
  test('文件被改坏、或已被删掉的行显示为损坏的一行', async () => {
    const { clock, make, dir, store } = setup();
    const w = make();
    const a = w.append({ at: clock.now(), vmId: null, body: gap(1) });
    const b = w.append({ at: clock.now(), vmId: null, body: gap(2) });
    w.append({ at: clock.now() + DAY, vmId: null, body: gap(3) });
    await w.flush();
    const file = dayFile(dir, utcDay(clock.now()));
    const text = readFileSync(file, 'utf8');
    const firstLen = text.indexOf('\n') + 1;
    writeFileSync(file, `${'#'.repeat(firstLen - 1)}\n${text.slice(firstLen)}`);
    const rows = store.auditIndex.query({ limit: 10 });
    const tomorrow = dayFile(dir, utcDay(clock.now() + DAY));
    writeFileSync(tomorrow, '');
    const recs = await readRecords(dir, rows);
    expect(recs[0]).toMatchObject({ corrupt: true });
    expect(recs[1]).toMatchObject({ id: b });
    expect(recs[2]).toEqual({ corrupt: true, id: a, at: new Date(clock.now()).toISOString() });
  });
});

describe('清理', () => {
  test('cutoffDay：保留 30 天时第 30 天的留下、第 31 天的删', () => {
    const now = Date.parse('2026-12-24T12:00:00Z');
    expect(cutoffDay(now, 30)).toBe('2026-11-24');
  });

  test('pruneAudit 删早于界线的文件和索引行，界线那天的留下', async () => {
    const { make, dir, store, logger } = setup();
    const now = Date.parse('2026-12-24T12:00:00Z');
    const w = make();
    for (const daysAgo of [31, 30, 29, 0]) w.append({ at: now - daysAgo * DAY, vmId: null, body: gap(daysAgo) });
    await w.flush();
    expect(listDays(dir)).toEqual(['2026-11-23', '2026-11-24', '2026-11-25', '2026-12-24']);
    expect(pruneAudit({ dir, store, logger, now, retentionDays: 30 })).toEqual({ files: 1, rows: 1 });
    expect(listDays(dir)).toEqual(['2026-11-24', '2026-11-25', '2026-12-24']);
    expect(store.auditIndex.days()).toEqual(['2026-11-24', '2026-11-25', '2026-12-24']);
  });

  test('msUntilNextPrune：到下一个 UTC 00:05', () => {
    const d = Date.parse('2026-12-24T00:00:00Z');
    expect(msUntilNextPrune(d)).toBe(5 * 60 * 1000);
    expect(msUntilNextPrune(d + 5 * 60 * 1000)).toBe(DAY);
    expect(msUntilNextPrune(d + 6 * 60 * 1000)).toBe(DAY - 60 * 1000);
  });

  test('AuditRetention：启动时清一次，每天 00:05 再清；保留天数每次现取；close 后不再清', async () => {
    const { clock, make, dir, store, logger } = setup();
    const w = make();
    w.append({ at: FAKE_CLOCK_START - 10 * DAY, vmId: null, body: gap(1) });
    w.append({ at: FAKE_CLOCK_START - 3 * DAY, vmId: null, body: gap(2) });
    w.append({ at: FAKE_CLOCK_START - 2 * DAY, vmId: null, body: gap(3) });
    await w.flush();
    let days = 5;
    const r = new AuditRetention({ dir, store, clock, logger, retentionDays: () => days });
    r.start();
    expect(listDays(dir)).toEqual(['2026-12-21', '2026-12-22']);
    days = 2;
    clock.advance(5 * 60 * 1000 - 1);
    expect(listDays(dir)).toEqual(['2026-12-21', '2026-12-22']);
    clock.advance(1);
    expect(listDays(dir)).toEqual(['2026-12-22']);
    r.close();
    days = 0;
    clock.advance(2 * DAY);
    expect(listDays(dir)).toEqual(['2026-12-22']);
    expect(clock.pending()).toBe(0);
  });
});
