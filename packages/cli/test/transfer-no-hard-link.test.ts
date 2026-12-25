// placeDownloaded 在文件系统不支持硬链接时的回退（design.md 决策 14；统一审查第 2 轮 F2-client-3、S2-3）。
// 让 link 按"不支持硬链接"的错误码失败，其余 fs 调用照常。
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTempDir } from '../../test-kit/src/index.ts';

const linkError = vi.hoisted(() => ({ code: 'ENOTSUP' }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    link: async () => {
      throw Object.assign(new Error('link not supported'), { code: linkError.code });
    },
  };
});

const { placeDownloaded } = await import('../src/transfer.ts');

describe.each(['ENOTSUP', 'EPERM', 'EISDIR'])('link 以 %s 失败：先 lstat 再 rename', (code) => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const setup = () => {
    linkError.code = code;
    const dir = makeTempDir('nolink');
    dirs.push(dir);
    const tmp = path.join(dir, '.t.deepsea-00000000.part');
    const target = path.join(dir, 't');
    writeFileSync(tmp, 'new');
    return { tmp, target };
  };

  test('目标不存在：放到目标，临时文件不在了', async () => {
    const { tmp, target } = setup();
    expect(await placeDownloaded(tmp, target, false)).toBe('ok');
    expect(readFileSync(target, 'utf8')).toBe('new');
    expect(existsSync(tmp)).toBe(false);
  });

  test('目标已存在：回 exists，目标不变，临时文件留给调用方删', async () => {
    const { tmp, target } = setup();
    writeFileSync(target, 'old');
    expect(await placeDownloaded(tmp, target, false)).toBe('exists');
    expect(readFileSync(target, 'utf8')).toBe('old');
    expect(existsSync(tmp)).toBe(true);
  });
});

test('link 以别的错误失败（如 EACCES）：回 failed，不 rename', async () => {
  linkError.code = 'EACCES';
  const dir = makeTempDir('nolink');
  try {
    const tmp = path.join(dir, '.t.deepsea-00000000.part');
    const target = path.join(dir, 't');
    writeFileSync(tmp, 'new');
    expect(await placeDownloaded(tmp, target, false)).toBe('failed');
    expect(existsSync(target)).toBe(false);
    expect(existsSync(tmp)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
