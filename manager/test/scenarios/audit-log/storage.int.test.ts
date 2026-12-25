// 场景测试：audit-log / 审计的存储和保留（两个场景，假时钟）
// 依据：openspec/changes/p2-manager/specs/audit-log/spec.md「审计的存储和保留」；design.md 决策 10「写入」（一条队列串行写，
// 按记录的 at 选 audit/<UTC 日期>.jsonl，以 'a' 追加一行；追加完成后写一行 audit_index）、「清理」（启动时和每天 UTC 00:05
// 各一次，删掉日期早于"今天 − 保留天数"的文件和索引行：保留 30 天时 31 天前的删，30 天前和 29 天前的留；时钟可以注入）；
// manager/src/audit/index.ts（Audit.admin、Audit.writer）、writer.ts（AuditWriter.append 的 AuditEntry.at 决定写进哪天的文件）。
//
// 记录直接经 Audit 的接口写（admin()、writer.append()），这个文件只测存储和保留，不依赖各处理函数有没有接上审计。
// "过期清理"的记录在管理端启动之后才写（启动时的那次清理碰不到它们），所以删掉它们的只能是 UTC 00:05 的每日清理。
import { afterEach, describe, expect, test } from 'vitest';
import { createFakeClock, FAKE_CLOCK_START, startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { auditFileNames, auditFileText, auditOf, queryAudit } from './helpers.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
/** 每日清理的时刻：UTC 00:05。 */
const PRUNE_OFFSET_MS = 5 * 60 * 1000;

let tm: TestManager | undefined;
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
});

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

describe('audit-log / 审计的存储和保留 / 只追加', () => {
  test('同一天先后记了两条审计：当天的 JSONL 文件里先后各有一行，第一行在第二条写入前后内容相同', async () => {
    const clock = createFakeClock();
    const m = (tm = await startTestManager({ clock }));
    const audit = auditOf(m);
    const name = `${dayOf(FAKE_CLOCK_START)}.jsonl`;
    await audit.writer.flush();
    const before = auditFileText(m, name);

    const id1 = audit.admin({ actor: { id: 1, username: 'admin' }, action: 'settings.update', target: { type: 'settings', id: null, name: null }, detail: { keys: ['audit.retentionDays'] } });
    await audit.writer.flush();
    const afterFirst = auditFileText(m, name);
    expect(afterFirst.startsWith(before)).toBe(true);
    const line1 = afterFirst.slice(before.length);
    expect(line1.endsWith('\n')).toBe(true);
    expect(line1.indexOf('\n')).toBe(line1.length - 1);
    expect(JSON.parse(line1)).toMatchObject({ v: 1, id: id1, cat: 'admin', kind: 'admin', action: 'settings.update', at: new Date(FAKE_CLOCK_START).toISOString() });

    clock.advance(60_000);
    const id2 = audit.login({ who: 'admin', action: 'login', username: 'admin', accountId: 1, remote: '127.0.0.1' });
    await audit.writer.flush();
    const afterSecond = auditFileText(m, name);
    expect(afterSecond.startsWith(afterFirst), '第一行在第二条写入后不变').toBe(true);
    const line2 = afterSecond.slice(afterFirst.length);
    expect(line2.indexOf('\n')).toBe(line2.length - 1);
    expect(JSON.parse(line2)).toMatchObject({ v: 1, id: id2, cat: 'login', action: 'login' });
    expect(id2).toBeGreaterThan(id1);
    expect(auditFileNames(m)).toEqual([name]);
  });
});

describe('audit-log / 审计的存储和保留 / 过期清理', () => {
  test('保留天数设为 30，数据目录里有 31 天前、30 天前和 29 天前的审计，到 UTC 00:05 执行一次每日清理：31 天前的文件和它的检索记录被删掉，30 天前和 29 天前的还在', async () => {
    const clock = createFakeClock();
    expect(new Date(FAKE_CLOCK_START).toISOString()).toBe('2026-12-24T00:00:00.000Z');
    const m = (tm = await startTestManager({ clock, settings: { 'audit.retentionDays': 30 } }));
    const audit = auditOf(m);
    const write = (daysAgo: number): number =>
      audit.writer.append({
        at: FAKE_CLOCK_START - daysAgo * DAY_MS + 3_600_000,
        vmId: null,
        body: { cat: 'login', kind: 'login', who: 'admin', action: 'login', username: `admin-${daysAgo}`, accountId: 1, error: null, remote: '127.0.0.1', clientVersion: null },
      });
    const ids = { d31: write(31), d30: write(30), d29: write(29) };
    await audit.writer.flush();
    const names = (n: number): string => `${dayOf(FAKE_CLOCK_START - n * DAY_MS)}.jsonl`;
    expect(auditFileNames(m)).toEqual(expect.arrayContaining([names(31), names(30), names(29)]));
    for (const id of Object.values(ids)) expect(m.store.auditIndex.get(id), `索引里有 ${id}`).toBeDefined();

    // 差 1 毫秒到 00:05：还没清理
    await clock.advanceAsync(PRUNE_OFFSET_MS - 1);
    expect(auditFileNames(m)).toContain(names(31));

    await clock.advanceAsync(1);
    await audit.writer.flush();
    const left = auditFileNames(m);
    expect(left).not.toContain(names(31));
    expect(left).toContain(names(30));
    expect(left).toContain(names(29));
    expect(m.store.auditIndex.get(ids.d31)).toBeUndefined();
    expect(m.store.auditIndex.get(ids.d30)).toBeDefined();
    expect(m.store.auditIndex.get(ids.d29)).toBeDefined();

    // 后台查得到留下的，查不到删掉的
    const s = await m.adminSession();
    const got = (await queryAudit(s, { category: 'login', limit: 200 })).records.map((r) => r.id);
    expect(got).toContain(ids.d30);
    expect(got).toContain(ids.d29);
    expect(got).not.toContain(ids.d31);
  });

  test('VM 销毁、子账号删除都不删审计', async () => {
    const m = (tm = await startTestManager());
    const s = await m.adminSession();
    const aliceRes = await s.post('/admin/api/sub-accounts', { username: 'alice', password: 'deepsea-test-pass-1' });
    expect(aliceRes.status).toBe(201);
    const aliceId = aliceRes.body.id as number;
    const vm = await s.post('/admin/api/vms', { name: 'vm-a', cpuCount: 2, memoryMiB: 4096, diskGiB: 64 });
    expect(vm.status).toBe(201);
    const vmId = vm.body.id as string;
    const audit = auditOf(m);
    const id = audit.writer.append({
      at: Date.now(),
      vmId,
      sub: { id: aliceId, name: 'alice' },
      body: { cat: 'chat', kind: 'gap', sid: 's-keep', fromSeq: 1, toSeq: 2 },
    });
    await audit.writer.flush();
    expect((await s.post(`/admin/api/vms/${vmId}/destroy`, { confirmName: 'vm-a' })).status).toBe(200);
    expect((await s.delete(`/admin/api/sub-accounts/${aliceId}`, { confirmName: 'alice' })).status).toBe(204);
    await audit.writer.flush();
    expect(m.store.auditIndex.get(id)).toBeDefined();
    const got = (await queryAudit(s, { vmId, limit: 200 })).records;
    expect(got.find((r) => r.id === id)).toMatchObject({ kind: 'gap', sid: 's-keep', vm: { id: vmId, name: 'vm-a' }, sub: { id: aliceId, name: 'alice' } });
  });
});
