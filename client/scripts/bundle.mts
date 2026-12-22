// 打包使用端的主进程和 preload（p1c design.md 决策 2），供 build.mts 和界面测试的 buildOnce 共用。
// 用 esbuild 把 src/main.js 和 src/preload.js 各打成一个 CJS 文件：<outDir>/main.js、<outDir>/preload.js。
// 渲染层仍是 src/renderer/ 下的静态文件，不打包。
//
// external：
// - electron：运行时由 Electron 提供；
// - bufferutil、utf-8-validate：ws 的可选原生依赖，没装时 ws 退回纯 JS；
// - cpu-features、*.node：ssh2（任务 9.5 删掉）的可选原生依赖，ssh2 在 try 里加载、没有时退回纯 JS；
//   ssh2 本身打进包里，产物不依赖 node_modules（界面测试的应用目录、打包后的 asar 里都没有 node_modules）。
import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CLIENT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const EXTERNAL = ['electron', 'bufferutil', 'utf-8-validate', 'cpu-features', '*.node'];

/** 打包到 outDir（绝对路径，或相对 client/ 的路径）。 */
export async function bundleClient(outDir: string): Promise<void> {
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
  await build({ ...common, entryPoints: ['src/main.js'], outfile: path.resolve(CLIENT_ROOT, outDir, 'main.js') });
  await build({ ...common, entryPoints: ['src/preload.js'], outfile: path.resolve(CLIENT_ROOT, outDir, 'preload.js') });
}
