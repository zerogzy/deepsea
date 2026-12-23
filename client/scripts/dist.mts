// 打 Windows x64 便携版 zip（p1c design.md 决策 2、13）：
//   node client/scripts/dist.mts [--out <目录>]
// 先打包主进程和 preload（同 build），再跑 electron-builder --win zip --x64；
// --out 给出时产物放进这个目录（覆盖 package.json 里的 directories.output），不给时放在 client/dist。
// 出错时设 process.exitCode 后返回（lessons：不在模块加载阶段调 process.exit；等子进程用 exit 事件）。
import { spawn } from 'node:child_process';
import path from 'node:path';
import { bundleClient, CLIENT_ROOT as CLIENT_DIR } from './bundle.mts';

const BUILDER_CLI = path.join(CLIENT_DIR, 'node_modules', 'electron-builder', 'cli.js');

/** 解析命令行：只认 --out <目录>，别的参数一律报错。 */
function parseArgs(argv: string[]): { out?: string } {
  const opts: { out?: string } = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out') {
      const value = argv[i + 1];
      if (value === undefined || value === '' || value.startsWith('--')) throw new Error('--out 后面要跟目录');
      opts.out = path.resolve(value);
      i++;
    } else {
      throw new Error(`不认识的参数：${arg}（用法：node client/scripts/dist.mts [--out <目录>]）`);
    }
  }
  return opts;
}

/** 跑 electron-builder，等它退出；非 0 退出时报错。 */
function runBuilder(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BUILDER_CLI, ...args], { cwd: CLIENT_DIR, stdio: 'inherit', windowsHide: true });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`electron-builder 以 ${code ?? signal} 退出`));
    });
  });
}

async function main(): Promise<void> {
  process.exitCode = 1;
  const opts = parseArgs(process.argv.slice(2));
  await bundleClient('out');
  const args = ['--win', 'zip', '--x64', '--projectDir', CLIENT_DIR];
  if (opts.out !== undefined) args.push(`-c.directories.output=${opts.out}`);
  await runBuilder(args);
  process.exitCode = 0;
}

setImmediate(() => {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
});
