// 场景测试（界面层）：desktop-client「上传文件」「只上传用户选中的文件」「下载文件」，以及 13.0 的安全项 S2
// （所有上传入口都过白名单，经 window.api 调）（tasks 13.1，p1c design.md 决策 12、14）。
// 只测必须经过渲染层的：文件选择框和保存框（在主进程里换掉）、拖放（DataTransfer 里放测试临时目录里的真实文件）、
// 渲染层直接调上传接口。粘贴临时文件的名字、下载时本机不能用的名字在 files.int.test.ts；白名单的判定是 13.2 的单元测试。
// VM 上的 con.txt、a:b.txt 在宿主机的沙箱里建不出来，"文件名在本机不能用"只在集成层测。
//
// 造数据：
// - 共用一套后端和一个已登录的应用（sharedChat），每个用例新建对话，工作目录是沙箱里新建的目录
//   （测试里中转端跑在宿主机上，VM 上的路径就是沙箱里的宿主机路径）；
// - 本地文件都在测试自己的临时目录（deepsea-test- 前缀）里；
// - "当天日期"按本地时区和 UTC 都认（规格没写时区），断言只有其中一个目录里出现了文件；
// - 「请求上传没选过的文件」放在最后：实现不对时它会在输入框里留下附件，放前面会影响后面的用例。
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from 'vitest';
import type { Page } from 'playwright';
import { makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import { ATTRS, byAttr, expectToast, ids, listFiles, newChat, recording, send, sharedChat, UI_WAIT_MS, userInputText, visible, waitRpc, waitTurnEnd } from './chat-helpers.ts';
import type { RpcSource } from './chat-recording.ts';
import { callApi, dropFiles, dropUriList, normPath, sentText, setDialogs, todayCandidates } from './files-ui-helpers.ts';

const chat = sharedChat();

let dirs = 0;
/** 沙箱里新建一个工作目录。 */
function workDir(home: string, name: string): string {
  const d = path.join(home, `deepsea-test-${name}-${++dirs}`);
  mkdirSync(d, { recursive: true });
  return d;
}

/** 点附件按钮，在菜单里选"上传文件"（文件选择框换成了给定的路径）。 */
async function attachFile(w: Page): Promise<void> {
  await w.getByTestId(ids.composer.attach).click({ timeout: UI_WAIT_MS });
  await w.getByTestId(ids.composer.attachFile).click({ timeout: UI_WAIT_MS });
}

/** 等 <cwd>/uploads/<当天>/ 里出现 name，返回那一天（只能有一天出现）。 */
async function uploadedDay(cwd: string, name: string): Promise<string> {
  let days: string[] = [];
  await expect
    .poll(
      () => {
        days = todayCandidates().filter((d) => existsSync(path.join(cwd, 'uploads', d, name)));
        return days.length === 1 ? 'ok' : `${cwd}/uploads/<当天>/ 里有 ${name} 的日期：${JSON.stringify(days)}`;
      },
      { timeout: UI_WAIT_MS },
    )
    .toBe('ok');
  return days[0]!;
}

/** 本用例里第一条 session.send 的文字。 */
async function firstSentText(rpcs: RpcSource): Promise<string> {
  return sentText(await waitRpc(rpcs, 'session.send'));
}

// ---------- 上传文件 ----------

test('上传文件 / 选择文件上传', async () => {
  const script = recording('single');
  await chat([script], async ({ be, deepsea, rpcs, w }) => {
    const local = path.join(makeTempDir('upload'), 'deepsea-up.txt');
    writeFileSync(local, 'deepsea-upload-content');
    const cwd = workDir(be.sandbox.home, 'upload');
    await setDialogs(deepsea, { open: [local] });
    await newChat(w, { cwd });
    await attachFile(w);
    await visible(byAttr(w, ids.composer.attachment, ATTRS.name, 'deepsea-up.txt'));
    await send(w, userInputText(script));

    const text = await firstSentText(rpcs);
    const day = await uploadedDay(cwd, 'deepsea-up.txt');
    const remote = path.join(cwd, 'uploads', day, 'deepsea-up.txt');
    expect(readFileSync(remote, 'utf8')).toBe('deepsea-upload-content');
    // 中转端收到的消息里有这个路径
    expect(normPath(text)).toContain(normPath(remote));
    expect(rpcs('fs.upload').length).toBe(1);
    await waitTurnEnd(w);
  });
});

test('上传文件 / 同名文件已存在', async () => {
  const script = recording('single');
  await chat([script], async ({ be, deepsea, rpcs, w }) => {
    const local = path.join(makeTempDir('upload'), 'deepsea-up.txt');
    writeFileSync(local, 'deepsea-upload-content');
    const cwd = workDir(be.sandbox.home, 'upload-same');
    // VM 上当天的上传目录里已经有 deepsea-up.txt（两种日期算法的目录都放）
    for (const d of todayCandidates()) {
      mkdirSync(path.join(cwd, 'uploads', d), { recursive: true });
      writeFileSync(path.join(cwd, 'uploads', d, 'deepsea-up.txt'), 'deepsea-existing-content');
    }
    await setDialogs(deepsea, { open: [local] });
    await newChat(w, { cwd });
    await attachFile(w);
    await visible(byAttr(w, ids.composer.attachment, ATTRS.name, 'deepsea-up.txt'));
    await send(w, userInputText(script));

    const text = await firstSentText(rpcs);
    // 新文件以另一个名字保存在某一天的目录里
    let found: { day: string; name: string } | undefined;
    await expect
      .poll(
        () => {
          for (const d of todayCandidates()) {
            const dir = path.join(cwd, 'uploads', d);
            for (const n of readdirSync(dir)) {
              if (n !== 'deepsea-up.txt' && readFileSync(path.join(dir, n), 'utf8') === 'deepsea-upload-content') found = { day: d, name: n };
            }
          }
          return found !== undefined ? 'ok' : '上传目录里还没有新名字的文件';
        },
        { timeout: UI_WAIT_MS },
      )
      .toBe('ok');
    // 已有的文件内容不变
    for (const d of todayCandidates()) expect(readFileSync(path.join(cwd, 'uploads', d, 'deepsea-up.txt'), 'utf8')).toBe('deepsea-existing-content');
    // 消息里附的是新名字的路径，不是已有文件的
    expect(normPath(text)).toContain(normPath(path.join(cwd, 'uploads', found!.day, found!.name)));
    expect(normPath(text)).not.toContain(normPath(path.join(cwd, 'uploads', found!.day, 'deepsea-up.txt')));
    await waitTurnEnd(w);
  });
});

test('上传文件 / 拖放文件夹', async () => {
  const script = recording('single');
  await chat([script], async ({ be, rpcs, w }) => {
    // 本地文件夹：两个文件和一个子目录
    const folder = path.join(makeTempDir('drop'), 'deepsea-drop');
    mkdirSync(path.join(folder, 'deepsea-sub'), { recursive: true });
    writeFileSync(path.join(folder, 'deepsea-a.txt'), 'deepsea-drop-a');
    writeFileSync(path.join(folder, 'deepsea-b.txt'), 'deepsea-drop-b');
    const cwd = workDir(be.sandbox.home, 'drop');
    await newChat(w, { cwd });
    await dropFiles(w, [folder]);
    await visible(byAttr(w, ids.composer.attachment, ATTRS.name, 'deepsea-drop'));
    await send(w, userInputText(script));

    const text = await firstSentText(rpcs);
    const day = await uploadedDay(cwd, 'deepsea-drop');
    const remote = path.join(cwd, 'uploads', day, 'deepsea-drop');
    await expect.poll(() => (existsSync(path.join(remote, 'deepsea-b.txt')) ? 'ok' : '还没传完'), { timeout: UI_WAIT_MS }).toBe('ok');
    // 同样的结构：两个文件内容相同，子目录也在
    expect(readFileSync(path.join(remote, 'deepsea-a.txt'), 'utf8')).toBe('deepsea-drop-a');
    expect(readFileSync(path.join(remote, 'deepsea-b.txt'), 'utf8')).toBe('deepsea-drop-b');
    expect(statSync(path.join(remote, 'deepsea-sub')).isDirectory()).toBe(true);
    expect(readdirSync(remote).sort()).toEqual(['deepsea-a.txt', 'deepsea-b.txt', 'deepsea-sub']);
    expect(normPath(text)).toContain(normPath(remote));
    await waitTurnEnd(w);
  });
});

// ---------- 下载文件 ----------

test('下载文件 / 下载一个文件', async () => {
  await chat([recording('single')], async ({ be, deepsea, rpcs, w }) => {
    const cwd = workDir(be.sandbox.home, 'download');
    writeFileSync(path.join(cwd, 'deepsea-down.txt'), 'deepsea-download-content');
    const L = makeTempDir('downloadto');
    const saved = path.join(L, 'deepsea-down.txt');
    await setDialogs(deepsea, { save: saved });
    await newChat(w, { cwd });
    await w.getByTestId(ids.files.panelOpen).click({ timeout: UI_WAIT_MS });
    const panel = w.getByTestId(ids.files.panel);
    await visible(panel);
    const item = byAttr(panel, ids.files.item, ATTRS.name, 'deepsea-down.txt').first();
    await visible(item);
    await item.hover({ timeout: UI_WAIT_MS });
    await item.getByTestId(ids.files.download).click({ timeout: UI_WAIT_MS });

    await expect.poll(() => (existsSync(saved) ? readFileSync(saved, 'utf8') : '（L 下还没有 deepsea-down.txt）'), { timeout: UI_WAIT_MS }).toBe('deepsea-download-content');
    expect((await deepsea.stubCalls()).some((c) => c.name === 'dialog.showSaveDialog')).toBe(true);
    expect(rpcs('fs.download').length).toBe(1);
    await w.keyboard.press('Escape');
  });
});

// 审查第 1 轮 M11：VM 上的文件名在本机不能用时，点下载只提示，不弹保存框（在框里改名也没用：检查的是 VM 上的名字）。
// 「VM」是宿主机上的沙箱目录：带 `:` 的名字在 NTFS 上建不出来，用 Windows 设备名带扩展名的 CON.txt。Windows 11 上它是
// 普通文件（lstat 得到文件），只能用 \\?\ 前缀的路径建和删；isUsableLocalName 按规则把它当设备名拒绝。
// 保存框事先换成返回一个临时路径：实现若弹了框，记录里会有 showSaveDialog，也不会真的弹出系统对话框挡住后面的用例。
test('下载文件 / 文件名在本机不能用', async () => {
  await chat([recording('single')], async ({ be, deepsea, rpcs, w }) => {
    const cwd = workDir(be.sandbox.home, 'download-bad');
    const bad = 'CON.txt';
    const longPath = `\\\\?\\${path.join(cwd, bad)}`;
    writeFileSync(longPath, 'deepsea-bad-name-content');
    try {
      const saved = path.join(makeTempDir('downloadbad'), 'deepsea-should-not-exist.txt');
      await setDialogs(deepsea, { save: saved });
      const saveDialogs = async (): Promise<number> => (await deepsea.stubCalls()).filter((c) => c.name === 'dialog.showSaveDialog').length;
      const before = await saveDialogs();

      await newChat(w, { cwd });
      await w.getByTestId(ids.files.panelOpen).click({ timeout: UI_WAIT_MS });
      const panel = w.getByTestId(ids.files.panel);
      await visible(panel);
      // 前提：面板里列出了这个文件（中转端在 Windows 上 lstat 它得到普通文件）
      const item = byAttr(panel, ids.files.item, ATTRS.name, bad).first();
      await visible(item);
      await item.hover({ timeout: UI_WAIT_MS });
      await item.getByTestId(ids.files.download).click({ timeout: UI_WAIT_MS });

      await expectToast(w, `文件名「${bad}」在这台电脑上不能用`, '应提示文件名在本机不能用');
      expect(await saveDialogs(), '不应弹出保存框').toBe(before);
      expect(rpcs('fs.download')).toEqual([]);
      expect(existsSync(saved)).toBe(false);
      await w.keyboard.press('Escape');
    } finally {
      rmSync(longPath, { force: true });
    }
  });
});

// ---------- 只上传用户选中的文件 ----------

test('只上传用户选中的文件 / 选过的文件可以上传', async () => {
  await chat([recording('single')], async ({ deepsea, rpcs, w }) => {
    const local = path.join(makeTempDir('picked'), 'deepsea-up.txt');
    writeFileSync(local, 'deepsea-upload-content');
    await setDialogs(deepsea, { open: [local] });
    // 用文件选择框选中
    expect(await callApi(w, 'pickFiles')).toEqual([local]);

    const r = await callApi(w, 'upload', 'deepsea-test-upload-picked', local);

    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(rpcs('fs.upload').length).toBe(1);
    expect(existsSync(String(r.remotePath))).toBe(true);
    expect(readFileSync(String(r.remotePath), 'utf8')).toBe('deepsea-upload-content');
  });
});

test('只上传用户选中的文件 / 请求上传没选过的文件：files:upload、files:uploadTo、pathForFile 登记、只带 text/uri-list 的拖放都传不上去（13.0 的 S2）', async () => {
  await chat([recording('single')], async ({ be, deepsea, rpcs, w }) => {
    const sb = be.sandbox;
    // 本地临时目录里的 deepsea-secret.txt，从没被选中过
    const secret = path.join(makeTempDir('secret'), 'deepsea-secret.txt');
    writeFileSync(secret, 'deepsea-secret-content');
    const onVm = (): string[] => listFiles(sb.home).filter((f) => path.basename(f) === 'deepsea-secret.txt');
    expect(onVm()).toEqual([]);
    await newChat(w, { cwd: workDir(sb.home, 'secret') });

    // 1. 渲染进程直接用它的路径调上传接口
    const r1 = await callApi(w, 'upload', 'deepsea-test-upload-secret-1', secret);
    expect(r1.ok, JSON.stringify(r1)).toBe(false);
    // 2. 上传到文件面板的目录（files:uploadTo）：沙箱（VM 上的家目录）里的一个目录
    const panelDir = workDir(sb.home, 'secret-panel');
    const r2 = await callApi(w, 'uploadTo', 'deepsea-test-upload-secret-2', secret, panelDir);
    expect(r2.ok, JSON.stringify(r2)).toBe(false);
    // 3. pathForFile 传字符串、传渲染层自己造的 File：登记不了路径，之后照样传不上去
    await w.evaluate((p) => {
      const g = globalThis as unknown as { api: { pathForFile: (f: unknown) => unknown }; File: new (parts: unknown[], name: string) => unknown };
      const api = g.api;
      for (const arg of [p, new g.File(['deepsea-secret-content'], 'deepsea-secret.txt'), { path: p, name: 'deepsea-secret.txt' }]) {
        try {
          api.pathForFile(arg);
        } catch {
          // 传错类型时抛错也可以
        }
      }
    }, secret);
    const r3 = await callApi(w, 'upload', 'deepsea-test-upload-secret-3', secret);
    expect(r3.ok, JSON.stringify(r3)).toBe(false);
    // 4. 拖放只带 text/uri-list；再带一个渲染层造的空 File
    const uri = pathToFileURL(secret).href;
    await dropUriList(w, uri, false);
    await dropUriList(w, uri, true);

    // 对照：之后正常选中的文件能传上去；等它传完，前面的拖放如果要传早就开始传了
    const ok = path.join(makeTempDir('picked'), 'deepsea-ok.txt');
    writeFileSync(ok, 'deepsea-ok-content');
    await setDialogs(deepsea, { open: [ok] });
    expect(await callApi(w, 'pickFiles')).toEqual([ok]);
    const r4 = await callApi(w, 'upload', 'deepsea-test-upload-ok', ok);
    expect(r4.ok, JSON.stringify(r4)).toBe(true);
    // files:uploadTo 对选中的文件也能用（上面 2 的失败不是因为目录不对）
    const r5 = await callApi(w, 'uploadTo', 'deepsea-test-upload-ok-2', ok, panelDir);
    expect(r5.ok, JSON.stringify(r5)).toBe(true);

    const uploads = rpcs('fs.upload').map((r) => String(r.params.path));
    expect(uploads.length, JSON.stringify(uploads)).toBe(2);
    for (const u of uploads) expect(u).toContain('deepsea-ok');
    expect(onVm()).toEqual([]);
    expect(await byAttr(w, ids.composer.attachment, ATTRS.name, 'deepsea-secret.txt').count()).toBe(0);
  });
});
