// 中转端配置读取。token 都是假的。
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { makeTempDir } from '../../packages/test-kit/src/index.ts';
import { AgentConfigError, loadAgentConfig, parseAgentConfig } from '../src/config.ts';

const FAKE_TOKEN = 'FAKE-AGENT-TOKEN-123';
const PEM = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';

function dirWithFiles(token = `${FAKE_TOKEN}\n`): string {
  const dir = makeTempDir('agentcfg');
  writeFileSync(path.join(dir, 'ca.crt'), PEM);
  writeFileSync(path.join(dir, 'agent.token'), token);
  return dir;
}

const base = () => ({ managerUrl: 'wss://host.example:8443/agent', ca: 'ca.crt', tokenFile: 'agent.token' });

function err(fn: () => unknown): AgentConfigError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(AgentConfigError);
    return e as AgentConfigError;
  }
  throw new Error('没有抛错');
}

describe('parseAgentConfig', () => {
  test('读出 CA 和 token，相对路径相对配置目录，默认值补全', () => {
    const dir = dirWithFiles();
    const c = parseAgentConfig({ ...base(), claudePath: 'bin/claude' }, dir);
    expect(c.ca).toBe(PEM);
    expect(c.token).toBe(FAKE_TOKEN);
    expect(c.claudePath).toBe(path.join(dir, 'bin', 'claude'));
    expect(c.shell).toBe(path.resolve(dir, '/bin/bash'));
    expect(c.heartbeat).toEqual({ intervalMs: 15_000, timeoutMs: 30_000 });
    expect(c.eventBufferSize).toBe(10_000);
    expect(c.reclaim).toEqual({ idleMs: 1_800_000, unattendedMs: 86_400_000 });
    expect(c.managerUrl).toBe('wss://host.example:8443/agent');
  });

  test('reclaim：只给一项时另一项取默认值；0 和 2^31−1 都接受', () => {
    const dir = dirWithFiles();
    expect(parseAgentConfig({ ...base(), reclaim: { idleMs: 0 } }, dir).reclaim).toEqual({ idleMs: 0, unattendedMs: 86_400_000 });
    expect(parseAgentConfig({ ...base(), reclaim: { unattendedMs: 2 ** 31 - 1 } }, dir).reclaim).toEqual({
      idleMs: 1_800_000,
      unattendedMs: 2 ** 31 - 1,
    });
    expect(parseAgentConfig({ ...base(), reclaim: {} }, dir).reclaim).toEqual({ idleMs: 1_800_000, unattendedMs: 86_400_000 });
  });

  test.each([
    ['idleMs 为负数', { idleMs: -1 }, 'reclaim.idleMs', '-1'],
    ['idleMs 为小数', { idleMs: 1.5 }, 'reclaim.idleMs', '1.5'],
    ['unattendedMs 超过 2147483647', { unattendedMs: 2 ** 31 }, 'reclaim.unattendedMs', '2147483648'],
    ['unattendedMs 不是数', { unattendedMs: '60000' }, 'reclaim.unattendedMs', '60000'],
    ['多余的键', { idleMs: 1000, idle: 5 }, 'reclaim', 'idle:'],
  ])('reclaim 拒绝：%s，错误信息只写字段路径', (_n, reclaim, field, value) => {
    const e = err(() => parseAgentConfig({ ...base(), reclaim }, dirWithFiles()));
    expect(e.message).toContain(field);
    expect(e.message).not.toContain(value);
  });

  test('不配 claudePath 时为 undefined', () => {
    expect(parseAgentConfig(base(), dirWithFiles()).claudePath).toBeUndefined();
  });

  test('claudeConfigDir：可省略；给了必须是绝对路径，错误信息不回显路径（p2-manager 决策 15）', () => {
    const dir = dirWithFiles();
    expect(parseAgentConfig(base(), dir).claudeConfigDir).toBeUndefined();
    const abs = path.join(dir, 'claude-config');
    expect(parseAgentConfig({ ...base(), claudeConfigDir: abs }, dir).claudeConfigDir).toBe(path.normalize(abs));
    const e = err(() => parseAgentConfig({ ...base(), claudeConfigDir: 'rel-deepsea-dir' }, dir));
    expect(e.message).toContain('claudeConfigDir');
    expect(e.message).not.toContain('rel-deepsea-dir');
    expect(err(() => parseAgentConfig({ ...base(), claudeConfigDir: '' }, dir)).message).toContain('claudeConfigDir');
  });

  test.each([
    ['ws:// 地址', { managerUrl: 'ws://host:8443/agent' }],
    ['https 地址', { managerUrl: 'https://host:8443/agent' }],
    ['路径不是 /agent', { managerUrl: 'wss://host:8443/client' }],
    ['地址里带用户名密码', { managerUrl: 'wss://u:p@host:8443/agent' }],
    ['不是 URL', { managerUrl: 'not a url' }],
    ['多余的键', { extra: 1 }],
    ['eventBufferSize 为 0', { eventBufferSize: 0 }],
    ['CA 文件不存在', { ca: 'missing.crt' }],
    ['CA 文件不是证书', { ca: 'agent.token' }],
  ])('拒绝：%s', (_n, over) => {
    err(() => parseAgentConfig({ ...base(), ...over }, dirWithFiles()));
  });

  test('token 文件为空或含空白时拒绝，错误信息里没有 token', () => {
    err(() => parseAgentConfig(base(), dirWithFiles('\n')));
    const e = err(() => parseAgentConfig(base(), dirWithFiles(`${FAKE_TOKEN} extra\n`)));
    expect(e.message).not.toContain(FAKE_TOKEN);
  });
});

describe('loadAgentConfig', () => {
  test('从文件读取', () => {
    const dir = dirWithFiles();
    const file = path.join(dir, 'agent.json');
    writeFileSync(file, JSON.stringify(base()));
    expect(loadAgentConfig(file).token).toBe(FAKE_TOKEN);
  });

  test('不是 JSON 时抛 AgentConfigError', () => {
    const dir = dirWithFiles();
    const file = path.join(dir, 'agent.json');
    writeFileSync(file, '{');
    err(() => loadAgentConfig(file));
  });
});

describe('heartbeat（design.md 决策 13）', () => {
  test('timeoutMs 大于 intervalMs 时通过；不大于、intervalMs 超过 2^31−1 时拒绝', () => {
    const dir = dirWithFiles();
    expect(parseAgentConfig({ ...base(), heartbeat: { intervalMs: 100, timeoutMs: 101 } }, dir).heartbeat).toEqual({ intervalMs: 100, timeoutMs: 101 });
    for (const hb of [
      { intervalMs: 100, timeoutMs: 100 },
      { intervalMs: 200, timeoutMs: 100 },
      { intervalMs: 2 ** 31, timeoutMs: 2 ** 32 },
    ]) {
      err(() => parseAgentConfig({ ...base(), heartbeat: hb }, dir));
    }
  });
});
