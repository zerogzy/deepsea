// 生成开发用的 CA、管理端证书、各端 token 和 manager.json，写进仓库根下的 .dev/（不进仓库）。
//   node scripts/dev-init.ts [--host <主机名或 IP>]... [--port <端口>] [--dir <目录>] [--force]
// 证书的主机名总包含 localhost 和 127.0.0.1；开发 VM 访问宿主机用的地址（docs/dev-vm.md 第 7 节）用 --host 加上。
// 明文 token 只写进 agent.token、client.token，不打印。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DevInitError, devInit } from './lib/dev-init.ts';

const USAGE = '用法：node scripts/dev-init.ts [--host <主机名或 IP>]... [--port <端口>] [--dir <目录>] [--force]';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

class UsageError extends Error {}

function parseArgs(args: string[]): { dir: string; hosts: string[]; port?: number; force: boolean } {
  const hosts: string[] = [];
  let dir = path.join(REPO_ROOT, '.dev');
  let port: number | undefined;
  let force = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const value = (): string => {
      const v = args[++i];
      if (v === undefined || v.startsWith('-')) throw new UsageError();
      return v;
    };
    if (a === '--host') hosts.push(value());
    else if (a === '--dir') dir = path.resolve(value());
    else if (a === '--port') {
      const v = value();
      if (!/^\d+$/.test(v) || Number(v) > 65535) throw new UsageError();
      port = Number(v);
    } else if (a === '--force') force = true;
    else throw new UsageError();
  }
  return port === undefined ? { dir, hosts, force } : { dir, hosts, port, force };
}

async function main(): Promise<void> {
  process.exitCode = 1;
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch {
    console.error(`参数不对\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  try {
    const files = await devInit({ dir: opts.dir, extraHosts: opts.hosts, force: opts.force, ...(opts.port === undefined ? {} : { port: opts.port }) });
    console.log(`已生成 ${files.length} 个文件，在 ${opts.dir}`);
    process.exitCode = 0;
  } catch (err) {
    // 这里的错误来自参数检查、证书生成和写文件，信息里只有路径，不含私钥或 token
    console.error(err instanceof DevInitError ? err.message : `生成失败：${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = err instanceof DevInitError ? 2 : 1;
  }
}

setImmediate(() => void main());
