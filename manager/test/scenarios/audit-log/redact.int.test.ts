// 场景测试：audit-log / 凭据打码（两个场景）
// 依据：openspec/changes/p2-manager/specs/audit-log/spec.md「凭据打码」；design.md 决策 11（遍历记录里所有的 JSON 字符串值，
// 键不动，依次替换 deepsea_(at|rt|tk|as)_ 加 43 个 base64url 字符 → [已打码:deepsea]，sk-ant-<字母><两位数字>-<20 个以上> →
// [已打码:claude]；其余内容保持原文）；manager/src/audit/redact.ts（DEEPSEA_MASK、CLAUDE_MASK）。
//
// 凭据都是测试现拼的假串（符合格式），不读任何真实凭据。
import { afterEach, describe, expect, test } from 'vitest';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { CLAUDE_MASK, DEEPSEA_MASK } from '../../../src/audit/redact.ts';
import { execResult } from '../helpers.ts';
import { assistantText, auditText, call, fakeChars, fakeClaudeToken, fakeDeepSeaToken, messagesOf, mgrEvent, openSession, subOnline, waitAudit } from './helpers.ts';

let tm: TestManager | undefined;
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
});

describe('audit-log / 凭据打码 / 对话里出现凭据', () => {
  test('claude 的一条回复里有 sk-ant-oat01- 开头的 80 个字符的串和一个 deepsea_at_ 开头的接入凭据：审计里这两处分别是 [已打码:claude] 和 [已打码:deepsea]，其余文字相同；审计文件里找不到这两个串', async () => {
    expect(CLAUDE_MASK).toBe('[已打码:claude]');
    expect(DEEPSEA_MASK).toBe('[已打码:deepsea]');
    const m = (tm = await startTestManager());
    const s = await m.adminSession();
    const ctx = await subOnline(m, s, 'alice', 'vm-a');
    await openSession(ctx, 's1');

    const claude = fakeClaudeToken(1);
    const deepsea = fakeDeepSeaToken(2);
    expect(claude).toHaveLength(80);
    expect(deepsea).toHaveLength(54);
    const text = (a: string, b: string): string => `文件里的 token 是 ${a} ，接入凭据是 ${b} ，请不要外传。`;
    mgrEvent(ctx.A, 's1', 1, assistantText(text(claude, deepsea)));

    const recs = await waitAudit(m, (r) => messagesOf(r, 's1').length >= 1, 's1 的消息');
    const msg = messagesOf(recs, 's1')[0]!.message;
    expect(msg).toEqual(assistantText(text(CLAUDE_MASK, DEEPSEA_MASK)));
    const all = await auditText(m);
    expect(all).not.toContain(claude);
    expect(all).not.toContain(deepsea);
    // 日志里也没有（第二道防线）
    expect(m.logLines.some((l) => l.includes(claude) || l.includes(deepsea))).toBe(false);
  });

  test('JSON 字符串值里（工具调用的参数、exec 的命令和输出）的凭据也打码，对象的键不动', async () => {
    const m = (tm = await startTestManager());
    const s = await m.adminSession();
    const ctx = await subOnline(m, s, 'alice', 'vm-a');
    await openSession(ctx, 's1');
    const claude = fakeClaudeToken(3, 90, 'sk-ant-api03-');
    const rt = fakeDeepSeaToken(4, 'rt');
    const toolUse = {
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: `curl -H "x-api-key: ${claude}" https://example.invalid`, env: { [rt.slice(0, 'deepsea_rt'.length)]: rt } } }] },
    };
    mgrEvent(ctx.A, 's1', 1, toolUse);
    await call(ctx.c, ctx.A, 'x1', 'exec', { command: `echo ${rt}` }, { result: execResult(`${rt}\n`) });

    const recs = await waitAudit(m, (r) => messagesOf(r, 's1').length >= 1 && r.some((x) => x.cat === 'exec'), '消息和 exec 的记录');
    const input = messagesOf(recs, 's1')[0]!.message.message.content[0].input;
    expect(input.command).toBe(`curl -H "x-api-key: ${CLAUDE_MASK}" https://example.invalid`);
    expect(input.env).toEqual({ deepsea_rt: DEEPSEA_MASK });
    const ex = recs.find((x) => x.cat === 'exec')!;
    expect(ex.command).toBe(`echo ${DEEPSEA_MASK}`);
    expect(ex.stdout.text).toBe(`${DEEPSEA_MASK}\n`);
    const all = await auditText(m);
    expect(all).not.toContain(claude);
    expect(all).not.toContain(rt);
  });
});

describe('audit-log / 凭据打码 / 形似但不是凭据', () => {
  test('回复里有 sk-ant- 后面只跟 5 个字符的串、deepsea_at_ 后面只有 10 个字符的串：审计里保持原文', async () => {
    const m = (tm = await startTestManager());
    const s = await m.adminSession();
    const ctx = await subOnline(m, s, 'alice', 'vm-a');
    await openSession(ctx, 's1');
    const shortClaude = `sk-ant-${fakeChars(5, 5)}`;
    const shortDeepSea = `deepsea_at_${fakeChars(10, 6)}`;
    const reply = assistantText(`配置项写成 ${shortClaude} 和 ${shortDeepSea} 都只是示例。`);
    mgrEvent(ctx.A, 's1', 1, reply);

    const recs = await waitAudit(m, (r) => messagesOf(r, 's1').length >= 1, 's1 的消息');
    expect(messagesOf(recs, 's1')[0]!.message).toEqual(reply);
    const all = await auditText(m);
    expect(all).toContain(shortClaude);
    expect(all).toContain(shortDeepSea);
  });
});
