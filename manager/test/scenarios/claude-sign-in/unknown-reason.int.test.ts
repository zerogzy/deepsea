// 场景测试：wire-protocol / P2 新增的错误码 / 原因不在列表里（管理端这一侧，经后台接口看）
// 依据：openspec/changes/p2-manager/specs/wire-protocol/spec.md 的"原因不在列表里"（管理端收到 SIGN_IN_FAILED、data.reason
// 为 whatever 的响应：调用方拿到 SIGN_IN_FAILED，原因按未知处理，后台显示"授权失败"）；design.md 决策 12 的映射表
// （reason 不认识 → 409 sign_in_failed，页面显示"授权失败"）、决策 7（message 是页面直接显示的中文，对照表只在服务端，
// sign_in_failed 的 message 是"授权失败"）。
//
// 中转端用原始连接模拟，测试自己回 agent.signIn.submit。
import { afterEach, describe, expect, test } from 'vitest';
import { RECORDED_LINK } from '../../../../agent/test/scenarios/claude-sign-in/derived-recordings.ts';
import { answerSubmit, harness, signInSubmit, startWithRaw, stateOf, vmWithRawAgent } from './helpers.ts';

const h = harness();
afterEach(() => h.teardown());

describe('wire-protocol / P2 新增的错误码 / 原因不在列表里', () => {
  test('中转端对 agent.signIn.submit 回 SIGN_IN_FAILED、data.reason 为 whatever：后台返回 409，error 为 sign_in_failed，message 为"授权失败"', async () => {
    const { m, s } = await h.setup();
    const { vmId, A } = await vmWithRawAgent(m, s, 'vm-a');
    await startWithRaw(s, vmId, A, RECORDED_LINK);
    const resP = signInSubmit(s, vmId, 'AbCdEfGhIj#KlMnOpQrSt');
    await answerSubmit(A, { reason: 'whatever' });
    const res = await resP;
    expect(res.status, `error=${String(res.body?.error)}`).toBe(409);
    expect(res.body.error).toBe('sign_in_failed');
    expect(res.body.message).toBe('授权失败');
    // 不认识的原因不原样透给页面
    expect(res.text.includes('whatever')).toBe(false);
    expect(await stateOf(s, vmId)).toBe('awaiting_auth');
  });
});
