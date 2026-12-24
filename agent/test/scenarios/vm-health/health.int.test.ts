// 场景测试：vm-health（中转端这一侧）/ 健康信息
// 依据：openspec/changes/p2-manager/specs/vm-health/spec.md「健康信息」的"取健康信息""claude 命令失败""没登录时 auth status 以非 0 退出"
// （"每 60 秒取一次"是管理端的行为，在 manager/test/scenarios/vm-health/）。
// design.md 决策 13（agent.health 每次调用现取 `claude --version`、`claude auth status --json`、家目录 statfs、内存；
// 某一项取不到时这一项为 null，其余照常）、决策 9（agent.* 只以 cid mgr 调）、决策 18（claude 命令行回放；在真实录制上改出的
// 故障脚本注明依据，见 helpers.ts）；tasks.md 12.1 清单第 6 项（命令以参数数组启动）。
//
// 真实的 /proc/meminfo、statfs 在 Linux 上的数字见 agent/test/health.linux.test.ts。
import { afterEach, describe, expect, test } from 'vitest';
import { createCliReplay, loadCliRecording } from '../../../../packages/test-kit/src/index.ts';
import { Cleanups } from '../agent-connection/helpers.ts';
import {
  authStatusErrorScript,
  authStatusExit1Script,
  expectDiskAndMemory,
  health,
  recordedAuthStatus,
  recordedVersion,
  setupHealth,
  versionScript,
} from './helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('vm-health / 健康信息 / 取健康信息', () => {
  test('claude（按录制回放）给出版本和登录状态：claudeVersion 是录制里的版本，auth 是录制脱敏后的账号；disk、memory 的数字合理', async () => {
    const e = await setupHealth(cleanups, createCliReplay([versionScript(), loadCliRecording('auth-status')]));
    const h = await health(e);
    // 前提：录制里确实是这个版本、这个脱敏地址
    expect(recordedVersion()).toBe('2.1.330 (Claude Code)');
    const rec = recordedAuthStatus();
    expect(rec.email).toBe('moor-test@example.invalid');

    expect(h.claudeVersion).toBe(recordedVersion());
    expect(h.auth).toEqual({
      loggedIn: true,
      authMethod: rec.authMethod,
      email: 'moor-test@example.invalid',
      orgId: rec.orgId,
      orgName: rec.orgName,
      subscriptionType: rec.subscriptionType,
      planTier: rec.planTier,
      loginExpiresAt: rec.loginExpiresAt,
    });
    expectDiskAndMemory(h);

    // 两条命令都以参数数组启动（tasks 12.1 第 6 项），回放没有对不上的
    const argsSeen = e.cli.spawns.map((s) => s.args);
    expect(argsSeen).toContainEqual(['--version']);
    expect(argsSeen).toContainEqual(['auth', 'status', '--json']);
    expect(e.cli.errors).toEqual([]);
    for (const s of e.cli.spawns) expect(s.proc.errors).toEqual([]);
  });

  test('每次调用都现取：调两次，claude 命令行各跑了两次', async () => {
    const e = await setupHealth(cleanups, createCliReplay([versionScript(), loadCliRecording('auth-status')]));
    await health(e);
    await health(e);
    const count = (args: string[]): number => e.cli.spawns.filter((s) => JSON.stringify(s.args) === JSON.stringify(args)).length;
    expect(count(['--version'])).toBe(2);
    expect(count(['auth', 'status', '--json'])).toBe(2);
  });
});

describe('vm-health / 健康信息 / claude 命令失败', () => {
  test('auth status 只在 stderr 打出错误、以 1 退出：auth 为 null；claudeVersion、disk、memory 照常', async () => {
    const e = await setupHealth(cleanups, createCliReplay([versionScript(), authStatusErrorScript()]));
    const h = await health(e);
    // 前提：auth status 确实以非 0 退出
    const authProc = e.cli.spawns.find((s) => s.args.join(' ') === 'auth status --json')?.proc;
    expect(authProc?.exitCode).toBe(1);

    expect(h.auth).toBeNull();
    expect(h.claudeVersion).toBe(recordedVersion());
    expectDiskAndMemory(h);
  });

  test('auth status 打出 loggedIn 为 true 的 JSON、却以 1 退出：也算命令失败，auth 为 null；其余照常', async () => {
    const e = await setupHealth(cleanups, createCliReplay([versionScript(), authStatusExit1Script()]));
    const h = await health(e);
    const authProc = e.cli.spawns.find((s) => s.args.join(' ') === 'auth status --json')?.proc;
    expect(authProc?.exitCode).toBe(1);
    expect(authProc?.outputs.join('\n')).toContain('"loggedIn": true');

    expect(h.auth).toBeNull();
    expect(h.claudeVersion).toBe(recordedVersion());
    expectDiskAndMemory(h);
  });

  test('--version 也失败（没有录制，回放以 1 退出）：claudeVersion、auth 都为 null；disk、memory 照常，整体不报错', async () => {
    const e = await setupHealth(cleanups, createCliReplay([]));
    const h = await health(e);
    // 前提：两条命令都启动了、都失败了
    expect(e.cli.errors.length).toBe(2);
    expect(h.claudeVersion).toBeNull();
    expect(h.auth).toBeNull();
    expectDiskAndMemory(h);
  });
});

describe('vm-health / 健康信息 / 没登录时 auth status 以非 0 退出', () => {
  test('auth status（按录制 auth-status-logged-out 回放）输出 loggedIn 为 false 的 JSON 并以 1 退出：auth 不为 null，auth.loggedIn 为 false；claudeVersion、disk、memory 照常', async () => {
    const e = await setupHealth(cleanups, createCliReplay([versionScript(), loadCliRecording('auth-status-logged-out')]));
    const h = await health(e);
    const authProc = e.cli.spawns.find((s) => s.args.join(' ') === 'auth status --json')?.proc;
    // 前提：真实录制就是以 1 退出的，输出里是 loggedIn 为 false
    expect(authProc?.exitCode).toBe(1);
    expect(authProc?.outputs.join('\n')).toContain('"loggedIn": false');

    expect(h.auth).not.toBeNull();
    expect(h.auth!.loggedIn).toBe(false);
    expect(h.auth!.email).toBeNull();
    expect(h.auth!.orgId).toBeNull();
    expect(h.claudeVersion).toBe(recordedVersion());
    expectDiskAndMemory(h);
  });
});
