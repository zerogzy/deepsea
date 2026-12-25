// 集成测试（scrypt 和生成证书每次 100 毫秒以上，不放单元层）：密码、用户名和设置项（p2-manager 任务 4.5，design.md 决策 4、7）。
import { describe, expect, test } from 'vitest';
import { DUMMY_PASSWORD_HASH, hashPassword, isValidPassword, isValidUsername, verifyPassword } from '../src/accounts/password.ts';
import { agentEntryHostnames, clientEntryHostnames, DEFAULT_SETTINGS, isValidSetting, resolveSettings } from '../src/settings.ts';

describe('密码和用户名', () => {
  test('密码按码点数 8 到 128', () => {
    expect(isValidPassword('1234567')).toBe(false);
    expect(isValidPassword('12345678')).toBe(true);
    expect(isValidPassword('x'.repeat(128))).toBe(true);
    expect(isValidPassword('x'.repeat(129))).toBe(false);
    // 7 个表情是 14 个 UTF-16 单元，仍算 7 个字符
    expect(isValidPassword('😀'.repeat(7))).toBe(false);
    expect(isValidPassword('😀'.repeat(8))).toBe(true);
    expect(isValidPassword('😀'.repeat(129))).toBe(false);
  });

  test('用户名 3 到 32 个字符，只有字母、数字和 _ . -', () => {
    for (const ok of ['abc', 'a.b-c_1', 'x'.repeat(32)]) expect(isValidUsername(ok)).toBe(true);
    for (const bad of ['ab', 'x'.repeat(33), 'a b', 'alice@x', '中文名字', 'a\nb']) expect(isValidUsername(bad)).toBe(false);
  });

  test('哈希的格式；对的密码通过，错的、格式不对、参数被改过的不通过', async () => {
    const h = await hashPassword('deepsea-test-pass-1');
    expect(h).toMatch(/^scrypt\$15\$8\$1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/);
    expect(await hashPassword('deepsea-test-pass-1')).not.toBe(h);
    expect(await verifyPassword(h, 'deepsea-test-pass-1')).toBe(true);
    expect(await verifyPassword(h, 'deepsea-test-pass-2')).toBe(false);
    expect(await verifyPassword('not a hash', 'deepsea-test-pass-1')).toBe(false);
    expect(await verifyPassword(h.replace('scrypt$15$', 'scrypt$20$'), 'deepsea-test-pass-1')).toBe(false);
    expect(await verifyPassword(DUMMY_PASSWORD_HASH, 'deepsea-test-pass-1')).toBe(false);
  });
});

describe('设置项', () => {
  test('库里不合规、不认识的值用默认值；admin.host 被改了也是 127.0.0.1', () => {
    const s = resolveSettings({
      'admin.host': '0.0.0.0',
      'audit.retentionDays': 0,
      'agentEntry.port': 70000,
      'clientEntry.hostnames': ['ok.example.invalid', 'bad host'],
      'nope.key': 1,
      'reclaim.idleMs': 60_000,
    });
    expect(s['admin.host']).toBe('127.0.0.1');
    expect(s['audit.retentionDays']).toBe(180);
    expect(s['agentEntry.port']).toBe(8443);
    expect(s['clientEntry.hostnames']).toEqual([]);
    expect(s['reclaim.idleMs']).toBe(60_000);
    expect(Object.keys(s).sort()).toEqual(Object.keys(DEFAULT_SETTINGS).sort());
  });

  test.each([
    ['audit.retentionDays', 1, true],
    ['audit.retentionDays', 3650, true],
    ['audit.retentionDays', 3651, false],
    ['audit.retentionDays', 1.5, false],
    ['admin.host', '127.0.0.1', true],
    ['admin.host', 'localhost', false],
    ['clientEntry.host', '127.0.0.2', true],
    ['clientEntry.host', 'example.invalid', false],
    ['clientEntry.port', 0, true],
    ['clientEntry.port', -1, false],
    ['agentEntry.extraHostnames', ['deepsea.example.invalid', '10.0.0.1'], true],
    ['agentEntry.extraHostnames', ['-bad.example'], false],
    ['agentEntry.extraHostnames', 'deepsea.example.invalid', false],
    ['reclaim.unattendedMs', 0, true],
    ['reclaim.unattendedMs', 2 ** 31, false],
    ['limits.client.bytesBurst', 1024, false],
    ['limits.client.maxConnections', 0, false],
  ] as const)('%s = %j 合规：%s', (key, value, ok) => {
    expect(isValidSetting(key, value)).toBe(ok);
  });

  test('证书的主机名：中转端入口固定带 deepsea-manager，使用端入口固定带 localhost 和 127.0.0.1，去重', () => {
    const s = resolveSettings({ 'agentEntry.extraHostnames': ['DEEPSEA-MANAGER', 'x.example.invalid'], 'clientEntry.hostnames': ['localhost', 'y.example.invalid'] });
    expect(agentEntryHostnames(s)).toEqual(['deepsea-manager', 'x.example.invalid']);
    expect(clientEntryHostnames(s)).toEqual(['localhost', 'y.example.invalid', '127.0.0.1']);
  });
});
