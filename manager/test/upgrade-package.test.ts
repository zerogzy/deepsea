// 单元测试：manager/src/upgrade/package.ts（p3b-vm-access tasks.md 17.3，design.md 决策 9「版本」）。
// 版本是中转端包 tar（buildTar(agentPackageEntries())）的 SHA-256 前 16 个小写十六进制字符；列不出文件、读不了时返回 null。
// 用临时目录里的假仓库和注入的 FileLister，不碰真实仓库的 git。
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { makeTempDir } from '../../packages/test-kit/src/index.ts';
import { agentPackage, packageVersion } from '../src/upgrade/package.ts';
import type { FileLister } from '../src/hyperv/image/agent-package.ts';

const VERSION = /^[0-9a-f]{16}$/;

const FILES: Record<string, string> = {
  'package.json': '{"name":"deepsea","private":true}\n',
  'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
  'pnpm-workspace.yaml': 'packages:\n  - agent\n  - packages/*\n',
  'agent/package.json': '{"name":"@deepsea/agent"}\n',
  'agent/src/main.ts': 'export const main = 1;\n',
  'packages/protocol/package.json': '{"name":"@deepsea/protocol"}\n',
  'packages/protocol/src/index.ts': 'export const p = 2;\n',
  // 不进包的文件
  'manager/src/app.ts': 'export {};\n',
  'agent/src/main.test.ts': 'test;\n',
};

function fakeRepo(files: Record<string, string> = FILES): string {
  const root = makeTempDir('upgrade-pkg');
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(root, ...rel.split('/'));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  return root;
}

const listerOf =
  (files: Record<string, string> = FILES): FileLister =>
  () =>
    Object.keys(files);

const sha16 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex').slice(0, 16);

describe('upgrade/package.ts：packageVersion', () => {
  test('版本是 tar 的 SHA-256 前 16 个小写十六进制字符', () => {
    const tar = Buffer.from('some tar bytes');
    const v = packageVersion(tar);
    expect(v).toMatch(VERSION);
    expect(v).toBe(sha16(tar));
  });

  test('同样的字节算出同样的版本；改一个字节版本就变', () => {
    const a = Buffer.alloc(4096, 7);
    const b = Buffer.from(a);
    expect(packageVersion(a)).toBe(packageVersion(b));
    b[1234] = 8;
    expect(packageVersion(b)).not.toBe(packageVersion(a));
  });
});

describe('upgrade/package.ts：agentPackage', () => {
  test('同样的文件算出同样的版本', async () => {
    const p1 = await agentPackage(fakeRepo(), listerOf());
    const p2 = await agentPackage(fakeRepo(), listerOf());
    expect(p1).not.toBeNull();
    expect(p2).not.toBeNull();
    expect(p1!.version).toMatch(VERSION);
    expect(p1!.version).toBe(p2!.version);
    expect(p1!.tar.equals(p2!.tar)).toBe(true);
    // 版本就是这个 tar 的
    expect(p1!.version).toBe(sha16(p1!.tar));
    expect(p1!.version).toBe(packageVersion(p1!.tar));
  });

  test('改一个字节版本就变', async () => {
    const base = await agentPackage(fakeRepo(), listerOf());
    const changed = { ...FILES, 'agent/src/main.ts': 'export const main = 2;\n' };
    const after = await agentPackage(fakeRepo(changed), listerOf(changed));
    expect(base).not.toBeNull();
    expect(after).not.toBeNull();
    expect(after!.version).toMatch(VERSION);
    expect(after!.version).not.toBe(base!.version);
  });

  test('不进包的文件（管理端代码、测试文件）改了，版本不变', async () => {
    const base = await agentPackage(fakeRepo(), listerOf());
    const changed = { ...FILES, 'manager/src/app.ts': 'export const x = 1;\n', 'agent/src/main.test.ts': 'changed;\n' };
    const after = await agentPackage(fakeRepo(changed), listerOf(changed));
    expect(after!.version).toBe(base!.version);
  });

  test('列不出文件时返回 null', async () => {
    const throwing: FileLister = () => {
      throw new Error('fatal: not a git repository');
    };
    await expect(agentPackage(fakeRepo(), throwing)).resolves.toBeNull();
  });

  test('列出的文件读不了（不在磁盘上）时返回 null', async () => {
    const root = fakeRepo();
    const lister: FileLister = () => [...Object.keys(FILES), 'agent/src/deleted.ts'];
    await expect(agentPackage(root, lister)).resolves.toBeNull();
  });
});
