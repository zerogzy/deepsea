// 「历史对话」在 VM（Linux）上实际跑的脚本：history.js 的 listSessions、loadSession（p1c design.md 决策 5、14，tasks 11.1）。
// 界面上的列表和继续在 resume-conversations.ui.test.ts；这里用 bash 直接跑脚本，CLAUDE_CONFIG_DIR 指向测试自己的临时目录。
//
// - 会话记录用录制时保存的 packages/test-kit/fixtures/transcripts/，按 claude 的布局放好（placeTranscript），
//   条目里的 cwd 换成测试的工作目录；期望值从会话记录里读，不手抄；
// - remote.exec(cmd, stdin) 返回 { code, out, err }（和主进程给 history.js 的 remote 一样）。
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeTempDir } from '../../../packages/test-kit/src/index.ts';
import {
  firstAssistantUuid,
  placeTranscript,
  transcriptAssistantTexts,
  transcriptEntries,
  transcriptSessionId,
  transcriptTitle,
  transcriptUserTexts,
  withoutTitles,
} from '../scenarios/desktop-client/resume-transcripts.ts';

interface Remote {
  exec(cmd: string, stdin?: string): Promise<{ code: number; out: string; err: string }>;
}

/** listSessions 的一项（history.js 的 LIST_SCRIPT）。 */
interface HistoryItem {
  id: string;
  cwd: string;
  /** 会话记录里的标题；没有时为空，界面改显示 first。 */
  title: string;
  /** 第一条用户消息的开头。 */
  first: string;
  mtime: number;
}

/** loadSession 的结果（history.js 的 LOAD_SCRIPT）。 */
interface LoadedSession {
  id: string;
  cwd: string;
  title: string;
  messages: Array<{ role: 'user' | 'assistant'; text?: string; blocks?: Array<{ type: string; text?: string }>; anchor?: string }>;
}

const history = createRequire(import.meta.url)('../../src/history.js') as {
  listSessions(remote: Remote, folder: string): Promise<HistoryItem[]>;
  loadSession(remote: Remote, sid: string): Promise<LoadedSession>;
};

/** 在 bash 里跑命令，CLAUDE_CONFIG_DIR 指向 configDir。 */
function bashRemote(configDir: string): Remote {
  return {
    async exec(cmd, stdin) {
      const r = spawnSync('bash', ['-c', cmd], { input: stdin ?? '', encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: configDir }, timeout: 30_000 });
      return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
    },
  };
}

interface Sandbox {
  configDir: string;
  remote: Remote;
  dir(name: string): string;
}

function sandbox(): Sandbox {
  const root = makeTempDir('history');
  const configDir = path.join(root, '.claude');
  mkdirSync(configDir, { recursive: true });
  return {
    configDir,
    remote: bashRemote(configDir),
    dir(name) {
      const d = path.join(root, name);
      mkdirSync(d, { recursive: true });
      return d;
    },
  };
}

const displayTitle = (item: HistoryItem): string => item.title || item.first;

describe('listSessions', () => {
  it('列出这个文件夹的两个对话：ID、标题（没有时回退到第一条用户消息的开头）、最后修改时间', async () => {
    const sb = sandbox();
    const d = sb.dir('work-d');
    const titled = transcriptEntries('thinking');
    const untitled = withoutTitles(transcriptEntries('fork-1'));
    expect(transcriptTitle(titled)).toBeDefined();
    expect(transcriptTitle(untitled)).toBeUndefined();
    const mTitled = Date.UTC(2026, 2, 4, 10, 0, 0);
    const mUntitled = Date.UTC(2026, 4, 6, 10, 0, 0);
    placeTranscript(titled, { configDir: sb.configDir, cwd: d, mtimeMs: mTitled });
    placeTranscript(untitled, { configDir: sb.configDir, cwd: d, mtimeMs: mUntitled });

    const items = await history.listSessions(sb.remote, d);
    expect(items.map((i) => i.id).sort()).toEqual([transcriptSessionId(titled), transcriptSessionId(untitled)].sort());
    const byId = new Map(items.map((i) => [i.id, i]));
    const a = byId.get(transcriptSessionId(titled))!;
    const b = byId.get(transcriptSessionId(untitled))!;
    expect(displayTitle(a)).toBe(transcriptTitle(titled));
    const firstUser = transcriptUserTexts(untitled)[0]!;
    expect(b.title).toBe('');
    expect(displayTitle(b).length).toBeGreaterThan(0);
    expect(firstUser.startsWith(displayTitle(b))).toBe(true);
    expect(a.mtime).toBe(mTitled);
    expect(b.mtime).toBe(mUntitled);
    expect(a.cwd).toBe(d);
    // 按最后修改时间从新到旧
    expect(items.map((i) => i.id)).toEqual([b.id, a.id]);
  });

  it('只列这个文件夹的：别的文件夹、名字以它开头的兄弟文件夹里的不列', async () => {
    const sb = sandbox();
    const d = sb.dir('work-d');
    const other = sb.dir('work-e');
    const sibling = sb.dir('work-d2');
    const mine = transcriptEntries('thinking');
    placeTranscript(mine, { configDir: sb.configDir, cwd: d });
    placeTranscript(transcriptEntries('fork-1'), { configDir: sb.configDir, cwd: other });
    placeTranscript(transcriptEntries('fork-2'), { configDir: sb.configDir, cwd: sibling });

    const items = await history.listSessions(sb.remote, d);
    expect(items.map((i) => i.id)).toEqual([transcriptSessionId(mine)]);
    expect((await history.listSessions(sb.remote, sibling)).map((i) => i.id)).toEqual([transcriptSessionId(transcriptEntries('fork-2'))]);
  });

  it('文件夹里没有会话记录时是空列表', async () => {
    const sb = sandbox();
    expect(await history.listSessions(sb.remote, sb.dir('empty'))).toEqual([]);
  });
});

describe('loadSession', () => {
  it('读出两轮对话的消息：用户消息、回复文字，回复带分叉点 uuid', async () => {
    const sb = sandbox();
    const d = sb.dir('work-d');
    const entries = transcriptEntries('fork-1');
    const id = transcriptSessionId(entries);
    placeTranscript(entries, { configDir: sb.configDir, cwd: d });

    const s = await history.loadSession(sb.remote, id);
    expect(s.id).toBe(id);
    expect(s.cwd).toBe(d);
    expect(s.title).toBe(transcriptTitle(entries));
    expect(s.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(s.messages.filter((m) => m.role === 'user').map((m) => m.text)).toEqual(transcriptUserTexts(entries));
    const replies = s.messages.filter((m) => m.role === 'assistant');
    expect(replies.map((m) => (m.blocks ?? []).filter((b) => b.type === 'text').map((b) => b.text).join(''))).toEqual(transcriptAssistantTexts(entries));
    // 第一轮回复的 uuid 就是 fork-2 的分叉点
    expect(replies[0]!.anchor).toBe(firstAssistantUuid(entries));
  });

  it('思考块不读出来，只有回复文字', async () => {
    const sb = sandbox();
    const entries = transcriptEntries('thinking');
    expect(entries.some((e) => e.type === 'assistant' && (e.message?.content as Array<{ type: string }>).some((c) => c.type === 'thinking'))).toBe(true);
    placeTranscript(entries, { configDir: sb.configDir, cwd: sb.dir('work-d') });
    const s = await history.loadSession(sb.remote, transcriptSessionId(entries));
    expect(s.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(s.messages[1]!.blocks?.map((b) => b.type)).toEqual(['text']);
    expect(s.messages[1]!.blocks?.[0]!.text).toBe(transcriptAssistantTexts(entries)[0]);
  });

  it('没有这个会话时报找不到；会话 ID 不合法时不跑脚本', async () => {
    const sb = sandbox();
    await expect(history.loadSession(sb.remote, '00000000-0000-4000-8000-00000000dead')).rejects.toThrow('找不到');
    const never: Remote = {
      async exec() {
        throw new Error('不该跑脚本');
      },
    };
    await expect(history.loadSession(never, '../../etc/passwd')).rejects.toThrow('会话编号不合法');
  });
});
