// 打包使用端的主进程和 preload（p1c design.md 决策 2）：
//   pnpm --filter @deepsea/client build
// 产物放在 out/main.js、out/preload.js，打包规则见 bundle.mts。
// 出错时设 process.exitCode 后返回（lessons：不在模块加载阶段调 process.exit）。
import { bundleClient } from './bundle.mts';

async function main(): Promise<void> {
  process.exitCode = 1;
  await bundleClient('out');
  process.exitCode = 0;
}

setImmediate(() => {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
});
