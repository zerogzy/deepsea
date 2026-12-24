// Hyper-V 编排的命令行入口，给管理员和 P3b 用（p3a-vm-infra tasks 8.4；用法见 docs/hyperv.md）。
//
//   node manager/src/hyperv/cli.ts build-images --cache <目录> [--kinds agent,router]
//   node manager/src/hyperv/cli.ts install-network --switch <名> --router <名> --router-image <vhdx> --vm-root <目录> --relay-port <端口> [--uplink <交换机>] [--drop <IPv4>]...
//   node manager/src/hyperv/cli.ts remove-network --switch <名> --router <名> --vm-root <目录> [--keep-switch]
//   node manager/src/hyperv/cli.ts create-vm --name <名> --cpus <n> --memory-mib <n> --disk-gib <n> --vlan <n> --manager-url <url>
//                                             --ca <PEM 文件> --switch <名> --base-image <vhdx> --vm-root <目录>   （token 从 stdin 读）
//   node manager/src/hyperv/cli.ts remove-vm --name <名> --vm-root <目录>
//   node manager/src/hyperv/cli.ts state --name <名>
//
// token 只从 stdin 读（去掉结尾的换行），不接受命令行参数：命令行别的进程看得见。
// 成功退出 0，输出结果（state 只输出 running、stopped、missing 之一，其余命令输出一行 JSON）；
// 用法错误退出 2；操作失败退出 1，stderr 一行 `error: <信息>`，信息里不含参数的值。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { buildImages } from './image/build.ts';
import { createVm, getVmState, installNetwork, removeNetwork, removeVm } from './vms.ts';
import type { HyperVOptions } from './vms.ts';

export interface CliIo {
  /** 读完整个 stdin。 */
  readStdin: () => Promise<string>;
  out: (line: string) => void;
  err: (line: string) => void;
  /** 传给每个 API 的选项（测试注入假 runner）。 */
  hyperv?: HyperVOptions;
  /** 换掉 buildImages（测试用）。 */
  buildImages?: typeof buildImages;
}

class UsageError extends Error {}

const USAGE = `usage: node manager/src/hyperv/cli.ts <command> [options]
commands: build-images, install-network, remove-network, create-vm, remove-vm, state
create-vm reads the agent token from stdin; it is never accepted on the command line.`;

type Spec = Record<string, { type: 'string' | 'boolean'; multiple?: boolean }>;
type Values = Record<string, string | boolean | string[] | undefined>;

const COMMANDS: Record<string, Spec> = {
  'build-images': { cache: { type: 'string' }, kinds: { type: 'string' } },
  'install-network': {
    switch: { type: 'string' },
    router: { type: 'string' },
    'router-image': { type: 'string' },
    'vm-root': { type: 'string' },
    'relay-port': { type: 'string' },
    uplink: { type: 'string' },
    drop: { type: 'string', multiple: true },
  },
  'remove-network': { switch: { type: 'string' }, router: { type: 'string' }, 'vm-root': { type: 'string' }, 'keep-switch': { type: 'boolean' } },
  'create-vm': {
    name: { type: 'string' },
    cpus: { type: 'string' },
    'memory-mib': { type: 'string' },
    'disk-gib': { type: 'string' },
    vlan: { type: 'string' },
    'manager-url': { type: 'string' },
    ca: { type: 'string' },
    switch: { type: 'string' },
    'base-image': { type: 'string' },
    'vm-root': { type: 'string' },
  },
  'remove-vm': { name: { type: 'string' }, 'vm-root': { type: 'string' } },
  state: { name: { type: 'string' } },
};

function parse(command: string, args: string[]): Values {
  const spec = COMMANDS[command];
  if (spec === undefined) throw new UsageError(`unknown command ${JSON.stringify(command.slice(0, 40))}`);
  // 不论哪个命令，命令行上出现 token 都拒绝，且不回显它
  for (const a of args) {
    if (/^--?token(=|$)/i.test(a)) throw new UsageError('the token is read from stdin, not from the command line');
  }
  try {
    return parseArgs({ args, options: spec, strict: true, allowPositionals: false }).values as Values;
  } catch (err) {
    // parseArgs 的信息会原样带出参数（多余的位置参数可能就是 token），不用它，只按错误码给固定的说明
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL') throw new UsageError('positional arguments are not accepted');
    if (code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') throw new UsageError(`unknown option for ${command}`);
    if (code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE') throw new UsageError(`an option of ${command} is missing its value or takes none`);
    throw new UsageError('cannot parse the arguments');
  }
}

function need(values: Values, key: string): string {
  const v = values[key];
  if (typeof v !== 'string' || v === '') throw new UsageError(`missing --${key}`);
  return v;
}

/** 整数选项：不是十进制整数时原样交给 API 校验会报错，这里先转成数字，不合格的转成 NaN。 */
function int(values: Values, key: string): number {
  const v = need(values, key);
  return /^[0-9]{1,9}$/.test(v) ? Number(v) : Number.NaN;
}

export async function runCli(argv: string[], io: CliIo): Promise<number> {
  const [command, ...args] = argv;
  try {
    if (command === undefined || command === '--help' || command === '-h') throw new UsageError('no command');
    const v = parse(command, args);
    const opts = io.hyperv ?? {};
    switch (command) {
      case 'build-images': {
        const kinds = typeof v.kinds === 'string' ? v.kinds.split(',') : undefined;
        if (kinds !== undefined && !kinds.every((k) => k === 'agent' || k === 'router')) throw new UsageError('--kinds takes agent, router');
        const build = io.buildImages ?? buildImages;
        const r = await build({
          cacheDir: path.resolve(need(v, 'cache')),
          ...(kinds === undefined ? {} : { kinds: kinds as ('agent' | 'router')[] }),
          log: io.err,
        });
        const out: Record<string, string> = {};
        for (const [k, img] of Object.entries(r)) if (img !== undefined) out[k] = img.path;
        io.out(JSON.stringify(out));
        return 0;
      }
      case 'install-network': {
        const r = await installNetwork(
          {
            switchName: need(v, 'switch'),
            routerName: need(v, 'router'),
            routerImage: need(v, 'router-image'),
            vmRoot: need(v, 'vm-root'),
            relayPort: int(v, 'relay-port'),
            ...(typeof v.uplink === 'string' ? { uplinkSwitch: v.uplink } : {}),
            ...(Array.isArray(v.drop) ? { dropAddresses: v.drop } : {}),
          },
          opts,
        );
        io.out(JSON.stringify(r));
        return 0;
      }
      case 'remove-network': {
        await removeNetwork({ switchName: need(v, 'switch'), routerName: need(v, 'router'), vmRoot: need(v, 'vm-root'), keepSwitch: v['keep-switch'] === true }, opts);
        io.out(JSON.stringify({ removed: true }));
        return 0;
      }
      case 'create-vm': {
        const caPath = need(v, 'ca');
        let caPem: string;
        try {
          caPem = readFileSync(caPath, 'utf8');
        } catch {
          throw new UsageError('cannot read --ca');
        }
        const token = (await io.readStdin()).replace(/\r?\n$/, '');
        const r = await createVm(
          {
            name: need(v, 'name'),
            cpus: int(v, 'cpus'),
            memoryMiB: int(v, 'memory-mib'),
            diskGiB: int(v, 'disk-gib'),
            vlan: int(v, 'vlan'),
            managerUrl: need(v, 'manager-url'),
            caPem,
            token,
            switchName: need(v, 'switch'),
            baseImage: need(v, 'base-image'),
            vmRoot: need(v, 'vm-root'),
          },
          opts,
        );
        io.out(JSON.stringify({ name: r.name, vmDir: r.vmDir, addresses: r.addresses }));
        return 0;
      }
      case 'remove-vm': {
        await removeVm(need(v, 'name'), need(v, 'vm-root'), opts);
        io.out(JSON.stringify({ removed: true }));
        return 0;
      }
      case 'state': {
        io.out(await getVmState(need(v, 'name'), opts));
        return 0;
      }
    }
    throw new UsageError('unknown command');
  } catch (err) {
    if (err instanceof UsageError) {
      io.err(`error: ${err.message}`);
      io.err(USAGE);
      return 2;
    }
    io.err(`error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as string));
  return Buffer.concat(chunks).toString('utf8');
}

function main(): void {
  process.exitCode = 1;
  runCli(process.argv.slice(2), {
    readStdin: () => readAll(process.stdin),
    out: (l) => process.stdout.write(`${l}\n`),
    err: (l) => process.stderr.write(`${l}\n`),
  }).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    },
  );
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) setImmediate(main);
