// 场景测试（集成层）：desktop-client「上传文件」「下载文件」在主进程里的部分，以及 13.0 的安全项 S3（粘贴临时文件的名字）、
// S5（下载的本地路径）（tasks 13.1，p1c design.md 决策 12、14）。
// 经过渲染层的部分（文件选择框、拖放、上传白名单的各个入口、保存框）在 files.ui.test.ts；白名单的判定本身是 13.2 的单元测试。
//
// 造数据：
// - 后端用 bridgeEnv（startUiBackend）：网关、进程内中转端，中转端的家目录是沙箱；测试里中转端跑在宿主机上，
//   VM 上的路径就是沙箱里的宿主机路径；
// - 单个文件的下载直接用 AgentRemote.download；粘贴的临时文件、下载文件夹用 files.ts 的函数（接口见 files-api.ts）；
// - 本地目录 L 都在测试自己的临时目录（deepsea-test- 前缀）里，断言 L 所在的目录前后一样。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { isUsableLocalName } from '../../../../packages/client-core/src/index.ts';
import { makeTempDir, PID_FILE } from '../../../../packages/test-kit/src/index.ts';
import { AgentRemote, UnusableLocalNameError } from '../../../src/main/agent-remote.ts';
import { bridgeEnv } from './chat-bridge.ts';
import type { Json, Rpc } from './chat-recording.ts';
import { snapshot } from './caps-fixtures.ts';
import { filesApi } from './files-api.ts';

const env = bridgeEnv();

let agentRemote: AgentRemote | undefined;
function remote(): AgentRemote {
  agentRemote ??= new AgentRemote({ client: env.client });
  return agentRemote;
}

function rpcsFrom(): (method: string) => Rpc[] {
  const from = env.be.manager.rpcs.length;
  return (method) =>
    env.be.manager.rpcs
      .slice(from)
      .filter((r) => r.method === method)
      .map((r): Rpc => ({ method: r.method, params: (r.params ?? {}) as Json }));
}

async function failure(p: Promise<unknown>, what: string): Promise<Error> {
  const r = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(r, `${what}应该失败`).toBeInstanceOf(Error);
  return r as Error;
}

/** VM 上的路径（中转端在宿主机上：沙箱里的宿主机路径，用正斜杠）。 */
const vmPath = (...parts: string[]): string => parts.join('/').replace(/\\/g, '/');

/** p 解析后在 root 里面（不是 root 本身）。 */
function inside(root: string, p: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(p));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// ---------- 上传文件 ----------

test('上传文件 / 粘贴的内容存成临时文件：名字含 ..、/、\\ 时写出的文件仍在本次的临时目录里（13.0 的 S3）', async () => {
  const api = await filesApi();
  const names = ['deepsea-paste.png', '..', '.', '', '../deepsea-escape.txt', '..\\deepsea-escape.txt', 'a/../../deepsea-escape.txt', 'deepsea-sub/deepsea-x.txt', 'deepsea-sub\\deepsea-x.txt', '/deepsea-abs.txt', 'C:\\deepsea-abs.txt'];
  for (const [i, name] of names.entries()) {
    const parent = makeTempDir('pasteparent');
    const root = path.join(parent, 'deepsea-paste-root');
    mkdirSync(root);
    const data = Buffer.from(`deepsea-paste-content-${i}`);

    const r = await api.saveTemp(root, name, new Uint8Array(data));

    expect(inside(root, r.path), `名字 ${JSON.stringify(name)} 写到了 ${r.path}，不在 ${root} 里`).toBe(true);
    expect(readFileSync(r.path)).toEqual(data);
    // parent 下除了 makeTempDir 在 parent 根下写的 PID_FILE，只有 root 里的这一个文件
    const files = Object.entries(snapshot(parent)).filter(([rel, kind]) => kind.startsWith('file') && rel !== PID_FILE);
    expect(files.length, `名字 ${JSON.stringify(name)}：${JSON.stringify(files)}`).toBe(1);
    expect(inside(root, path.join(parent, files[0]![0]))).toBe(true);
  }
});

// ---------- 下载文件 ----------

test('下载文件 / 文件名在本机不能用：VM 上的 con.txt、a:b.txt、a\\b.txt 下载时提示要改名，本地没有写出文件（13.0 的 S5）', async () => {
  const home = env.be.sandbox.home;
  const dir = path.join(home, 'deepsea-dl-names');
  // a\b.txt：宿主机上的中转端把 \ 当分隔符，在 a/b.txt 放一个文件，证明失败不是因为文件不存在
  mkdirSync(path.join(dir, 'a'), { recursive: true });
  writeFileSync(path.join(dir, 'a', 'b.txt'), 'deepsea-download-content');
  const names = ['con.txt', 'a:b.txt', 'a\\b.txt'];
  for (const n of names) expect(isUsableLocalName(n), n).toBe(false);
  const parent = makeTempDir('dlnames');
  const L = path.join(parent, 'L');
  mkdirSync(L);
  const before = snapshot(parent);
  const rpcs = rpcsFrom();

  for (const n of names) {
    // 只把沙箱目录换成正斜杠，文件名原样（a\b.txt 里的 \ 是名字的一部分）
    const err = await failure(remote().download(`${vmPath(dir)}/${n}`, path.join(L, 'deepsea-saved.txt')), `下载 ${n}`);
    expect(err).toBeInstanceOf(UnusableLocalNameError);
    expect(err.message).toContain('改名');
  }

  expect(snapshot(parent)).toEqual(before);
  expect(rpcs('fs.download')).toEqual([]);
});

test('下载文件 / 下载文件夹：VM 上文件夹本身的名字在本机不能用（..\\x）时提示要改名，一个文件也不写，L 外面没有新文件（13.0 的 S5）', async () => {
  const home = env.be.sandbox.home;
  mkdirSync(path.join(home, 'deepsea-dl-src'), { recursive: true });
  const x = path.join(home, 'deepsea-x');
  mkdirSync(x, { recursive: true });
  writeFileSync(path.join(x, 'a.txt'), 'deepsea-download-dir-content');
  const parent = makeTempDir('dldir');
  const L = path.join(parent, 'L');
  mkdirSync(L);
  // VM 上叫 ..\deepsea-x 的文件夹：宿主机上的中转端把 \ 当分隔符，列出的就是 deepsea-x 里的文件
  const bad = `${vmPath(home, 'deepsea-dl-src')}/..\\deepsea-x`;
  expect(path.posix.basename(bad)).toBe('..\\deepsea-x');
  expect(isUsableLocalName('..\\deepsea-x')).toBe(false);
  // 前提：VM 那边能列出它里面的文件（失败不是因为文件夹不存在）
  expect((await remote().walk(bad)).map((e) => e.rel)).toEqual(['a.txt']);
  const api = await filesApi();

  // 前提：正常名字的文件夹能下载（函数本身是好的）
  const ok = await api.downloadDirInto(remote(), vmPath(x), L);
  expect(path.resolve(ok.localPath)).toBe(path.resolve(L, 'deepsea-x'));
  expect(readFileSync(path.join(L, 'deepsea-x', 'a.txt'), 'utf8')).toBe('deepsea-download-dir-content');
  expect(ok.files).toBe(1);
  const before = snapshot(parent);
  const rpcs = rpcsFrom();

  const err = await failure(api.downloadDirInto(remote(), bad, L), '下载文件夹 ..\\deepsea-x');

  expect(err).toBeInstanceOf(UnusableLocalNameError);
  expect(err.message).toContain('改名');
  expect(snapshot(parent)).toEqual(before);
  expect(existsSync(path.join(parent, 'deepsea-x'))).toBe(false);
  expect(rpcs('fs.download')).toEqual([]);
});
