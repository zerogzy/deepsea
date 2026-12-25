// 场景测试（单元层）：product-naming / 旧名字的凭据和环境变量不再有效 / 使用端日志按新前缀脱敏，切成两段写也一样
// 依据：openspec/changes/rename-to-deepsea/specs/product-naming/spec.md「旧名字的凭据和环境变量不再有效」，
// design.md 决策 9 第一条、决策 10（使用端日志脱敏：格式规则和分片保留规则按新前缀重写，每一个切分点都测到）。
//
// 接口：client/src/main/log-redact.ts 的 createRedactor()；writer(sink) 的 write 把末尾可能是凭据开头的一段留到下一次写入，
// flush 写出留下的部分。凭据不登记（不调 addSecret），靠格式规则兜住。凭据都是手写的假值，只是格式对。
//
// 切分点取遍整行的每一个位置（从第 0 个字符到行尾），其中包括凭据内部的每一处，也就包括切在 11 个字符的前缀中间的每一处。
// 每种切法都断言：写出去的内容里没有凭据原文，也没有凭据去掉开头 k 个字符之后剩下的部分（k 从 1 取到只剩 6 个字符为止，
// 覆盖去掉前缀之后的主体和主体的每一段结尾）。主体用的字符组合不会在前后文字和打码标记里出现。
import { expect, test } from 'vitest';
import { createRedactor } from '../../../src/main/log-redact.ts';

/** 43 个 base64url 字符的假主体。 */
const BODY_RT = 'Zq3Xw9-Lm_Pk7Rt2Vn8Bc4Hj6Fd1Gs5Ky0Ue_Oa-Tiu';
const BODY_TK = 'Hw4-Ny8_Qe2Jx6Ua0Kc3Mz7Pb5Rv9Ld1Sf_Tg-Yo2Ei';
/** 检查到的最短后缀长度。 */
const MIN_SUFFIX = 6;

/** 分两次写入 line（切在 cut），flush，返回写出去的全部内容。 */
function writeInTwo(line: string, cut: number): string {
  const r = createRedactor();
  const out: string[] = [];
  const w = r.writer((t) => out.push(t));
  w.write(line.slice(0, cut));
  w.write(line.slice(cut));
  w.flush();
  return out.join('');
}

function checkAllCuts(secret: string): void {
  expect(secret).toMatch(/^deepsea_(rt|tk)_[A-Za-z0-9_-]{43}$/);
  const before = 'refresh failed: ';
  const after = ' (retry later)\n';
  const line = before + secret + after;
  const start = before.length;
  let cutsInsideSecret = 0;
  let cutsInsidePrefix = 0;
  for (let cut = 0; cut <= line.length; cut++) {
    if (cut > start && cut < start + secret.length) cutsInsideSecret++;
    if (cut > start && cut < start + 'deepsea_rt_'.length) cutsInsidePrefix++;
    const out = writeInTwo(line, cut);
    const label = `切在第 ${cut} 个字符（凭据内第 ${cut - start} 个）`;
    expect(out.includes(secret), `${label}：凭据原文`).toBe(false);
    for (let k = 1; k <= secret.length - MIN_SUFFIX; k++) {
      expect(out.includes(secret.slice(k)), `${label}：去掉开头 ${k} 个字符后剩下的部分`).toBe(false);
    }
    // 凭据前后的文字照常写出
    expect(out.startsWith(before), `${label}：前面的文字`).toBe(true);
    expect(out.endsWith(after), `${label}：后面的文字`).toBe(true);
  }
  // 确认确实取遍了凭据内部的每一处，包括前缀中间的 10 处
  expect(cutsInsideSecret).toBe(secret.length - 1);
  expect(cutsInsidePrefix).toBe(10);
}

test('product-naming / 旧名字的凭据和环境变量不再有效 / 使用端日志按新前缀脱敏，切成两段写也一样', () => {
  checkAllCuts('deepsea_rt_' + BODY_RT);
  checkAllCuts('deepsea_tk_' + BODY_TK);
});
