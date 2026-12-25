// 生成安装包任务的关闭（client-package/builder.ts close）：真正的打包脚本会再起 electron-builder 等孙进程，
// 关闭时要连孙进程一起结束，不能只结束 node dist.mts（统一审查 F14）。
// 假打包脚本起一个孙进程（自己写出 PID，30 秒后自己退出兜底），然后一直等着；测试按孙进程写出的 PID 查它还在不在。
// 两种孙进程：
// - 普通的：Windows 上 libuv 把它放进打包子进程的作业对象，只结束子进程时也会跟着结束；Linux 上只结束子进程时它留下；
// - detached 起的（只在 Windows 上测）：脱离作业对象，只结束子进程时留下。Linux 上 detached 是新开会话，
//   本来就不在打包子进程的进程组里，不属于"打包子进程的进程树"。
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTempDir } from '../../packages/test-kit/src/index.ts';
import { createClientPackageBuilder } from '../src/client-package/builder.ts';
import type { ClientPackageBuilder } from '../src/client-package/builder.ts';
import { systemClock } from '../src/clock.ts';
import { CA_CERT_FILE } from '../src/data-dir.ts';
import { createLogger } from '../src/log.ts';
import { openStore } from '../src/store/index.ts';
import type { Store } from '../src/store/index.ts';
import { generateCa } from '../src/tls.ts';

/** 本层的期限：等孙进程起来、等它被结束。 */
const WAIT_MS = 15_000;
const TEST_MS = 40_000;
/** 孙进程的种类，见文件头。 */
const CASES: Array<'plain' | 'detached'> = process.platform === 'win32' ? ['plain', 'detached'] : ['plain'];

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(pred: () => boolean, what: string, deadline: number): Promise<void> {
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`等不到：${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const stores: Store[] = [];
const builders: ClientPackageBuilder[] = [];
const grandchildren: number[] = [];
afterEach(async () => {
  for (const b of builders.splice(0)) await b.close();
  for (const s of stores.splice(0)) s.close();
  // 兜底：只结束这个测试的孙进程（按它自己写出的 PID）
  for (const pid of grandchildren.splice(0)) {
    try {
      process.kill(pid);
    } catch {
      // 已经不在
    }
  }
});

function fakeScript(dir: string, detached: boolean): string {
  const pidFile = path.join(dir, 'grandchild.pid');
  const script = path.join(dir, 'fake-dist.mjs');
  writeFileSync(
    script,
    `// deepsea-test 假打包脚本：起一个孙进程后一直等着
import { spawn } from 'node:child_process';
import { renameSync, writeFileSync } from 'node:fs';
const gc = spawn(process.execPath, ['-e', ${JSON.stringify(
      `require('node:fs').writeFileSync(${JSON.stringify(`${pidFile}.tmp`)}, String(process.pid)); require('node:fs').renameSync(${JSON.stringify(`${pidFile}.tmp`)}, ${JSON.stringify(pidFile)}); setTimeout(() => {}, 30000);`,
    )}], { stdio: 'ignore', windowsHide: true, detached: ${detached} });
gc.unref();
setTimeout(() => {}, 30000);
`,
  );
  return script;
}

describe('生成安装包任务的关闭', () => {
  test.each(CASES)(
    '关闭时打包子进程起的孙进程（%s）也被结束',
    async (kind) => {
      const dataDir = makeTempDir('pkg-kill');
      const ca = await generateCa();
      writeFileSync(path.join(dataDir, CA_CERT_FILE), ca.certPem);
      const store = openStore(path.join(dataDir, 'deepsea.db'));
      stores.push(store);
      const work = makeTempDir('pkg-kill-script');
      const builder = createClientPackageBuilder({
        dataDir,
        store,
        clock: systemClock,
        logger: createLogger(() => {}),
        buildScript: fakeScript(work, kind === 'detached'),
        electronDistDir: work,
        clientEntryHostnames: () => ['deepsea.example.com'],
        clientEntryPort: () => 8444,
      });
      builders.push(builder);
      expect(builder.build({ id: 1, username: 'admin' })).toEqual({ ok: true });
      const pidFile = path.join(work, 'grandchild.pid');
      const deadline = Date.now() + WAIT_MS;
      await waitUntil(() => existsSync(pidFile), '孙进程写出 PID', deadline);
      const gc = Number(readFileSync(pidFile, 'utf8'));
      grandchildren.push(gc);
      const child = builder.buildPid();
      expect(child).toBeTypeOf('number');
      expect(alive(gc)).toBe(true);

      await builder.close();
      builders.splice(0);
      expect(alive(child!), '打包子进程还在').toBe(false);
      // 进程树结束是异步的：在本层期限内等孙进程消失
      await waitUntil(() => !alive(gc), `孙进程 ${gc} 被结束`, Date.now() + 5_000);
    },
    TEST_MS,
  );
});
