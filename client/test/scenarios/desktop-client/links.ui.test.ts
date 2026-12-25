// 场景测试（界面层）：desktop-client「外部链接和授权链接」，以及 tasks 15.0 的安全项 T4、T5、T6（p1c design.md 决策 12、14）。
// 放在界面层：点链接、窗口跳不跳转、授权卡片显不显示只有在应用里才看得到；主进程的协议检查用渲染进程直接调接口测（T4）。
//
// 造数据：
// - 共用一套后端和一个已登录的应用（sharedChat），每个用例新建对话；
// - 带链接的回复、带授权链接的工具结果是手写的回放数据，不录制真实 claude：
//   - 回复：录制 single 里 claude 回的文字 "pong"（流式的 text_delta 和 assistant 消息）换成一段带链接的 Markdown；
//   - 工具结果：录制 bash 里 Bash 的输出 "moor-bash-ok"（user 消息里的 tool_result 和 tool_use_result）换成一段带授权链接的文字；
//   其余各行（初始化、result、会话 ID）照录制原样，回放照常核对 SDK 的输入；
// - shell.openExternal 由 stubs 替换，只记下调用（deepsea.stubCalls()），测试不会真的打开浏览器；
// - "窗口没有跳转"：主进程里所有窗口的 webContents.getURL() 点之前和点之后一样，窗口也没有多出来。
import { expect, test } from 'vitest';
import type { Page } from 'playwright';
import type { ReplayScript } from '../../../../packages/test-kit/src/index.ts';
import type { DeepSeaApp } from '../../ui-kit/index.ts';
import { ids, newChat, recording, send, sharedChat, UI_WAIT_MS, userInputText, visible, waitTurnEnd } from './chat-helpers.ts';
import type { Json } from './chat-helpers.ts';
import { callApi } from './files-ui-helpers.ts';

const chat = sharedChat();

const HTTPS_LINK = 'https://example.invalid/page';
const FILE_LINK = 'file:///C:/Windows/win.ini';
const JS_LINK = 'javascript:alert(1)';
/** 每个用例最后点的 https 链接（或直接调的接口）：等它被记下，说明前面的点击都已经处理完。 */
const SENTINEL = 'https://example.invalid/deepsea-sentinel';
const CLAUDE_AUTH = 'https://claude.ai/oauth/authorize?client_id=x&response_type=code';
/** 对照：别的服务（GitHub）的授权链接照常显示卡片，证明这段工具结果确实走到了授权卡片的判断。 */
const GITHUB_AUTH = 'https://github.com/login/oauth/authorize?client_id=deepsea-test&response_type=code';

// ---------- 手写的回放数据 ----------

/** 把对象里所有等于 from 的字符串换成 to，返回换了几处。 */
function replaceStrings(v: unknown, from: string, to: string): { value: unknown; count: number } {
  if (v === from) return { value: to, count: 1 };
  if (Array.isArray(v)) {
    let count = 0;
    const value = v.map((x) => {
      const r = replaceStrings(x, from, to);
      count += r.count;
      return r.value;
    });
    return { value, count };
  }
  if (v !== null && typeof v === 'object') {
    let count = 0;
    const value: Json = {};
    for (const [k, x] of Object.entries(v)) {
      const r = replaceStrings(x, from, to);
      count += r.count;
      value[k] = r.value;
    }
    return { value, count };
  }
  return { value: v, count: 0 };
}

/**
 * 录制的副本：claude 输出（out）里满足 pick 的行中，等于 from 的字符串都换成 to。
 * 换的处数少于 atLeast 时报错（录制变了，手写的数据就不成立）。
 */
function rewriteOut(script: ReplayScript, name: string, pick: (o: Json) => boolean, from: string, to: string, atLeast: number): ReplayScript {
  let total = 0;
  const lines = script.lines.map((l) => {
    if (l.dir !== 'out') return l;
    let obj: unknown;
    try {
      obj = JSON.parse(l.line);
    } catch {
      return l;
    }
    if (obj === null || typeof obj !== 'object' || !pick(obj as Json)) return l;
    const r = replaceStrings(obj, from, to);
    total += r.count;
    return r.count === 0 ? l : { ...l, line: JSON.stringify(r.value) };
  });
  if (total < atLeast) throw new Error(`${script.name}: expected at least ${atLeast} occurrences of ${JSON.stringify(from)}, found ${total}`);
  return { ...script, name, lines };
}

/** single 的回复文字换成 markdown（流式的 text_delta 和 assistant 消息里的 text 都换）。 */
function replyWith(markdown: string): ReplayScript {
  const single = recording('single');
  return rewriteOut(single, 'deepsea-test-links-reply', (o) => o.type === 'stream_event' || o.type === 'assistant', 'pong', markdown, 2);
}

/** bash 的工具输出换成 text（user 消息里的 tool_result 和 tool_use_result 都换）。 */
function toolOutputWith(text: string): ReplayScript {
  const bash = recording('bash');
  return rewriteOut(bash, 'deepsea-test-links-tool', (o) => o.type === 'user', 'moor-bash-ok', text, 1);
}

// ---------- 观察 ----------

/** 主进程里所有窗口的 webContents 地址。 */
async function windowUrls(deepsea: DeepSeaApp): Promise<string[]> {
  return deepsea.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((win) => win.webContents.getURL()));
}

/** 从第 from 条起，shell.openExternal 收到的第一个参数。 */
async function openedFrom(deepsea: DeepSeaApp, from: number): Promise<unknown[]> {
  return (await deepsea.stubCalls()).slice(from).filter((c) => c.name === 'shell.openExternal').map((c) => c.args[0]);
}

/** 等 shell.openExternal 收到 SENTINEL，返回从第 from 条起收到的全部链接。 */
async function openedUntilSentinel(deepsea: DeepSeaApp, from: number): Promise<unknown[]> {
  await expect.poll(async () => ((await openedFrom(deepsea, from)).includes(SENTINEL) ? 'ok' : `还没收到 ${SENTINEL}`), { timeout: UI_WAIT_MS }).toBe('ok');
  return openedFrom(deepsea, from);
}

/** 新建对话，发 script 录制里的消息，等这一轮结束。 */
async function runReply(w: Page, script: ReplayScript): Promise<void> {
  await newChat(w);
  await send(w, userInputText(script));
  await waitTurnEnd(w);
}

// ---------- 外部链接和授权链接 ----------

test('外部链接和授权链接 / 点击 https 链接', async () => {
  const script = replyWith(`deepsea-links: [deepsea-https-link](${HTTPS_LINK}) and [deepsea-sentinel-link](${SENTINEL})`);
  await chat([script], async ({ deepsea, w }) => {
    await runReply(w, script);
    const link = w.getByTestId(ids.messages.link).filter({ hasText: 'deepsea-https-link' });
    await visible(link);
    const urls = await windowUrls(deepsea);
    const from = (await deepsea.stubCalls()).length;

    await link.first().click({ timeout: UI_WAIT_MS });
    await w.getByTestId(ids.messages.link).filter({ hasText: 'deepsea-sentinel-link' }).first().click({ timeout: UI_WAIT_MS });

    // 系统浏览器打开接口被调用一次，参数是这个链接（随后是对照用的 SENTINEL）
    expect(await openedUntilSentinel(deepsea, from)).toEqual([HTTPS_LINK, SENTINEL]);
    // 应用窗口没有跳转，也没有新开窗口
    expect(await windowUrls(deepsea)).toEqual(urls);
  });
});

test('外部链接和授权链接 / 点击其他协议的链接', async () => {
  const script = replyWith(`deepsea-links: [deepsea-file-link](${FILE_LINK}) [deepsea-js-link](${JS_LINK}) [deepsea-sentinel-link](${SENTINEL})`);
  await chat([script], async ({ deepsea, w }) => {
    await runReply(w, script);
    const reply = w.getByTestId(ids.messages.assistant);
    // file:、javascript: 的链接文字显示出来了（渲染成不带地址的链接或纯文字都行，都去点它）
    await visible(reply.getByText('deepsea-file-link'));
    await visible(reply.getByText('deepsea-js-link'));
    const urls = await windowUrls(deepsea);
    const from = (await deepsea.stubCalls()).length;

    await reply.getByText('deepsea-file-link').first().click({ timeout: UI_WAIT_MS });
    await reply.getByText('deepsea-js-link').first().click({ timeout: UI_WAIT_MS });
    await w.getByTestId(ids.messages.link).filter({ hasText: 'deepsea-sentinel-link' }).first().click({ timeout: UI_WAIT_MS });

    // 前两次点击都没有调用系统浏览器打开接口：收到的只有对照用的 SENTINEL
    expect(await openedUntilSentinel(deepsea, from)).toEqual([SENTINEL]);
    expect(await windowUrls(deepsea)).toEqual(urls);
  });
});

test('外部链接和授权链接 / 渲染进程直接调打开接口：只有 http、https 交给系统浏览器（15.0 的 T4）', async () => {
  await chat([recording('single')], async ({ deepsea, w }) => {
    const urls = await windowUrls(deepsea);
    const from = (await deepsea.stubCalls()).length;

    // 不经渲染层的判断，直接调 preload 暴露的接口：主进程自己要挡住 file:、javascript:
    await callApi(w, 'openExternal', FILE_LINK);
    await callApi(w, 'openExternal', JS_LINK);
    await callApi(w, 'openExternal', 'http://example.invalid/deepsea-http');
    await callApi(w, 'openExternal', SENTINEL);

    expect(await openedUntilSentinel(deepsea, from)).toEqual(['http://example.invalid/deepsea-http', SENTINEL]);
    expect(await windowUrls(deepsea)).toEqual(urls);
  });
});

test('外部链接和授权链接 / Claude 的登录链接', async () => {
  // 一段工具结果里有 Claude 的登录链接，旁边写着"请在浏览器打开"；对照的 GitHub 授权链接在另一行
  const output = `请在浏览器打开 ${CLAUDE_AUTH} 完成登录\n另一个服务：请在浏览器打开 ${GITHUB_AUTH} 授权`;
  const script = toolOutputWith(output);
  await chat([script], async ({ w }) => {
    await runReply(w, script);
    // 工具结果显示出来了
    await visible(w.getByTestId(ids.messages.toolResult).filter({ hasText: 'claude.ai/oauth/authorize' }));
    // 对照：GitHub 的授权链接显示了卡片（判断确实跑过）
    await visible(w.getByTestId(ids.messages.authLinkCard).filter({ hasText: 'github.com' }));

    // 不为 claude.ai 显示授权链接卡片：只有 GitHub 那一张
    const cards = (await w.getByTestId(ids.messages.authLinkCard).allTextContents()).map((t) => t.replace(/\s+/g, ' ').trim());
    expect(cards.length, `授权卡片：${JSON.stringify(cards)}`).toBe(1);
    expect(cards[0]).toContain('github.com');
    expect(cards[0]).not.toContain('claude.ai');
  });
});
