// buildOnce（p1c design.md 决策 14）：每次测试运行只打包一次使用端，产物放在 deepsea-test-<运行编号>-uiapp 临时目录。
//
// 目录结构和 client/ 一样，应用照常按 __dirname 找文件：
//   out/main.js、out/preload.js   esbuild 的产物（bundle.mts）
//   src/                          client/src 的拷贝（渲染层、图标；不用链接，免得清理临时目录时删到源码）
//   package.json                  只有 name、productName、version、main
// 界面层串行跑（scripts/lib/test-layers.ts），不会有两个测试文件同时打包；先打包到另一个临时目录，
// 写好之后再改名成最终目录，读的一方看到目录就是完整的（lessons：写方先写临时文件再改名）。
import { cpSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { bundleClient, CLIENT_ROOT } from '../../scripts/bundle.mts';
import { canonicalTmpdir, getRunId, makeTempDir } from '../../../packages/test-kit/src/index.ts';

export { CLIENT_ROOT };

/** 测试应用的 productName：和正式版的不同，免得 Electron 按名字找到正式版的目录。 */
export const TEST_PRODUCT_NAME = 'DeepSea UI Test';

let built: string | undefined;

/** 打包一次，返回应用目录（传给 Electron 的路径）。 */
export async function buildOnce(): Promise<string> {
  if (built !== undefined && existsSync(path.join(built, 'out', 'main.js'))) return built;
  const target = path.join(canonicalTmpdir(), `deepsea-test-${getRunId()}-uiapp`);
  if (!existsSync(path.join(target, 'package.json'))) {
    const staging = makeTempDir('uiappstaging');
    await bundleClient(path.join(staging, 'out'));
    cpSync(path.join(CLIENT_ROOT, 'src'), path.join(staging, 'src'), { recursive: true });
    const pkg = JSON.parse(readFileSync(path.join(CLIENT_ROOT, 'package.json'), 'utf8')) as { version: string };
    writeFileSync(
      path.join(staging, 'package.json'),
      JSON.stringify({ name: 'deepsea-ui-test', productName: TEST_PRODUCT_NAME, version: pkg.version, main: 'out/main.js' }, null, 2),
    );
    try {
      renameSync(staging, target);
    } catch (err) {
      // 别的进程已经放好了（不该发生：界面层串行），用它的，删掉自己的
      if (!existsSync(path.join(target, 'package.json'))) throw err;
      rmSync(staging, { recursive: true, force: true });
    }
  }
  built = target;
  return target;
}
