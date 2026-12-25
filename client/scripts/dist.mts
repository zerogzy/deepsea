// 打 Windows x64 便携版 zip（p1c design.md 决策 2、13；p3b-vm-access 决策 11）：
//   node client/scripts/dist.mts [--out <目录>] [--connection <连接文件>]
// 先打包主进程和 preload（同 build），再跑 electron-builder --win zip --x64；
// --out 给出时产物放进这个目录（覆盖 package.json 里的 directories.output），不给时放在 client/dist；
// --connection 给出时先校验连接文件（bundled-connection.ts 的 parseConnectionFile），不合规就以非 0 退出、不打包；
// 合规时把读到的原文写进临时目录，作为 resources/deepsea-connection.json 打进包（打进去的就是校验过的那份），打完删掉临时目录。
// 参数解析和交给 electron-builder 的参数在 dist-args.mts。
// 出错时设 process.exitCode 后返回（lessons：不在模块加载阶段调 process.exit；等子进程用 exit 事件）。
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MAX_CONNECTION_FILE_BYTES, parseConnectionFile } from '../src/main/bundled-connection.ts';
import { bundleClient, CLIENT_ROOT as CLIENT_DIR } from './bundle.mts';
import { builderArgs, CONNECTION_FILE_NAME, parseDistArgs } from './dist-args.mts';

const BUILDER_CLI = path.join(CLIENT_DIR, 'node_modules', 'electron-builder', 'cli.js');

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

/** 读连接文件并校验；不合规时抛出，信息只写是哪个字段（不回显内容）。 */
function readConnection(file: string): string {
  let text: string;
  try {
    if (statSync(file).size > MAX_CONNECTION_FILE_BYTES) throw new Error('too large');
    text = readFileSync(file, 'utf8');
  } catch {
    throw new Error(`读不了连接文件，或者它超过 ${MAX_CONNECTION_FILE_BYTES} 字节：${file}`);
  }
  const r = parseConnectionFile(text);
  if (!r.ok) throw new Error(`连接文件不合规：${r.message}`);
  return text;
}

async function main(): Promise<void> {
  process.exitCode = 1;
  const opts = parseDistArgs(process.argv.slice(2));
  // 打包之前先校验，不合规就不打包
  const connection = opts.connection === undefined ? null : readConnection(opts.connection);
  let stageDir: string | null = null;
  try {
    let staged: string | null = null;
    if (connection !== null) {
      stageDir = mkdtempSync(path.join(os.tmpdir(), 'deepsea-dist-'));
      staged = path.join(stageDir, CONNECTION_FILE_NAME);
      writeFileSync(staged, connection);
    }
    await bundleClient('out');
    await runBuilder(builderArgs(CLIENT_DIR, opts, staged));
  } finally {
    if (stageDir !== null) rmSync(stageDir, { recursive: true, force: true });
  }
  process.exitCode = 0;
}

setImmediate(() => {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
});
