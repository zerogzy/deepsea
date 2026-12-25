// 沙箱 shell 和 startTestAgent 的沙箱 exec（p1c design.md 决策 14）。
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { loadRecording, makeTempDir, PLACEHOLDER_CLAUDE, sandboxShell, startTestAgent, startTestGateway, toPosixPath } from '../src/index.ts';
import type { TestAgent, TestGateway } from '../src/index.ts';

function run(dir: string, command: string): { status: number | null; stdout: string; stderr: string } {
  const sb = sandboxShell(dir);
  const r = spawnSync(sb.shell, [...sb.shellArgs, command], { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe('toPosixPath', () => {
  test('Windows 路径转成 Git Bash 的形式', () => {
    expect(toPosixPath('C:\\Users\\x\\deepsea-test-a', 'win32')).toBe('/c/Users/x/deepsea-test-a');
    expect(toPosixPath('d:/a/b/', 'win32')).toBe('/d/a/b');
    expect(toPosixPath('E:\\', 'win32')).toBe('/e');
  });

  test('不是绝对的 Windows 路径时报错', () => {
    expect(() => toPosixPath('relative\\x', 'win32')).toThrow();
    expect(() => toPosixPath('\\\\server\\share', 'win32')).toThrow();
  });

  test('其他平台原样返回', () => {
    expect(toPosixPath('/home/x', 'linux')).toBe('/home/x');
  });
});

describe('sandboxShell', () => {
  test('HOME、CLAUDE_CONFIG_DIR 和 ~ 都在沙箱里，PATH 里沙箱的 bin 排在原 PATH 前面', () => {
    const dir = makeTempDir('sandbox');
    const sb = sandboxShell(dir);
    const r = run(dir, 'cd ~ && pwd -W 2>/dev/null || pwd; echo "$CLAUDE_CONFIG_DIR"; c=$(command -v claude); cygpath -w "$c" 2>/dev/null || echo "$c"');
    expect(r.status).toBe(0);
    const [home, configDir, claude] = r.stdout.trim().split('\n');
    expect(path.resolve(home!)).toBe(sb.home);
    expect(path.resolve(configDir!)).toBe(sb.claudeConfigDir);
    // Git Bash 把系统临时目录挂在 /tmp，所以按 Windows 路径比较
    expect(path.resolve(claude!)).toBe(path.join(sb.bin, 'claude'));
  });

  test('默认放一个占位的 claude：以 2 退出并写明参数，不调用真实的 claude', () => {
    const dir = makeTempDir('sandbox');
    const sb = sandboxShell(dir);
    expect(readFileSync(path.join(sb.bin, 'claude'), 'utf8')).toBe(PLACEHOLDER_CLAUDE);
    const r = run(dir, 'claude --version');
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('no fake claude installed (args: --version)');
  });

  test('bin 里已有的 claude 不被占位的覆盖', () => {
    const dir = makeTempDir('sandbox');
    const first = sandboxShell(dir);
    writeFileSync(path.join(first.bin, 'claude'), '#!/bin/sh\necho fake-claude\n');
    sandboxShell(dir);
    expect(run(dir, 'claude').stdout).toBe('fake-claude\n');
  });
});

describe('startTestAgent 的沙箱 exec', () => {
  let gw: TestGateway | undefined;
  let agent: TestAgent | undefined;
  afterEach(async () => {
    await agent?.close();
    await gw?.close();
    agent = undefined;
    gw = undefined;
  });

  test('给出 sandbox 时 exec 的命令跑在沙箱里，fs 的家目录也是它', async () => {
    const dir = makeTempDir('sandbox');
    gw = await startTestGateway();
    agent = await startTestAgent(gw, { claude: loadRecording('single'), sandbox: dir });
    const client = await gw.connectClient('client-agent-a');
    client.send({ ch: 'rpc', id: 'r1', method: 'exec', params: { command: 'cd ~ && (pwd -W 2>/dev/null || pwd); claude; echo "code=$?"' } });
    const res = await client.next((f) => f.ch === 'rpc' && f.id === 'r1', 15_000);
    expect(res.error).toBeUndefined();
    const lines = String(res.result.stdout).trim().split('\n');
    expect(path.resolve(lines[0]!)).toBe(path.resolve(dir));
    expect(lines[1]).toBe('code=2');

    client.send({ ch: 'rpc', id: 'r2', method: 'fs.realpath', params: { path: '.' } });
    const real = await client.next((f) => f.ch === 'rpc' && f.id === 'r2');
    expect(real.error).toBeUndefined();
    expect(path.resolve(real.result.path)).toBe(path.resolve(dir));
  });
});
