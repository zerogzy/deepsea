// 单元测试：审计的打码和外泄检测（p2-manager 任务 13.4，design.md 决策 11）。凭据都是假的、只是格式对。
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { createFakeClock, makeTempDir } from '../../packages/test-kit/src/index.ts';
import { hasLeak, hasLeakDeep, LEAK_MERGE_MS, LeakAlerter, STREAM_TAIL_BYTES, StreamScanner } from '../src/audit/leak-detect.ts';
import {
  CLAUDE_MASK,
  isMcpAddJson,
  DEEPSEA_MASK,
  redactDeep,
  redactMcpStdin,
  redactText,
  UNPARSABLE_MASK,
  VALUE_MASK,
} from '../src/audit/redact.ts';
import { createLogger } from '../src/log.ts';
import { openStore } from '../src/store/index.ts';
import type { Store } from '../src/store/index.ts';

const B64 = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-';
const body = (n: number): string => B64.repeat(Math.ceil(n / B64.length)).slice(0, n);
const deepsea = (kind: string, n = 43): string => `deepsea_${kind}_${body(n)}`;
const claude = (mid: string, n = 60): string => `sk-ant-${mid}-${body(n)}`;
const OAT = claude('oat01');

describe('redactText：deepsea 凭据', () => {
  test.each(['at', 'rt', 'tk', 'as'])('deepsea_%s_ 加 43 个字符打码', (kind) => {
    const t = deepsea(kind);
    expect(redactText(`x ${t} y`)).toBe(`x ${DEEPSEA_MASK} y`);
  });

  test('形似的保持原文：别的前缀、少一个字符、大写前缀', () => {
    for (const t of [deepsea('xx'), deepsea('at', 42), `DEEPSEA_at_${body(43)}`, `deepsea_at${body(44)}`]) expect(redactText(t)).toBe(t);
  });

  test('同一段文本里的多个都打码', () => {
    expect(redactText(`${deepsea('at')},${deepsea('rt')}`)).toBe(`${DEEPSEA_MASK},${DEEPSEA_MASK}`);
  });
});

describe('redactText：Claude 凭据', () => {
  test.each(['oat01', 'ort01', 'api03', 'admin01', 'abc99', 'abcdefgh12'])('sk-ant-%s- 打码', (mid) => {
    expect(redactText(`token=${claude(mid)};`)).toBe(`token=${CLAUDE_MASK};`);
  });

  test('正文正好 20 个字符也打码', () => {
    expect(redactText(claude('oat01', 20))).toBe(CLAUDE_MASK);
  });

  test('形似的保持原文：19 个字符、字母不足 3 个或超过 8 个、没有数字、大写、少横线', () => {
    for (const t of [
      claude('oat01', 19),
      claude('ab01'),
      claude('abcdefghi01'),
      claude('oat'),
      claude('OAT01'),
      `sk-ant-oat01${body(40)}`,
      `sk_ant-oat01-${body(40)}`,
    ]) {
      expect(redactText(t)).toBe(t);
    }
  });

  test('快速判断的例外不放过真格式：凭据夹在长文本中间', () => {
    const long = `${'中文和别的字'.repeat(200)}${OAT}${'尾巴'.repeat(200)}`;
    expect(redactText(long)).not.toContain('sk-ant-oat01-');
    expect(redactText(long)).toContain(CLAUDE_MASK);
  });
});

describe('redactDeep', () => {
  // 第 1 轮审查 B9 改了这条：原来断言"键不动"，凭据放在对象的键里就原样进了审计；现在键也打码
  test('所有字符串值和对象的键都打码，原值不变', () => {
    const input = { a: OAT, b: [deepsea('tk'), 1, null, { c: `前${OAT}后` }], [OAT]: true, n: 3 };
    const copy = structuredClone(input);
    const out = redactDeep(input);
    expect(out).toEqual({ a: CLAUDE_MASK, b: [DEEPSEA_MASK, 1, null, { c: `前${CLAUDE_MASK}后` }], [CLAUDE_MASK]: true, n: 3 });
    expect(JSON.stringify(out)).not.toContain(OAT);
    expect(input).toEqual(copy);
  });

  test('键打码后撞名时加序号区分，值都留着；没打码的键原样（第 1 轮审查 B9）', () => {
    const t1 = deepsea('at');
    const t2 = deepsea('rt');
    const out = redactDeep({ [t1]: 1, [`x${t2}`]: { [t2]: 'v' }, [DEEPSEA_MASK]: 2, [`${DEEPSEA_MASK}#2`]: 3, plain: 4 });
    expect(out).toEqual({
      [DEEPSEA_MASK]: 1,
      [`x${DEEPSEA_MASK}`]: { [DEEPSEA_MASK]: 'v' },
      [`${DEEPSEA_MASK}#2`]: 2,
      [`${DEEPSEA_MASK}#2#2`]: 3,
      plain: 4,
    });
    expect(JSON.stringify(out)).not.toContain(t1);
    expect(JSON.stringify(out)).not.toContain(t2);
  });
});

describe('mcp add-json 的 stdin', () => {
  test('isMcpAddJson', () => {
    expect(isMcpAddJson('claude mcp add-json srv -')).toBe(true);
    expect(isMcpAddJson('claude  mcp \t add-json srv')).toBe(true);
    expect(isMcpAddJson('claude mcp add srv')).toBe(false);
    expect(isMcpAddJson('claude mcpadd-json srv')).toBe(false);
    expect(isMcpAddJson('echo add-json mcp')).toBe(false);
  });

  test('合法 JSON：env、headers 下每个值换成 [已打码]，其余字段保留', () => {
    const stdin = JSON.stringify({ type: 'http', url: 'https://example.invalid/mcp', env: { API: 'plain-secret', N: 1 }, headers: { Authorization: 'Bearer abc' } });
    expect(JSON.parse(redactMcpStdin(stdin))).toEqual({
      type: 'http',
      url: 'https://example.invalid/mcp',
      env: { API: VALUE_MASK, N: VALUE_MASK },
      headers: { Authorization: VALUE_MASK },
    });
  });

  test('env 里的值本身是 sk-ant- 格式：换成 [已打码]，不留原文', () => {
    const out = redactMcpStdin(JSON.stringify({ command: 'x', env: { TOKEN: OAT } }));
    expect(out).not.toContain('sk-ant-');
    expect(JSON.parse(out)).toEqual({ command: 'x', env: { TOKEN: VALUE_MASK } });
  });

  test('env、headers 不是对象时整个换成 [已打码]', () => {
    expect(JSON.parse(redactMcpStdin(JSON.stringify({ env: 'A=1', headers: ['x'] })))).toEqual({ env: VALUE_MASK, headers: VALUE_MASK });
  });

  test('解析不了、不是对象的整段省略', () => {
    for (const s of ['{"env":', 'not json', '[1,2]', '"str"', 'null', '42', '']) expect(redactMcpStdin(s)).toBe(UNPARSABLE_MASK);
  });

  test('JSON 里 env 之外的凭据：写入时整条记录的 redactDeep 仍会打码（不该被放过的反例）', () => {
    const stdin = redactMcpStdin(JSON.stringify({ command: 'srv', args: [`--key=${OAT}`] }));
    expect(stdin).toContain('sk-ant-oat01-');
    const record = redactDeep({ stdin: { text: stdin } });
    expect(JSON.stringify(record)).not.toContain('sk-ant-oat01-');
  });
});

describe('hasLeak', () => {
  test('Claude 凭据格式和字面的 .credentials.json', () => {
    expect(hasLeak(`x ${OAT}`)).toBe(true);
    expect(hasLeak('cat ~/.claude/.credentials.json')).toBe(true);
    expect(hasLeak(claude('api03', 20))).toBe(true);
  });

  test('形似的不算', () => {
    for (const t of ['credentials.json', '.credentials.jso', claude('oat01', 19), claude('OAT01'), deepsea('at'), '']) expect(hasLeak(t)).toBe(false);
  });

  test('hasLeakDeep 查值也查键', () => {
    expect(hasLeakDeep({ a: [{ b: OAT }] })).toBe(true);
    expect(hasLeakDeep({ '/root/.claude/.credentials.json': 1 })).toBe(true);
    expect(hasLeakDeep({ a: ['ok', 1, null, true] })).toBe(false);
    expect(hasLeakDeep(null)).toBe(false);
  });
});

describe('StreamScanner', () => {
  const asBytes = (s: string): Buffer => Buffer.from(s, 'latin1');

  test('凭据在两块之间的每一个位置切开都能查到', () => {
    const data = asBytes(`${'x'.repeat(100)}${OAT}${'y'.repeat(50)}`);
    const start = 100;
    for (let cut = start; cut <= start + OAT.length; cut++) {
      const s = new StreamScanner();
      const first = s.push(data.subarray(0, cut));
      const second = s.push(data.subarray(cut));
      expect(first || second, `切在 ${cut}`).toBe(true);
      expect(s.found).toBe(true);
    }
  });

  test('.credentials.json 在每个位置切开都能查到', () => {
    const data = asBytes(`open("/root/.claude/.credentials.json")`);
    for (let cut = 0; cut <= data.length; cut++) {
      const s = new StreamScanner();
      s.push(data.subarray(0, cut));
      s.push(data.subarray(cut));
      expect(s.found, `切在 ${cut}`).toBe(true);
    }
  });

  test('切成一个字节一块也能查到', () => {
    const s = new StreamScanner();
    for (const b of asBytes(`--${OAT}--`)) s.push(Uint8Array.of(b));
    expect(s.found).toBe(true);
  });

  test('前一块很长（超过尾巴长度）时，跨边界的凭据仍能查到', () => {
    const half = 30;
    const s = new StreamScanner();
    expect(s.push(asBytes(`${'z'.repeat(STREAM_TAIL_BYTES * 4)}${OAT.slice(0, half)}`))).toBe(false);
    expect(s.push(asBytes(OAT.slice(half)))).toBe(true);
  });

  test('二进制数据里的凭据（按 latin1）', () => {
    const s = new StreamScanner();
    const bin = Buffer.concat([Buffer.from([0xff, 0x00, 0xfe, 0x80]), Buffer.from(OAT.slice(0, 20))]);
    s.push(bin);
    expect(s.push(Buffer.concat([Buffer.from(OAT.slice(20)), Buffer.from([0x00, 0xc3])]))).toBe(true);
  });

  test('一个流只告警一次', () => {
    const s = new StreamScanner();
    expect(s.push(asBytes(OAT))).toBe(true);
    expect(s.push(asBytes(OAT))).toBe(false);
    expect(s.push(asBytes('.credentials.json'))).toBe(false);
    expect(s.found).toBe(true);
  });

  test('没有凭据的流不报', () => {
    const s = new StreamScanner();
    for (let i = 0; i < 20; i++) expect(s.push(asBytes(`sk-ant-oat01-${'a'.repeat(10)} credentials.json `))).toBe(false);
    expect(s.found).toBe(false);
  });

  test('subarray 的视图只查自己那一段', () => {
    const backing = asBytes(`${OAT}|clean-part`);
    const s = new StreamScanner();
    expect(s.push(backing.subarray(OAT.length))).toBe(false);
  });
});

describe('LeakAlerter', () => {
  const stores: Store[] = [];
  afterEach(() => {
    for (const s of stores.splice(0)) s.close();
  });
  const setup = () => {
    const store = openStore(path.join(makeTempDir('leak-unit'), 'deepsea.db'));
    stores.push(store);
    const clock = createFakeClock();
    const logs: string[] = [];
    return { store, clock, logs, leak: new LeakAlerter({ store, clock, logger: createLogger((l) => logs.push(l)) }) };
  };
  const leakAlerts = (store: Store) => store.alerts.list({ limit: 100, unresolvedOnly: false }).filter((a) => a.kind === 'credential_leak');

  test('第一次命中写一条告警：子账号、VM、来源、审计 ID', () => {
    const { store, leak, clock } = setup();
    leak.report({ vmId: null, subAccountId: 7, source: 'exec', auditId: 12 });
    const [a] = leakAlerts(store);
    expect(a).toMatchObject({ kind: 'credential_leak', subAccountId: 7, source: 'exec', at: clock.now(), detail: { count: 1, auditIds: [12] }, resolvedAt: null });
  });

  test('同一台 VM、同一来源 60 秒内合成一条，记次数和审计 ID', () => {
    const { store, leak, clock } = setup();
    leak.report({ vmId: null, subAccountId: 7, source: 'chat', auditId: 1 });
    clock.advance(LEAK_MERGE_MS - 1);
    leak.report({ vmId: null, subAccountId: 7, source: 'chat', auditId: 2 });
    leak.report({ vmId: null, subAccountId: 7, source: 'chat', auditId: null });
    const list = leakAlerts(store);
    expect(list).toHaveLength(1);
    expect(list[0]!.detail).toEqual({ count: 3, auditIds: [1, 2] });
  });

  test('超过 60 秒、来源不同、上一条已处理时都另起一条', () => {
    const { store, leak, clock } = setup();
    leak.report({ vmId: null, subAccountId: 7, source: 'chat', auditId: 1 });
    leak.report({ vmId: null, subAccountId: 7, source: 'download', auditId: 2 });
    expect(leakAlerts(store)).toHaveLength(2);
    clock.advance(LEAK_MERGE_MS);
    leak.report({ vmId: null, subAccountId: 7, source: 'chat', auditId: 3 });
    expect(leakAlerts(store)).toHaveLength(3);
    const latest = leakAlerts(store).find((a) => (a.detail as { auditIds: number[] }).auditIds[0] === 3)!;
    store.alerts.resolve(latest.id, clock.now());
    leak.report({ vmId: null, subAccountId: 7, source: 'chat', auditId: 4 });
    expect(leakAlerts(store)).toHaveLength(4);
  });

  test('日志里没有凭据原文', () => {
    const { leak, logs } = setup();
    leak.report({ vmId: null, subAccountId: 7, source: 'exec', auditId: 1 });
    expect(logs.join('\n')).not.toContain('sk-ant-');
    expect(logs.some((l) => l.includes('"credential_leak"'))).toBe(true);
  });
});
