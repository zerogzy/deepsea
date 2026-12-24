// 场景测试（集成层）：desktop-client「手选的 CA 文件只保存证书」（p3b-vm-access design.md 决策 11，tasks.md 18.2）。
//
// 组装：真的 auth-store（createAuthStore，数据目录是 makeTempDir 的临时目录，safeStorage 用 bundle-helpers.ts 的假的）+
// ConnectionManager（没有连接文件，重连退避 FAST）+ startUiBackend（测试管理端 + 分到 vm-a 的子账号），应用经 be.appLink 连 be.url。
// "在登录页上选 CA 证书文件"：选文件的对话框换成直接调 setCaFile(<文件路径>)（auth:pickCa 就是读这个文件交给它）。
//
// 造数据：
// - 「文件里同时有证书和私钥」：文件是 be 的测试 CA 证书（be.ca）加一把私钥。私钥是测试里生成的假私钥
//   （testPems().caA.keyPem，ECDSA P-256 PKCS#8）：UiBackend 不给出测试 CA 本身的私钥，规格要的"它的私钥"在这一层换成同格式的
//   一把私钥，检查的是"文件里证书之外的内容不进数据目录"；私钥放在证书前面和后面各一块，另一块是 SEC1 的 EC 私钥；
// - "数据目录的所有文件里都找不到这把私钥正文的任何一行"：自己递归数据目录（跳过符号链接），按 UTF-8 和 UTF-16LE 查私钥 PEM
//   的每一行（含 BEGIN/END 行）；
// - 「文件里只有私钥」：只有私钥的文件；之后再选 be 的 CA 文件登录成功（让数据目录里真的写进登录信息），再查这个文件的每一行。
// CA 文件放在另一个临时目录里，不在数据目录下。
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, expect, test } from 'vitest';
import { makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import { AUTH_FILE, createAuthStore } from '../../../src/main/auth-store.ts';
import { ConnectionManager, NOT_PEM_TEXT } from '../../../src/main/connection.ts';
import type { ConnectionView } from '../../../src/main/connection.ts';
import { startUiBackend } from '../../ui-kit/backend.ts';
import type { UiBackend } from '../../ui-kit/backend.ts';
import { allFiles, fakeSafeStorage, filesWithAnyLine, pemLines, switchableApi, testPems } from './bundle-helpers.ts';
import type { TestPems } from './bundle-helpers.ts';
import { recording } from './chat-recording.ts';
import { FAST, until } from './connection-helpers.ts';

/** 每个用例的期限：起后端（约 1 秒）、登录、等到已连接。 */
const TEST_TIMEOUT_MS = 15_000;
/** 规格原文。 */
const NOT_PEM_SPEC_TEXT = '这不是 PEM 格式的证书';
const CONNECTED_TEXT = '已连接';

let pems: TestPems;
beforeAll(async () => {
  pems = await testPems();
});

let be: UiBackend | undefined;
let manager: ConnectionManager | undefined;
afterEach(async () => {
  await manager?.close().catch(() => {});
  manager = undefined;
  await be?.close();
  be = undefined;
});

function setup(): { m: ConnectionManager; dataDir: string; caDir: string; views: ConnectionView[] } {
  const dataDir = makeTempDir('pickca-data');
  const caDir = makeTempDir('pickca-file');
  const store = createAuthStore({ dir: dataDir, safeStorage: fakeSafeStorage(), chmod: () => {} });
  const m = new ConnectionManager({ store, accountApi: switchableApi(), clientOptions: FAST });
  manager = m;
  const views: ConnectionView[] = [];
  m.on('change', (v: ConnectionView) => views.push(v));
  return { m, dataDir, caDir, views };
}

test('手选的 CA 文件只保存证书 / 文件里同时有证书和私钥：登录成功、已连接，数据目录的所有文件里都找不到私钥正文的任何一行', { timeout: TEST_TIMEOUT_MS }, async () => {
  be = await startUiBackend({ claude: recording('single') });
  const { m, dataDir, caDir, views } = setup();
  const file = path.join(caDir, 'ca-with-key.pem');
  writeFileSync(file, `${pems.caA.keyPem}${be.ca}\n${pems.ecKey}`);
  const keyLines = [...pemLines(pems.caA.keyPem), ...pemLines(pems.ecKey)];
  // 前提：私钥的每一行都不是证书里的子串（私钥和 be 的 CA 无关；不然证书本身就会让"找不到私钥的行"不成立）
  for (const l of keyLines) expect(be.ca).not.toContain(l);

  m.start();
  expect(m.setCaFile(file)).toEqual({ ok: true });
  expect(m.view().caLabel).toBe(file);
  expect(await m.login(be.url, be.username, be.password)).toEqual({ ok: true });
  await until(() => m.view().phase === 'main' && m.view().state === 'connected', '登录后进入主界面、已连接');
  expect(m.view().stateText).toBe(CONNECTED_TEXT);

  // 前提：数据目录里真的保存了登录信息（auth.json 里有 be 的 CA 证书）
  expect(allFiles(dataDir).map((f) => path.basename(f))).toContain(AUTH_FILE);
  expect(filesWithAnyLine(dataDir, pemLines(be.ca)).map((h) => path.basename(h.file))).toContain(AUTH_FILE);
  expect(filesWithAnyLine(dataDir, keyLines), '数据目录里不应有私钥的任何一行').toEqual([]);
  // 交给界面的状态里也没有
  for (const v of views) for (const l of keyLines) expect(JSON.stringify(v)).not.toContain(l);
});

test('手选的 CA 文件只保存证书 / 文件里只有私钥：提示"这不是 PEM 格式的证书"，CA 证书一项仍是未选择，数据目录里没有这个文件的内容', { timeout: TEST_TIMEOUT_MS }, async () => {
  be = await startUiBackend({ claude: recording('single') });
  const { m, dataDir, caDir, views } = setup();
  const file = path.join(caDir, 'key-only.pem');
  const content = pems.caA.keyPem;
  writeFileSync(file, content);
  const lines = pemLines(content);

  m.start();
  expect(NOT_PEM_TEXT).toBe(NOT_PEM_SPEC_TEXT);
  expect(m.setCaFile(file)).toEqual({ ok: false, message: NOT_PEM_SPEC_TEXT });
  expect(m.view().caLabel).toBeNull();
  expect(filesWithAnyLine(dataDir, lines), '选了只有私钥的文件后，数据目录里不应有它的内容').toEqual([]);

  // 之后选对的 CA 文件登录成功：数据目录里写进了登录信息，仍然没有前一个文件的内容
  expect(m.setCaFile(be.caPath)).toEqual({ ok: true });
  expect(await m.login(be.url, be.username, be.password)).toEqual({ ok: true });
  await until(() => m.view().phase === 'main' && m.view().state === 'connected', '登录后进入主界面、已连接');
  expect(allFiles(dataDir).map((f) => path.basename(f))).toContain(AUTH_FILE);
  expect(filesWithAnyLine(dataDir, lines), '数据目录里不应有只含私钥的那个文件的内容').toEqual([]);
  for (const v of views) for (const l of lines) expect(JSON.stringify(v)).not.toContain(l);
});
