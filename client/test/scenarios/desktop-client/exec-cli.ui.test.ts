// 场景测试（界面层）：desktop-client「自动起标题」「旁问」「本轮改过的文件」「上下文用量和明细」
// 「不显示 Claude 账号信息和额度」的 /status 和额度提示（p1c design.md 决策 8、10、14，tasks 12.1）。
// 只测界面上才看得到的：标题出现在列表里、旁问面板、改过的文件列表、/context 明细面板、/status 面板、额度提示。
// 命令行参数、stdin、返回数据的细节在 exec-cli.int.test.ts，ev 的额度字段在 exec-usage.int.test.ts；
// 模型列表要在应用启动前换录制，在 exec-models.ui.test.ts；统计页要干净的统计，在 exec-stats.ui.test.ts。
//
// 造数据：
// - 共用一套后端和一个已登录的应用（sharedChat），每个用例换回放、新建对话；
// - claude 用回放：single（回复 pong，带一条 allowed 的 rate_limit_event）、故障脚本 quota-rejected；
//   「claude 自己开的一轮」用 bg-after，在 claude 自己那一轮的 system/init 之前停住（hold 故障），测试确认第一轮结束后放行；
// - VM 上的 claude 命令行是假 claude（packages/test-kit/fixtures/claude-cli/ 的录制），期望值从录制里读；
// - 面板没有关闭按钮的 testid：用例最后按 Esc 收起，不影响下一个用例新建对话（假定 Esc 关闭面板，见报告）；
//   /status 弹窗按底部「关闭」按钮的文字找到它点掉，并断言弹窗消失。
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright';
import { expect, test } from 'vitest';
import { loadFaultScript } from '../../../../packages/test-kit/src/index.ts';
import {
  ATTRS,
  byAttr,
  CONNECTION_STATE_TEXT,
  expectCommandsNotSent,
  expectText,
  hidden,
  holdGate,
  ids,
  newChat,
  norm,
  recording,
  send,
  sessionSid,
  sharedChat,
  UI_WAIT_MS,
  userInputText,
  visible,
  waitRpc,
  waitTurnEnd,
} from './chat-helpers.ts';
import { argAfter, callsFrom, cliFixture, cliOutLines, cliOuts, cliResult, contextCategories } from './exec-fixtures.ts';
import { allEmitted, isInit, isResult, lineOf, results, waitEmitted, waitEmittedNth } from './chat-recording.ts';
import type { Json } from './chat-recording.ts';

const chat = sharedChat();

/** 规格「不显示 Claude 账号信息和额度」：额度用完时的固定提示。 */
const QUOTA_TEXT = 'Claude 的使用额度已用完，请稍后再试或联系管理员';

/** 新建对话、发 single 的用户输入，等这一轮结束，返回会话 sid。 */
async function firstTurn(w: Page, rpcs: Parameters<typeof sessionSid>[0], settings: Parameters<typeof newChat>[1] = {}): Promise<string> {
  await newChat(w, settings);
  await send(w, userInputText(recording('single')));
  await waitTurnEnd(w);
  return sessionSid(rpcs);
}

async function shellText(w: Page): Promise<string> {
  return w.getByTestId(ids.main.shell).innerText({ timeout: UI_WAIT_MS });
}

// ---------- 自动起标题 ----------

test('自动起标题 / 第一轮结束后起标题', async () => {
  const script = recording('single');
  const title = String(cliResult(cliFixture('title')).result);
  expect(title).not.toBe('');
  const userText = userInputText(script);
  await chat([script], async ({ be, rpcs, w }) => {
    const calls = callsFrom(be.claudeCalls);
    const sid = await firstTurn(w, rpcs);
    const item = byAttr(w, ids.conversations.item, ATTRS.sid, sid);
    await expectText(item.getByTestId(ids.conversations.title), (t) => norm(t) === title, `对话列表里的标题应为"${title}"`);
    // VM 上的 claude 被调用一次起标题：参数里没有用户原文，stdin 里有
    const titled = calls().filter((c) => c.fixture === 'title.jsonl');
    expect(titled.length).toBe(1);
    expect(titled[0]!.args).toContain('-p');
    expect(titled[0]!.args).toContain('--no-session-persistence');
    expect(titled[0]!.args.join('\n')).not.toContain(userText);
    expect(titled[0]!.stdin).toContain(userText);
  });
});

// ---------- 旁问 ----------

test('旁问 / 旁问', async () => {
  const script = recording('single');
  const answer = cliOuts(cliFixture('btw'))
    .filter((o) => o.type === 'assistant')
    .flatMap((o) => o.message.content as Json[])
    .filter((b) => b.type === 'text')
    .map((b) => String(b.text))
    .join('');
  expect(answer).not.toBe('');
  const question = 'deepsea-side-question';
  await chat([script], async ({ be, rpcs, w }) => {
    // 旁问的录制带 --model haiku：对话用 haiku
    await firstTurn(w, rpcs, { model: 'haiku' });
    const sends = rpcs('session.send').length;
    const calls = callsFrom(be.claudeCalls);
    await send(w, `/btw ${question}`);

    const panel = w.getByTestId(ids.btw.panel);
    await visible(panel);
    await expectText(panel.getByTestId(ids.btw.answer), (t) => norm(t).includes(answer), `旁问面板应显示回答"${answer}"`);
    const btw = await waitRpc(rpcs, 'exec.stream');
    expect(String(btw.command)).not.toContain(question);
    expect(String(btw.stdin)).toContain(question);
    const cs = calls().filter((c) => c.args.includes('--fork-session'));
    expect(cs.length).toBe(1);
    expect(cs[0]!.args).toContain('--no-session-persistence');
    expect(argAfter(cs[0]!.args, '--resume')).toBeDefined();
    expect(cs[0]!.args.join('\n')).not.toContain(question);
    expect(cs[0]!.stdin).toContain(question);
    // 旁问不往当前对话发消息
    expect(rpcs('session.send').length).toBe(sends);
    await w.keyboard.press('Escape');
  });
});

// ---------- 本轮改过的文件 ----------

test('本轮改过的文件 / 一轮里新建了文件', async () => {
  const script = recording('single');
  await chat([script], async ({ be, rpcs, w }) => {
    const d = path.join(be.sandbox.home, 'deepsea-changed-ui');
    mkdirSync(d, { recursive: true });
    await newChat(w, { cwd: d });
    await send(w, userInputText(script));
    // 一轮进行中（中转端收到消息之后、这一轮结束之前：结束要在 result 之后安静满 3 秒）新建文件
    await waitRpc(rpcs, 'session.send');
    writeFileSync(path.join(d, 'deepsea-new.txt'), 'deepsea new file\n');
    await waitTurnEnd(w);

    const list = w.getByTestId(ids.messages.changedFiles);
    await visible(list);
    await visible(byAttr(list, ids.messages.changedFile, ATTRS.name, 'deepsea-new.txt'));
  });
});

// 审查第 1 轮 M7：claude 自己开的一轮（后台任务完成后，不是这个窗口发消息开始的）结束后，也报这一轮改过的文件。
// 回放 bg-after，两处停住（hold 故障，只是推迟吐出，不改内容），顺序不靠时间：
// - claude 自己那一轮的 system/init 之前（同 chat-turn.ui 的「claude 自己开了新的一轮」）：第一轮先按「一轮结束」的规则
//   （安静 3 秒）结束，测试确认之后才放行；
// - claude 自己那一轮的 result 之前：放行后这一轮从 init 到 result 会一口气吐完，result 后安静 3 秒应用就按
//   mtime ≥ 这一轮开始时间查改过的文件。所以测试看到停止按钮重新出现、在工作目录里新建文件（必须在第一次放行之后，
//   否则早于这一轮的开始时间）、确认 result 还没吐出之后，才放行 result。这一轮结束后「改过的文件」里有它。
// 第一轮里不建文件。用例中途失败时 finally 里两处都放行。
// 耗时可能超过 10 秒预算：两轮各有 3 秒安静期，加上共用应用里的新建对话和两轮的输出。
test('本轮改过的文件 / claude 自己开的一轮', async () => {
  const base = recording('bg-after');
  const firstResult = results(base)[0]!.fileLine;
  const selfInit = lineOf(base, isInit, firstResult);
  const selfResult = results(base).find((r) => r.fileLine > selfInit)!.fileLine;
  const gate = holdGate();
  const resultGate = holdGate();
  const script = recording('bg-after', () => [
    { kind: 'hold', beforeLine: selfInit, until: gate.until },
    { kind: 'hold', beforeLine: selfResult, until: resultGate.until },
  ]);
  const isTasksEmpty = (o: Json): boolean => o.type === 'system' && o.subtype === 'background_tasks_changed' && Array.isArray(o.tasks) && o.tasks.length === 0;
  await chat([script], async ({ be, replay, w }) => {
    try {
      const d = path.join(be.sandbox.home, 'deepsea-changed-self-ui');
      mkdirSync(d, { recursive: true });
      await newChat(w, { cwd: d });
      await send(w, userInputText(script));
      const stop = w.getByTestId(ids.composer.stop);
      await visible(stop);
      // 第一轮结束（任务完成后安静 3 秒）；这一轮没有改过的文件
      await waitEmitted(replay, isTasksEmpty, '空的 background_tasks_changed', 20_000);
      await hidden(stop);
      expect(allEmitted(replay, isInit).length, '前提：第一轮结束时 claude 还没开新的一轮（hold 生效）').toBe(1);
      expect(await w.getByTestId(ids.messages.changedFiles).count()).toBe(0);

      // 放行：claude 自己开新的一轮，停止按钮重新出现后新建文件
      gate.release();
      await waitEmittedNth(replay, 2, isInit, ' system/init', 20_000);
      await visible(stop);
      writeFileSync(path.join(d, 'deepsea-self-turn.txt'), 'deepsea file from the self-started turn\n');
      expect(allEmitted(replay, isResult).length, '前提：新建文件时 claude 自己那一轮的 result 还没吐出（hold 生效）').toBe(1);
      // 放行 result，等这一轮结束
      resultGate.release();
      await waitEmittedNth(replay, 2, isResult, ' result', 20_000);
      await hidden(stop);

      const list = w.getByTestId(ids.messages.changedFiles);
      await visible(list);
      await visible(byAttr(list, ids.messages.changedFile, ATTRS.name, 'deepsea-self-turn.txt'));
    } finally {
      gate.release();
      resultGate.release();
    }
  });
});

// ---------- 上下文用量和明细 ----------

test('上下文用量和明细 / 上下文明细', async () => {
  const script = recording('single');
  const text = String(cliResult(cliFixture('context')).result);
  const categories = contextCategories(text);
  // 录制的形态：有好几个类别
  expect(categories.length).toBeGreaterThan(3);
  await chat([script], async ({ be, rpcs, w }) => {
    await firstTurn(w, rpcs);
    // 输入框旁的上下文用量
    await visible(w.getByTestId(ids.context.usage));
    const sends = rpcs('session.send').length;
    const calls = callsFrom(be.claudeCalls);
    await send(w, '/context');

    const panel = w.getByTestId(ids.context.panel);
    await visible(panel);
    for (const name of categories) await visible(byAttr(panel, ids.context.category, ATTRS.name, name));
    const cs = calls().filter((c) => c.fixture === 'context.jsonl');
    expect(cs.length).toBe(1);
    expect(cs[0]!.args).toContain('--no-session-persistence');
    expect(argAfter(cs[0]!.args, '--resume')).toBeDefined();
    expect(['/context', '/context\n']).toContain(cs[0]!.stdin);
    expect(rpcs('session.send').length).toBe(sends);
    await w.keyboard.press('Escape');
  });
});

// ---------- 不显示 Claude 账号信息和额度 ----------

test('不显示 Claude 账号信息和额度 / 收到额度事件', async () => {
  const script = recording('single');
  // 录制的形态：一轮里有一条带用量和重置时间的 rate_limit_event（allowed）
  const rl = script.lines.filter((l) => l.dir === 'out' && l.line.includes('"rate_limit_event"'));
  expect(rl.length).toBe(1);
  expect(rl[0]!.line).toContain('resetsAt');
  await chat([script], async ({ rpcs, w }) => {
    await firstTurn(w, rpcs);
    const shown = await shellText(w);
    expect(shown).not.toContain('重置');
    expect(shown).not.toContain('额度');
    expect(await w.getByTestId(ids.messages.quotaNotice).count()).toBe(0);
  });
});

test('不显示 Claude 账号信息和额度 / 额度用完', async () => {
  const script = loadFaultScript('quota-rejected');
  // 故障脚本的形态：回放时把唯一的 rate_limit_event 换成 rejected、带 resetsAt
  expect(script.lines.filter((l) => l.dir === 'out' && l.line.includes('"rate_limit_event"')).length).toBe(1);
  expect(script.faults.some((f) => f.kind === 'replace' && f.with === 'rate_limit_rejected')).toBe(true);
  await chat([script], async ({ replay, w }) => {
    await newChat(w);
    await send(w, userInputText(script));
    const notice = w.getByTestId(ids.messages.quotaNotice);
    await expectText(notice, (t) => norm(t) === QUOTA_TEXT, `对话里应显示"${QUOTA_TEXT}"`);
    await waitTurnEnd(w);
    // 前提：回放确实吐出了 rejected
    expect(replay.emitted.filter((e) => e.obj.type === 'rate_limit_event').map((e) => e.obj.rate_limit_info?.status)).toEqual(['rejected']);
    expect(await notice.count()).toBe(1);
    expect(await shellText(w)).not.toContain('重置');
  });
});

// /status 弹窗用完点「关闭」收起，不影响后面的用例（排在哪里都可以）
test('不显示 Claude 账号信息和额度 / /status', async () => {
  const script = recording('single');
  const version = cliOutLines(cliFixture('version'))[0]!.trim();
  expect(version).toMatch(/\d+\.\d+\.\d+/);
  await chat([script], async ({ be, rpcs, w }) => {
    const calls = callsFrom(be.claudeCalls);
    await newChat(w);
    await send(w, '/status');

    const panel = w.getByTestId(ids.status.panel);
    await visible(panel);
    await expectText(panel.getByTestId(ids.status.claudeVersion), (t) => t.includes(version), `应显示 claude 的版本 ${version}`);
    await expectText(panel.getByTestId(ids.status.connection), (t) => t.includes(CONNECTION_STATE_TEXT.connected), '应显示连接状态"已连接"');
    // 不显示账号、套餐和额度
    const shown = await panel.innerText({ timeout: UI_WAIT_MS });
    for (const word of ['邮箱', '组织', '套餐', '额度', '@', 'Ultra', 'Pro', 'Max', 'email', 'organization', 'subscription']) {
      expect(shown, `/status 面板不应出现"${word}"`).not.toContain(word);
    }
    // 跑了 claude --version，没有查账号（claude auth status）；没往对话发消息
    const cs = calls();
    expect(cs.filter((c) => c.args.length === 1 && c.args[0] === '--version').length).toBeGreaterThanOrEqual(1);
    expect(cs.filter((c) => c.args.includes('auth'))).toEqual([]);
    expect(rpcs('session.send')).toEqual([]);
    // 点弹窗底部的「关闭」（ids.ts 没有它的 testid：按按钮文字找，先确认只有这一个），弹窗消失
    const closeButton = w.getByRole('button', { name: '关闭', exact: true });
    expect(await closeButton.count(), '界面上应正好有一个「关闭」按钮（/status 弹窗的）').toBe(1);
    await closeButton.click({ timeout: UI_WAIT_MS });
    await hidden(panel);
    // 同步点：再发一条普通消息、等这一轮结束，之后确认 /status 没有发出去（也没有为它开会话）
    await expectCommandsNotSent(w, rpcs, userInputText(script), ['/status']);
  });
});
