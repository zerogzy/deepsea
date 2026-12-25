// 场景测试（单元层）：product-naming / 旧名字的凭据和环境变量不再有效 / 审计按新前缀脱敏
// 依据：openspec/changes/rename-to-deepsea/specs/product-naming/spec.md「旧名字的凭据和环境变量不再有效」，
// design.md 决策 10（管理端审计脱敏：deepsea_(at|rt|tk|as)_ 加 43 个 base64url 字符换成 [已打码:deepsea]）。
// 接口：manager/src/audit/redact.ts 的 redactText(text)。凭据都是手写的假值，只是格式对。
import { expect, test } from 'vitest';
import { redactText } from '../../../src/audit/redact.ts';

const MASK = '[已打码:deepsea]';
/** 43 个 base64url 字符的假主体，四个凭据各用一个。 */
const BODIES = {
  at: 'Zq3Xw9-Lm_Pk7Rt2Vn8Bc4Hj6Fd1Gs5Ky0Ue_Oa-Tiu',
  rt: 'Hw4-Ny8_Qe2Jx6Ua0Kc3Mz7Pb5Rv9Ld1Sf_Tg-Yo2Ei',
  tk: 'Cb7_Vm3-Xn9Ql5Wd1Fg8Hk2Js6Pr0Tz4Ya-Ue_Io3Lo',
  as: 'Mp2-Rs6_Tu0Vw4Xy8Za3Bc7De1Fg5Hi9Jk_Lm-No2Qr',
} as const;

test('product-naming / 旧名字的凭据和环境变量不再有效 / 审计按新前缀脱敏', () => {
  for (const b of Object.values(BODIES)) expect(b).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const at = 'deepsea_at_' + BODIES.at;
  const rt = 'deepsea_rt_' + BODIES.rt;
  const tk = 'deepsea_tk_' + BODIES.tk;
  const as = 'deepsea_as_' + BODIES.as;

  // 四个凭据在同一段文本里
  const text = `agent=${at} refresh: ${rt}\nAuthorization: Bearer ${tk} cookie deepsea_admin=${as};`;
  const out = redactText(text);
  expect(out).toBe(`agent=${MASK} refresh: ${MASK}\nAuthorization: Bearer ${MASK} cookie deepsea_admin=${MASK};`);
  for (const secret of [at, rt, tk, as]) {
    expect(out).not.toContain(secret);
    // 主体也不出现（防止只换掉了前缀）
    expect(out).not.toContain(secret.slice('deepsea_xx_'.length));
  }

  // 每个单独出现时也一样
  for (const secret of [at, rt, tk, as]) expect(redactText(`x ${secret} y`)).toBe(`x ${MASK} y`);
});
