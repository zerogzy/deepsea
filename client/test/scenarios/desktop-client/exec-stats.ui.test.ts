// 场景测试（界面层）：desktop-client「花费和 token 统计」（p1c design.md 决策 10、14，tasks 12.1）。
// 统计页的数字要从干净的统计算起，所以单独一个文件（自己的一套后端和应用）：「一轮之后的统计」排在第一个，
// 它之前没有别的用例跑过一轮；「输入 /usage 或 /cost」为了同步也跑一轮，排在它后面。
// ev 里带的按模型数据在 exec-usage.int.test.ts。
//
// 造数据：
// - 共用一套后端和一个已登录的应用（sharedChat）；claude 用回放 single，期望值从录制的 result 里读：
//   模型 M 是 modelUsage 里唯一的键，a、b、c、d 是它的 inputTokens、outputTokens、cacheCreationInputTokens、
//   cacheReadInputTokens，x 是它的 costUSD（等于 total_cost_usd）；
// - 今天这一行的键是本机日期 YYYY-MM-DD，对话那一行的键是对话列表项的 data-conversation-id；
// - token 数按整数比较（去掉千分位的逗号和空白），花费按界面约定的写法 '$' + x.toFixed(4)；
// - 统计页没有关闭按钮的 testid：按 Esc 收起（假定 Esc 关闭统计页，见报告）。
import type { Locator, Page } from 'playwright';
import { expect, test } from 'vitest';
import { ATTRS, byAttr, expectCommandsNotSent, hidden, ids, newChat, recording, results, send, sessionSid, sharedChat, UI_WAIT_MS, userInputText, visible, waitTurnEnd } from './chat-helpers.ts';
import type { Json } from './chat-recording.ts';

const chat = sharedChat();

function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 统计页里某个分组、某个键的行。 */
function statsRows(w: Page, group: string, key: string): Locator {
  return w.locator(`[data-testid="${ids.stats.row}"][${ATTRS.statsGroup}=${JSON.stringify(group)}][${ATTRS.statsKey}=${JSON.stringify(key)}]`);
}

interface RowNumbers {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
  total: number;
  cost: string;
}

async function rowNumbers(row: Locator): Promise<RowNumbers> {
  const text = async (id: string): Promise<string> => ((await row.getByTestId(id).first().textContent({ timeout: UI_WAIT_MS })) ?? '').trim();
  const num = async (id: string): Promise<number> => Number((await text(id)).replace(/[,\s]/g, ''));
  return {
    input: await num(ids.stats.input),
    output: await num(ids.stats.output),
    cacheWrite: await num(ids.stats.cacheWrite),
    cacheRead: await num(ids.stats.cacheRead),
    total: await num(ids.stats.total),
    cost: await text(ids.stats.cost),
  };
}

async function closeStats(w: Page): Promise<void> {
  await w.keyboard.press('Escape');
  await hidden(w.getByTestId(ids.stats.page));
}

// ---------- 花费和 token 统计 ----------

test('花费和 token 统计 / 一轮之后的统计', async () => {
  const script = recording('single');
  const [result] = results(script);
  expect(results(script).length).toBe(1);
  // 录制的形态：只有一个模型，costUSD 等于 total_cost_usd
  const modelUsage = result!.obj.modelUsage as Record<string, Json>;
  expect(Object.keys(modelUsage).length).toBe(1);
  const m = Object.keys(modelUsage)[0]!;
  const mu = modelUsage[m]!;
  expect(mu.costUSD).toBe(result!.obj.total_cost_usd);
  const a = mu.inputTokens as number;
  const b = mu.outputTokens as number;
  const c = mu.cacheCreationInputTokens as number;
  const d = mu.cacheReadInputTokens as number;
  const want: RowNumbers = { input: a, output: b, cacheWrite: c, cacheRead: d, total: a + b + c + d, cost: `$${(mu.costUSD as number).toFixed(4)}` };

  await chat([script], async ({ rpcs, w }) => {
    await newChat(w);
    await send(w, userInputText(script));
    await waitTurnEnd(w);
    const sid = await sessionSid(rpcs);
    const conv = await byAttr(w, ids.conversations.item, ATTRS.sid, sid).first().getAttribute(ATTRS.conversationId, { timeout: UI_WAIT_MS });
    expect(conv).toBeTruthy();

    await send(w, '/usage');
    await visible(w.getByTestId(ids.stats.page));
    // 今天这一行里模型 M 的数字
    const dayRow = statsRows(w, 'day', today()).filter({ has: w.getByTestId(ids.stats.rowModel).filter({ hasText: m }) });
    await dayRow.first().waitFor({ state: 'attached', timeout: UI_WAIT_MS });
    expect(await dayRow.count()).toBe(1);
    const day = await rowNumbers(dayRow);
    expect({ ...day, cost: day.cost.includes(want.cost) ? want.cost : day.cost }).toEqual(want);
    // 这个对话那一行的数字相同
    const convRow = statsRows(w, 'conversation', conv!);
    await convRow.first().waitFor({ state: 'attached', timeout: UI_WAIT_MS });
    expect(await convRow.count()).toBe(1);
    const byConv = await rowNumbers(convRow);
    expect({ ...byConv, cost: byConv.cost.includes(want.cost) ? want.cost : byConv.cost }).toEqual(want);
    await closeStats(w);
  });
});

// 放在「一轮之后的统计」后面：这里为了同步再跑一轮，排在前面会让那个用例的统计多出一轮
test('花费和 token 统计 / 输入 /usage 或 /cost', async () => {
  const script = recording('single');
  await chat([script], async ({ rpcs, w }) => {
    await newChat(w);
    await send(w, '/usage');
    await visible(w.getByTestId(ids.stats.page));
    expect(rpcs('session.send')).toEqual([]);
    await closeStats(w);

    await send(w, '/cost');
    await visible(w.getByTestId(ids.stats.page));
    expect(rpcs('session.send')).toEqual([]);
    await closeStats(w);
    // 同步点：再发一条普通消息、等这一轮结束，之后确认前面两条命令都没有发出去（也没有为它们开会话）
    await expectCommandsNotSent(w, rpcs, userInputText(script), ['/usage', '/cost']);
  });
});
