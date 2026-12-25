// dist.mts 的命令行解析和交给 electron-builder 的参数（p3b-vm-access design.md 决策 11），单独成文件好让单元测试直接引用
// （dist.mts 一加载就开始打包）。
//
//   node client/scripts/dist.mts [--out <目录>] [--connection <连接文件>]
//
// - --out：产物放进这个目录（覆盖 package.json 里的 directories.output），不给时放在 client/dist；
// - --connection：连接文件。dist.mts 先读它、用 bundled-connection.ts 的 parseConnectionFile 校验，不合规就以非 0 退出，
//   不打包；合规时把读到的原文写进临时目录，作为 extraResources 打进包，位置是 resources/deepsea-connection.json；
//   不给时包里没有这个文件；
// - 每个参数最多给一次；别的参数、缺值、值以 -- 开头一律报错。
import path from 'node:path';
import { CONNECTION_FILE_NAME } from '../src/main/bundled-connection.ts';

export { CONNECTION_FILE_NAME };

export interface DistOptions {
  /** 产物目录（绝对路径）。 */
  out?: string;
  /** 连接文件（绝对路径）。 */
  connection?: string;
}

/** 解析命令行（process.argv.slice(2)）；路径按当前目录解析成绝对路径。不合规时抛 Error，信息里写明是哪个参数。 */
export function parseDistArgs(argv: string[]): DistOptions {
  const opts: DistOptions = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const key = arg === '--out' ? 'out' : arg === '--connection' ? 'connection' : null;
    if (key === null) throw new Error(`不认识的参数：${arg}（${USAGE}）`);
    if (opts[key] !== undefined) throw new Error(`${arg} 只能给一次`);
    const value = argv[i + 1];
    if (value === undefined || value === '' || value.startsWith('--')) throw new Error(`${arg} 后面要跟${key === 'out' ? '目录' : '连接文件'}`);
    opts[key] = path.resolve(value);
    i++;
  }
  return opts;
}

const USAGE = '用法：node client/scripts/dist.mts [--out <目录>] [--connection <连接文件>]';

/**
 * 交给 electron-builder CLI 的参数：--win zip --x64 --projectDir <clientDir>；有 out 时加产物目录；
 * stagedConnection（已校验、写进临时目录的连接文件，绝对路径）不为 null 时加 extraResources，打进 resources/deepsea-connection.json。
 */
export function builderArgs(clientDir: string, opts: DistOptions, stagedConnection: string | null): string[] {
  const args = ['--win', 'zip', '--x64', '--projectDir', clientDir];
  if (opts.out !== undefined) args.push(`-c.directories.output=${opts.out}`);
  // 一个 FileSet 对象（from 是单个文件）：electron-builder 把它复制成 resources/<to>
  if (stagedConnection !== null) args.push(`-c.extraResources.from=${stagedConnection}`, `-c.extraResources.to=${CONNECTION_FILE_NAME}`);
  return args;
}
