// 生成任务的启动和关闭（design.md 决策 11「启动时清掉上次留下的临时目录」；builder.ts 文件头的 start、close），
// 加「安装包过期时提示」里 CA 变了的那一半。
// 不是规格里的场景，是实现自己定下的行为：上次生成到一半退出留下的 .tmp- 目录和 current.json 没指向的 zip，
// 启动时清掉；管理端关闭时结束正在跑的打包子进程（按 PID），不留到它自己超时。
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { CURRENT_FILE, TEMP_PREFIX } from '../../../src/client-package/builder.ts';
import { CA_CERT_FILE, CLIENT_ENTRY_CERT_FILE } from '../../../src/data-dir.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import {
  buildOk,
  builderOf,
  CLIENT_VERSION,
  enablePublicEntry,
  HOLD_SCRIPT_MS,
  makeFakeBuild,
  MANAGER_TEST_MS,
  mustBuild,
  pkgDir,
  pkgEntries,
  startWithFake,
  waitFor,
} from './helpers.ts';
import type { FakeBuild } from './helpers.ts';

let tm: TestManager | undefined;
const fakes: FakeBuild[] = [];
afterEach(async () => {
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

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('client-package / 生成任务的启动和关闭', () => {
  test(
    'client-package / 生成任务的启动和关闭 / 启动时清掉上次留下的临时目录和 current.json 没指向的包，当前的包留着',
    async () => {
      const fake = fakeBuild(['ok']);
      tm = await startWithFake(fake);
      const s = await tm.adminSession();
      await enablePublicEntry(s);
      const built = await buildOk(tm, s);
      // 模拟上次生成到一半退出：一个临时目录（里面有东西）、一个已经移进来但 current.json 还没改的包
      const dir = pkgDir(tm);
      const tmp = path.join(dir, `${TEMP_PREFIX}deepsea-test-left`);
      mkdirSync(path.join(tmp, 'out'), { recursive: true });
      writeFileSync(path.join(tmp, 'out', 'half.zip'), 'deepsea-test-half');
      const orphan = `DeepSea-${CLIENT_VERSION}-20000101-000000.zip`;
      writeFileSync(path.join(dir, orphan), 'deepsea-test-orphan');
      // 不是包名的文件不动
      writeFileSync(path.join(dir, 'deepsea-test-note.txt'), 'x');
      expect(pkgEntries(tm)).toEqual([tmp, orphan, built.current.fileName, CURRENT_FILE, 'deepsea-test-note.txt'].map((n) => path.basename(n)).sort());

      await tm.restart();
      expect(pkgEntries(tm)).toEqual([built.current.fileName, CURRENT_FILE, 'deepsea-test-note.txt'].sort());
      const s2 = await tm.adminSession();
      const st = (await s2.get('/admin/api/client-package')).body;
      expect(st.current?.fileName).toBe(built.current.fileName);
    },
    MANAGER_TEST_MS,
  );

  test(
    'client-package / 安装包过期时提示 / CA 证书变了：数据目录里的 CA 证书换成另一张，current.outdated 为 true，地址没变',
    async () => {
      // 规格「安装包过期时提示」的"或 CA 证书"一半（规格只给了地址变了的场景）。CA 每次现读 <数据目录>\ca.crt，
      // 这里把它换成使用端入口的证书（另一张合法证书），模拟换了 CA（例如恢复了别的备份）
      const fake = fakeBuild(['ok']);
      tm = await startWithFake(fake);
      const s = await tm.adminSession();
      await enablePublicEntry(s);
      const built = await buildOk(tm, s);
      expect(built.current.outdated).toBe(false);
      writeFileSync(path.join(tm.dir, CA_CERT_FILE), readFileSync(path.join(tm.dir, CLIENT_ENTRY_CERT_FILE)));
      const st = (await s.get('/admin/api/client-package')).body;
      expect(st.current?.url).toBe(st.wouldUse?.url);
      expect(st.current?.outdated).toBe(true);
    },
    MANAGER_TEST_MS,
  );

  test(
    'client-package / 生成任务的启动和关闭 / 关闭管理端时结束正在跑的打包子进程',
    async () => {
      const fake = fakeBuild(['hold']);
      tm = await startWithFake(fake);
      const s = await tm.adminSession();
      await enablePublicEntry(s);
      await mustBuild(s);
      const [run] = await fake.waitRuns(1);
      expect(builderOf(tm).buildPid()).toBe(run!.pid);
      expect(alive(run!.pid)).toBe(true);
      // 不放行，直接关管理端：子进程要被结束，而不是等它自己超时（HOLD_SCRIPT_MS）
      const t0 = Date.now();
      await tm.stop();
      tm = undefined;
      // 没被结束时 stop 要等假脚本自己到期（HOLD_SCRIPT_MS，25 秒）才返回
      expect(Date.now() - t0, '关闭管理端等到了假脚本自己超时，说明子进程没有被结束').toBeLessThan(HOLD_SCRIPT_MS / 2);
      await waitFor(() => (alive(run!.pid) ? undefined : true), `打包子进程 ${run!.pid} 被结束`, () => '', 5_000);
    },
    MANAGER_TEST_MS,
  );
});
