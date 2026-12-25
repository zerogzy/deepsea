// 场景测试：vm-provisioning / 参数经结构化数据传给 PowerShell、凭据不进命令行和日志
// 依据：openspec/changes/p3a-vm-infra/specs/vm-provisioning/spec.md
//       「参数经结构化数据传给 PowerShell」（参数里的特殊字符原样到达、脚本侧再校验一次、PowerShell 失败）、
//       「凭据不进命令行和日志」（建 VM 时的命令行、失败时的错误和日志）；
//       design.md 决策 2（固定命令行 -File、stdin 传 JSON、stdout 最后一行是结果、stderr 不进错误信息、
//       token 只写进 seed ISO 不交给 runner）。
//
// 真的启动 powershell.exe（Windows PowerShell 5.1），不需要 Hyper-V：
// - 除「脚本侧再校验一次」用真的 manager/hyperv/runner.ps1 外，都用 fixtures/ 下的测试脚本代替 runner；
// - 真的 runner.ps1 校验过参数后调用的模块换成 fixtures/RecordingModule.psm1（只记录调用，不调 Hyper-V 命令）。
// fixtures 里的脚本只用 ASCII（注释也是英文）：Windows PowerShell 5.1 按系统代码页读无 BOM 的脚本。
// 会写到 stderr 的测试脚本把 stdin 原文抄到 stderr，以此检查 stderr 没被带进错误信息（决策 2）。
//
// 用例期限：集成层单个用例的预算是 2 秒，这里每个用例要启动一到两次 powershell.exe，
// 冷启动在宿主机上要一两秒，负载下更慢，所以每个用例单独给 TEST_TIMEOUT_MS。
import { copyFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { beforeAll, describe, expect, test } from 'vitest';
import { makeTempDir, PID_FILE } from '../../../../packages/test-kit/src/index.ts';
import { HyperVOpError } from '../../../src/hyperv/errors.ts';
import { runOp } from '../../../src/hyperv/powershell.ts';
import type { CreateVmParams } from '../../../src/hyperv/validate.ts';
import { createVm } from '../../../src/hyperv/vms.ts';
import type { OpRunner } from '../../../src/hyperv/vms.ts';
import { generateCa } from '../../../src/tls.ts';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const ECHO_RUNNER = path.join(FIXTURES, 'echo-runner.ps1');
const EXIT_RUNNER = path.join(FIXTURES, 'exit-runner.ps1');
const NONJSON_RUNNER = path.join(FIXTURES, 'nonjson-runner.ps1');
const ENV_RUNNER = path.join(FIXTURES, 'env-runner.ps1');
const FAIL_RUNNER = path.join(FIXTURES, 'fail-runner.ps1');
const RECORDING_MODULE = path.join(FIXTURES, 'RecordingModule.psm1');

/** 每次 runOp 的期限：PowerShell 冷启动要一两秒，留足余量，正常情况下远到不了。 */
const OP_TIMEOUT_MS = 30_000;
/** 单个用例的期限：最多跑两次 runOp，各自可能用满 OP_TIMEOUT_MS。 */
const TEST_TIMEOUT_MS = 2 * OP_TIMEOUT_MS + 10_000;

const GiB = 1024 ** 3;
/** 假的接入 token，特征明显，便于在输出里搜。 */
const TOKEN = 'deepsea_at_TOKEN-MARKER-123';
/** token 里独有的一段：部分泄漏也能查到。 */
const TOKEN_PART = 'TOKEN-MARKER';

/** 等 promise 失败并返回错误；它成功了就让用例失败。 */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  let settled: { ok: true; value: unknown } | { ok: false; error: unknown };
  try {
    settled = { ok: true, value: await promise };
  } catch (error) {
    settled = { ok: false, error };
  }
  if (settled.ok) throw new Error(`expected a rejection, got ${inspect(settled.value)}`);
  return settled.error;
}

/** 错误能被看到的各种形式：message、stack、JSON、inspect（含 cause 链）。 */
function errorTexts(err: unknown): string[] {
  const e = err as Error;
  return [String(e.message), String(e.stack), JSON.stringify(err) ?? '', inspect(err, { depth: 10 })];
}

let caPem = '';
beforeAll(async () => {
  caPem = (await generateCa()).certPem;
});

describe('vm-provisioning / 参数经结构化数据传给 PowerShell / 参数里的特殊字符原样到达', () => {
  test(
    "含 ' \" ; $() ` 换行 中文 $env:PATH & calc 的字符串逐字节回显，嵌入的命令一条也没执行",
    async () => {
      const dir = makeTempDir('psecho');
      // 每段如果被当作 PowerShell 代码执行，就会在 dir 里建一个对应名字的文件。
      const payloads = [
        `$(New-Item -Path '${dir}\\pwned-subexpr' -ItemType File)`,
        `'; New-Item -Path '${dir}\\pwned-single' -ItemType File; '`,
        `"; New-Item -Path "${dir}\\pwned-double" -ItemType File; "`,
        `\`n New-Item -Path '${dir}\\pwned-backtick' -ItemType File`,
        `\r\nNew-Item -Path '${dir}\\pwned-newline' -ItemType File\r\n`,
        `\n& New-Item -Path '${dir}\\pwned-amp' -ItemType File`,
      ];
      const s = [
        "单引号' 双引号\" 分号; 子表达式$(Get-Date) 反引号` `$ 转义`n",
        '换行\n回车换行\r\n制表\t',
        '中文：参数原样到达 𠮷',
        '$env:PATH ${env:USERPROFILE} & calc',
        ...payloads,
      ].join('|');

      const result = (await runOp('echoTest', { s }, { runnerPath: ECHO_RUNNER, timeoutMs: OP_TIMEOUT_MS })) as { s?: unknown };

      expect(typeof result.s).toBe('string');
      expect(Buffer.from(result.s as string, 'utf8').equals(Buffer.from(s, 'utf8'))).toBe(true);
      expect(result.s).toBe(s);
      // 没有执行任何额外的命令：dir 里只有 makeTempDir 写的 pid 文件。
      expect(readdirSync(dir)).toEqual([PID_FILE]);
    },
    TEST_TIMEOUT_MS,
  );
});

describe('vm-provisioning / 参数经结构化数据传给 PowerShell / 脚本侧再校验一次', () => {
  /** 把记录模块复制进临时目录，返回模块路径和它的记录文件路径。 */
  function recordingModule(): { modulePath: string; callsLog: string } {
    const dir = makeTempDir('psrecord');
    const modulePath = path.join(dir, 'RecordingModule.psm1');
    copyFileSync(RECORDING_MODULE, modulePath);
    return { modulePath, callsLog: path.join(dir, 'calls.log') };
  }

  test(
    '绕过 TS 校验把名字 a;b 交给 runner.ps1：以 bad_param 失败、写明是 name，模块一次也没被调用',
    async () => {
      const { modulePath, callsLog } = recordingModule();

      const err = await rejectionOf(runOp('removeVm', { name: 'a;b' }, { modulePath, timeoutMs: OP_TIMEOUT_MS }));

      expect(err).toBeInstanceOf(HyperVOpError);
      const opErr = err as HyperVOpError;
      expect(opErr.op).toBe('removeVm');
      expect(opErr.code).toBe('bad_param');
      expect(opErr.param).toBe('name');
      // 记录模块在被调用时才写 calls.log：文件不存在，说明 runner 校验失败后没有调用任何操作。
      expect(existsSync(callsLog)).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    '对照：合法的名字时 runner.ps1 调用了记录模块一次（证明记录模块本身有效）',
    async () => {
      const { modulePath, callsLog } = recordingModule();

      await runOp('removeVm', { name: 'vm-ok' }, { modulePath, timeoutMs: OP_TIMEOUT_MS });

      expect(existsSync(callsLog)).toBe(true);
      const lines = readFileSync(callsLog, 'utf8')
        .split(/\r?\n/)
        .filter((l) => l.trim() !== '');
      expect(lines).toEqual(['removeVm']);
    },
    TEST_TIMEOUT_MS,
  );

  /** 一组能通过 runner.ps1 校验的 createVm 参数（路径规则只看形状，不查是否存在）。 */
  const validCreateVmOpParams = (): Record<string, unknown> => ({
    name: 'vm-a',
    cpus: 2,
    memoryMiB: 2048,
    diskGiB: 40,
    vlan: 100,
    switchName: 'sw-a',
    baseImage: 'C:\\deepsea-test\\agent.vhdx',
    vmRoot: 'C:\\deepsea-test',
    seedPath: 'C:\\deepsea-test\\vm-a\\seed.iso',
  });

  test(
    '对照：一组合法的 createVm 参数通过 runner.ps1 的校验，调用了记录模块（下面改其中一项的用例以它为基准）',
    async () => {
      const { modulePath, callsLog } = recordingModule();

      await runOp('createVm', validCreateVmOpParams(), { modulePath, timeoutMs: OP_TIMEOUT_MS });

      expect(readFileSync(callsLog, 'utf8').split(/\r?\n/).filter((l) => l.trim() !== '')).toEqual(['createVm']);
    },
    TEST_TIMEOUT_MS,
  );

  // 每个只坏一处，其余合法；param 为 undefined 的只断言 bad_param（未知操作）
  const badRequests: { what: string; op: string; params: Record<string, unknown>; param: string | undefined }[] = [
    { what: "名字末尾带换行 'vm-a\\n'", op: 'removeVm', params: { name: 'vm-a\n' }, param: 'name' },
    { what: "名字是大写 'VM-A'", op: 'removeVm', params: { name: 'VM-A' }, param: 'name' },
    { what: '缺参数（removeVm 没有 name）', op: 'removeVm', params: {}, param: 'name' },
    { what: '多参数（removeVm 多一个 extra）', op: 'removeVm', params: { name: 'vm-a', extra: 'x' }, param: 'extra' },
    { what: 'cpus 是字符串 "2"', op: 'createVm', params: { ...validCreateVmOpParams(), cpus: '2' }, param: 'cpus' },
    { what: 'memoryMiB 是奇数 1025', op: 'createVm', params: { ...validCreateVmOpParams(), memoryMiB: 1025 }, param: 'memoryMiB' },
    { what: '未知操作', op: 'formatDisk', params: { name: 'vm-a' }, param: undefined },
    { what: '路径里带 ..', op: 'getVhd', params: { path: 'C:\\deepsea-test\\..\\agent.vhdx' }, param: 'path' },
  ];

  test.each(badRequests)(
    '绕过 TS 校验交给 runner.ps1：$what → bad_param，模块一次也没被调用',
    async ({ op, params, param }) => {
      const { modulePath, callsLog } = recordingModule();

      const err = await rejectionOf(runOp(op, params, { modulePath, timeoutMs: OP_TIMEOUT_MS }));

      expect(err).toBeInstanceOf(HyperVOpError);
      const opErr = err as HyperVOpError;
      expect(opErr.code).toBe('bad_param');
      if (param !== undefined) expect(opErr.param).toBe(param);
      expect(existsSync(callsLog)).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );
});

describe('vm-provisioning / 参数经结构化数据传给 PowerShell / PowerShell 失败', () => {
  const MARKER = 'STDIN-MARKER-xyz';

  test(
    '以非 0 退出（3）：HyperVOpError 带操作名和退出码，不含 stdin 的内容',
    async () => {
      const op = 'crashTest';
      const logLines: string[] = [];
      const log = (line: string): void => {
        logLines.push(line);
      };
      const err = await rejectionOf(runOp(op, { s: MARKER }, { runnerPath: EXIT_RUNNER, timeoutMs: OP_TIMEOUT_MS, log }));
      // 日志也不含 stdin 的内容（先断言确实写了日志，免得空列表让下面的检查白过）
      expect(logLines.length).toBeGreaterThan(0);
      for (const line of logLines) expect(line).not.toContain(MARKER);

      expect(err).toBeInstanceOf(HyperVOpError);
      const opErr = err as HyperVOpError;
      expect(opErr.op).toBe(op);
      expect(opErr.exitCode).toBe(3);
      expect(opErr.message).toContain(op);
      expect(opErr.message).toMatch(/\b3\b/);
      for (const text of errorTexts(err)) expect(text).not.toContain(MARKER);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    '以 0 退出但 stdout 最后一行不是合法 JSON：HyperVOpError 带操作名和退出码，不含 stdin 的内容',
    async () => {
      const op = 'garbageTest';
      const logLines: string[] = [];
      const log = (line: string): void => {
        logLines.push(line);
      };
      const err = await rejectionOf(runOp(op, { s: MARKER }, { runnerPath: NONJSON_RUNNER, timeoutMs: OP_TIMEOUT_MS, log }));
      expect(logLines.length).toBeGreaterThan(0);
      for (const line of logLines) expect(line).not.toContain(MARKER);

      expect(err).toBeInstanceOf(HyperVOpError);
      const opErr = err as HyperVOpError;
      expect(opErr.op).toBe(op);
      expect(opErr.exitCode).toBe(0);
      expect(opErr.message).toContain(op);
      expect(opErr.message).toMatch(/\b0\b/);
      for (const text of errorTexts(err)) expect(text).not.toContain(MARKER);
    },
    TEST_TIMEOUT_MS,
  );
});

/** 一组全部合法的建 VM 参数，文件放在新建的临时目录里。 */
function validCreateParams(label: string): CreateVmParams {
  const root = makeTempDir(label);
  const baseImage = path.join(root, 'agent-test.vhdx');
  writeFileSync(baseImage, 'not a real vhdx');
  return {
    name: 'deepsea-test-vm1',
    cpus: 2,
    memoryMiB: 2048,
    diskGiB: 40,
    vlan: 100,
    managerUrl: 'wss://deepsea-manager:8443/agent',
    caPem,
    token: TOKEN,
    switchName: 'deepsea-test-sw',
    baseImage,
    vmRoot: root,
  };
}

/** 假黄金镜像的虚拟大小：10 GiB，diskGiB 给 40，满足"不小于镜像虚拟大小"。 */
const imageVirtualSizeBytes = (_imagePath: string): number => 10 * GiB;

/**
 * 按 Windows 的规则（CommandLineToArgvW）拆命令行：
 * - 第一项是可执行文件：以双引号开头时取到下一个双引号，否则取到第一个空白，不处理反斜杠；
 * - 其余各项以空白分隔，双引号切换"在引号里"，引号前的 2n 个反斜杠变成 n 个、引号起切换作用，2n+1 个变成 n 个加一个字面的引号，
 *   不在引号前的反斜杠原样保留；引号里连续两个引号是一个字面的引号。
 */
function splitWindowsCommandLine(line: string): { program: string; args: string[] } {
  let i = 0;
  let program = '';
  if (line[0] === '"') {
    const end = line.indexOf('"', 1);
    program = end < 0 ? line.slice(1) : line.slice(1, end);
    i = end < 0 ? line.length : end + 1;
  } else {
    while (i < line.length && !/\s/.test(line[i]!)) program += line[i++];
  }
  const args: string[] = [];
  for (;;) {
    while (i < line.length && /\s/.test(line[i]!)) i++;
    if (i >= line.length) break;
    let arg = '';
    let quoted = false;
    while (i < line.length && (quoted || !/\s/.test(line[i]!))) {
      if (line[i] === '\\') {
        let n = 0;
        while (line[i] === '\\') {
          n++;
          i++;
        }
        if (line[i] === '"') {
          arg += '\\'.repeat(Math.floor(n / 2));
          if (n % 2 === 1) {
            arg += '"';
            i++;
          }
        } else {
          arg += '\\'.repeat(n);
        }
      } else if (line[i] === '"') {
        if (quoted && line[i + 1] === '"') {
          arg += '"';
          i += 2;
        } else {
          quoted = !quoted;
          i++;
        }
      } else {
        arg += line[i++];
      }
    }
    args.push(arg);
  }
  return { program, args };
}

interface EnvEcho {
  commandLine: string;
  env: { name: string; value: string }[];
  stdin: string;
}

describe('vm-provisioning / 凭据不进命令行和日志 / 建 VM 时的命令行', () => {
  test(
    'createVm 启动的每个 PowerShell 进程的命令行、环境变量和 stdin 里都没有 token',
    async () => {
      const params = validCreateParams('pscmdline');
      const echoes: unknown[] = [];
      const runner: OpRunner = async (op, p) => {
        const result = await runOp(op, p, { runnerPath: ENV_RUNNER, timeoutMs: OP_TIMEOUT_MS });
        echoes.push(result);
        return result;
      };

      // env-runner 回的 result 不是 createVm 要的形状，createVm 可能因此失败；成败都不影响下面的检查。
      try {
        await createVm(params, { runner, imageVirtualSizeBytes });
      } catch {
        // 不关心
      }

      expect(echoes.length).toBeGreaterThan(0);
      for (const raw of echoes) {
        const echo = raw as EnvEcho;
        expect(typeof echo.commandLine).toBe('string');
        expect(Array.isArray(echo.env)).toBe(true);
        expect(echo.env.length).toBeGreaterThan(0);
        expect(typeof echo.stdin).toBe('string');

        // 命令行固定：-File 跑脚本，不用 -Command、-EncodedCommand。拆成参数后和固定列表逐项全等。
        expect(echo.commandLine).toContain(ENV_RUNNER);
        expect(echo.commandLine).not.toMatch(/\s-(Command|EncodedCommand)\b/i);
        const { program, args } = splitWindowsCommandLine(echo.commandLine);
        // 可执行文件单独看：Windows PowerShell 5.1（powershell.exe），按绝对路径启动或按名字启动都认
        expect(path.win32.basename(program).toLowerCase(), `program is ${program}`).toBe('powershell.exe');
        expect(args).toEqual(['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ENV_RUNNER]);
        // 参数一个也不进命令行
        expect(echo.commandLine).not.toContain(params.name);
        expect(echo.commandLine).not.toContain(path.win32.join(params.vmRoot, params.name, 'seed.iso'));
        expect(echo.commandLine).not.toContain(TOKEN_PART);
        for (const { name, value } of echo.env) {
          expect(name).not.toContain(TOKEN_PART);
          expect(value).not.toContain(TOKEN_PART);
        }
        // token 只写进 seed ISO，根本不交给 PowerShell（design.md 决策 2「token 的传递」）。
        expect(echo.stdin).not.toContain(TOKEN_PART);
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe('vm-provisioning / 凭据不进命令行和日志 / 失败时的错误和日志', () => {
  test(
    '写完 seed 之后 runner 失败：返回的错误和写出的日志里都没有 token',
    async () => {
      const params = validCreateParams('psfail');
      const logLines: string[] = [];
      const log = (line: string): void => {
        logLines.push(line);
      };
      /** 每次调用 runner 时 seed 是否已经写好（params.seedPath 存在）。 */
      const seedExistedAtCall: boolean[] = [];
      const runner: OpRunner = async (op, p) => {
        if (op === 'createVm') seedExistedAtCall.push(typeof p.seedPath === 'string' && existsSync(p.seedPath));
        return runOp(op, p, { runnerPath: FAIL_RUNNER, timeoutMs: OP_TIMEOUT_MS, log });
      };

      const err = await rejectionOf(createVm(params, { runner, imageVirtualSizeBytes, log }));

      expect(err).toBeInstanceOf(Error);
      // 失败发生在写完 seed 之后：调用 runner 的 createVm 时 seed 已经在磁盘上。
      expect(seedExistedAtCall).toEqual([true]);
      for (const text of errorTexts(err)) expect(text).not.toContain(TOKEN_PART);
      for (const line of logLines) expect(line).not.toContain(TOKEN_PART);
    },
    TEST_TIMEOUT_MS,
  );
});
