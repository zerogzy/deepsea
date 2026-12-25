// 场景测试：client-package「在后台生成安装包」7 个场景，加一个"改了使用端入口的主机名但没重启"的用例
// （address.ts：没启用公网入口时用这次启动时生效的 clientEntry.hostnames）。
// 依据：openspec/changes/p3b-vm-access/specs/client-package/spec.md；design.md 决策 11；
// manager/src/client-package/builder.ts 文件头（拒绝的顺序、临时目录、文件名、current.json、OUTPUT_TAIL_LINES）、
// manager/src/admin/api-client-package.ts（202、409 的 error 和 message）。
//
// 经 startTestManager 和后台 API，打包子进程换成假构建脚本（helpers.ts 文件头）。接线约定见 helpers.ts 文件头。
import { X509Certificate } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { CLIENT_PACKAGE_MESSAGES } from '../../../src/admin/api-client-package.ts';
import { CURRENT_FILE, OUTPUT_TAIL_LINES, PACKAGE_NAME_RE } from '../../../src/client-package/builder.ts';
import type { CurrentPackage } from '../../../src/client-package/builder.ts';
import { createFakeClock } from '../../../../packages/test-kit/src/index.ts';
import type { AdminClient, TestManager } from '../../../../packages/test-kit/src/index.ts';
import { auditRecords } from '../audit-log/helpers.ts';
import type { Rec } from '../audit-log/helpers.ts';
import {
  buildOk,
  builderOf,
  CLIENT_VERSION,
  enablePublicEntry,
  expectedCaPem,
  expectRunArgs,
  FAIL_LINE_COUNT,
  failLine,
  getPkg,
  makeFakeBuild,
  MANAGER_TEST_MS,
  mustBuild,
  pkgDir,
  pkgEntries,
  postBuild,
  readZip,
  setClientHostnames,
  startWithFake,
  waitBuilt,
  zipEntry,
} from './helpers.ts';
import type { FakeBuild } from './helpers.ts';

let tm: TestManager | undefined;
const fakes: FakeBuild[] = [];
afterEach(async () => {
  // hold 的脚本先放行，管理端关闭时不用等它超时
  for (const f of fakes) f.release();
  await tm?.stop();
  tm = undefined;
  for (const f of fakes.splice(0)) rmSync(f.dir, { recursive: true, force: true });
});

function fakeBuild(...args: Parameters<typeof makeFakeBuild>): FakeBuild {
  const f = makeFakeBuild(...args);
  fakes.push(f);
  return f;
}

const isBuildAudit = (r: Rec): boolean => r.cat === 'admin' && r.action === 'client_package.build';

function readCurrentJson(m: TestManager): CurrentPackage {
  return JSON.parse(readFileSync(path.join(pkgDir(m), CURRENT_FILE), 'utf8')) as CurrentPackage;
}

/** 包里的 deepsea-connection.json 原文。 */
function packagedConnection(m: TestManager, fileName: string): string {
  const entries = readZip(readFileSync(path.join(pkgDir(m), fileName)));
  const e = zipEntry(entries, 'resources/deepsea-connection.json');
  expect(e, `包里应有 resources/deepsea-connection.json；实际：${entries.map((x) => x.name).join(', ')}`).toBeDefined();
  return e!.data.toString('utf8');
}

/** 设好主机名并重启，让它成为"这次启动时生效的"值；重启后重新登录后台。 */
async function hostnamesAfterRestart(m: TestManager, s: AdminClient, hostnames: string[]): Promise<AdminClient> {
  await setClientHostnames(s, hostnames);
  await m.restart();
  return m.adminSession();
}

describe('client-package / 在后台生成安装包', () => {
  test(
    'client-package / 在后台生成安装包 / 公网入口启用时生成：返回 202，完成后 current.url 为 wss://frps.example.com:18444/client，带 CA 指纹、使用端版本和生成时间；审计里有 admin 的 client_package.build，带地址、不带证书内容',
    async () => {
      const fake = fakeBuild(['ok']);
      tm = await startWithFake(fake);
      const s = await tm.adminSession();
      const initial = await getPkg(s);
      expect(initial.state).toBe('idle');
      expect(initial.current).toBeNull();
      expect(initial.failure).toBeNull();

      await enablePublicEntry(s, 18444);
      const url = 'wss://frps.example.com:18444/client';
      expect((await getPkg(s)).wouldUse).toEqual({ url });

      const st = await buildOk(tm, s);
      const cur = st.current;
      expect(cur.url).toBe(url);
      expect(cur.caFingerprint).toBe(new X509Certificate(tm.ca).fingerprint256);
      expect(cur.clientVersion).toBe(CLIENT_VERSION);
      expect(new Date(cur.builtAt).toISOString()).toBe(cur.builtAt);
      expect(cur.fileName).toMatch(PACKAGE_NAME_RE);
      expect(cur.fileName.startsWith(`DeepSea-${CLIENT_VERSION}-`), cur.fileName).toBe(true);
      expect(cur.outdated).toBe(false);
      expect(st.failure).toBeNull();
      // current.json 和 GET 的一致
      const { outdated: _o, ...stored } = cur;
      expect(readCurrentJson(tm)).toEqual(stored);

      // 交给构建的参数和连接文件
      const runs = fake.runs();
      expect(runs.length).toBe(1);
      const { connectionFile, tempDir } = expectRunArgs(tm, runs[0]!);
      const conn = JSON.parse(runs[0]!.connection ?? 'null') as Record<string, unknown>;
      expect(Object.keys(conn).sort()).toEqual(['caPem', 'url', 'v']);
      expect(conn).toEqual({ v: 1, url, caPem: expectedCaPem(tm) });
      // 包里的连接文件就是交给构建的那份；临时目录已删
      expect(packagedConnection(tm, cur.fileName)).toBe(runs[0]!.connection);
      expect(existsSync(connectionFile)).toBe(false);
      expect(existsSync(tempDir)).toBe(false);
      expect(pkgEntries(tm)).toEqual([CURRENT_FILE, cur.fileName].sort());

      // 审计
      const adminId = tm.store.admins.byUsername('admin')?.id;
      const recs = (await auditRecords(tm)).filter(isBuildAudit);
      expect(recs.length, JSON.stringify(recs)).toBe(1);
      const rec = recs[0]!;
      expect(rec.actor).toEqual({ id: adminId, username: 'admin' });
      // AuditTarget 的 name 是必有的键（同 public_entry.update 的 {type: 'infra', id: 'public-entry', name: null}）
      expect(rec.target).toEqual({ type: 'infra', id: 'client-package', name: null });
      expect(rec.outcome).toBe('ok');
      expect(rec.detail?.url).toBe(url);
      expect(JSON.stringify(rec)).not.toContain('-----BEGIN');
      expect(JSON.stringify(rec)).not.toContain('CERTIFICATE');
    },
    MANAGER_TEST_MS,
  );

  test(
    'client-package / 在后台生成安装包 / 公网入口没启用：使用端入口的主机名是 deepsea.lan（设好后重启生效），生成的包对应的地址是 wss://deepsea.lan:<使用端入口端口>/client',
    async () => {
      // 规格里的端口 8444 在测试里是使用端入口实际监听的端口（测试管理端监听 0），重启后取新的
      const fake = fakeBuild(['ok']);
      tm = await startWithFake(fake);
      let s = await tm.adminSession();
      expect((await getPkg(s)).wouldUse, '前提：没有主机名、没启用公网入口时取不到地址').toBeNull();
      s = await hostnamesAfterRestart(tm, s, ['deepsea.lan']);
      const url = `wss://deepsea.lan:${tm.app.clientEntry.port}/client`;
      expect((await getPkg(s)).wouldUse).toEqual({ url });

      const st = await buildOk(tm, s);
      expect(st.current.url).toBe(url);
      const run = fake.runs()[0]!;
      expectRunArgs(tm, run);
      expect(JSON.parse(run.connection ?? 'null')).toEqual({ v: 1, url, caPem: expectedCaPem(tm) });
      expect(JSON.parse(packagedConnection(tm, st.current.fileName)).url).toBe(url);
    },
    MANAGER_TEST_MS,
  );

  test(
    'client-package / 在后台生成安装包 / 改了使用端入口的主机名但没重启：wouldUse.url 和生成出来的 current.url 仍是已生效的 deepsea.lan；重启后 wouldUse 变成 deepsea2.lan，current.outdated 为 true',
    async () => {
      const fake = fakeBuild(['ok']);
      tm = await startWithFake(fake);
      let s = await tm.adminSession();
      s = await hostnamesAfterRestart(tm, s, ['deepsea.lan']);
      const oldUrl = `wss://deepsea.lan:${tm.app.clientEntry.port}/client`;

      await setClientHostnames(s, ['deepsea2.lan']);
      expect((await getPkg(s)).wouldUse).toEqual({ url: oldUrl });
      const st = await buildOk(tm, s);
      expect(st.current.url).toBe(oldUrl);
      expect(st.current.outdated).toBe(false);
      expect(JSON.parse(fake.runs()[0]!.connection ?? 'null').url).toBe(oldUrl);

      await tm.restart();
      s = await tm.adminSession();
      const after = await getPkg(s);
      expect(after.wouldUse).toEqual({ url: `wss://deepsea2.lan:${tm.app.clientEntry.port}/client` });
      expect(after.current?.url).toBe(oldUrl);
      expect(after.current?.outdated).toBe(true);
    },
    MANAGER_TEST_MS,
  );

  test(
    'client-package / 在后台生成安装包 / 没有可用的地址：公网入口没启用、使用端入口没有主机名，点"生成"返回 409 no_address，没有起打包子进程',
    async () => {
      const fake = fakeBuild(['ok']);
      tm = await startWithFake(fake);
      const s = await tm.adminSession();
      expect((await getPkg(s)).wouldUse).toBeNull();
      const res = await postBuild(s);
      expect(res.status, res.text).toBe(409);
      expect(res.body?.error).toBe('no_address');
      expect(res.body?.message).toBe(CLIENT_PACKAGE_MESSAGES.no_address);
      const st = await getPkg(s);
      expect(st.state).toBe('idle');
      expect(st.current).toBeNull();
      expect(fake.runs()).toEqual([]);
      expect(builderOf(tm).buildPid()).toBeUndefined();
      // 拒绝也记审计，outcome 是这个代码（builder.ts 文件头）
      const recs = (await auditRecords(tm)).filter(isBuildAudit);
      expect(recs.map((r) => r.outcome)).toEqual(['no_address']);
    },
    MANAGER_TEST_MS,
  );

  test(
    'client-package / 在后台生成安装包 / 正在生成：一个生成任务还没结束时再点"生成"，返回 409 busy，没有启动第二个任务',
    async () => {
      const fake = fakeBuild(['hold']);
      tm = await startWithFake(fake);
      const s = await tm.adminSession();
      await enablePublicEntry(s);
      await mustBuild(s);
      try {
        const [run] = await fake.waitRuns(1);
        const st = await getPkg(s);
        expect(st.state).toBe('building');
        expect(builderOf(tm).buildPid()).toBe(run!.pid);
        const second = await postBuild(s);
        expect(second.status, second.text).toBe(409);
        expect(second.body?.error).toBe('busy');
      } finally {
        fake.release();
      }
      const done = await waitBuilt(tm, s);
      expect(done.state, JSON.stringify(done)).toBe('succeeded');
      expect(fake.runs().length, '只起了一个打包子进程').toBe(1);
      expect(pkgEntries(tm)).toEqual([CURRENT_FILE, done.current!.fileName].sort());
      // 被拒的那次也记了审计
      const outcomes = (await auditRecords(tm)).filter(isBuildAudit).map((r) => r.outcome);
      expect(outcomes.sort()).toEqual(['busy', 'ok']);
    },
    MANAGER_TEST_MS,
  );

  test(
    'client-package / 在后台生成安装包 / 再生成一次：已有一个包，再生成一次并完成后，数据目录里只有新的那一个包',
    async () => {
      // 文件名到秒（UTC），用假时钟让两次的名字不同
      const clock = createFakeClock();
      const fake = fakeBuild(['ok', 'ok']);
      tm = await startWithFake(fake, { clock });
      const s = await tm.adminSession();
      await enablePublicEntry(s);
      const first = await buildOk(tm, s);
      expect(pkgEntries(tm)).toEqual([CURRENT_FILE, first.current.fileName].sort());

      await clock.advanceAsync(2_000);
      const second = await buildOk(tm, s);
      expect(second.current.fileName).not.toBe(first.current.fileName);
      expect(second.current.fileName).toMatch(PACKAGE_NAME_RE);
      // 只剩新的那一个（加 current.json），没有临时目录
      expect(pkgEntries(tm)).toEqual([CURRENT_FILE, second.current.fileName].sort());
      expect(readCurrentJson(tm).fileName).toBe(second.current.fileName);
      // 留下的是第二次构建的产物
      const entries = readZip(readFileSync(path.join(pkgDir(tm), second.current.fileName)));
      expect(zipEntry(entries, 'deepsea-test-run.txt')?.data.toString('utf8')).toBe('deepsea-test-run-1');
      expect(fake.runs().length).toBe(2);
    },
    MANAGER_TEST_MS,
  );

  test(
    'client-package / 在后台生成安装包 / 打包失败：子进程以非 0 退出，状态为 failed，带它输出的最后几行；原来的包还在',
    async () => {
      const fake = fakeBuild(['ok', 'fail']);
      tm = await startWithFake(fake);
      const s = await tm.adminSession();
      await enablePublicEntry(s);
      const first = await buildOk(tm, s);
      const pkgFile = path.join(pkgDir(tm), first.current.fileName);
      const before = readFileSync(pkgFile);
      const entriesBefore = pkgEntries(tm);

      await mustBuild(s);
      const st = await waitBuilt(tm, s);
      expect(st.state, JSON.stringify(st)).toBe('failed');
      expect(st.failure).not.toBeNull();
      expect(new Date(st.failure!.at).toISOString()).toBe(st.failure!.at);
      // 最后 OUTPUT_TAIL_LINES 行（不含末尾的空行），stdout 和 stderr 都收
      const expected = Array.from({ length: OUTPUT_TAIL_LINES }, (_, k) => failLine(FAIL_LINE_COUNT - OUTPUT_TAIL_LINES + 1 + k));
      expect(st.failure!.lines).toEqual(expected);
      expect(st.failure!.lines.join('\n')).not.toContain(failLine(1));
      // 原来的包、current 都不变，没有留下临时目录
      expect(st.current).toEqual(first.current);
      expect(readFileSync(pkgFile).equals(before)).toBe(true);
      expect(pkgEntries(tm)).toEqual(entriesBefore);
      expect(fake.runs().length).toBe(2);
      expect(fake.runs()[1]!.mode).toBe('fail');
    },
    MANAGER_TEST_MS,
  );

  test(
    'client-package / 在后台生成安装包 / 打包用的依赖没装：使用端的 Electron 没有下载，点"生成"返回 409 client_build_unavailable，message 写明要先装依赖',
    async () => {
      const fake = fakeBuild(['ok']);
      tm = await startWithFake(fake, { clientPackage: { electronDistDir: path.join(fake.dir, 'deepsea-test-no-electron', 'dist') } });
      const s = await tm.adminSession();
      // 地址是有的，拒绝只因为依赖没装
      await enablePublicEntry(s);
      const res = await postBuild(s);
      expect(res.status, res.text).toBe(409);
      expect(res.body?.error).toBe('client_build_unavailable');
      expect(res.body?.message).toBe(CLIENT_PACKAGE_MESSAGES.client_build_unavailable);
      expect(String(res.body?.message)).toContain('pnpm install');
      expect(fake.runs()).toEqual([]);
      const st = await getPkg(s);
      expect(st.state).toBe('idle');
      expect(st.current).toBeNull();
      expect(pkgEntries(tm).filter((n) => n !== CURRENT_FILE && !n.startsWith('.'))).toEqual([]);
    },
    MANAGER_TEST_MS,
  );
});
