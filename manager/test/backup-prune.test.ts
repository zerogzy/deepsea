// 备份目录里的清理只碰本程序写的东西（backup/schedule.ts 的 pruneBackups、cleanTempDirs；统一审查 S4）：
// 备份目录可以是管理员指定的已有目录，里面可能有别的程序按日期命名的目录、以 .tmp- 开头的目录。
// - 保留天数的清理只删有 manifest.json、且清单里的 name 等于目录名的正式备份；
// - 启动时的临时目录清理只删 `.tmp-<YYYY-MM-DD_HHmm>-<8 位小写十六进制>`（runBackup 建的形状）。
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { makeTempDir } from '../../packages/test-kit/src/index.ts';
import { backupName, MANIFEST_FILE } from '../src/backup/run.ts';
import type { BackupManifest } from '../src/backup/run.ts';
import { cleanTempDirs, pruneBackups } from '../src/backup/schedule.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

function dirWith(root: string, name: string, manifestName?: string): string {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'deepsea-test-file'), 'x');
  if (manifestName !== undefined) {
    const m: BackupManifest = { version: 1, at: new Date(0).toISOString(), name: manifestName, dbUserVersion: 1, files: [] };
    writeFileSync(path.join(dir, MANIFEST_FILE), JSON.stringify(m));
  }
  return dir;
}

describe('备份目录的清理只碰本程序写的东西', () => {
  test('保留天数的清理：没有清单、清单的 name 和目录名不同、清单读不了的同名形状目录都不删，正式备份照删', () => {
    const root = makeTempDir('backup-prune');
    const now = Date.now();
    const old = (d: number): string => backupName(now - d * DAY_MS);
    const real = old(30);
    dirWith(root, real, real);
    const noManifest = old(31);
    dirWith(root, noManifest);
    const otherName = old(32);
    dirWith(root, otherName, old(33));
    const badJson = old(34);
    dirWith(root, badJson);
    writeFileSync(path.join(root, badJson, MANIFEST_FILE), '{not json');
    const keep = backupName(now);
    dirWith(root, keep, keep);

    const removed = pruneBackups(root, 14, keep, now);
    expect(removed).toEqual([real]);
    expect(existsSync(path.join(root, real))).toBe(false);
    for (const n of [noManifest, otherName, badJson, keep]) expect(existsSync(path.join(root, n)), n).toBe(true);
  });

  test('临时目录清理：只删 runBackup 建的 .tmp-<名字>-<8 位十六进制>，别的 .tmp- 开头的目录不动', () => {
    const root = makeTempDir('backup-tmp');
    const own = `.tmp-${backupName(Date.now())}-0123abcd`;
    dirWith(root, own);
    const others = ['.tmp-photos', `.tmp-${backupName(Date.now())}-deeptest`, `.tmp-${backupName(Date.now())}-0123abcd-x`, '.tmp-2026-13-01_0300-0123abcd'];
    for (const n of others) dirWith(root, n);

    expect(cleanTempDirs(root)).toEqual([own]);
    expect(existsSync(path.join(root, own))).toBe(false);
    for (const n of others) expect(existsSync(path.join(root, n)), n).toBe(true);
  });
});
