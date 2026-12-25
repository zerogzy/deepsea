// 场景测试：client-package「安装包里没有凭据」的「检查包的内容」。
// 依据：openspec/changes/p3b-vm-access/specs/client-package/spec.md；design.md 决策 11；
// manager/src/client-package/connection.ts（连接文件只有 v、url、caPem，caPem 只有 CERTIFICATE 块）。
//
// 在一个配了 frp token、建过子账号和 VM、有人登录过的测试管理端上生成，解开 zip 逐个文件查。
// 失败说明里只报找到的是第几项秘密、多长，不打印原文。接线约定见 helpers.ts 文件头。
import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { AGENT_ENTRY_KEY_FILE, CA_KEY_FILE, CLIENT_ENTRY_KEY_FILE } from '../../../src/data-dir.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import {
  buildOk,
  enablePublicEntry,
  expectedCaPem,
  expectRunArgs,
  FAKE_FRP_TOKEN,
  keyBodyLines,
  leakedSecrets,
  makeFakeBuild,
  MANAGER_TEST_MS,
  pkgDir,
  readZip,
  startWithFake,
  SUB_PASSWORD,
  zipEntry,
} from './helpers.ts';
import type { FakeBuild } from './helpers.ts';

let tm: TestManager | undefined;
const fakes: FakeBuild[] = [];
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
  for (const f of fakes.splice(0)) rmSync(f.dir, { recursive: true, force: true });
});

test(
  'client-package / 安装包里没有凭据 / 检查包的内容：包里任何文件都找不到 CA 私钥正文的任何一行、frp token、已签发的各种凭据；deepsea-connection.json 只有 v、url、caPem，caPem 没有 PRIVATE KEY',
  async () => {
    const fake = makeFakeBuild(['ok']);
    fakes.push(fake);
    tm = await startWithFake(fake);
    const s = await tm.adminSession();
    const subName = 'deepsea-test-pkg-sub';
    await tm.createSubAccount(subName, SUB_PASSWORD);
    const { agentToken } = await tm.createVm('deepsea-test-pkg-vm');
    // 子账号登录要在启用公网入口之前：启用后使用端入口只收带 PROXY 头的连接（public-entry 决策 7）
    const refresh = await tm.login(subName, SUB_PASSWORD);
    const ticket = await tm.ticket(refresh);
    const cookieValue = s.cookie.slice(s.cookie.indexOf('=') + 1);
    await enablePublicEntry(s, 18444, FAKE_FRP_TOKEN);

    const built = await buildOk(tm, s);

    const caKeyLines = keyBodyLines(tm, [CA_KEY_FILE]);
    expect(caKeyLines.length, '前提：读到了 CA 私钥的正文').toBeGreaterThan(0);
    const secrets = [
      ...caKeyLines,
      ...keyBodyLines(tm, [AGENT_ENTRY_KEY_FILE, CLIENT_ENTRY_KEY_FILE]),
      FAKE_FRP_TOKEN,
      SUB_PASSWORD,
      tm.admin.password,
      agentToken,
      refresh,
      ticket,
      cookieValue,
    ];
    for (const [i, v] of secrets.entries()) expect(v.length, `前提：第 ${i} 项秘密非空`).toBeGreaterThan(0);

    const zipBuf = readFileSync(path.join(pkgDir(tm), built.current.fileName));
    expect(leakedSecrets(zipBuf, secrets), '整个包的字节里不应有秘密').toEqual([]);
    const entries = readZip(zipBuf);
    for (const e of entries) {
      expect(leakedSecrets(e.data, secrets), `包里的 ${e.name} 不应有秘密`).toEqual([]);
      expect(leakedSecrets(Buffer.from(e.name, 'utf8'), secrets), '文件名里不应有秘密').toEqual([]);
      expect(e.data.toString('latin1'), `包里的 ${e.name} 不应有私钥`).not.toContain('PRIVATE KEY');
    }

    const connEntry = zipEntry(entries, 'resources/deepsea-connection.json');
    expect(connEntry, `包里应有 resources/deepsea-connection.json；实际：${entries.map((x) => x.name).join(', ')}`).toBeDefined();
    const connText = connEntry!.data.toString('utf8');
    const conn = JSON.parse(connText) as Record<string, unknown>;
    expect(Object.keys(conn).sort()).toEqual(['caPem', 'url', 'v']);
    expect(conn.v).toBe(1);
    expect(conn.url).toBe('wss://frps.example.com:18444/client');
    expect(String(conn.caPem)).not.toContain('PRIVATE KEY');
    expect(conn.caPem).toBe(expectedCaPem(tm));
    expect(connText).not.toMatch(/deepsea_[A-Za-z0-9_-]{8,}/);

    // 交给构建的连接文件就是包里的这份，本身也不含秘密
    const run = fake.runs()[0]!;
    expectRunArgs(tm, run);
    expect(run.connection).toBe(connText);
    expect(leakedSecrets(Buffer.from(run.connection ?? '', 'utf8'), secrets)).toEqual([]);
  },
  MANAGER_TEST_MS,
);
