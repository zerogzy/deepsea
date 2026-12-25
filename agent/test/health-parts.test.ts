// 健康信息各部分的单元测试（p2-manager tasks 12.5）：`claude mcp list` 的解析、额度失败的四种原因、
// 假 token 不进错误信息和日志、auth status 的退出码规则、/proc/meminfo 的解析、childEnv。
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MAX_CONNECTOR_NAME_LENGTH, MAX_CONNECTORS } from '@deepsea/protocol';
import { createCliReplay, loadCliRecording, makeTempDir } from '../../packages/test-kit/src/index.ts';
import { buildChildEnv, CONNECTOR_SWITCH, resolveClaudeConfigDir, withoutConnectorSwitch } from '../src/child-env.ts';
import { parseConnectors } from '../src/connectors.ts';
import { HealthMonitor, parseAuthStatus, parseMeminfo } from '../src/health.ts';
import { checkQuota, mapWindow, QUOTA_URL } from '../src/quota.ts';
import type { QuotaFetch } from '../src/quota.ts';

const FAKE_TOKEN = 'deepsea-test-oauth-token';

function configDirWith(content: string | undefined): string {
  const dir = makeTempDir('claude-config');
  mkdirSync(dir, { recursive: true });
  if (content !== undefined) writeFileSync(path.join(dir, '.credentials.json'), content);
  return dir;
}

const goodCreds = JSON.stringify({ claudeAiOauth: { accessToken: FAKE_TOKEN, refreshToken: 'deepsea-test-refresh' } });

const respond =
  (status: number, body: unknown): QuotaFetch =>
  async () => ({ status, json: async () => body });

describe('parseConnectors', () => {
  it('只取 claude.ai 开头的行，名字到第一个冒号为止', () => {
    const out = [
      'Checking MCP server health...',
      '',
      'claude.ai DeepSea Test Docs: https://example.invalid/mcp - ✔ Connected',
      'plugin:deepsea-test:hex: https://example.invalid - ! Needs authentication',
      'claude.ai Gmail: https://example.invalid/gmail - ✔ Connected',
      'local-thing: node server.js - ✗ Failed to connect',
    ].join('\n');
    expect(parseConnectors(out)).toEqual(['claude.ai DeepSea Test Docs', 'claude.ai Gmail']);
  });

  it('名字里有冒号时截到第一个冒号', () => {
    expect(parseConnectors('claude.ai Foo: Bar: https://example.invalid - ✔ Connected\r\n')).toEqual(['claude.ai Foo']);
  });

  it('空输出、没有连接器的输出得到空列表', () => {
    expect(parseConnectors('')).toEqual([]);
    expect(parseConnectors('No MCP servers configured. Use `claude mcp add` to add a server.\n')).toEqual([]);
  });

  it('行中间出现 claude.ai 不算；只有前缀没有名字的不算；重复的只记一次', () => {
    expect(parseConnectors('my claude.ai thing: x\nclaude.ai : x\nclaude.ai A: 1\nclaude.ai A: 2')).toEqual(['claude.ai A']);
  });

  it('名字超过协议上限的跳过，最多取协议允许的个数（第 1 轮审查 C2：结果要过得了管理端的校验）', () => {
    const okName = `claude.ai ${'n'.repeat(MAX_CONNECTOR_NAME_LENGTH - 'claude.ai '.length)}`;
    const longName = `${okName}x`;
    expect(parseConnectors(`${longName}: x\n${okName}: y\n`)).toEqual([okName]);
    const many = Array.from({ length: MAX_CONNECTORS + 5 }, (_, i) => `claude.ai C${i}: x`).join('\n');
    const names = parseConnectors(many);
    expect(names).toHaveLength(MAX_CONNECTORS);
    expect(names[MAX_CONNECTORS - 1]).toBe(`claude.ai C${MAX_CONNECTORS - 1}`);
  });
});

describe('checkQuota', () => {
  it('成功：映射两个窗口，请求发往固定地址、带 Bearer 头', async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchQuota: QuotaFetch = async (url, init) => {
      seen.push({ url, headers: init.headers });
      return { status: 200, json: async () => ({ five_hour: { utilization: 42, resets_at: '2026-12-23T16:20:00+00:00' }, seven_day: { utilization: 10, resets_at: null } }) };
    };
    const r = await checkQuota(configDirWith(goodCreds), fetchQuota);
    expect(r).toEqual({
      quota: { fiveHour: { percent: 42, resetsAt: '2026-12-23T16:20:00.000Z' }, sevenDay: { percent: 10, resetsAt: null } },
      quotaError: null,
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(QUOTA_URL);
    expect(seen[0]!.headers.Authorization).toBe(`Bearer ${FAKE_TOKEN}`);
  });

  it('401、403 → unauthorized', async () => {
    const dir = configDirWith(goodCreds);
    expect(await checkQuota(dir, respond(401, {}))).toEqual({ quota: null, quotaError: 'unauthorized' });
    expect(await checkQuota(dir, respond(403, {}))).toEqual({ quota: null, quotaError: 'unauthorized' });
  });

  it('没有凭据文件、文件损坏、没有 token → no_credentials，且不发请求', async () => {
    let calls = 0;
    const fetchQuota: QuotaFetch = async () => {
      calls++;
      return { status: 200, json: async () => ({}) };
    };
    for (const content of [undefined, '{not json', JSON.stringify({ claudeAiOauth: {} }), JSON.stringify({ claudeAiOauth: { accessToken: '' } })]) {
      expect(await checkQuota(configDirWith(content), fetchQuota)).toEqual({ quota: null, quotaError: 'no_credentials' });
    }
    expect(calls).toBe(0);
  });

  it('请求抛错、超时 → network', async () => {
    const dir = configDirWith(goodCreds);
    const throwing: QuotaFetch = async () => {
      throw new Error(`connect failed with ${FAKE_TOKEN}`);
    };
    expect(await checkQuota(dir, throwing)).toEqual({ quota: null, quotaError: 'network' });
    const hanging: QuotaFetch = (_url, init) =>
      new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
    expect(await checkQuota(dir, hanging, 20)).toEqual({ quota: null, quotaError: 'network' });
  });

  it('其他状态码、不是 JSON、缺窗口、百分比不合法 → bad_response', async () => {
    const dir = configDirWith(goodCreds);
    expect(await checkQuota(dir, respond(500, {}))).toEqual({ quota: null, quotaError: 'bad_response' });
    const notJson: QuotaFetch = async () => ({ status: 200, json: async () => Promise.reject(new SyntaxError('bad json')) });
    expect(await checkQuota(dir, notJson)).toEqual({ quota: null, quotaError: 'bad_response' });
    expect(await checkQuota(dir, respond(200, { five_hour: { utilization: 1 } }))).toEqual({ quota: null, quotaError: 'bad_response' });
    expect(await checkQuota(dir, respond(200, { five_hour: { utilization: -1 }, seven_day: { utilization: 1 } }))).toEqual({
      quota: null,
      quotaError: 'bad_response',
    });
    expect(await checkQuota(dir, respond(200, null))).toEqual({ quota: null, quotaError: 'bad_response' });
  });

  it('各种结果里都找不到 token', async () => {
    const dir = configDirWith(goodCreds);
    const cases: QuotaFetch[] = [
      respond(200, { five_hour: { utilization: 1 }, seven_day: { utilization: 2 } }),
      respond(401, { error: FAKE_TOKEN }),
      respond(500, { echo: FAKE_TOKEN }),
      async () => {
        throw new Error(FAKE_TOKEN);
      },
    ];
    for (const f of cases) expect(JSON.stringify(await checkQuota(dir, f))).not.toContain(FAKE_TOKEN);
    expect(JSON.stringify(await checkQuota(configDirWith(`{"claudeAiOauth":{"accessToken":"${FAKE_TOKEN}"`), cases[0]!))).not.toContain(FAKE_TOKEN);
  });
});

describe('mapWindow', () => {
  it('百分比依次取 utilization_precise、utilization、used_percentage', () => {
    expect(mapWindow({ utilization: 0, utilization_precise: 12.5, resets_at: null })).toEqual({ percent: 12.5, resetsAt: null });
    expect(mapWindow({ utilization: 5 })).toEqual({ percent: 5, resetsAt: null });
    expect(mapWindow({ used_percentage: 7 })).toEqual({ percent: 7, resetsAt: null });
    expect(mapWindow({ utilization: 'x' })).toBeNull();
  });

  // 第 1 轮审查 E2：录制里 utilization 为 0 是脱敏造成的；真实回应可能只有 utilization，要照常取它
  it('只有 utilization（没有 utilization_precise，或它为 null）：取 utilization', () => {
    expect(mapWindow({ utilization: 37, resets_at: '2026-12-23T16:20:00+00:00' })).toEqual({ percent: 37, resetsAt: '2026-12-23T16:20:00.000Z' });
    expect(mapWindow({ utilization: 37, utilization_precise: null, resets_at: null })).toEqual({ percent: 37, resetsAt: null });
    expect(mapWindow(null)).toBeNull();
  });

  it('重置时间：秒和毫秒的数字、ISO 字符串', () => {
    expect(mapWindow({ utilization: 1, resets_at: 1_800_000_000 })!.resetsAt).toBe(new Date(1_800_000_000_000).toISOString());
    expect(mapWindow({ utilization: 1, resets_at: 1_800_000_000_000 })!.resetsAt).toBe(new Date(1_800_000_000_000).toISOString());
    expect(mapWindow({ utilization: 1, resets_at: 'not a date' })!.resetsAt).toBeNull();
  });
});

describe('parseAuthStatus', () => {
  const loggedIn = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'deepsea-test@example.invalid', orgId: 'org', orgName: 'Org', subscriptionType: 'max', planTier: 'max_5x', loginExpiresAt: '2027-01-19T08:12:23.706Z' });

  it('退出码 0：取各项', () => {
    expect(parseAuthStatus(loggedIn, 0)).toEqual({
      loggedIn: true,
      authMethod: 'claude.ai',
      email: 'deepsea-test@example.invalid',
      orgId: 'org',
      orgName: 'Org',
      subscriptionType: 'max',
      planTier: 'max_5x',
      loginExpiresAt: '2027-01-19T08:12:23.706Z',
    });
  });

  it('退出码非 0：只认 loggedIn 为 false 的输出', () => {
    expect(parseAuthStatus(JSON.stringify({ loggedIn: false, authMethod: 'none', loginExpiresAt: null }), 1)).toMatchObject({ loggedIn: false, email: null });
    expect(parseAuthStatus(loggedIn, 1)).toBeNull();
    expect(parseAuthStatus(loggedIn, null)).toBeNull();
  });

  it('不是 JSON 对象或没有布尔 loggedIn → null', () => {
    expect(parseAuthStatus('oops', 0)).toBeNull();
    expect(parseAuthStatus('[]', 0)).toBeNull();
    expect(parseAuthStatus('{"loggedIn":"yes"}', 0)).toBeNull();
  });
});

describe('parseMeminfo', () => {
  it('取 MemTotal、MemAvailable 换成字节', () => {
    expect(parseMeminfo('MemTotal:       2048 kB\nMemFree:  10 kB\nMemAvailable:   1024 kB\n')).toEqual({ totalBytes: 2048 * 1024, availableBytes: 1024 * 1024 });
  });
  it('缺一项 → null', () => {
    expect(parseMeminfo('MemTotal: 2048 kB\n')).toBeNull();
  });
});

describe('HealthMonitor', () => {
  function monitor(fetchQuota: QuotaFetch, logs: unknown[], extra: Partial<ConstructorParameters<typeof HealthMonitor>[0]> = {}) {
    const cli = createCliReplay([loadCliRecording('mcp-list-connectors'), loadCliRecording('auth-status')]);
    const m = new HealthMonitor({
      spawnCli: cli.spawn,
      env: () => buildChildEnv({ PATH: '/bin' }),
      homeDir: makeTempDir('home'),
      claudeConfigDir: configDirWith(goodCreds),
      fetchQuota,
      background: false,
      readMemory: async () => ({ totalBytes: 100, availableBytes: 50 }),
      logger: {
        info: (e, f) => logs.push([e, f]),
        warn: (e, f) => logs.push([e, f]),
        error: (e, f) => logs.push([e, f]),
      },
      ...extra,
    });
    return { m, cli };
  }

  it('额度各种结果下，日志和健康信息里都找不到 token', async () => {
    const fetches: QuotaFetch[] = [
      respond(200, { five_hour: { utilization: 1 }, seven_day: { utilization: 2 } }),
      respond(401, { error: FAKE_TOKEN }),
      respond(200, `${FAKE_TOKEN}`),
      async () => {
        throw new Error(FAKE_TOKEN);
      },
    ];
    for (const f of fetches) {
      const logs: unknown[] = [];
      const { m } = monitor(f, logs);
      await m.refresh();
      const h = await m.health();
      m.close();
      expect(h.quotaCheckedAt).not.toBeNull();
      expect(JSON.stringify(h)).not.toContain(FAKE_TOKEN);
      expect(JSON.stringify(logs)).not.toContain(FAKE_TOKEN);
    }
  });

  it('background 为 false 时 start 不跑检查；refresh 跑完后连接器和额度随 health 返回', async () => {
    const logs: unknown[] = [];
    const { m, cli } = monitor(respond(200, { five_hour: { utilization: 1 }, seven_day: { utilization: 2 } }), logs);
    m.start();
    expect(cli.spawns).toHaveLength(0);
    const before = await m.health();
    expect(before.connectors).toBeNull();
    expect(before.quota).toBeNull();
    await Promise.all([m.refresh(), m.refresh()]);
    // 同时调两次只跑一轮
    expect(cli.spawns.filter((s) => s.args.join(' ') === 'mcp list')).toHaveLength(1);
    const mcp = cli.spawns.find((s) => s.args.join(' ') === 'mcp list')!;
    expect(mcp.env).toEqual({ PATH: '/bin' });
    const after = await m.health();
    expect(after.connectors).toEqual(['claude.ai Moor Test Docs', 'claude.ai Gmail']);
    expect(after.quota).toEqual({ fiveHour: { percent: 1, resetsAt: null }, sevenDay: { percent: 2, resetsAt: null } });
    m.close();
  });
});

describe('childEnv', () => {
  it('加上关掉连接器的变量和配置目录，不改原来的对象', () => {
    const base = { PATH: '/bin', CLAUDE_CONFIG_DIR: '/inherited' };
    const env = buildChildEnv(base, '/configured');
    expect(env).toEqual({ PATH: '/bin', CLAUDE_CONFIG_DIR: '/configured', [CONNECTOR_SWITCH]: 'false' });
    expect(base).toEqual({ PATH: '/bin', CLAUDE_CONFIG_DIR: '/inherited' });
    expect(buildChildEnv(base).CLAUDE_CONFIG_DIR).toBe('/inherited');
    const without = withoutConnectorSwitch(env);
    expect(CONNECTOR_SWITCH in without).toBe(false);
    expect(env[CONNECTOR_SWITCH]).toBe('false');
  });

  it('配置目录：配置的、继承的、~/.claude 依次', () => {
    expect(resolveClaudeConfigDir({ CLAUDE_CONFIG_DIR: '/inherited' }, '/configured', '/home/u')).toBe('/configured');
    expect(resolveClaudeConfigDir({ CLAUDE_CONFIG_DIR: '/inherited' }, undefined, '/home/u')).toBe('/inherited');
    expect(resolveClaudeConfigDir({ CLAUDE_CONFIG_DIR: '' }, undefined, '/home/u')).toBe(path.join('/home/u', '.claude'));
  });
});
