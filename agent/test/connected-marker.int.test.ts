// 中转端握手成功后写连上标记（p3b-vm-access design.md 决策 9「VM 里的布局」：升级脚本等这个文件出现、内容是新版本，
// 才算新版本连上了）。版本为 null 时不写；标记所在的目录不在时不写、不报错，中转端照常工作。
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { createCliReplay, makeTempDir } from '../../packages/test-kit/src/index.ts';
import { Cleanups } from './scenarios/agent-connection/helpers.ts';
import { health, setupHealth } from './scenarios/vm-health/helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

const VERSION = '0123456789abcdef';
/** 等标记出现的期限：客户端的 open 可能比管理端看到连接晚一点。 */
const MARKER_MS = 2000;

async function waitFile(file: string): Promise<string> {
  const deadline = Date.now() + MARKER_MS;
  while (!existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`${file} did not appear within ${MARKER_MS} ms`);
    await new Promise((r) => setTimeout(r, 20));
  }
  return readFileSync(file, 'utf8');
}

describe('中转端的连上标记', () => {
  test('有版本文件：握手成功后标记的内容是这个版本', async () => {
    const dir = makeTempDir('connected');
    const versionFile = path.join(dir, 'VERSION');
    writeFileSync(versionFile, `${VERSION}\n`);
    const marker = path.join(dir, 'connected');
    await setupHealth(cleanups, createCliReplay([]), { health: { versionFile }, connectedFile: marker });
    expect((await waitFile(marker)).trim()).toBe(VERSION);
    // 没有留下临时文件
    expect(existsSync(path.join(dir, `connected.${process.pid}.tmp`))).toBe(false);
  });

  test('没有版本文件：不写标记', async () => {
    const dir = makeTempDir('connected');
    const marker = path.join(dir, 'connected');
    const e = await setupHealth(cleanups, createCliReplay([]), { health: { versionFile: path.join(dir, 'VERSION') }, connectedFile: marker });
    // 连接已经可用（能调 agent.health）之后仍然没有标记
    expect((await health(e)).agentVersion).toBeNull();
    expect(existsSync(marker)).toBe(false);
  });

  test('标记的目录不在：不写、不报错，中转端照常回健康信息', async () => {
    const dir = makeTempDir('connected');
    const versionFile = path.join(dir, 'VERSION');
    writeFileSync(versionFile, `${VERSION}\n`);
    const marker = path.join(dir, 'no-such-dir', 'connected');
    const e = await setupHealth(cleanups, createCliReplay([]), { health: { versionFile }, connectedFile: marker });
    expect((await health(e)).agentVersion).toBe(VERSION);
    expect(existsSync(marker)).toBe(false);
  });
});
