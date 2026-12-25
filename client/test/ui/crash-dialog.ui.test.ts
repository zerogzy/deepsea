// 主进程出错时的错误框也走日志脱敏层（p1c 审查意见 M8）：堆栈里的密码不出现在框里。
// p2-manager 起登录用子账号的用户名和密码（tasks.md 18.3 清单：authLogin(url, username, password)，断言的秘密换成密码）。
// 测试替身的 showErrorBox 会让应用退出，这里在主进程里换成只记下内容的版本。
import { expect, test } from 'vitest';
import { launchDeepSea } from '../ui-kit/index.ts';

/** 假密码：登录时注册进脱敏层（连不上没关系，login 一开始就注册）。 */
const PASSWORD = 'deepsea-test-crash-dialog-pass-5f1c9a';

test('错误框里的堆栈没有密码原文', async () => {
  const deepsea = await launchDeepSea();
  try {
    await deepsea.app.evaluate(({ dialog }) => {
      const g = globalThis as unknown as { __boxes: string[] };
      g.__boxes = [];
      dialog.showErrorBox = (_title: string, content: string) => void g.__boxes.push(content);
    });
    // 地址连不上（端口 1），登录失败；密码在这之前已经注册
    await deepsea.window.evaluate(
      (p) => (globalThis as unknown as { api: { authLogin(u: string, n: string, p: string): Promise<unknown> } }).api.authLogin('wss://127.0.0.1:1/client', 'deepsea-test-user', p),
      PASSWORD,
    );
    await deepsea.app.evaluate((_e, p) => {
      (process.emit as (event: string, ...args: unknown[]) => boolean)('uncaughtException', new Error(`deepsea-test-crash-before ${p} deepsea-test-crash-after`));
    }, PASSWORD);
    const boxes = await deepsea.app.evaluate(() => (globalThis as unknown as { __boxes: string[] }).__boxes);
    // 前提：错误框确实弹了，内容是这个错误
    expect(boxes).toHaveLength(1);
    expect(boxes[0]).toContain('deepsea-test-crash-before [REDACTED] deepsea-test-crash-after');
    expect(boxes[0]).not.toContain(PASSWORD);
  } finally {
    await deepsea.close();
  }
});
