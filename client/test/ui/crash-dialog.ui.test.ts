// 主进程出错时的错误框也走日志脱敏层（p1c 审查意见 M8）：堆栈里的 token 不出现在框里。
// 测试替身的 showErrorBox 会让应用退出，这里在主进程里换成只记下内容的版本。
import { expect, test } from 'vitest';
import { launchMoor } from '../ui-kit/index.ts';

/** 假 token：登录时注册进脱敏层（连不上没关系，login 一开始就注册）。 */
const TOKEN = 'moor-test-crash-dialog-token-5f1c9a';

test('错误框里的堆栈没有 token 原文', async () => {
  const moor = await launchMoor();
  try {
    await moor.app.evaluate(({ dialog }) => {
      const g = globalThis as unknown as { __boxes: string[] };
      g.__boxes = [];
      dialog.showErrorBox = (_title: string, content: string) => void g.__boxes.push(content);
    });
    // 地址连不上（端口 1），登录失败；token 在这之前已经注册
    await moor.window.evaluate((t) => (globalThis as unknown as { api: { authLogin(u: string, t: string): Promise<unknown> } }).api.authLogin('wss://127.0.0.1:1/client', t), TOKEN);
    await moor.app.evaluate((_e, t) => {
      (process.emit as (event: string, ...args: unknown[]) => boolean)('uncaughtException', new Error(`moor-test-crash-before ${t} moor-test-crash-after`));
    }, TOKEN);
    const boxes = await moor.app.evaluate(() => (globalThis as unknown as { __boxes: string[] }).__boxes);
    // 前提：错误框确实弹了，内容是这个错误
    expect(boxes).toHaveLength(1);
    expect(boxes[0]).toContain('moor-test-crash-before [REDACTED] moor-test-crash-after');
    expect(boxes[0]).not.toContain(TOKEN);
  } finally {
    await moor.close();
  }
});
