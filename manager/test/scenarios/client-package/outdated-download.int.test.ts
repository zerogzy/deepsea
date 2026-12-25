// 场景测试：client-package「安装包过期时提示」2 个场景、「下载安装包」3 个场景。
// 依据：openspec/changes/p3b-vm-access/specs/client-package/spec.md；design.md 决策 11；
// manager/src/admin/api-client-package.ts（download：application/zip 附件，没有包 404 not_found；都要后台会话）。
//
// 经 startTestManager 和后台 API，打包子进程换成假构建脚本。接线约定见 helpers.ts 文件头。
import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { buildOk, DOWNLOAD_PATH, enablePublicEntry, getPkg, makeFakeBuild, MANAGER_TEST_MS, pkgDir, rawGet, readZip, startWithFake } from './helpers.ts';
import type { FakeBuild } from './helpers.ts';

let tm: TestManager | undefined;
const fakes: FakeBuild[] = [];
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
  for (const f of fakes.splice(0)) rmSync(f.dir, { recursive: true, force: true });
});

function fakeBuild(): FakeBuild {
  const f = makeFakeBuild(['ok']);
  fakes.push(f);
  return f;
}

describe('client-package / 安装包过期时提示', () => {
  test(
    'client-package / 安装包过期时提示 / 地址变了：已生成地址为 wss://frps.example.com:18444/client 的包，管理员把对外端口改成 18445，current.outdated 为 true',
    async () => {
      tm = await startWithFake(fakeBuild());
      const s = await tm.adminSession();
      await enablePublicEntry(s, 18444);
      const built = await buildOk(tm, s);
      expect(built.current.url).toBe('wss://frps.example.com:18444/client');
      expect(built.current.outdated).toBe(false);

      const res = await s.put('/admin/api/public-entry', { remotePort: 18445 });
      expect(res.status, res.text.slice(0, 300)).toBe(200);
      const st = await getPkg(s);
      expect(st.current?.outdated).toBe(true);
      // 包本身没变，只是标为过期；现在生成会用新地址
      expect(st.current?.url).toBe('wss://frps.example.com:18444/client');
      expect(st.current?.fileName).toBe(built.current.fileName);
      expect(st.wouldUse).toEqual({ url: 'wss://frps.example.com:18445/client' });
    },
    MANAGER_TEST_MS,
  );

  test(
    'client-package / 安装包过期时提示 / 没变：生成之后地址和 CA 都没变，current.outdated 为 false',
    async () => {
      tm = await startWithFake(fakeBuild());
      const s = await tm.adminSession();
      await enablePublicEntry(s, 18444);
      const built = await buildOk(tm, s);
      // 再存一次同样的配置也不算变
      const res = await s.put('/admin/api/public-entry', { remotePort: 18444 });
      expect(res.status, res.text.slice(0, 300)).toBe(200);
      const st = await getPkg(s);
      expect(st.current?.outdated).toBe(false);
      expect(st.wouldUse).toEqual({ url: built.current.url });
      // 重启后（同一个数据目录、同一个 CA）也不算变
      await tm.restart();
      const s2 = await tm.adminSession();
      expect((await getPkg(s2)).current?.outdated).toBe(false);
    },
    MANAGER_TEST_MS,
  );
});

describe('client-package / 下载安装包', () => {
  test(
    'client-package / 下载安装包 / 下载：已有一个包，登录的管理员请求下载，返回 200，附件，文件名 DeepSea-*.zip，内容和数据目录里的包逐字节相同',
    async () => {
      tm = await startWithFake(fakeBuild());
      const s = await tm.adminSession();
      await enablePublicEntry(s);
      const built = await buildOk(tm, s);

      const res = await rawGet(tm, DOWNLOAD_PATH, s.cookie);
      expect(res.status, res.body.subarray(0, 200).toString('utf8')).toBe(200);
      expect(String(res.headers['content-type'])).toContain('application/zip');
      const cd = String(res.headers['content-disposition'] ?? '');
      const m = /^attachment;\s*filename="([^"]+)"$/i.exec(cd);
      expect(m, `Content-Disposition：${cd}`).not.toBeNull();
      const fileName = m![1]!;
      expect(fileName.startsWith('DeepSea-'), fileName).toBe(true);
      expect(fileName.endsWith('.zip'), fileName).toBe(true);
      expect(fileName).toBe(built.current.fileName);
      const onDisk = readFileSync(path.join(pkgDir(tm), built.current.fileName));
      expect(res.body.length).toBe(onDisk.length);
      expect(res.body.equals(onDisk), '下载的内容和数据目录里的包逐字节相同').toBe(true);
      // 是能解开的 zip
      expect(readZip(res.body).length).toBeGreaterThan(0);
    },
    MANAGER_TEST_MS,
  );

  test(
    'client-package / 下载安装包 / 还没有包：从没生成过包，请求下载返回 404',
    async () => {
      tm = await startWithFake(fakeBuild());
      const s = await tm.adminSession();
      // 前提：接口在（不是因为没有这个路由才 404），而且确实没有包
      const st = await getPkg(s);
      expect(st.current).toBeNull();
      expect(st.state).toBe('idle');
      const res = await rawGet(tm, DOWNLOAD_PATH, s.cookie);
      expect(res.status).toBe(404);
      expect(res.headers['content-disposition']).toBeUndefined();
      const body = JSON.parse(res.body.toString('utf8')) as { error?: string };
      expect(body.error).toBe('not_found');
    },
    MANAGER_TEST_MS,
  );

  test(
    'client-package / 下载安装包 / 没登录：不带后台会话请求下载返回 401',
    async () => {
      tm = await startWithFake(fakeBuild());
      const s = await tm.adminSession();
      await enablePublicEntry(s);
      await buildOk(tm, s);
      // 有包，但不带会话
      const res = await rawGet(tm, DOWNLOAD_PATH);
      expect(res.status).toBe(401);
      expect(res.headers['content-disposition']).toBeUndefined();
      expect(res.body.subarray(0, 2).toString('latin1')).not.toBe('PK');
      // 带一个不存在的会话也一样
      const bad = await rawGet(tm, DOWNLOAD_PATH, 'deepsea_admin=deepsea-test-not-a-session');
      expect(bad.status).toBe(401);
    },
    MANAGER_TEST_MS,
  );
});
