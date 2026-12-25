// 管理端配置的校验（design.md 决策 11）。哈希都是假值。
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { MAX_FRAME_BYTES } from '@deepsea/protocol';
import { describe, expect, test } from 'vitest';
import { makeTempDir } from '../../packages/test-kit/src/index.ts';
import { ConfigError, DEFAULT_HEARTBEAT, DEFAULT_LIMITS, loadConfig, parseConfig, validateHeartbeat, validateLimits } from '../src/config.ts';
import type { Limits } from '../src/config.ts';

const H1 = 'a'.repeat(64);
const H2 = 'b'.repeat(64);
const H3 = 'c'.repeat(64);
const BASE = path.resolve('/base');

function valid(): Record<string, unknown> {
  return {
    listen: { host: '127.0.0.1', port: 0 },
    tls: { cert: 'server.crt', key: 'server.key' },
    agents: [{ id: 'vm-a', tokenSha256: H1 }],
    clients: [{ name: 'cli', tokenSha256: H2, agentId: 'vm-a' }],
  };
}

function errorOf(fn: () => unknown): ConfigError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return err as ConfigError;
  }
  throw new Error('没有抛错');
}

describe('parseConfig', () => {
  test('合法配置：tls 路径按 baseDir 解析成绝对路径，limits 和 heartbeat 用默认值', () => {
    const c = parseConfig(valid(), BASE);
    expect(c.tls).toEqual({ cert: path.join(BASE, 'server.crt'), key: path.join(BASE, 'server.key') });
    expect(c.limits).toEqual(DEFAULT_LIMITS);
    expect(c.heartbeat).toEqual(DEFAULT_HEARTBEAT);
    expect(c.agents).toEqual([{ id: 'vm-a', tokenSha256: H1 }]);
  });

  test('默认值是拷贝，改了不影响下一次', () => {
    parseConfig(valid(), BASE).limits.client.framesBurst = 1;
    expect(parseConfig(valid(), BASE).limits.client.framesBurst).toBe(DEFAULT_LIMITS.client.framesBurst);
  });

  test('tls 写绝对路径时原样保留', () => {
    const abs = path.resolve('/etc/deepsea/server.crt');
    const v = valid();
    v.tls = { cert: abs, key: 'k' };
    expect(parseConfig(v, BASE).tls.cert).toBe(abs);
  });

  test('配置里的 limits 和 heartbeat 生效', () => {
    const v = valid();
    const limits = structuredClone(DEFAULT_LIMITS);
    limits.client.framesPerSec = 5;
    v.limits = limits;
    v.heartbeat = { intervalMs: 50, timeoutMs: 100 };
    const c = parseConfig(v, BASE);
    expect(c.limits.client.framesPerSec).toBe(5);
    expect(c.heartbeat).toEqual({ intervalMs: 50, timeoutMs: 100 });
  });

  test.each([
    ['多余的键', (v: any) => (v.extra = 1)],
    ['端口越界', (v: any) => (v.listen.port = 70000)],
    ['端口不是整数', (v: any) => (v.listen.port = 1.5)],
    ['哈希是大写', (v: any) => (v.agents[0].tokenSha256 = H1.toUpperCase())],
    ['哈希长度不对', (v: any) => (v.agents[0].tokenSha256 = 'a'.repeat(63))],
    ['中转端 id 含换行', (v: any) => (v.agents[0].id = 'vm\na')],
    ['客户端绑定不存在的中转端', (v: any) => (v.clients[0].agentId = 'vm-b')],
    ['中转端 id 重复', (v: any) => v.agents.push({ id: 'vm-a', tokenSha256: H3 })],
    ['客户端名字重复', (v: any) => v.clients.push({ name: 'cli', tokenSha256: H3, agentId: 'vm-a' })],
    ['两台中转端同一个哈希', (v: any) => v.agents.push({ id: 'vm-b', tokenSha256: H1 })],
    ['中转端和客户端同一个哈希', (v: any) => (v.clients[0].tokenSha256 = H1)],
    ['缺 tls', (v: any) => delete v.tls],
    ['heartbeat 为 0', (v: any) => (v.heartbeat = { intervalMs: 0, timeoutMs: 1 })],
  ])('拒绝：%s', (_name, mutate) => {
    const v = valid();
    mutate(v);
    errorOf(() => parseConfig(v, BASE));
  });

  test('错误信息只写字段路径，不回显值', () => {
    const v = valid();
    (v.agents as any)[0].tokenSha256 = 'SECRET-LOOKING-VALUE';
    const err = errorOf(() => parseConfig(v, BASE));
    expect(err.message).toContain('agents.0.tokenSha256');
    expect(err.message).not.toContain('SECRET-LOOKING-VALUE');
  });
});

describe('validateLimits（design.md 决策 11 的启动校验）', () => {
  const limits = (): Limits => structuredClone(DEFAULT_LIMITS);

  test('默认值通过', () => {
    expect(() => validateLimits(limits())).not.toThrow();
  });

  test('字节的最大积累量正好等于 MAX_FRAME_BYTES 时通过，少 1 字节就拒绝', () => {
    const l = limits();
    l.agent.bytesBurst = MAX_FRAME_BYTES;
    expect(() => validateLimits(l)).not.toThrow();
    l.agent.bytesBurst = MAX_FRAME_BYTES - 1;
    expect(() => validateLimits(l)).toThrow(ConfigError);
  });

  test('帧数的最大积累量正好为 1 时通过，小于 1 拒绝', () => {
    const l = limits();
    l.client.framesBurst = 1;
    expect(() => validateLimits(l)).not.toThrow();
    l.client.framesBurst = 0.5;
    expect(() => validateLimits(l)).toThrow(ConfigError);
  });

  test.each(['bytesPerSec', 'framesPerSec'] as const)('%s 为 0、负数、NaN、Infinity 都拒绝', (k) => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      for (const side of ['client', 'agent'] as const) {
        const l = limits();
        l[side][k] = bad;
        expect(() => validateLimits(l)).toThrow(ConfigError);
      }
    }
  });

  test('parseConfig 也做这项校验', () => {
    const v = valid();
    const l = limits();
    l.client.bytesBurst = 1024;
    v.limits = l;
    errorOf(() => parseConfig(v, BASE));
  });
});

describe('limits.client.maxConnections', () => {
  const withLimits = (client: Record<string, unknown>) => {
    const v = valid();
    const { maxConnections: _omit, ...rate } = DEFAULT_LIMITS.client;
    void _omit;
    v.limits = { client: { ...rate, ...client }, agent: DEFAULT_LIMITS.agent };
    return v;
  };

  test('默认 8；配置里省略时取默认值；写了就用写的', () => {
    expect(DEFAULT_LIMITS.client.maxConnections).toBe(8);
    expect(parseConfig(withLimits({}), BASE).limits.client.maxConnections).toBe(8);
    expect(parseConfig(withLimits({ maxConnections: 2 }), BASE).limits.client.maxConnections).toBe(2);
  });

  test.each([0, -1, 1.5, Number.NaN])('%s 拒绝启动', (n) => {
    expect(() => parseConfig(withLimits({ maxConnections: n }), BASE)).toThrow(ConfigError);
  });

  test('中转端一侧没有这个配置项', () => {
    const v = withLimits({});
    (v.limits as { agent: Record<string, unknown> }).agent = { ...DEFAULT_LIMITS.agent, maxConnections: 2 };
    expect(() => parseConfig(v, BASE)).toThrow(ConfigError);
  });

  test('validateLimits 也校验它', () => {
    const l = structuredClone(DEFAULT_LIMITS);
    l.client.maxConnections = 0;
    expect(() => validateLimits(l)).toThrow(ConfigError);
  });
});

describe('heartbeat（design.md 决策 13）', () => {
  const withHb = (hb: object) => ({ ...valid(), heartbeat: hb });

  test('timeoutMs 大于 intervalMs 时通过', () => {
    expect(parseConfig(withHb({ intervalMs: 100, timeoutMs: 101 }), BASE).heartbeat).toEqual({ intervalMs: 100, timeoutMs: 101 });
    expect(() => validateHeartbeat(DEFAULT_HEARTBEAT)).not.toThrow();
  });

  test.each([
    [100, 100],
    [200, 100],
    [2 ** 31, 2 ** 32],
  ])('intervalMs %s、timeoutMs %s 拒绝启动', (intervalMs, timeoutMs) => {
    expect(() => parseConfig(withHb({ intervalMs, timeoutMs }), BASE)).toThrow(ConfigError);
  });
});

describe('loadConfig', () => {
  test('相对路径相对配置文件所在目录', () => {
    const dir = makeTempDir('mgrcfg');
    const file = path.join(dir, 'manager.json');
    writeFileSync(file, JSON.stringify(valid()));
    expect(loadConfig(file).tls.key).toBe(path.join(dir, 'server.key'));
  });

  test('不是 JSON、文件不存在都抛 ConfigError', () => {
    const dir = makeTempDir('mgrcfg');
    const file = path.join(dir, 'manager.json');
    writeFileSync(file, '{');
    errorOf(() => loadConfig(file));
    errorOf(() => loadConfig(path.join(dir, 'missing.json')));
  });
});
