// 第 13 组界面测试（files.ui.test.ts、caps.ui.test.ts）共用的步骤：在共用的应用里换文件选择框和保存框、
// 构造拖放、记下主进程推给渲染进程的数据、打开设置页。只按 ids.ts 找元素。
//
// - 换选择框：launchDeepSea 的 stubs 在启动时定死（共用的应用里是登录用的 CA 路径），这里在主进程里直接替换
//   dialog.showOpenDialog、showSaveDialog（main.js 每次调用时才从 dialog 对象上取方法），调用同样记进 stubCalls；
// - 拖放：真实的拖放里 File 背后有本机路径（preload 的 pathForFile 能取到）。用 CDP 的 DOM.setFileInputFiles 往一个
//   临时的 <input type=file> 里放测试临时目录里的真实文件（或文件夹），再把这些 File 放进 DataTransfer，
//   在输入框上依次派发 dragenter、dragover、drop；
// - 推给渲染进程的数据：替换 webContents.send，记下哪些通道的数据里出现了给定的字符串（只记命中，不存数据）。
import type { Page } from 'playwright';
import type { DeepSeaApp } from '../../ui-kit/index.ts';
import { ATTRS, byAttr, hidden, ids, UI_WAIT_MS, visible } from './chat-helpers.ts';
import type { Json } from './chat-recording.ts';

// ---------- 选择框和保存框 ----------

export interface DialogStubs {
  /** showOpenDialog 返回这些路径；null 或空数组表示取消。不给时不换。 */
  open?: string[] | null;
  /** showSaveDialog 返回这个路径；null 表示取消。不给时不换。 */
  save?: string | null;
}

/** 在主进程里换掉文件选择框、保存框（之后的调用都返回给定的路径），调用记进 deepsea.stubCalls()。 */
export async function setDialogs(deepsea: DeepSeaApp, stubs: DialogStubs): Promise<void> {
  await deepsea.app.evaluate(({ dialog, BrowserWindow }, cfg) => {
    const g = globalThis as { __deepseaTestStubCalls?: Array<{ name: string; args: unknown[] }> };
    g.__deepseaTestStubCalls ??= [];
    const calls = g.__deepseaTestStubCalls;
    const record = (name: string, args: unknown[]): void => {
      try {
        calls.push({ name, args: JSON.parse(JSON.stringify(args.filter((a) => !(a instanceof BrowserWindow)))) as unknown[] });
      } catch {
        calls.push({ name, args: [] });
      }
    };
    const d = dialog as unknown as Record<string, unknown>;
    if (cfg.open !== undefined) {
      const filePaths = cfg.open ?? [];
      d.showOpenDialog = async (...args: unknown[]) => {
        record('dialog.showOpenDialog', args);
        return { canceled: filePaths.length === 0, filePaths };
      };
    }
    if (cfg.save !== undefined) {
      const filePath = cfg.save;
      d.showSaveDialog = async (...args: unknown[]) => {
        record('dialog.showSaveDialog', args);
        return filePath === null ? { canceled: true, filePath: '' } : { canceled: false, filePath };
      };
    }
  }, stubs);
}

// ---------- 拖放 ----------

let dropInputs = 0;

/** 页面里用到的 DOM（测试的 tsconfig 不带 dom 库，按需写出用到的部分）。 */
interface DomFile {
  readonly name: string;
}
interface DomTransfer {
  readonly items: { add(f: DomFile): unknown };
  setData(type: string, data: string): void;
}
interface DomElement {
  dispatchEvent(e: unknown): boolean;
  remove(): void;
  files?: ArrayLike<DomFile> | null;
  [k: string]: unknown;
}
interface Dom {
  document: {
    createElement(tag: string): DomElement & { style: Record<string, string> };
    getElementById(id: string): DomElement | null;
    querySelector(sel: string): DomElement | null;
    body: DomElement & { appendChild(e: unknown): unknown };
  };
  DataTransfer: new () => DomTransfer;
  DragEvent: new (type: string, init: { dataTransfer: DomTransfer; bubbles: boolean; cancelable: boolean }) => unknown;
  File: new (parts: unknown[], name: string) => DomFile;
}

/** 派发 dragenter、dragover、drop：DataTransfer 里是这些本机文件或文件夹（背后有真实路径）。target 默认是输入框。 */
export async function dropFiles(w: Page, paths: string[], target = `[data-testid="${ids.composer.input}"]`): Promise<void> {
  const id = `deepsea-test-drop-${++dropInputs}`;
  await w.evaluate((inputId) => {
    const g = globalThis as unknown as Dom;
    const input = g.document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.id = inputId;
    input.style.display = 'none';
    g.document.body.appendChild(input);
  }, id);
  const cdp = await w.context().newCDPSession(w);
  try {
    const r = (await cdp.send('Runtime.evaluate', { expression: `document.getElementById(${JSON.stringify(id)})` })) as { result: { objectId?: string } };
    if (r.result.objectId === undefined) throw new Error('找不到放文件的 input');
    await cdp.send('DOM.setFileInputFiles', { files: paths, objectId: r.result.objectId });
  } finally {
    await cdp.detach();
  }
  const names = await w.evaluate(
    ({ inputId, selector }) => {
      const g = globalThis as unknown as Dom;
      const input = g.document.getElementById(inputId)!;
      const files = Array.from(input.files ?? []);
      input.remove();
      const dt = new g.DataTransfer();
      for (const f of files) dt.items.add(f);
      const el = g.document.querySelector(selector) ?? g.document.body;
      for (const type of ['dragenter', 'dragover', 'drop']) el.dispatchEvent(new g.DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
      return files.map((f) => f.name);
    },
    { inputId: id, selector: target },
  );
  // 前提：DataTransfer 里正好是这些文件
  const want = paths.map((p) => p.split(/[\\/]/).pop());
  if (JSON.stringify(names) !== JSON.stringify(want)) throw new Error(`拖放的文件是 ${JSON.stringify(names)}，应为 ${JSON.stringify(want)}`);
}

/**
 * 派发一次只带 text/uri-list 的拖放（渲染层自己造的数据，没有真实文件）。withEmptyFile 为 true 时再放一个渲染层自己造的
 * 空 File（types 里有 Files，但 File 背后没有路径、也没有内容）。
 */
export async function dropUriList(w: Page, uri: string, withEmptyFile: boolean): Promise<void> {
  await w.evaluate(
    ({ uriList, emptyFile, selector }) => {
      const g = globalThis as unknown as Dom;
      const dt = new g.DataTransfer();
      if (emptyFile) dt.items.add(new g.File([], uriList.split('/').pop() ?? 'deepsea-file'));
      dt.setData('text/uri-list', uriList);
      const el = g.document.querySelector(selector) ?? g.document.body;
      for (const type of ['dragenter', 'dragover', 'drop']) el.dispatchEvent(new g.DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
    },
    { uriList: uri, emptyFile: withEmptyFile, selector: `[data-testid="${ids.composer.input}"]` },
  );
}

// ---------- 推给渲染进程的数据 ----------

/**
 * 从现在起记下主进程经 webContents.send 推给渲染进程的数据里出现 needles 的情况（"通道: 字符串"）。
 * 返回取记录的函数。同一个应用里再调用一次会换成新的 needles、清空记录。
 */
export async function watchPushes(deepsea: DeepSeaApp, needles: string[]): Promise<() => Promise<string[]>> {
  await deepsea.app.evaluate(({ webContents }, list) => {
    const g = globalThis as { __deepseaTestPushNeedles?: string[]; __deepseaTestPushHits?: string[] };
    g.__deepseaTestPushNeedles = list;
    g.__deepseaTestPushHits = [];
    for (const wc of webContents.getAllWebContents()) {
      const w = wc as unknown as { __deepseaTestWatched?: boolean; send: (channel: string, ...args: unknown[]) => void };
      if (w.__deepseaTestWatched === true) continue;
      const orig = w.send.bind(wc);
      w.send = (channel: string, ...args: unknown[]) => {
        let text = '';
        try {
          text = JSON.stringify(args);
        } catch {
          text = String(args);
        }
        for (const n of g.__deepseaTestPushNeedles ?? []) if (text.includes(n)) g.__deepseaTestPushHits?.push(`${channel}: ${n}`);
        orig(channel, ...args);
      };
      w.__deepseaTestWatched = true;
    }
  }, needles);
  return () => deepsea.app.evaluate(() => [...((globalThis as { __deepseaTestPushHits?: string[] }).__deepseaTestPushHits ?? [])]);
}

/** 在渲染进程里调 window.api 的一个函数，返回结果（结构化克隆后的）。 */
export async function callApi(w: Page, name: string, ...args: unknown[]): Promise<Json> {
  return (await w.evaluate(
    async ({ fn, params }) => {
      const api = (globalThis as unknown as { api: Record<string, (...a: unknown[]) => unknown> }).api;
      if (typeof api[fn] !== 'function') throw new Error(`window.api.${fn} 不存在`);
      return (await api[fn]!(...params)) as unknown;
    },
    { fn: name, params: args },
  )) as Json;
}

// ---------- 设置页 ----------

/** 打开设置页的某一页（general | skills | mcp | plugins）。 */
export async function openSettings(w: Page, tab: 'general' | 'skills' | 'mcp' | 'plugins'): Promise<void> {
  const page = w.getByTestId(ids.settings.page);
  if (!(await page.isVisible())) await w.getByTestId(ids.main.openSettings).click({ timeout: UI_WAIT_MS });
  await visible(page);
  await byAttr(page, ids.settings.tab, ATTRS.name, tab).first().click({ timeout: UI_WAIT_MS });
}

export async function closeSettings(w: Page): Promise<void> {
  await w.getByTestId(ids.settings.close).click({ timeout: UI_WAIT_MS });
  await hidden(w.getByTestId(ids.settings.page));
}

/** 设置里"给 Claude 的额外说明"改成 text（关掉设置页即保存）。 */
export async function setAppendPrompt(w: Page, text: string): Promise<void> {
  await openSettings(w, 'general');
  await w.getByTestId(ids.settings.appendSystemPrompt).fill(text, { timeout: UI_WAIT_MS });
  await closeSettings(w);
}

// ---------- 其他 ----------

/** 消息参数里的全部文字（session.send 的 message 递归取出所有字符串）。 */
export function sentText(params: Json): string {
  const out: string[] = [];
  const walk = (v: unknown, depth: number): void => {
    if (depth > 20) return;
    if (typeof v === 'string') out.push(v);
    else if (Array.isArray(v)) for (const x of v) walk(x, depth + 1);
    else if (v !== null && typeof v === 'object') for (const x of Object.values(v)) walk(x, depth + 1);
  };
  walk(params.message, 0);
  return out.join('\n');
}

/** 路径统一成正斜杠、小写（宿主机上盘符大小写、分隔符可能不同），用来比较消息里的路径。 */
export function normPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+/g, '/').toLowerCase();
}

/** "当天日期"的两种算法（本地时区、UTC），去重。 */
export function todayCandidates(): string[] {
  const d = new Date();
  const local = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const utc = d.toISOString().slice(0, 10);
  return [...new Set([local, utc])];
}
