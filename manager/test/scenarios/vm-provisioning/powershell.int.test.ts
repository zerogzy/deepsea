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
const TOKEN = 'moor_at_TOKEN-MARKER-123';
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
});

describe('vm-provisioning / 参数经结构化数据传给 PowerShell / PowerShell 失败', () => {
  const MARKER = 'STDIN-MARKER-xyz';

  test(
    '以非 0 退出（3）：HyperVOpError 带操作名和退出码，不含 stdin 的内容',
    async () => {
      const op = 'crashTest';
      const err = await rejectionOf(runOp(op, { s: MARKER }, { runnerPath: EXIT_RUNNER, timeoutMs: OP_TIMEOUT_MS }));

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
      const err = await rejectionOf(runOp(op, { s: MARKER }, { runnerPath: NONJSON_RUNNER, timeoutMs: OP_TIMEOUT_MS }));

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
    name: 'moor-test-vm1',
    cpus: 2,
    memoryMiB: 2048,
    diskGiB: 40,
    vlan: 100,
    managerUrl: 'wss://moor-manager:8443/agent',
    caPem,
    token: TOKEN,
    switchName: 'moor-test-sw',
    baseImage,
    vmRoot: root,
  };
}

/** 假黄金镜像的虚拟大小：10 GiB，diskGiB 给 40，满足"不小于镜像虚拟大小"。 */
const imageVirtualSizeBytes = (_imagePath: string): number => 10 * GiB;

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

        // 命令行固定：-File 跑脚本，不用 -Command、-EncodedCommand。
        expect(echo.commandLine).toContain(ENV_RUNNER);
        expect(echo.commandLine).not.toMatch(/\s-(Command|EncodedCommand)\b/i);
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
