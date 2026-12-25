// 场景测试：agent-upgrade / 中转端报告自己的版本（中转端这一侧）
// 依据：openspec/changes/p3b-vm-access/specs/agent-upgrade/spec.md「中转端报告自己的版本」的"有版本文件""没有版本文件"
// "版本文件内容不对"；design.md 决策 9「版本」（VERSION 文件一行 16 个字符，读不到或格式不对为 null；
// lastUpgrade 读 last.json，没有为 null）。
// "后台这台 VM 的详情里显示这个版本"是管理端那一半，在 manager 的场景测试里（tasks.md 第 10、14 组）。
//
// 做法：startTestAgent 整体起中转端，连测试自己的最小管理端（vm-health/helpers.ts 的 setupHealth），以 cid mgr 调 agent.health。
// 版本文件和 last.json 都是 makeTempDir 建的临时文件，经 health.versionFile、health.lastUpgradeFile 交给中转端。
// 中转端可能只在启动时读一次版本，所以每种文件内容各起一个中转端。
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentHealth } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { createCliReplay, loadCliRecording, makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import type { TestAgentOptions } from '../../../../packages/test-kit/src/index.ts';
import { Cleanups } from '../agent-connection/helpers.ts';
import { expectDiskAndMemory, health, recordedAuthStatus, recordedVersion, setupHealth, versionScript } from '../vm-health/helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const VERSION = '0123456789abcdef';

/** 起中转端（claude 命令行按 version、auth-status 录制回放），调一次 agent.health。 */
async function healthWith(healthOpts: NonNullable<TestAgentOptions['health']>): Promise<AgentHealth> {
  const e = await setupHealth(cleanups, createCliReplay([versionScript(), loadCliRecording('auth-status')]), { health: healthOpts });
  return health(e);
}

/** 把内容写进一个新临时目录里的文件，返回路径。 */
function tempFile(name: string, content: string | Buffer): string {
  const file = path.join(makeTempDir('agent-upgrade'), name);
  writeFileSync(file, content);
  return file;
}

/** 一个肯定不存在的路径（临时目录里没建的文件）。 */
function missingFile(name: string): string {
  const file = path.join(makeTempDir('agent-upgrade'), name);
  expect(existsSync(file), `前提：${file} 不存在`).toBe(false);
  return file;
}

/** 其余健康信息照常：claudeVersion、auth 来自录制，disk、memory 合理。 */
function expectRestNormal(h: AgentHealth): void {
  expect(h.claudeVersion).toBe(recordedVersion());
  expect(h.auth).not.toBeNull();
  expect(h.auth!.loggedIn).toBe(true);
  expect(h.auth!.email).toBe(recordedAuthStatus().email);
  expectDiskAndMemory(h);
}

describe('agent-upgrade / 中转端报告自己的版本 / 有版本文件', () => {
  test('版本文件的内容是 0123456789abcdef：agentVersion 为 0123456789abcdef，其余健康信息照常', async () => {
    const h = await healthWith({ versionFile: tempFile('VERSION', VERSION), lastUpgradeFile: missingFile('last.json') });
    expect(h.agentVersion).toBe(VERSION);
    expectRestNormal(h);
  });

  test('版本文件是镜像构建和升级脚本写的形状（版本加一个换行）：agentVersion 为去掉换行的版本', async () => {
    const h = await healthWith({ versionFile: tempFile('VERSION', `${VERSION}\n`), lastUpgradeFile: missingFile('last.json') });
    expect(h.agentVersion).toBe(VERSION);
  });
});

describe('agent-upgrade / 中转端报告自己的版本 / 没有版本文件', () => {
  test('版本文件不存在：agentVersion 为 null，其余健康信息照常返回', async () => {
    const h = await healthWith({ versionFile: missingFile('VERSION'), lastUpgradeFile: missingFile('last.json') });
    expect(h.agentVersion).toBeNull();
    expectRestNormal(h);
  });

  test('直接从源码目录运行（不给 versionFile，用默认位置；源码检出里没有 VERSION）：agentVersion 为 null，其余健康信息照常返回', async () => {
    // 前提：仓库根目录（中转端包的根目录在源码里对应的位置）没有 VERSION 文件
    expect(existsSync(path.join(REPO_ROOT, 'VERSION')), '前提：仓库根目录没有 VERSION').toBe(false);
    expect(existsSync(path.join(REPO_ROOT, 'agent', 'VERSION')), '前提：agent/ 下没有 VERSION').toBe(false);
    const h = await healthWith({ lastUpgradeFile: missingFile('last.json') });
    expect(h.agentVersion).toBeNull();
    expectRestNormal(h);
  });
});

describe('agent-upgrade / 中转端报告自己的版本 / 版本文件内容不对', () => {
  // 规格的两例：`../../etc/passwd`、超过 16 个字符；其余是"16 个十六进制字符"这条格式的边界。
  const cases: Array<[string, string | Buffer]> = [
    ['内容是 ../../etc/passwd', '../../etc/passwd'],
    ['超过 16 个字符（17 个十六进制字符）', `${VERSION}0`],
    ['超过 16 个字符（32 个十六进制字符）', `${VERSION}${VERSION}`],
    ['超过 16 个字符（1 MiB）', Buffer.alloc(1024 * 1024, 0x61)],
    ['只有 15 个字符', VERSION.slice(0, 15)],
    ['16 个字符里有大写', '0123456789ABCDEF'],
    ['16 个字符但不是十六进制', 'ghijklmnopqrstuv'],
    ['空文件', ''],
    ['只有一个换行', '\n'],
    ['版本后面两个换行', `${VERSION}\n\n`],
    ['版本后面是 CRLF', `${VERSION}\r\n`],
    ['版本前面有空格', ` ${VERSION}`],
    ['版本后面有空格', `${VERSION} `],
    ['版本后面换行再跟别的内容', `${VERSION}\nextra`],
  ];
  for (const [label, content] of cases) {
    test(`${label}：agentVersion 为 null，其余健康信息照常`, async () => {
      const h = await healthWith({ versionFile: tempFile('VERSION', content), lastUpgradeFile: missingFile('last.json') });
      expect(h.agentVersion).toBeNull();
      expectRestNormal(h);
    });
  }

  test('版本文件的位置是个目录：agentVersion 为 null，其余健康信息照常', async () => {
    const dir = path.join(makeTempDir('agent-upgrade'), 'VERSION');
    mkdirSync(dir);
    const h = await healthWith({ versionFile: dir, lastUpgradeFile: missingFile('last.json') });
    expect(h.agentVersion).toBeNull();
    expectRestNormal(h);
  });
});

// 需求正文：结果里另带 lastUpgrade（最近一次升级的版本、成败、原因和时间），没有升级过为 null（design.md 决策 9：读 last.json）。
describe('agent-upgrade / 中转端报告自己的版本 / lastUpgrade', () => {
  const LAST = { version: VERSION, ok: false, reason: 'no_connect', at: '2026-12-24T00:00:00.000Z' };

  test('last.json 合规（失败的那次）：lastUpgrade 原样报出', async () => {
    const h = await healthWith({ versionFile: tempFile('VERSION', VERSION), lastUpgradeFile: tempFile('last.json', JSON.stringify(LAST)) });
    expect(h.lastUpgrade).toEqual(LAST);
    expect(h.agentVersion).toBe(VERSION);
  });

  test('last.json 合规（成功的那次，reason 为 null）：lastUpgrade 原样报出', async () => {
    const ok = { version: 'fedcba9876543210', ok: true, reason: null, at: '2026-12-24T01:02:03.000Z' };
    const h = await healthWith({ versionFile: tempFile('VERSION', VERSION), lastUpgradeFile: tempFile('last.json', `${JSON.stringify(ok)}\n`) });
    expect(h.lastUpgrade).toEqual(ok);
  });

  test('last.json 不存在（没有升级过）：lastUpgrade 为 null，agentVersion 和其余健康信息照常', async () => {
    const h = await healthWith({ versionFile: tempFile('VERSION', VERSION), lastUpgradeFile: missingFile('last.json') });
    expect(h.lastUpgrade).toBeNull();
    expect(h.agentVersion).toBe(VERSION);
    expectRestNormal(h);
  });

  const bad: Array<[string, string]> = [
    ['不是 JSON', 'not json'],
    ['空文件', ''],
    ['写到一半（截断的 JSON）', JSON.stringify(LAST).slice(0, 20)],
    ['JSON 但不是对象', '[1,2,3]'],
    ['缺 version', JSON.stringify({ ok: LAST.ok, reason: LAST.reason, at: LAST.at })],
    ['缺 at', JSON.stringify({ version: LAST.version, ok: LAST.ok, reason: LAST.reason })],
    ['ok 不是布尔值', JSON.stringify({ ...LAST, ok: 'false' })],
    ['reason 不是字符串也不是 null', JSON.stringify({ ...LAST, reason: 1 })],
  ];
  for (const [label, content] of bad) {
    test(`last.json ${label}：lastUpgrade 为 null，agentVersion 和其余健康信息照常`, async () => {
      const h = await healthWith({ versionFile: tempFile('VERSION', VERSION), lastUpgradeFile: tempFile('last.json', content) });
      expect(h.lastUpgrade).toBeNull();
      expect(h.agentVersion).toBe(VERSION);
      expectRestNormal(h);
    });
  }
});
