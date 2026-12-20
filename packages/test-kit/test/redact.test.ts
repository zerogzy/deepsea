// 录制脱敏的规则（design.md 决策 15）。下面的值都是编出来的假数据，不是真的凭据。
import { describe, expect, test } from 'vitest';
import { findSecrets, redactRecording, Redactor } from '../src/redact.ts';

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
    const s = 'claude-agent-sdk-user-message-queue /home/moor/moor-vm/work req_1 1234567890123456789012345';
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
    expect(findSecrets('/home/moor/.claude/projects/-tmp-x/memory/ https://docs.example.org/a/b/c')).toEqual([]);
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
    for (const p of ['/home/moor/moor-vm/work/node_modules/.pnpm', 'docs/a/b/c', '/run/user/1000/cc-socks/10404.sock', 'a+b/c']) {
      expect(r.text(p)).toBe(p);
    }
  });

  test('findSecrets 报出紧挨着占位符的残片（替换不完整时的兜底）', () => {
    expect(findSecrets('Y7Gipm4TgvvG0K+REDACTED_1+3PdFFxeTEYg=').length).toBeGreaterThan(0);
    // 路径里挨着占位符的单词不算。
    expect(findSecrets('/home/moor/.claude/projects/REDACTED_1/memory/')).toEqual([]);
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
