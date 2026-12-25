import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { GITLEAKS_ARGS, gitleaksPackage, scanSecrets, sha256Hex } from './scan-secrets.ts';
import type { ScanDeps } from './scan-secrets.ts';

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'deepsea-test-scan-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const FAKE_ARCHIVE = new TextEncoder().encode('假的压缩包');

function makeDeps(over: Partial<ScanDeps> & { sha?: string } = {}): ScanDeps & { runs: string[][] } {
  const runs: string[][] = [];
  const pkg = gitleaksPackage('linux', 'x64');
  const deps: ScanDeps & { runs: string[][] } = {
    platform: 'linux',
    arch: 'x64',
    toolsDir: path.join(root, 'tools'),
    repoRoot: root,
    // 假下载：返回的内容的 SHA-256 与写死的不同，所以默认会被校验和拦下。
    download: async () => FAKE_ARCHIVE,
    extract: (_archive, dest) => writeFileSync(path.join(dest, pkg.binary), 'fake'),
    run: (_bin, args) => {
      runs.push(args);
      return 0;
    },
    log: () => {},
    runs,
    ...over,
  };
  return deps;
}

describe('凭据扫描', () => {
  test('校验和不对：非 0 退出，不解压、不运行 gitleaks', async () => {
    let extracted = false;
    const deps = makeDeps({
      extract: () => {
        extracted = true;
      },
    });
    expect(sha256Hex(FAKE_ARCHIVE)).not.toBe(gitleaksPackage('linux', 'x64').sha256);
    expect(await scanSecrets(deps)).not.toBe(0);
    expect(extracted).toBe(false);
    expect(deps.runs).toEqual([]);
    expect(existsSync(path.join(root, 'tools', 'gitleaks-8.30.1'))).toBe(false);
  });

  test('校验和对：解压、安装到 gitleaks-<版本> 目录、清掉临时目录，然后运行并退出 0', async () => {
    const deps = makeDeps({ expectedSha256: sha256Hex(FAKE_ARCHIVE) });
    expect(await scanSecrets(deps)).toBe(0);
    const pkg = gitleaksPackage('linux', 'x64');
    expect(existsSync(path.join(root, 'tools', 'gitleaks-8.30.1', pkg.binary))).toBe(true);
    expect(readdirSync(path.join(root, 'tools'))).toEqual(['gitleaks-8.30.1']);
    expect(deps.runs).toEqual([GITLEAKS_ARGS]);
  });

  test('下载失败：非 0 退出，不运行 gitleaks', async () => {
    const deps = makeDeps({
      download: async () => {
        throw new Error('网络不通');
      },
    });
    expect(await scanSecrets(deps)).not.toBe(0);
    expect(deps.runs).toEqual([]);
  });

  test('没有这个平台的包：非 0 退出', async () => {
    const deps = makeDeps({ platform: 'darwin' });
    expect(await scanSecrets(deps)).not.toBe(0);
    expect(deps.runs).toEqual([]);
  });

  test('gitleaks 有发现（退出码 1）：非 0 退出', async () => {
    const deps = makeDeps();
    // 让校验通过：假下载返回内容的哈希对不上写死的值，所以预先放好"已安装"的假 gitleaks。
    const pkg = gitleaksPackage('linux', 'x64');
    const dir = path.join(root, 'tools', 'gitleaks-8.30.1');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, pkg.binary), 'fake');
    deps.run = (_bin, args) => {
      deps.runs.push(args);
      return 1;
    };
    expect(await scanSecrets(deps)).toBe(1);
    expect(deps.runs).toEqual([GITLEAKS_ARGS]);
  });

  test('gitleaks 无法启动：非 0 退出', async () => {
    const deps = makeDeps();
    const pkg = gitleaksPackage('linux', 'x64');
    const dir = path.join(root, 'tools', 'gitleaks-8.30.1');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, pkg.binary), 'fake');
    deps.run = () => {
      throw new Error('spawn ENOENT');
    };
    expect(await scanSecrets(deps)).not.toBe(0);
  });

  test('没有发现：退出 0；命令带 --redact 和 --log-opts=--all', async () => {
    const deps = makeDeps();
    const pkg = gitleaksPackage('linux', 'x64');
    const dir = path.join(root, 'tools', 'gitleaks-8.30.1');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, pkg.binary), 'fake');
    expect(await scanSecrets(deps)).toBe(0);
    expect(deps.runs).toHaveLength(1);
    expect(deps.runs[0]).toContain('--redact');
    expect(deps.runs[0]).toContain('--log-opts=--all');
  });
});
