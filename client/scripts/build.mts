// 打包使用端的主进程和 preload（p1c design.md 决策 2）：
//   pnpm --filter @moor/client build
// 用 esbuild 把 src/main.js 和 src/preload.js 各打成一个 CJS 文件，放在 out/main.js、out/preload.js。
// 渲染层仍是 src/renderer/ 下的静态文件，不打包。
//
// external：
// - electron：运行时由 Electron 提供；original-fs 同理（boot.js 用它读 asar，删 boot.js 后就没有了）；
// - bufferutil、utf-8-validate：ws 的可选原生依赖，没装时 ws 退回纯 JS；
// - ssh2：还没删的原生依赖（任务 9.5 用 agent-remote 取代 SSH 后删掉），暂时不打进包里，运行时从 node_modules 加载；
// - electron-updater、uiohook-napi：已经从依赖里去掉、引用它们的 updater.js 和 quick.js 还在（任务 7.2 删），
//   两处都是用到时才 require（quick.js 包在 try 里），打包不需要它们。
// 出错时设 process.exitCode 后返回（lessons：不在模块加载阶段调 process.exit）。
import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CLIENT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const EXTERNAL = ['electron', 'original-fs', 'bufferutil', 'utf-8-validate', 'ssh2', 'electron-updater', 'uiohook-napi'];

async function main(): Promise<void> {
  process.exitCode = 1;
  const common = {
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    external: EXTERNAL,
    sourcemap: 'linked',
    logLevel: 'warning',
    absWorkingDir: CLIENT_ROOT,
  } as const;
  await build({ ...common, entryPoints: ['src/main.js'], outfile: 'out/main.js' });
  await build({ ...common, entryPoints: ['src/preload.js'], outfile: 'out/preload.js' });
  process.exitCode = 0;
}

setImmediate(() => {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
});
