// 「不显示 Claude 账号信息和额度 / 模型列表」在 VM（Linux）上实际跑的过滤脚本（tasks 12.1，p1c design.md 决策 8、14）：
// exec-claude.ts 的 MODELS_FILTER_SCRIPT 从 stdin 读 claude 的 stream-json 输出，只打印 models 和 commands，账号字段不离开 VM。
// 用 bash 直接跑 `python3 -c <脚本>`，输入用录下的初始化响应（models.jsonl），邮箱换成 deepsea-account@example.invalid。
//
// 脚本的输出约定（本测试定的，实现照此）：
// - 找到 initialize 的成功响应（control_response，response.subtype 为 success，带 models）时：stdout 只有一行 JSON
//   {"models":[...],"commands":[...]}，以 0 退出；models 的项和顺序与响应里的相同；
// - 空行、非 JSON 行、不是对象的 JSON、其他类型的消息都跳过；
// - 没有 initialize 的成功响应（stdin 为空、只有别的消息、响应是 error）时：stdout 为空，以非 0 退出，
//   让主进程报"取不到模型列表"，不当成空列表。
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { execClaude } from '../scenarios/desktop-client/exec-api.ts';
import { ACCOUNT_EMAIL, cliFixture, initializeResponse } from '../scenarios/desktop-client/exec-fixtures.ts';
import type { Json } from '../scenarios/desktop-client/chat-recording.ts';

async function runFilter(input: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const { MODELS_FILTER_SCRIPT } = await execClaude();
  expect(typeof MODELS_FILTER_SCRIPT).toBe('string');
  const r = spawnSync('bash', ['-c', 'exec python3 -c "$DEEPSEA_MODELS_FILTER"'], {
    input,
    encoding: 'utf8',
    env: { ...process.env, DEEPSEA_MODELS_FILTER: MODELS_FILTER_SCRIPT },
    timeout: 15_000,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** 录下的初始化响应，account.email 换成 ACCOUNT_EMAIL；extra 合进 response.response。 */
function initLine(extra: Json = {}): { line: string; models: Json[] } {
  const init = structuredClone(initializeResponse(cliFixture('models')));
  // 录制的形态：带 account（含 email、subscriptionType）和 models
  expect(init.account).toBeDefined();
  expect(Array.isArray(init.models)).toBe(true);
  init.account.email = ACCOUNT_EMAIL;
  Object.assign(init, extra);
  const msg = { type: 'control_response', response: { subtype: 'success', request_id: 'models', response: init } };
  return { line: JSON.stringify(msg), models: init.models as Json[] };
}

/** 一条带账号邮箱的其他消息（不该被原样带出去）。 */
const SYSTEM_WITH_ACCOUNT = JSON.stringify({ type: 'system', subtype: 'status', account: { email: ACCOUNT_EMAIL, organization: 'deepsea-test-org' } });

function expectNoAccount(stdout: string): void {
  expect(stdout).not.toContain(ACCOUNT_EMAIL);
  expect(stdout).not.toContain('"account"');
  expect(stdout).not.toContain('subscriptionType');
  expect(stdout).not.toContain('deepsea-test-org');
}

describe('模型列表过滤脚本', () => {
  it('不显示 Claude 账号信息和额度 / 模型列表：输入带 account 和邮箱，输出只有 models 和 commands', async () => {
    const { line, models } = initLine();
    expect(line).toContain(ACCOUNT_EMAIL);
    const r = await runFilter(`${line}\n`);
    expect(r.status).toBe(0);
    const outLines = r.stdout.split('\n').filter((l) => l.trim() !== '');
    expect(outLines.length).toBe(1);
    const out = JSON.parse(outLines[0]!) as Json;
    expect(Object.keys(out).sort()).toEqual(['commands', 'models']);
    expect((out.models as Json[]).map((m) => m.value)).toEqual(models.map((m) => m.value));
    expect(out.commands).toEqual([]);
    expectNoAccount(r.stdout);
  });

  it('不显示 Claude 账号信息和额度 / 模型列表：commands 原样带出，账号照样去掉', async () => {
    const { line } = initLine({ commands: [{ name: 'deepsea-cmd', description: 'deepsea test command', argumentHint: '<arg>' }] });
    const r = await runFilter(`${line}\n`);
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout.trim()) as Json;
    expect((out.commands as Json[]).map((c) => c.name)).toEqual(['deepsea-cmd']);
    expectNoAccount(r.stdout);
  });

  it('不显示 Claude 账号信息和额度 / 模型列表：空行、非 JSON 行、不是对象的 JSON 和其他消息都跳过', async () => {
    const { line, models } = initLine();
    const input = [
      '',
      'not json at all',
      '{"type":"control_response",', // 半截 JSON
      '[1,2,3]',
      '"a string"',
      '42',
      'null',
      SYSTEM_WITH_ACCOUNT,
      JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: 'other', error: 'deepsea-test error' } }),
      line,
      SYSTEM_WITH_ACCOUNT,
      'trailing garbage',
    ].join('\n');
    const r = await runFilter(`${input}\n`);
    expect(r.status).toBe(0);
    const outLines = r.stdout.split('\n').filter((l) => l.trim() !== '');
    expect(outLines.length).toBe(1);
    const out = JSON.parse(outLines[0]!) as Json;
    expect(Object.keys(out).sort()).toEqual(['commands', 'models']);
    expect((out.models as Json[]).map((m) => m.value)).toEqual(models.map((m) => m.value));
    expectNoAccount(r.stdout);
  });

  it('不显示 Claude 账号信息和额度 / 模型列表：没有 initialize 的成功响应时 stdout 为空、以非 0 退出', async () => {
    const inputs = [
      '',
      `not json\n${SYSTEM_WITH_ACCOUNT}\n`,
      `${JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: 'models', error: 'deepsea-test error' } })}\n`,
    ];
    for (const input of inputs) {
      const r = await runFilter(input);
      expect(r.status, `输入 ${JSON.stringify(input)}`).not.toBe(0);
      expect(r.status, `输入 ${JSON.stringify(input)}`).not.toBeNull();
      expect(r.stdout).toBe('');
      expectNoAccount(r.stdout + r.stderr);
    }
  });
});
