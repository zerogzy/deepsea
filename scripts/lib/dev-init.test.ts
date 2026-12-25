// dev-init 生成的文件（tasks 4.1）：证书能用、token 和哈希对得上、文件都在 .gitignore 范围内。
import { spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { loadConfig } from '../../manager/src/config.ts';
import { tokenMatches } from '../../manager/src/tokens.ts';
import { makeTempDir, PID_FILE } from '../../packages/test-kit/src/index.ts';
import { DEV_INIT_FILES, DevInitError, devInit } from './dev-init.ts';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SCRIPT = fileURLToPath(new URL('../dev-init.ts', import.meta.url));

describe('devInit', () => {
  test('写出全部文件，manager.json 能被管理端读取，哈希和 token 文件对得上', async () => {
    const dir = makeTempDir('devinit');
    await devInit({ dir, extraHosts: ['deepsea-host.mshome.net'] });
    expect(readdirSync(dir).filter((f) => f !== PID_FILE).sort()).toEqual([...DEV_INIT_FILES].sort());

    const config = loadConfig(path.join(dir, 'manager.json'));
    const agentToken = readFileSync(path.join(dir, 'agent.token'), 'utf8').trim();
    const clientToken = readFileSync(path.join(dir, 'client.token'), 'utf8').trim();
    expect(tokenMatches(agentToken, config.agents[0]!.tokenSha256)).toBe(true);
    expect(tokenMatches(clientToken, config.clients[0]!.tokenSha256)).toBe(true);
    expect(config.clients[0]!.agentId).toBe(config.agents[0]!.id);
    expect(config.tls.cert).toBe(path.join(dir, 'server.crt'));

    // manager.json 里没有明文 token
    const raw = readFileSync(path.join(dir, 'manager.json'), 'utf8');
    expect(raw).not.toContain(agentToken);
    expect(raw).not.toContain(clientToken);
  });

  test('服务器证书由生成的 CA 签发，SAN 包含 localhost、127.0.0.1 和额外的主机名', async () => {
    const dir = makeTempDir('devinit');
    await devInit({ dir, extraHosts: ['deepsea-host.mshome.net', '172.20.0.1'] });
    const ca = new X509Certificate(readFileSync(path.join(dir, 'ca.crt')));
    const cert = new X509Certificate(readFileSync(path.join(dir, 'server.crt')));
    expect(cert.checkIssued(ca)).toBe(true);
    expect(cert.verify(ca.publicKey)).toBe(true);
    expect(cert.checkHost('localhost')).toBe('localhost');
    expect(cert.checkHost('deepsea-host.mshome.net')).toBe('deepsea-host.mshome.net');
    expect(cert.checkIP('127.0.0.1')).toBe('127.0.0.1');
    expect(cert.checkIP('172.20.0.1')).toBe('172.20.0.1');
  });

  test('已有文件时不覆盖，加 force 才覆盖', async () => {
    const dir = makeTempDir('devinit');
    writeFileSync(path.join(dir, 'agent.token'), 'keep\n');
    await expect(devInit({ dir })).rejects.toThrow(DevInitError);
    expect(readFileSync(path.join(dir, 'agent.token'), 'utf8')).toBe('keep\n');
    expect(readdirSync(dir).filter((f) => f !== PID_FILE)).toEqual(['agent.token']);
    await devInit({ dir, force: true });
    expect(readFileSync(path.join(dir, 'agent.token'), 'utf8')).not.toBe('keep\n');
  });

  test('默认输出目录 .dev/ 下的每个文件都被 .gitignore 忽略', () => {
    const paths = DEV_INIT_FILES.map((f) => `.dev/${f}`);
    // --no-index：不管文件在不在、有没有被跟踪，只按忽略规则判断；每个被忽略的路径各输出一行
    const r = spawnSync('git', ['check-ignore', '--no-index', ...paths], { cwd: REPO_ROOT, encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout.trim().split(/\r?\n/).sort()).toEqual([...paths].sort());
  });
});

describe('scripts/dev-init.ts 命令行', () => {
  const run = (args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });

  test('--dir 下生成文件，输出里没有 token', () => {
    const dir = makeTempDir('devinit');
    const r = run(['--dir', dir, '--host', 'deepsea-host.mshome.net', '--port', '9443']);
    expect(r.status).toBe(0);
    const token = readFileSync(path.join(dir, 'agent.token'), 'utf8').trim();
    expect(r.stdout + r.stderr).not.toContain(token);
    expect(loadConfig(path.join(dir, 'manager.json')).listen.port).toBe(9443);
  });

  test.each([[['--host']], [['--port', 'abc']], [['--port', '70000']], [['--bogus']], [['--dir', '--force']]])(
    '参数不对时退出码 2：%j',
    (args) => {
      expect(run(args).status).toBe(2);
    },
  );

  test('已有文件时退出码 2，不覆盖', () => {
    const dir = makeTempDir('devinit');
    writeFileSync(path.join(dir, 'manager.json'), '{}');
    const r = run(['--dir', dir]);
    expect(r.status).toBe(2);
    expect(readFileSync(path.join(dir, 'manager.json'), 'utf8')).toBe('{}');
  });
});
