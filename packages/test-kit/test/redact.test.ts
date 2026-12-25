// 录制脱敏的规则（design.md 决策 15）。下面的值都是编出来的假数据，不是真的凭据。
import { describe, expect, test } from 'vitest';
import {
  AccountFileError,
  filterTranscriptEntries,
  findSecrets,
  loadAccountValues,
  redactRecording,
  redactTranscript,
  Redactor,
  SIGN_IN_LINK_QUERY,
} from '../src/redact.ts';

const SESSION = '3f2b9c1e-7a4d-4e8b-9c0f-1a2b3c4d5e6f';
const ORG = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const EMAIL = 'someone.fake@example.org';
const TOKEN = 'sk-ant-oat01-AbCdEf0123456789GhIjKlMnOp';

function rec(dir: string, line: unknown): string {
  return JSON.stringify({ t: 1, dir, line: typeof line === 'string' ? line : JSON.stringify(line) });
}

/** 一份形状接近真实的录制：初始化响应带账号信息，后面的消息带会话 ID 和消息 ID。 */
const SAMPLE = [
  JSON.stringify({ kind: 'meta', format: 1, args: ['--resume', SESSION, '--output-format', 'stream-json'] }),
  rec('in', { type: 'control_request', request_id: 'req_1', request: { subtype: 'initialize' } }),
  rec('out', {
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: 'req_1',
      response: {
        account: { email: EMAIL, organization: `${EMAIL}'s Organization`, subscriptionType: 'max' },
        organizationUuid: ORG,
      },
    },
  }),
  rec('out', { type: 'system', subtype: 'init', session_id: SESSION, model: 'claude-opus-5-5' }),
  rec('out', {
    type: 'assistant',
    session_id: SESSION,
    message: { id: 'msg_01AbCdEfGhIjKlMnOpQrStUv12', content: [{ type: 'text', text: `token 是 ${TOKEN}\n下一行` }] },
  }),
  rec('err', `debug: auth header Bearer ${TOKEN} for ${EMAIL}`),
  JSON.stringify({ t: 9, kind: 'exit', code: 0, signal: null }),
].join('\n');

describe('redactRecording', () => {
  const out = redactRecording(SAMPLE);

  test('邮箱、组织 ID、会话 ID 和形似 token 的字符串都被替换', () => {
    for (const secret of [SESSION, ORG, EMAIL, TOKEN, 'AbCdEf0123456789GhIjKlMnOp', 'msg_01AbCdEfGhIjKlMnOpQrStUv12']) {
      expect(out).not.toContain(secret);
    }
    expect(findSecrets(out)).toEqual([]);
  });

  test('同一个值换成同一个占位符，回放时前后引用对得上', () => {
    const records = out.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    const meta = records[0] as { args: string[] };
    const init = JSON.parse(records[3]!.line as string) as { session_id: string };
    const assistant = JSON.parse(records[4]!.line as string) as { session_id: string };
    expect(meta.args[1]).toBe(init.session_id);
    expect(assistant.session_id).toBe(init.session_id);
    expect(init.session_id).toBe('00000000-0000-4000-8000-000000000001');
  });

  test('账号字段整个换掉；不敏感的字段和结构保持不变', () => {
    const records = out.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    const resp = JSON.parse(records[2]!.line as string) as {
      response: { request_id: string; response: { account: Record<string, string> } };
    };
    expect(resp.response.response.account).toEqual({
      email: 'redacted',
      organization: 'redacted',
      subscriptionType: 'max',
    });
    expect(resp.response.request_id).toBe('req_1');
    expect(records[6]).toEqual({ t: 9, kind: 'exit', code: 0, signal: null });
  });

  test('消息 ID 这类 token 保留前缀，正文里的换行等转义不被弄坏', () => {
    const records = out.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    const msg = JSON.parse(records[4]!.line as string) as {
      message: { id: string; content: { text: string }[] };
    };
    expect(msg.message.id).toMatch(/^msg_REDACTED_\d+$/);
    expect(msg.message.content[0]!.text).toMatch(/^token 是 sk-REDACTED_\d+\n下一行$/);
  });

  test('不是 JSON 的行（标准错误）按文本替换', () => {
    const records = out.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(records[5]!.line).toBe('debug: auth header Bearer REDACTED for redacted-email-1');
  });

  test('再脱敏一遍结果不变', () => {
    expect(redactRecording(out)).toBe(out);
  });

  test('记录本身不是 JSON 时报错', () => {
    expect(() => redactRecording('not json\n')).toThrow();
  });
});

describe('Redactor.text', () => {
  test('普通单词、路径、短 ID 和纯数字不被当成 token', () => {
    const r = new Redactor();
    const s = 'claude-agent-sdk-user-message-queue /home/deepsea/deepsea-vm/work req_1 1234567890123456789012345';
    expect(r.text(s)).toBe(s);
  });
});

describe('用量统计这类带数字的蛇形键名不算 token', () => {
  // 真实录制里 result 消息的 usage 有这类键名（任务 2.6 录制时发现被误报）。
  const KEYS = [
    'ephemeral_1h_input_tokens',
    'ephemeral_5m_input_tokens',
    'cache_creation_input_tokens_v2_total',
    'cacheCreationEphemeral1hInputTokens',
    'cacheReadInputTokens2Total',
    'claude-haiku-4-5-20251001',
  ];

  test('文本里不被替换', () => {
    const r = new Redactor();
    for (const k of KEYS) expect(r.text(k)).toBe(k);
  });

  test('findSecrets 不报', () => {
    expect(findSecrets(JSON.stringify(Object.fromEntries(KEYS.map((k) => [k, 1]))))).toEqual([]);
  });

  test('被 _ 或 - 分成几段的真 token 仍然算：有一段至少 16 个字符且同时有字母和数字', () => {
    const r = new Redactor();
    expect(r.text('req_011CAbCdEfGhIjKlMnOp')).toMatch(/^req_REDACTED_\d+$/);
    expect(findSecrets('x 0123456789abcdef y')).toEqual(['0123456789abcdef']);
  });
});

test('键名是 ID 时也替换，和值里的同一个 ID 换成同一个占位符', () => {
  const id = 'toolu_01AbCdEfGhIjKlMnOpQrStUv';
  const out = redactRecording(rec('out', { wire_tool_inputs: { [id]: { command: 'echo' } }, tool_use_id: id }));
  expect(out).not.toContain(id);
  const line = JSON.parse((JSON.parse(out) as { line: string }).line) as {
    wire_tool_inputs: Record<string, unknown>;
    tool_use_id: string;
  };
  expect(line.tool_use_id).toMatch(/^toolu_REDACTED_\d+$/);
  expect(Object.keys(line.wire_tool_inputs)).toEqual([line.tool_use_id]);
  expect(findSecrets(out)).toEqual([]);
});

describe('账号配置不进录制（design.md 决策 15）', () => {
  const init = {
    type: 'system',
    subtype: 'init',
    tools: ['Bash', 'Read'],
    skills: ['fake-plugin:some-skill'],
    plugins: [{ name: 'fake-plugin', path: '/home/u/.claude/plugins/synced/x' }],
    mcp_servers: [{ name: 'plugin:fake:mail', status: 'needs-auth' }],
    agents: ['claude', 'fake-plugin:agent'],
    slash_commands: ['fake-plugin:cmd'],
    model: 'claude-haiku-5-5',
  };
  const control = {
    type: 'control_response',
    response: { subtype: 'success', response: { commands: [{ name: 'fake-plugin:cmd' }], agents: [{ name: 'x' }] } },
  };
  const result = {
    type: 'result',
    credential_expires_at: '2031-05-06T07:08:09.000Z',
    rate: { unifiedWindows: { five_hour: { utilization: 0.31, status: 'allowed' } } },
  };
  const out = redactRecording([rec('out', control), rec('out', init), rec('out', result)].join('\n'));
  const lines = out.trim().split('\n').map((l) => JSON.parse((JSON.parse(l) as { line: string }).line) as Record<string, any>);

  test('命令、技能、插件、连接器、子代理列表清空成空数组', () => {
    expect(out).not.toContain('fake-plugin');
    expect(out).not.toContain('plugin:fake:mail');
    expect(lines[0]!.response.response).toEqual({ commands: [], agents: [] });
    expect(lines[1]).toMatchObject({ skills: [], plugins: [], mcp_servers: [], agents: [], slash_commands: [] });
  });

  test('tools 列表里来自账号连接器的 mcp__ 工具去掉，内置工具保留', () => {
    const o = redactRecording(rec('out', { type: 'system', subtype: 'init', tools: ['Bash', 'mcp__claude_ai_Fake__read', 'Read'] }));
    const l = JSON.parse((JSON.parse(o) as { line: string }).line) as { tools: string[] };
    expect(l.tools).toEqual(['Bash', 'Read']);
  });

  test('和账号无关的字段保持不变', () => {
    expect(lines[1]).toMatchObject({ type: 'system', subtype: 'init', tools: ['Bash', 'Read'], model: 'claude-haiku-5-5' });
  });

  test('用量百分比换成 0，凭据过期时间换成固定值', () => {
    expect(lines[2]!.rate.unifiedWindows.five_hour).toEqual({ utilization: 0, status: 'allowed' });
    expect(lines[2]!.credential_expires_at).toBe('2000-01-01T00:00:00.000Z');
  });
});

describe('用量百分比：键名含 utilization 或 percent 的数值换成 0（P0 用户决定；p2-manager 第 1 轮审查 E1）', () => {
  // 额度接口回应的形状（数值是编出来的）
  const quota = {
    five_hour: { utilization: 31, utilization_precise: 31.4, resets_at: '2031-05-06T07:00:00+00:00' },
    limits: [
      { kind: 'session', percent: 31, percent_precise: 31.4, Percent_Of_Limit: 7 },
      { kind: 'weekly', percent: [12, 13.5], scope: { USED_PERCENT_OF_WEEKLY: 44 } },
    ],
    seven_day_breakdown: { rows: [{ key: 'chat', percent_of_limit: 9 }] },
    weekly_scoped_shares: [{ limit_index: 2, used_percent_of_weekly: 18, allowance_percent_of_weekly: 50 }],
    meter: { show_from: 70, warning: 75, critical: 90 },
    spend: { used: { amount_minor: 120, exponent: 2 }, percent: 3 },
    extra_usage: { utilization: null, percent: 'n/a', percent_flags: [true, false], utilization_note: { a: 1 } },
  };
  const out = new Redactor().value(quota) as typeof quota;

  test('正例：utilization_precise、percent、percent_precise、percent_of_limit、used_percent_of_weekly 嵌在数组和对象里都换成 0', () => {
    expect(out.five_hour).toEqual({ utilization: 0, utilization_precise: 0, resets_at: '2031-05-06T07:00:00+00:00' });
    expect(out.limits[0]).toEqual({ kind: 'session', percent: 0, percent_precise: 0, Percent_Of_Limit: 0 });
    expect(out.limits[1]).toEqual({ kind: 'weekly', percent: [0, 0], scope: { USED_PERCENT_OF_WEEKLY: 0 } });
    expect(out.seven_day_breakdown.rows[0]).toEqual({ key: 'chat', percent_of_limit: 0 });
    expect(out.weekly_scoped_shares[0]).toEqual({ limit_index: 2, used_percent_of_weekly: 0, allowance_percent_of_weekly: 0 });
    expect(out.spend.percent).toBe(0);
  });

  test('反例：键名不含这两个词的数值不动（show_from、exponent、limit_index 等）', () => {
    expect(out.meter).toEqual({ show_from: 70, warning: 75, critical: 90 });
    expect(out.spend.used).toEqual({ amount_minor: 120, exponent: 2 });
    expect(out.weekly_scoped_shares[0]!.limit_index).toBe(2);
  });

  test('反例：键名含这两个词但值不是数字的不动（null、字符串、布尔、对象里键名不含这两个词的数值）', () => {
    expect(out.extra_usage).toEqual({ utilization: null, percent: 'n/a', percent_flags: [true, false], utilization_note: { a: 1 } });
  });

  test('录制里一行 JSON 中的用量百分比同样换成 0', () => {
    const o = redactRecording(rec('out', { type: 'result', rate: { limits: [{ percent_precise: 61.2, limit_index: 1 }] } }));
    const l = JSON.parse((JSON.parse(o) as { line: string }).line) as { rate: { limits: unknown[] } };
    expect(l.rate.limits).toEqual([{ percent_precise: 0, limit_index: 1 }]);
  });
});

describe('全小写的字母数字 token 不能被当成驼峰标识符放过（第 2 组第 1 轮审查）', () => {
  const TOKENS = [
    'deadbeef0123456789abcdef01234567', // 字母开头的十六进制
    'a3f9c2e1b4d5f6a7b8c9d0e1f2a3b4c5',
    '0123456789abcdef0123456789abcdef', // 数字开头的十六进制
    'k3j9x2m8q7w1z5r4t6y0', // base36
    '3f2b9c1e7a4d4e8b9c0f1a2b3c4d5e6f', // 去掉横线的 UUID，数字开头
    'f2b9c1e37a4d4e8b9c0f1a2b3c4d5e6f', // 去掉横线的 UUID，字母开头
    'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    'sk-ant-oat01-abcdefgh12345678ijklmnop',
  ];

  test.each(TOKENS)('%s 被替换，也被扫描报出', (t) => {
    expect(new Redactor().text(`x ${t} y`)).not.toContain(t);
    expect(findSecrets(`x ${t} y`)).toContain(t);
  });

  test('固定种子生成的 200 个随机 base64url token 全部被替换和报出', () => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    // xorshift32，固定种子，结果可重现。
    let seed = 0x9e3779b9;
    const next = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return seed >>> 0;
    };
    for (let i = 0; i < 200; i++) {
      let t = '';
      for (let j = 0; j < 40; j++) t += alphabet[next() % 64]!;
      const r = new Redactor();
      expect(r.text(t), t).not.toBe(t);
      expect(findSecrets(t).length, t).toBeGreaterThan(0);
    }
  });
});

describe('别的主机上的授权链接（p2-manager 第 1 轮审查 E13）', () => {
  // 固定查询值的规则只认 claude.ai、claude.com 的两条授权路径；别的主机、路径上的链接不走它，
  // 里面的 state、code_challenge（43 个字符的 base64url，和真实 OAuth 的一样）要靠通用规则换掉，或被扫描报出。
  const STATE = 'Xq7pLm2Rt9vZk4Wb8NcYd3Hs0aBcDeFgHiJkLmNoPqR';
  const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
  const LINKS = [
    `https://claude.ai.example.invalid/oauth/authorize?code=true&client_id=x&state=${STATE}&code_challenge=${CHALLENGE}&code_challenge_method=S256`,
    `https://evil.example.invalid/cai/oauth/authorize?state=${STATE}&code_challenge=${CHALLENGE}`,
    `http://claude.ai/oauth/authorize?state=${STATE}&code_challenge=${CHALLENGE}`,
    `https://claude.ai/login?state=${STATE}&code_challenge=${CHALLENGE}`,
  ];

  test.each(LINKS)('%s：state、code_challenge 被换掉，也被扫描报出；不换成固定的查询值', (link) => {
    const r = new Redactor();
    const out = r.text(`visit ${link} now`);
    expect(out).not.toContain(STATE);
    expect(out).not.toContain(CHALLENGE);
    expect(out).not.toContain(SIGN_IN_LINK_QUERY);
    const found = findSecrets(`visit ${link} now`);
    expect(found).toContain(STATE);
    expect(found).toContain(CHALLENGE);
  });

  test('录制里 stdout 的这种链接同样被换掉，脱敏结果扫描不出秘密', () => {
    const jsonl = [
      JSON.stringify({ kind: 'meta', format: 1, args: ['auth', 'login', '--claudeai'] }),
      ...LINKS.map((l) => rec('out', l)),
      JSON.stringify({ t: 9, kind: 'exit', code: 1, signal: null }),
    ].join('\n');
    const out = redactRecording(jsonl);
    expect(out).not.toContain(STATE);
    expect(out).not.toContain(CHALLENGE);
    expect(findSecrets(out)).toEqual([]);
  });
});

describe('按键名和格式识别的秘密（第 2 组第 1 轮审查）', () => {
  // 值故意选成按 token 形状认不出来的：短、纯字母、或被 / 切开。
  const SECRET_FIELDS = {
    accessToken: 'shortsecret',
    refresh_token: 'anothersecret',
    apiKey: 'plainletterskey',
    password: 'hunter2hunter2',
    authorization: 'Basic dXNlcjpwYXNz',
    cookie: 'sid=abc',
    sessionKey: 'sessionvalue',
    client_secret: 'clientvalue',
  };

  test('秘密键名的字符串值整个换掉，不看格式', () => {
    const out = redactRecording(rec('out', SECRET_FIELDS));
    const line = JSON.parse((JSON.parse(out) as { line: string }).line) as Record<string, string>;
    for (const k of Object.keys(SECRET_FIELDS)) expect(line[k], k).toBe('redacted');
    expect(findSecrets(out)).toEqual([]);
  });

  test('findSecrets 解析 JSON，报出秘密键名下没有换掉的值（脱敏漏了时的兜底）', () => {
    const raw = rec('out', { nested: { apiKey: 'plainletterskey' } });
    expect(findSecrets(raw)).toEqual(['plainletterskey']);
  });

  test('Bearer 后面的内容整个换掉', () => {
    const r = new Redactor();
    expect(r.text('Authorization: Bearer abc.def.ghi')).toBe('Authorization: Bearer REDACTED');
    expect(findSecrets('Authorization: Bearer abc.def.ghi')).toEqual(['Bearer abc.def.ghi']);
    expect(findSecrets('Authorization: Bearer REDACTED')).toEqual([]);
  });

  test('findSecrets 另按已知前缀和标准 base64 报出，不依赖脱敏用的规则', () => {
    expect(findSecrets('x eyJhbGciOiJIUzI1.eyJzdWIi.sig y')).toContain('eyJhbGciOiJIUzI1');
    expect(findSecrets('k=sk-ant-x')).toContain('sk-ant-x');
    const b64 = 'wJalrXUt/nFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY+abcdef12';
    expect(findSecrets(`secret ${b64} end`)).toContain(b64);
  });

  test('普通路径和 URL 不被当成 base64', () => {
    expect(findSecrets('/home/deepsea/.claude/projects/-tmp-x/memory/ https://docs.example.org/a/b/c')).toEqual([]);
  });
});

test('只保留已知的 ID 前缀，未知的前缀（可能是随机 token 的开头）一起换掉', () => {
  const r = new Redactor();
  expect(r.text('srvtoolu_01AbCdEfGhIjKlMnOpQrSt')).toMatch(/^srvtoolu_REDACTED_\d+$/);
  expect(r.text('AbCdEfGh-0123456789AbCdEfGhIjKl')).toMatch(/^REDACTED_\d+$/);
  expect(r.text('ghp_abcdefghijklmnopqrstuvwxyz0123456789')).toMatch(/^REDACTED_\d+$/);
});

test('displayName 不是账号字段：模型列表里的显示名保持不变', () => {
  const out = redactRecording(rec('out', { models: [{ value: 'default', displayName: 'Opus 5.5' }] }));
  expect(out).toContain('Opus 5.5');
});

describe('标准 base64 整串替换（第 2 组第 2 轮审查）', () => {
  test('固定种子生成的 200 个 16–48 字节的标准 base64，整串换成占位符并被报出', () => {
    let seed = 0x2545f491;
    const next = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return seed >>> 0;
    };
    for (let i = 0; i < 200; i++) {
      const n = 16 + (i % 33);
      const t = Buffer.from(Array.from({ length: n }, () => next() & 0xff)).toString('base64');
      // 不含 + 和 / 的会走普通 token 规则，末尾的 = 填充留下（不是秘密）。
      expect(new Redactor().text(`k ${t} v`), t).toMatch(/^k REDACTED_\d+=* v$/);
      expect(findSecrets(t).length, t).toBeGreaterThan(0);
    }
  });

  test('路径和 URL 里的 / 不会让它们被当成 base64', () => {
    const r = new Redactor();
    for (const p of ['/home/deepsea/deepsea-vm/work/node_modules/.pnpm', 'docs/a/b/c', '/run/user/1000/cc-socks/10404.sock', 'a+b/c']) {
      expect(r.text(p)).toBe(p);
    }
  });

  test('findSecrets 报出紧挨着占位符的残片（替换不完整时的兜底）', () => {
    expect(findSecrets('Y7Gipm4TgvvG0K+REDACTED_1+3PdFFxeTEYg=').length).toBeGreaterThan(0);
    // 路径里挨着占位符的单词不算。
    expect(findSecrets('/home/deepsea/.claude/projects/REDACTED_1/memory/')).toEqual([]);
  });
});

describe('秘密键名按后缀匹配，文本里的赋值形式也替换（第 2 组第 2 轮审查）', () => {
  const FIELDS = {
    ANTHROPIC_API_KEY: 'plainletterskey',
    CLAUDE_CODE_OAUTH_TOKEN: 'abcdefghijklmnop',
    ANTHROPIC_AUTH_TOKEN: 'anotherplainvalue',
    auth_token: 'tokenvalue',
    session_token: 'sessionvalue',
    frpToken: 'frpvalue',
    secretAccessKey: 'awsvalue',
    passphrase: 'phrasevalue',
    'Proxy-Authorization': 'Basic dXNlcjpwYXNz',
    connectTicket: 'ticketvalue',
  };

  test('键名以 token、apiKey、secret、password、authorization、ticket 等结尾的字符串值整个换掉', () => {
    const out = redactRecording(rec('out', { env: FIELDS }));
    const line = JSON.parse((JSON.parse(out) as { line: string }).line) as { env: Record<string, string> };
    for (const k of Object.keys(FIELDS)) expect(line.env[k], k).toBe('redacted');
  });

  test('秘密键名下的数组元素也换掉；数字值（input_tokens 这类）不动', () => {
    const out = redactRecording(rec('out', { password: ['first', 'second'], input_tokens: 12, max_tokens: 4096 }));
    const line = JSON.parse((JSON.parse(out) as { line: string }).line) as Record<string, unknown>;
    expect(line).toEqual({ password: ['redacted', 'redacted'], input_tokens: 12, max_tokens: 4096 });
  });

  test.each([
    ['ANTHROPIC_API_KEY=plainletterskey', 'ANTHROPIC_API_KEY=redacted'],
    ['export CLAUDE_CODE_OAUTH_TOKEN="abcdefghij"', 'export CLAUDE_CODE_OAUTH_TOKEN="redacted"'],
    ['x-api-key: plainletterskey', 'x-api-key: redacted'],
    ['password: hunter2', 'password: redacted'],
    ['{"frp_token":"shortone"}', '{"frp_token":"redacted"}'],
    ['Authorization: Basic dXNlcjpwYXNz', 'Authorization: Basic REDACTED'],
    ['max_tokens=4096', 'max_tokens=4096'],
  ])('文本 %s', (input, expected) => {
    expect(new Redactor().text(input)).toBe(expected);
  });
});

describe('findSecrets 的键名兜底更宽，并解析字段里嵌套的 JSON（第 2 组第 2 轮审查）', () => {
  test('秘密键名下没换掉的值被报出，键名包含 token、auth、secret 等就算', () => {
    expect(findSecrets(JSON.stringify({ myAuthHeaderValue: 'plainvalue123' }))).toEqual(['plainvalue123']);
  });

  test('工具结果里嵌套的 JSON（如 cat 出来的凭据文件）也解析', () => {
    const content = JSON.stringify({ claudeAiOauth: { accessToken: 'plainletterstoken' } });
    const raw = rec('out', { type: 'user', message: { content: [{ type: 'tool_result', content }] } });
    expect(findSecrets(raw)).toContain('plainletterstoken');
  });

  test('脱敏后的嵌套 JSON 不再被报', () => {
    const content = JSON.stringify({ claudeAiOauth: { accessToken: 'plainletterstoken' } });
    const out = redactRecording(rec('out', { type: 'user', message: { content: [{ type: 'tool_result', content }] } }));
    expect(findSecrets(out)).toEqual([]);
  });
});

describe('findSecrets', () => {
  test('找出邮箱、非占位 UUID 和形似 token 的字符串', () => {
    expect(findSecrets(`a ${EMAIL} b ${SESSION} c ${TOKEN}`)).toEqual(
      expect.arrayContaining([EMAIL, SESSION, TOKEN]),
    );
  });

  test('占位符不算', () => {
    expect(findSecrets('00000000-0000-4000-8000-000000000003 redacted-email-2 msg_REDACTED_7')).toEqual([]);
  });
});

describe('第一层：按账号的真实值精确替换（决策 15，第 2 组第 3 轮审查）', () => {
  // 形状和开发 VM 上的账号文件一样，值都是编的。token 用全小写字母，第二层按格式认不出。
  const ACCESS = 'onlylowercaseletterstokenvalue';
  const REFRESH = 'anotherlowercaserefreshvalue';
  const MCP_CLIENT = 'mcpclientidfake';
  const ACCOUNT_UUID = '11111111-2222-4333-8444-555555555555';
  const ORG_UUID = '66666666-7777-4888-8999-aaaaaaaaaaaa';
  const USER_ID = 'ab'.repeat(32);
  const MACHINE_ID = 'cd'.repeat(32);
  const credentials = JSON.stringify({
    claudeAiOauth: {
      accessToken: ACCESS,
      refreshToken: REFRESH,
      expiresAt: 1,
      tokenType: 'Bearer',
      scopes: ['user:inference'],
      subscriptionType: 'max',
      accountUuid: ACCOUNT_UUID,
      organizationUuid: ORG_UUID,
    },
    mcpOAuth: { 'plugin:x|1': { serverName: 'x', accessToken: '', clientId: MCP_CLIENT } },
  });
  const claudeJson = JSON.stringify({
    userID: USER_ID,
    machineID: MACHINE_ID,
    oauthAccount: {
      accountUuid: ACCOUNT_UUID,
      emailAddress: EMAIL,
      organizationUuid: ORG_UUID,
      organizationName: 'Fakeorg Robotics Ltd',
      organizationRole: 'admin',
      displayName: 'Zed',
      fullName: 'Zed Quimby',
    },
    numStartups: 3,
  });
  const values = loadAccountValues(claudeJson, credentials);

  test('loadAccountValues 读出 token、账号和组织 ID、邮箱（含 URL 编码）、组织名、userID、machineID', () => {
    for (const v of [ACCESS, REFRESH, MCP_CLIENT, ACCOUNT_UUID, ORG_UUID, EMAIL, encodeURIComponent(EMAIL), 'Fakeorg Robotics Ltd', USER_ID, MACHINE_ID]) {
      expect(values).toContain(v);
    }
    // 角色、订阅类型这类枚举值不是秘密；显示名、全名和 8 个字符以下的值不进第一层（第 2 组第 4 轮功能-2，用户决定）。
    for (const v of ['admin', 'max', 'user:inference', 'Ltd', 'Zed', 'Zed Quimby', 'Quimby', 'Bearer']) expect(values).not.toContain(v);
    expect(values.every((v) => v.length >= 8)).toBe(true);
  });

  test.each([
    ['不是 JSON', 'nope', credentials],
    ['没有 OAuth token', claudeJson, JSON.stringify({ claudeAiOauth: { refreshToken: REFRESH } })],
    ['只有 MCP 连接器的 accessToken', claudeJson, JSON.stringify({ mcpOAuth: { 's|1': { accessToken: ACCESS } } })],
    ['没有邮箱', JSON.stringify({ oauthAccount: {} }), credentials],
  ])('账号文件%s时抛 AccountFileError，message 不带文件内容', (_n, cj, cr) => {
    let err: unknown;
    try {
      loadAccountValues(cj, cr);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(AccountFileError);
    const msg = (err as Error).message;
    for (const v of [ACCESS, REFRESH, EMAIL, 'nope']) expect(msg).not.toContain(v);
  });

  const raw = [
    rec('out', {
      type: 'assistant',
      text: `你好 Zed Quimby，你的 token 是 xx${ACCESS.toUpperCase()}yy，刷新用 ${REFRESH}，组织 fakeorg robotics ltd，`,
      url: `https://example.test/?u=${encodeURIComponent(EMAIL)}&m=${MACHINE_ID}`,
    }),
    rec('err', `uid=${USER_ID} client=${MCP_CLIENT}`),
  ].join('\n');

  test('真实值不分大小写地按子串换掉（紧贴字母也换），第二层认不出的格式也换掉', () => {
    const out = redactRecording(raw, values);
    for (const v of [ACCESS, REFRESH, MCP_CLIENT, USER_ID, MACHINE_ID, 'fakeorg', 'robotics', encodeURIComponent(EMAIL).toLowerCase()]) {
      expect(out.toLowerCase()).not.toContain(v.toLowerCase());
    }
    expect(out).toMatch(/xxREDACTED_\d+yy/);
    expect(findSecrets(out, values)).toEqual([]);
  });

  test('不给真实值时第二层漏掉的，findSecrets 带上真实值能报出来', () => {
    const out = redactRecording(raw);
    expect(out).toContain(REFRESH);
    expect(findSecrets(out)).not.toContain(REFRESH);
    expect(findSecrets(out, values)).toEqual(expect.arrayContaining([REFRESH]));
  });

  test('短值、显示名不进第一层：撞上协议字段、模型名、路径时不改坏它们（第 2 组第 4 轮功能-2）', () => {
    const vals = loadAccountValues(
      JSON.stringify({ oauthAccount: { emailAddress: EMAIL, displayName: 'user', fullName: 'Max Haiku' } }),
      JSON.stringify({ claudeAiOauth: { accessToken: ACCESS, tokenType: 'deepsea' } }),
    );
    const line = { type: 'user', message: { role: 'user', model: 'claude-haiku-5-5', max: 1 }, cwd: '/home/deepsea/x deepsea-bash-ok' };
    const out = redactRecording(rec('out', line), vals);
    expect(JSON.parse(JSON.parse(out.trim()).line as string)).toEqual(line);
  });

  test('第一层不替换键名', () => {
    const out = redactRecording(rec('out', { [`k${ACCESS}`]: 1 }), [ACCESS]);
    expect(out).toContain(`k${ACCESS}`);
  });

  test('UUID 形式的真实值换成占位 UUID，和第二层换掉的同一个值对得上', () => {
    const out = redactRecording([rec('out', { a: ACCOUNT_UUID.toUpperCase() }), rec('out', { b: ACCOUNT_UUID })].join('\n'), values);
    const [a, b] = out.trim().split('\n').map((l) => JSON.parse(JSON.parse(l).line as string) as Record<string, string>);
    expect(a!.a).toMatch(/^00000000-0000-4000-8000-\d{12}$/);
    expect(b!.b).toBe(a!.a);
  });
});

describe('流式分片拼起来再处理（决策 15，第 2 组第 3 轮安全-1）', () => {
  // 形状照录制里的 stream_event。值都是编的。
  const ev = (event: unknown) => rec('out', { type: 'stream_event', event, session_id: SESSION, parent_tool_use_id: null });
  const start = (index: number, type = 'text') => ev({ type: 'content_block_start', index, content_block: { type } });
  const delta = (index: number, type: string, field: string, piece: string) =>
    ev({ type: 'content_block_delta', index, delta: { type, [field]: piece } });
  const chunks = (s: string, n = 8) => s.match(new RegExp(`[\\s\\S]{1,${n}}`, 'g')) ?? [];

  const SECRET_TEXT = `密钥 ${TOKEN} mail ${EMAIL}`;

  function deltaPieces(out: string, field: string): string[] {
    return out
      .trim()
      .split('\n')
      .map((l) => JSON.parse(JSON.parse(l).line as string) as { event: { type: string; delta?: Record<string, string> } })
      .filter((l) => l.event.type === 'content_block_delta')
      .map((l) => l.event.delta![field]!);
  }

  test('token 和邮箱被拆成 8 个字符一片时，拼起来认得出：全文替换后放进第一片，其余为空串', () => {
    const raw = [start(0), ...chunks(SECRET_TEXT).map((c) => delta(0, 'text_delta', 'text', c))].join('\n');
    // 扫描本身也要能报出拆开的秘密（不依赖脱敏）。
    expect(findSecrets(raw)).toEqual(expect.arrayContaining([EMAIL]));
    expect(findSecrets(raw).some((f) => f.includes('AbCdEf0123456789'))).toBe(true);

    const out = redactRecording(raw);
    const pieces = deltaPieces(out, 'text');
    const joined = pieces.join('');
    expect(joined).not.toContain(EMAIL);
    expect(joined).not.toContain('AbCdEf0123456789GhIjKlMnOp');
    expect(joined).toMatch(/^密钥 sk-REDACTED_\d+ mail redacted-email-1$/);
    expect(pieces.slice(1).every((p) => p === '')).toBe(true);
    expect(findSecrets(out)).toEqual([]);
    expect(redactRecording(out)).toBe(out);
  });

  test('账号的真实值（如显示名）被拆开时，第一层也能认出', () => {
    const values = ['Quimbyfakename'];
    const raw = [start(0), ...chunks('你好 Quimbyfakename，欢迎', 4).map((c) => delta(0, 'text_delta', 'text', c))].join('\n');
    expect(findSecrets(raw, values)).toContain('Quimbyfakename');
    const out = redactRecording(raw, values);
    expect(deltaPieces(out, 'text').join('')).not.toContain('Quimbyfakename');
    expect(findSecrets(out, values)).toEqual([]);
  });

  test('工具参数的 partial_json 被拆开时，拼起来按 JSON 处理，结果仍是合法 JSON', () => {
    const json = JSON.stringify({ command: `curl -H 'x: ${TOKEN}' https://example.test`, description: 'x' });
    const raw = [start(0, 'tool_use'), ...chunks(json).map((c) => delta(0, 'input_json_delta', 'partial_json', c))].join('\n');
    const out = redactRecording(raw);
    const joined = deltaPieces(out, 'partial_json').join('');
    const parsed = JSON.parse(joined) as { command: string; description: string };
    expect(parsed.command).not.toContain('AbCdEf0123456789');
    expect(parsed.description).toBe('x');
    expect(findSecrets(out)).toEqual([]);
  });

  test('拼起来没有要换的，分片原样保留', () => {
    const text = '这是一段普通的回复，没有任何秘密，只是比较长而已。';
    const raw = [start(0), ...chunks(text).map((c) => delta(0, 'text_delta', 'text', c))].join('\n');
    const out = redactRecording(raw);
    expect(deltaPieces(out, 'text')).toEqual(chunks(text));
  });

  test('不同内容块、内容块重新开始时不会拼在一起', () => {
    // 两个块各自普通；如果错拼在一起会凑出一个 16 个字符以上、字母数字混杂的串。
    const raw = [
      start(0),
      delta(0, 'text_delta', 'text', 'abcdefgh'),
      start(1),
      delta(1, 'text_delta', 'text', '12345678'),
      start(0),
      delta(0, 'text_delta', 'text', '12345678'),
    ].join('\n');
    const out = redactRecording(raw);
    expect(deltaPieces(out, 'text')).toEqual(['abcdefgh', '12345678', '12345678']);
    expect(findSecrets(out)).toEqual([]);
  });
});

describe('字段值里嵌套的 JSON 按键名处理（第 2 组第 3 轮安全-2）', () => {
  // 工具结果里 cat 出来的账号文件。值都是编的。
  const nested = JSON.stringify({
    oauthAccount: { emailAddress: EMAIL, organizationName: 'Fakeorg Robotics Ltd', accountName: 'fake account name' },
    apiKey: 'shortkey12',
  }, null, 2);
  const raw = rec('out', { type: 'user', message: { content: [{ type: 'tool_result', content: nested }] } });

  test('扫描报出嵌套 JSON 里账号键名下没有换掉的值', () => {
    expect(findSecrets(raw)).toEqual(expect.arrayContaining(['Fakeorg Robotics Ltd', 'fake account name']));
  });

  test('脱敏后账号和秘密键名下的值都换成 redacted，仍是合法的、按 2 格缩进的 JSON', () => {
    const out = redactRecording(raw);
    const line = JSON.parse(JSON.parse(out.trim()).line as string) as { message: { content: { content: string }[] } };
    const content = line.message.content[0]!.content;
    expect(content).toContain('\n  "oauthAccount"');
    const parsed = JSON.parse(content) as { oauthAccount: Record<string, string>; apiKey: string };
    expect(parsed.oauthAccount).toEqual({ emailAddress: 'redacted', organizationName: 'redacted', accountName: 'redacted' });
    expect(parsed.apiKey).toBe('redacted');
    expect(findSecrets(out)).toEqual([]);
    expect(redactRecording(out)).toBe(out);
  });

  test('没有要换的嵌套 JSON 原样保留，不重新编码', () => {
    const plain = '{ "a": 1,   "b": [true] }';
    const out = redactRecording(rec('out', { text: plain }));
    expect((JSON.parse(JSON.parse(out.trim()).line as string) as { text: string }).text).toBe(plain);
  });
});

describe('扫描的键名和文本赋值规则独立于脱敏、范围更宽（第 2 组第 3 轮功能-3、安全-3）', () => {
  // 这些写法脱敏的后缀规则不认（不是以秘密词结尾，或是 pwd、pass、复数），扫描要能报出。值都是编的。
  test.each([
    'DB_PASS=hunter2hunter2',
    'export GITHUB_PAT_TOKEN_VALUE=ghpabcdefghijklmnop',
    'pwd=correcthorsebatterystaple',
    'secrets=correcthorsebatterystaple',
    'api_tokens=correcthorsebatterystaple',
    'MYSQL_PWD=s3cretpw2xyz',
  ])('文本 %s 被报出', (line) => {
    expect(findSecrets(line).length).toBeGreaterThan(0);
  });

  test('录制文件里转义过的 JSON 文本也认得出', () => {
    expect(findSecrets(rec('out', '{"x":"cat .env:\\nDB_PASS=hunter2hunter2"}')).length).toBeGreaterThan(0);
  });

  test.each([
    ['api-key-value'],
    ['private-key-pem'],
    ['access-key-id'],
    ['session-key-value'],
    ['MYSQL_PWD'],
    ['passcode'],
    ['pass'],
  ])('键名 %s 下没换掉的值被报出', (key) => {
    expect(findSecrets(JSON.stringify({ [key]: 'Ab12cd34ef' }))).toContain('Ab12cd34ef');
  });

  test.each([
    'max_tokens=4096',
    'input_tokens: 12',
    'auth: redacted',
    'token=REDACTED_3',
    'useAuth: true',
    'passes: none',
  ])('无害的值 %s 不报', (line) => {
    expect(findSecrets(line)).toEqual([]);
  });

  test('bypass、compass 这类词里的 pass 不算秘密键名', () => {
    expect(findSecrets(JSON.stringify({ bypassPermissions: 'somethinglong', compassHeading: 'northnorthwest' }))).toEqual([]);
  });
});

describe('文本里的凭据写法（第 2 组第 3 轮功能-1、功能-2、安全-4）', () => {
  // 值都是编的。每条都要求：原来的凭据不在输出里，输出再扫描为空。
  test.each([
    ['小写 bearer', 'Authorization: bearer abcdefghijklmnopqrstuv', 'abcdefghijklmnopqrstuv'],
    ['bearer 单独出现', 'header bearer abcdefghijklmnopqrstuv', 'abcdefghijklmnopqrstuv'],
    ['Authorization 用其他认证方式', 'Authorization: Token deadbeefcafebabe', 'deadbeefcafebabe'],
    ['Authorization 是 Digest', 'authorization: Digest username="x", response="abcdef123456"', 'abcdef123456'],
    ['引号里带空格的口令', '"token": "s3cr3t pass phrase"', 'pass phrase'],
    ['单引号里带空格的口令', "password='correct horse battery'", 'horse battery'],
    ['多个 cookie', 'Cookie: a=1; sid=qwertyuiopasdfgh', 'qwertyuiopasdfgh'],
    ['pwd', 'MYSQL_PWD=s3cretpw2', 's3cretpw2'],
    ['单独的 pass', 'DB_PASS=hunter2hunter2', 'hunter2hunter2'],
    ['复数', 'secrets=correcthorsebatterystaple', 'correcthorsebatterystaple'],
    ['URL 里的授权码', 'https://h.test/cb?code=AbCd1234EfGh&state=xyz', 'AbCd1234EfGh'],
  ])('%s：%s', (_n, input, secret) => {
    const out = new Redactor().line(input);
    expect(out).not.toContain(secret);
    expect(findSecrets(out)).toEqual([]);
  });

  test('{name, value} 键值对：name 是秘密键名时 value 整个换掉；普通的不动', () => {
    const out = JSON.parse(
      new Redactor().line(
        JSON.stringify([
          { name: 'ANTHROPIC_API_KEY', value: 'abcd1234efgh' },
          { key: 'DB_PASSWORD', value: 'plain words here' },
          { name: 'PATH', value: '/usr/bin' },
        ]),
      ),
    ) as { value: string }[];
    expect(out.map((e) => e.value)).toEqual(['redacted', 'redacted', '/usr/bin']);
  });

  test('正文里的 basic、tokens 这类普通英文不被误伤', () => {
    const text = 'a basic example: the tokens are counted, max_tokens=4096, input_tokens: 12, code is fine';
    expect(new Redactor().text(text)).toBe(text);
  });
});

describe('能解析的 JSON 只按 JSON 处理，不再过文本规则（第 2 组第 4 轮功能-1）', () => {
  const ev = (event: unknown) => rec('out', { type: 'stream_event', event, session_id: SESSION, parent_tool_use_id: null });
  const start = (index: number) => ev({ type: 'content_block_start', index, content_block: { type: 'tool_use' } });
  const jsonDelta = (index: number, piece: string) =>
    ev({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: piece } });
  const chunks = (str: string, n: number) => str.match(new RegExp(`[\\s\\S]{1,${n}}`, 'g')) ?? [];
  const joinedJson = (out: string) =>
    out
      .trim()
      .split('\n')
      .map((l) => JSON.parse(JSON.parse(l).line as string) as { event: { type: string; delta?: { partial_json: string } } })
      .filter((l) => l.event.type === 'content_block_delta')
      .map((l) => l.event.delta!.partial_json)
      .join('');

  // 转义后紧跟 15 个字符、命中秘密词的键名（值不是字符串）：交给文本规则就会被改坏。
  const RISKY = [
    { content: 'line1\nAbcdefgh1234567 end' },
    { tickets: [1, 2] },
    { limits: { tokens: { max: 5 } } },
    { command: 'cat x', cookie: false },
  ];

  test.each(RISKY)('一片完整的 partial_json %j 原样保留', (obj) => {
    const json = JSON.stringify(obj);
    const out = redactRecording([start(0), jsonDelta(0, json)].join('\n'));
    expect(joinedJson(out)).toBe(json);
  });

  // 每种能切出两片以上的分片长度都试一遍：总有切法让键名和值落在同一片、或让一片停在转义中间（第 2 组第 5 轮功能-1）。
  test.each(RISKY)('partial_json %j 按任意长度分片都原样保留', (obj) => {
    const json = JSON.stringify(obj);
    for (let n = 2; n < json.length; n++) {
      const out = redactRecording([start(0), ...chunks(json, n).map((c) => jsonDelta(0, c))].join('\n'));
      expect(joinedJson(out), `分片长度 ${n}`).toBe(json);
    }
  });

  test('有要换的分组：替换后拼起来仍能解析，另一个字段里的转义不被改坏', () => {
    const json = JSON.stringify({ command: `echo ${TOKEN}`, note: 'a\nAbcdefgh1234567', tickets: [1, 2] });
    const out = redactRecording([start(0), ...chunks(json, 8).map((c) => jsonDelta(0, c))].join('\n'));
    const parsed = JSON.parse(joinedJson(out)) as { command: string; note: string; tickets: number[] };
    expect(parsed.command).not.toContain('AbCdEf0123456789');
    expect(parsed.note).toBe('a\nAbcdefgh1234567');
    expect(parsed.tickets).toEqual([1, 2]);
    expect(redactRecording(out)).toBe(out);
  });

  test('中断时没写完的 partial_json 不是合法 JSON，拼起来照常过两层规则（第 2 组第 5 轮安全-1）', () => {
    const json = `{"command":"echo ${TOKEN} QuimbyFakeAccountValue curl -H 'Authorization: Token abcdefgh12' 'https://x.test/cb?code=AbCdEf123456&state=1`;
    const out = redactRecording([start(0), ...chunks(json, 8).map((c) => jsonDelta(0, c))].join('\n'), ['QuimbyFakeAccountValue']);
    const joined = joinedJson(out);
    for (const secret of ['QuimbyFakeAccountValue', 'AbCdEf0123456789', 'abcdefgh12', 'AbCdEf123456']) expect(joined).not.toContain(secret);
    expect(joined.startsWith('{"command":"echo ')).toBe(true);
    expect(findSecrets(out, ['QuimbyFakeAccountValue'])).toEqual([]);
  });

  test('字段值里没有要换的嵌套 JSON 原样保留', () => {
    for (const obj of RISKY) {
      const text = JSON.stringify(obj);
      const out = redactRecording(rec('out', { type: 'user', content: text }));
      expect((JSON.parse(JSON.parse(out.trim()).line as string) as { content: string }).content).toBe(text);
    }
  });
});

describe('流式分片的分组（第 2 组第 4 轮功能-3）', () => {
  const ev = (event: unknown, parent: string | null = null) =>
    rec('out', { type: 'stream_event', event, session_id: SESSION, parent_tool_use_id: parent });
  const delta = (index: number, piece: string, parent: string | null = null, type = 'text_delta', field = 'text') =>
    ev({ type: 'content_block_delta', index, delta: { type, [field]: piece } }, parent);
  const pieces = (out: string, field = 'text') =>
    out
      .trim()
      .split('\n')
      .map((l) => JSON.parse(JSON.parse(l).line as string) as { event: { type: string; delta?: Record<string, string> } })
      .filter((l) => l.event.type === 'content_block_delta')
      .map((l) => l.event.delta![field]!);
  const halves = [TOKEN.slice(0, 15), TOKEN.slice(15)];

  test('两个子代理同一 index 的分片交错时按 parent_tool_use_id 分开拼', () => {
    // 同一个子代理的两片拼起来是 token；另一个子代理的分片插在中间，不能混进来。
    const raw = [
      delta(0, halves[0]!, 'toolu_parentA'),
      delta(0, '普通文字', 'toolu_parentB'),
      delta(0, halves[1]!, 'toolu_parentA'),
      delta(0, '也是普通文字', 'toolu_parentB'),
    ].join('\n');
    const out = redactRecording(raw);
    const [a1, b1, a2, b2] = pieces(out);
    expect(`${a1}${a2}`).not.toContain('AbCdEf0123456789');
    expect(a2).toBe('');
    expect([b1, b2]).toEqual(['普通文字', '也是普通文字']);
    expect(findSecrets(raw).length).toBeGreaterThan(0);
  });

  test('thinking_delta 的分片也拼起来处理', () => {
    const raw = halves.map((h) => delta(0, h, null, 'thinking_delta', 'thinking')).join('\n');
    expect(findSecrets(raw).length).toBeGreaterThan(0);
    const out = redactRecording(raw);
    expect(pieces(out, 'thinking').join('')).not.toContain('AbCdEf0123456789');
    expect(findSecrets(out)).toEqual([]);
  });

  test('message_start 之后同一 index 另起一组，不和上一条消息的分片拼在一起', () => {
    // 上一条消息末尾和下一条消息开头各自普通；错拼在一起会凑出一个形似 token 的串。
    const raw = [delta(0, 'abcdefgh'), ev({ type: 'message_start', message: {} }), delta(0, '12345678')].join('\n');
    expect(pieces(redactRecording(raw))).toEqual(['abcdefgh', '12345678']);
  });
});

test('文字分片整段没有要换的时原样保留：驼峰词被切开后不会被当成 token（第 2 组第 5 轮功能-2）', () => {
  const ev = (event: unknown) => rec('out', { type: 'stream_event', event, session_id: SESSION, parent_tool_use_id: null });
  const pieces = ['use cach', 'eCreationEphemeral1hInputTokens', ' ok'];
  const raw = pieces.map((p) => ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: p } })).join('\n');
  const out = redactRecording(raw);
  const got = out
    .trim()
    .split('\n')
    .map((l) => (JSON.parse(JSON.parse(l).line as string) as { event: { delta: { text: string } } }).event.delta.text);
  expect(got).toEqual(pieces);
  // 扫描也以拼起来的整段为准，不把单独一片报出来（第 2 组第 6 轮安全-3）。
  expect(findSecrets(out)).toEqual([]);
});

test('文字分片拼起来是 JSON 时按 JSON 处理，和最终消息里的处理一致（第 2 组第 5 轮功能-3）', () => {
  const ev = (event: unknown) => rec('out', { type: 'stream_event', event, session_id: SESSION, parent_tool_use_id: null });
  const text = JSON.stringify({ a: 'x\nAbcdefgh1234567', apiKey: 'shortkey12' });
  const raw = (text.match(/[\s\S]{1,6}/g) ?? [])
    .map((p) => ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: p } }))
    .join('\n');
  const joined = redactRecording(raw)
    .trim()
    .split('\n')
    .map((l) => (JSON.parse(JSON.parse(l).line as string) as { event: { delta: { text: string } } }).event.delta.text)
    .join('');
  expect(JSON.parse(joined)).toEqual({ a: 'x\nAbcdefgh1234567', apiKey: 'redacted' });
  expect(joined).toBe(new Redactor().string(text));
});

describe('账号对象里的 displayName 整个换掉，模型列表里的不动（第 2 组第 5 轮安全-2）', () => {
  // 工具结果里 cat 出来的 .claude.json。值都是编的。
  const account = { accountUuid: SESSION, emailAddress: EMAIL, displayName: 'Zedediah Fakeperson', fullName: 'Zedediah Q Fakeperson' };
  const models = [{ value: 'haiku', displayName: 'Haiku 5.5', description: 'Fast' }];

  test.each([
    ['压缩写法', JSON.stringify({ oauthAccount: account })],
    ['缩进写法', JSON.stringify({ oauthAccount: account }, null, 2)],
  ])('%s：扫描报出，脱敏后换掉，扫描为空', (_n, content) => {
    const raw = rec('out', { type: 'user', message: { content: [{ type: 'tool_result', content }] } });
    expect(findSecrets(raw)).toEqual(expect.arrayContaining(['Zedediah Fakeperson']));
    const out = redactRecording(raw);
    expect(out).not.toContain('Zedediah');
    expect(findSecrets(out)).toEqual([]);
  });

  test('模型列表里的 displayName 保持不变，扫描也不报', () => {
    const raw = rec('out', { type: 'control_response', response: { models } });
    expect(redactRecording(raw)).toBe(`${raw}\n`);
    expect(findSecrets(raw)).toEqual([]);
  });
});

test('短于 8 个字符的邮箱仍在第一层里（第 2 组第 5 轮安全-3）', () => {
  // 顶级域只有一个字母，第二层的邮箱规则认不出，只有第一层能换掉（第 2 组第 6 轮功能-1）。
  const shortEmail = 'a@b.c';
  const vals = loadAccountValues(
    JSON.stringify({ oauthAccount: { emailAddress: shortEmail } }),
    JSON.stringify({ claudeAiOauth: { accessToken: 'onlylowercaseletterstokenvalue' } }),
  );
  expect(vals).toContain(shortEmail);
  const line = rec('out', { note: 'mail A@B.C here' });
  expect(redactRecording(line)).toContain('A@B.C');
  expect(redactRecording(line, vals)).not.toMatch(/a@b\.c/i);
});

describe('没写完的 partial_json 里转义引号的值、没有收尾引号的值（第 2 组第 6 轮安全-1、安全-4）', () => {
  const ev = (event: unknown) => rec('out', { type: 'stream_event', event, session_id: SESSION, parent_tool_use_id: null });
  const raw = (json: string) =>
    [
      ev({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use' } }),
      ...(json.match(/[\s\S]{1,7}/g) ?? []).map((p) =>
        ev({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: p } }),
      ),
    ].join('\n');
  const joined = (out: string) =>
    out
      .trim()
      .split('\n')
      .map((l) => JSON.parse(JSON.parse(l).line as string) as { event: { type: string; delta?: { partial_json: string } } })
      .filter((l) => l.event.type === 'content_block_delta')
      .map((l) => l.event.delta!.partial_json)
      .join('');

  // 都是中断时没写完的工具参数（不是合法 JSON），值都是编的。
  test.each([
    ['命令里转义引号带空格的口令', '{"command":"export DB_PASSWORD=\\"my secret pass\\" && ./run', ['my secret pass']],
    ['写 .env 文件', '{"file_path":"/x/.env","content":"DB_PASSWORD=\\"hunter2 xyz\\"\\nAPI_TOKEN=\\"abc def ghi\\"\\n', ['hunter2 xyz', 'abc def ghi']],
    ['嵌套的 JSON 文本', '{"content":"{\\"password\\": \\"hunter2!\\", \\"apiKey\\": \\"lorem ipsum key\\"}', ['hunter2!', 'lorem ipsum key']],
    ['截断在秘密键的值中间', '{"user":"x","password":"my secr', ['my secr']],
  ])('%s：值被换掉，扫描为空', (_n, json, secrets) => {
    const r = raw(json);
    const out = redactRecording(r);
    const text = joined(out);
    for (const secret of secrets) expect(text).not.toContain(secret);
    expect(findSecrets(out)).toEqual([]);
  });

  test.each([
    ['DB_PASSWORD=\\"my secret pass\\"', 'my secret pass'],
    ['\\"apiKey\\": \\"lorem ipsum key\\"', 'lorem ipsum key'],
  ])('扫描能报出转义引号里带空格的值：%s', (text, value) => {
    expect(findSecrets(text)).toContain(value);
  });
});

describe('不是 JSON 的文本里的 displayName 整个换掉（第 2 组第 6 轮安全-2）', () => {
  // 工具结果里读出的 .claude.json，但整段不是能解析的 JSON。值都是编的，显示名故意很短。
  const account = { accountUuid: SESSION, emailAddress: EMAIL, displayName: 'Zed Fakeperson' };
  const pretty = JSON.stringify({ oauthAccount: account }, null, 2);
  test.each([
    ['Read 工具带行号的输出', pretty.split('\n').map((l, i) => `${String(i + 1).padStart(6)}\t${l}`).join('\n')],
    ['head 截断', pretty.split('\n').slice(0, 5).join('\n')],
    ['grep 的结果', '    "displayName": "Zed Fakeperson",'],
    ['jq -r 的 key: value', 'displayName: Zed Fakeperson\nemailAddress: redacted'],
    ['短显示名', '"displayName": "Zed"'],
  ])('%s：扫描报出，脱敏后换掉，扫描为空', (_n, content) => {
    const raw = rec('out', { type: 'user', message: { content: [{ type: 'tool_result', content }] } });
    expect(findSecrets(raw).length).toBeGreaterThan(0);
    const out = redactRecording(raw);
    expect(out).not.toMatch(/Zed/);
    expect(findSecrets(out)).toEqual([]);
  });

  test('JSON 里模型列表的 displayName 不受文本规则影响，扫描也不报', () => {
    const raw = rec('out', { type: 'control_response', response: { models: [{ value: 'haiku', displayName: 'Haiku 5.5' }] } });
    expect(redactRecording(raw)).toBe(`${raw}\n`);
    expect(findSecrets(raw)).toEqual([]);
  });

  test('扫描判断账号对象比脱敏宽：只有 email 键的对象里的 displayName 也报（第 2 组第 6 轮功能-2）', () => {
    const raw = rec('out', { profile: { email: 'redacted', displayName: 'Zed Personname' } });
    expect(findSecrets(raw)).toContain('Zed Personname');
  });
});

describe('文本里的 fullName、短组织名，以及名字里的撇号和逗号（第 2 组第 7 轮安全-1、功能-3）', () => {
  // 值都是编的。
  test.each([
    ['Read 输出里的 fullName', '     5\t    "fullName": "Jo Li",', ['Jo Li']],
    ['Read 输出里的短组织名', '     7\t    "organizationName": "Acme",', ['Acme']],
    ['jq -r 的名字带撇号', "displayName: Zed O'Brien", ['Zed', 'Brien']],
    ['jq -r 的名字带逗号', 'fullName: Fakeperson, Zed', ['Fakeperson', 'Zed']],
  ])('%s：扫描报出，脱敏后换掉，扫描为空', (_n, content, parts) => {
    const raw = rec('out', { type: 'user', message: { content: [{ type: 'tool_result', content }] } });
    expect(findSecrets(raw).length).toBeGreaterThan(0);
    const out = redactRecording(raw);
    for (const p of parts) expect(out).not.toContain(p);
    expect(findSecrets(out)).toEqual([]);
  });
});

describe('文本里账号名字的转义引号、没有收尾引号的值，以及扫描不是 JSON 的整行（第 2 组第 7 轮功能-1、功能-2）', () => {
  const ev = (event: unknown) => rec('out', { type: 'stream_event', event, session_id: SESSION, parent_tool_use_id: null });
  const pieces = (text: string, type: string, field: string) =>
    (text.match(/[\s\S]{1,6}/g) ?? []).map((p) => ev({ type: 'content_block_delta', index: 0, delta: { type, [field]: p } })).join('\n');

  test.each([
    ['转义引号', '{"content":"{\\"displayName\\": \\"Zed Fakeperson\\", \\"x'],
    ['没有收尾引号', '{"user":"x","displayName":"Zed Fake'],
  ])('没写完的 partial_json 里 displayName 是%s的值：换掉，扫描为空', (_n, json) => {
    const raw = pieces(json, 'input_json_delta', 'partial_json');
    expect(findSecrets(raw).length).toBeGreaterThan(0);
    const out = redactRecording(raw);
    expect(out).not.toContain('Zed');
    expect(findSecrets(out)).toEqual([]);
  });

  test('扫描查拼起来的文字分片（不是 JSON 的整行）里的 displayName 写法', () => {
    // 只看扫描：分片拼起来是普通文字，走的是扫描里"不是 JSON 的行"那条分支。
    expect(findSecrets(pieces('your displayName: Zed Fakeperson ok', 'text_delta', 'text'))).toContain('Zed Fakeperson ok');
  });
});

test('content_block_stop 事件里带的内容不拼接，也不在逐条扫描时清空（第 2 组第 7 轮安全-2）', () => {
  const raw = rec('out', {
    type: 'stream_event',
    parent_tool_use_id: null,
    event: { type: 'content_block_stop', index: 0, delta: { type: 'text_delta', text: TOKEN } },
  });
  expect(findSecrets(raw).length).toBeGreaterThan(0);
});

describe('会话记录（p1c-desktop-client design.md 决策 14）', () => {
  const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

  test('只留 user、assistant、ai-title、last-prompt；去掉的条目在链上时，parentUuid 接到最近的保留祖先', () => {
    const entries = [
      { type: 'session-owner', accountUuid: 'x', organizationUuid: 'y' },
      { type: 'attachment', uuid: u(1), parentUuid: null, attachment: { type: 'skill_listing' } },
      { type: 'attachment', uuid: u(2), parentUuid: u(1), attachment: { type: 'session_context' } },
      { type: 'user', uuid: u(3), parentUuid: u(2), message: { role: 'user', content: 'hi' } },
      { type: 'api-request-blob', hash: 'h', message: { content: 'system prompt' } },
      { type: 'attachment', uuid: u(4), parentUuid: u(3), attachment: { type: 'date' } },
      { type: 'assistant', uuid: u(5), parentUuid: u(4), message: { content: [{ type: 'text', text: 'ok' }] } },
      { type: 'user', uuid: u(6), parentUuid: u(5), sourceToolAssistantUUID: u(5), message: { role: 'user', content: 'next' } },
      { type: 'ai-title', aiTitle: 't' },
      { type: 'last-prompt', leafUuid: u(6) },
      { type: 'something-new', uuid: u(7), parentUuid: u(6) },
    ];
    const out = filterTranscriptEntries(entries) as { type: string; uuid?: string; parentUuid?: string | null; leafUuid?: string }[];
    expect(out.map((e) => e.type)).toEqual(['user', 'assistant', 'user', 'ai-title', 'last-prompt']);
    expect(out[0]!.parentUuid).toBeNull();
    expect(out[1]!.parentUuid).toBe(u(3));
    expect(out[2]!.parentUuid).toBe(u(5));
    expect(out[4]!.leafUuid).toBe(u(6));
  });

  test('链指向被去掉的条目、再往上没有保留的条目时为 null；链有环也能结束', () => {
    const entries = [
      { type: 'attachment', uuid: u(1), parentUuid: u(2) },
      { type: 'attachment', uuid: u(2), parentUuid: u(1) },
      { type: 'user', uuid: u(3), parentUuid: u(1) },
    ];
    expect((filterTranscriptEntries(entries)[0] as { parentUuid: unknown }).parentUuid).toBeNull();
  });

  test('redactTranscript：去掉的条目里的邮箱不出现，保留条目里的邮箱换成占位符', () => {
    const jsonl = [
      { type: 'attachment', uuid: u(1), parentUuid: null, attachment: { type: 'session_context', context: { userEmail: 'a.b@example.org' } } },
      { type: 'user', uuid: u(2), parentUuid: u(1), message: { role: 'user', content: 'mail c.d@example.org' } },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n');
    const out = redactTranscript(jsonl);
    expect(out).not.toContain('a.b@example.org');
    expect(out).not.toContain('c.d@example.org');
    expect(out).not.toContain('session_context');
    expect(out.trim().split('\n')).toHaveLength(1);
  });
});

describe('findSecrets：数字后面只跟收尾括号的值不算凭据（p1c /context 录制）', () => {
  test('JSON 最后一个键是数字时不误报', () => {
    expect(findSecrets('{"modelUsage":{"m":{"contextWindow":1000000,"maxOutputTokens":128000}},"x":1}')).toEqual([]);
    expect(findSecrets('"tokens":[12,"maxTokens":345678901]]')).toEqual([]);
  });

  test.each([
    ['数字后面还有别的字符', 'token=12345678}}abcdef'],
    ['字母数字混合', 'secret=8f3a9c2e7b}}'],
    ['括号在前', 'api_key=}}12345678abc'],
  ])('%s：仍然报出', (_name, text) => {
    expect(findSecrets(text).length).toBeGreaterThan(0);
  });
});

describe('findSecrets：auth status 的固定假值只放过完全相同的（p2-manager 任务 2.2）', () => {
  test('固定假邮箱、全零的组织 ID、固定假组织名不报', () => {
    const status = { loggedIn: true, authMethod: 'claude.ai', email: 'moor-test@example.invalid', orgId: '00000000-0000-0000-0000-000000000000', orgName: 'Moor Test Org' };
    expect(findSecrets(rec('out', status))).toEqual([]);
    // 多行的 auth status：每一行是不带 JSON 结构的文本
    expect(findSecrets(JSON.stringify(status, null, 2).split('\n').map((l) => rec('out', l)).join('\n'))).toEqual([]);
  });

  test.each([
    ['别的域名的同名邮箱', 'moor-test@example.com'],
    ['前面多了字符的邮箱', 'xmoor-test@example.invalid'],
    ['.invalid 下的别的邮箱', 'alice@example.invalid'],
    ['最后一位不是 0 的组织 ID', '00000000-0000-0000-0000-000000000001'],
  ])('反例：%s 仍然报出', (_name, value) => {
    expect(findSecrets(`id ${value} here`)).toContain(value);
  });

  test('多行 auth status 里的 "authMethod": "claude.ai" 不报；值不同的 auth 赋值仍然报出', () => {
    expect(findSecrets(rec('out', '  "authMethod": "claude.ai",'))).toEqual([]);
    expect(findSecrets(rec('out', '  "authMethod": "claude.ai-Xq7pLm2Rt9",')).length).toBeGreaterThan(0);
    expect(findSecrets(rec('out', '  "authToken": "claude.aiclaude.ai",')).length).toBeGreaterThan(0);
  });

  test('反例：组织名多了字符仍然报出', () => {
    expect(findSecrets(rec('out', { orgName: 'Moor Test Org Inc' })).length).toBeGreaterThan(0);
    expect(findSecrets(rec('out', '  "orgName": "Moor Test Orgs",')).length).toBeGreaterThan(0);
  });
});
