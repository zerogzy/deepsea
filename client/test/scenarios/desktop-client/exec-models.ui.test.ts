// 场景测试（界面层）：desktop-client「不显示 Claude 账号信息和额度」的模型列表（p1c design.md 决策 8、14，tasks 12.1）。
// 返回数据和 exec 输出里没有邮箱在 exec-cli.int.test.ts 测；这里测模型选择列出模型、传给渲染进程的数据里没有邮箱。
// VM 上的过滤脚本本身在 client/test/vm-scripts/models.linux.test.ts。
//
// 造数据：
// - 模型列表要在应用启动之前换成带邮箱的录制（应用可能一登录就取模型列表），所以这个用例自己起后端和应用：
//   startUiBackend → useAccountFixtures（models.jsonl 的 account.email 换成 deepsea-account@example.invalid）→ 启动、登录；
// - claude 用回放 single，先跑一轮再打开对话里的模型选择（和切换模型的用例一样）；
// - 期望的模型从录下的初始化响应里读（value）；
// - "传给渲染进程的数据"查三处：页面的 HTML、渲染进程的 localStorage 和 sessionStorage、应用的数据目录。
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { assertSandboxPython, launchDeepSea, loginDeepSea, startUiBackend } from '../../ui-kit/index.ts';
import type { DeepSeaApp } from '../../ui-kit/index.ts';
import { ATTRS, byAttr, expectReplayClean, filesContaining, ids, newChat, recording, send, trackedReplay, UI_WAIT_MS, userInputText, visible, waitTurnEnd } from './chat-helpers.ts';
import type { Json } from './chat-recording.ts';
import { ACCOUNT_EMAIL, callsFrom, cliFixture, initializeResponse, useAccountFixtures } from './exec-fixtures.ts';

test('不显示 Claude 账号信息和额度 / 模型列表', async () => {
  const models = (initializeResponse(cliFixture('models')).models as Json[]).map((m) => String(m.value));
  // 录制的形态：返回的模型里有 sonnet
  expect(models).toContain('sonnet');
  const script = recording('single');
  const replay = trackedReplay([script]);
  const be = await startUiBackend({ claude: replay.seq });
  let deepsea: DeepSeaApp | undefined;
  try {
    assertSandboxPython(be.sandbox);
    const dir = useAccountFixtures(be.sandbox);
    expect(readFileSync(path.join(dir, 'models.jsonl'), 'utf8')).toContain(ACCOUNT_EMAIL);
    const calls = callsFrom(be.claudeCalls);
    deepsea = await launchDeepSea({ stubs: { openDialog: [be.caPath] } });
    const w = deepsea.window;
    await loginDeepSea(deepsea, be);

    await newChat(w);
    await send(w, userInputText(script));
    await waitTurnEnd(w);
    await w.getByTestId(ids.controls.model).first().click({ timeout: UI_WAIT_MS });
    // 模型列表是从 VM 上的 claude 取的（用的是带邮箱的那份录制）
    await expect
      .poll(() => (calls().some((c) => c.fixture === 'models.jsonl') ? 'ok' : `VM 上的 claude 没有被调用取模型列表：${JSON.stringify(calls().map((c) => c.args))}`), { timeout: UI_WAIT_MS })
      .toBe('ok');
    // 列出的是 claude 返回的模型：每一项都是返回的模型之一，至少有返回里的 sonnet。
    // 不要求每个返回值都单独一项：模型选择沿用 claude-remote 的分组（按系列合并，default 和带日期的版本不单列）。
    await visible(byAttr(w, ids.controls.modelOption, ATTRS.name, 'sonnet'));
    const shown = await w.getByTestId(ids.controls.modelOption).evaluateAll((els, attr) => els.map((e) => (e as unknown as { getAttribute(n: string): string | null }).getAttribute(attr)), ATTRS.name);
    expect(shown.length).toBeGreaterThan(0);
    for (const name of shown) expect(models, `模型选择里的"${name}"不是 claude 返回的模型`).toContain(name);

    // 传给渲染进程的数据里没有邮箱
    expect(await w.content()).not.toContain(ACCOUNT_EMAIL);
    const stored = await w.evaluate(() => {
      type Store = { length: number; key(i: number): string | null; getItem(k: string): string | null };
      const g = globalThis as unknown as { localStorage: Store; sessionStorage: Store };
      const dump = (s: Store): string[] => {
        const out: string[] = [];
        for (let i = 0; i < s.length; i++) {
          const k = s.key(i);
          if (k !== null) out.push(`${k}=${s.getItem(k) ?? ''}`);
        }
        return out;
      };
      return [...dump(g.localStorage), ...dump(g.sessionStorage)].join('\n');
    });
    expect(stored).not.toContain(ACCOUNT_EMAIL);
    await w.keyboard.press('Escape');
    const app = deepsea;
    deepsea = undefined;
    await app.close();
    expect(filesContaining(app.userData, ACCOUNT_EMAIL)).toEqual([]);
    expectReplayClean(replay);
  } finally {
    try {
      if (deepsea !== undefined) await deepsea.close();
    } finally {
      await be.close();
    }
  }
});
