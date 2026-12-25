// 集成层：manager/hyperv 下 PowerShell 文件的静态检查（tasks 8.1，design.md 决策 2）。
// 用 PowerShell 自己的语言解析器（fixtures/inspect-ps.ps1）解析每个文件：没有语法错误；没有把字符串当代码执行的
// 命令（Invoke-Expression 等）和方法（[scriptblock]::Create 等）；`&`、`.` 调用的只有 Invoke-DeepSeaBuild 里的 `$Body`，
// 而它的每个调用方都传脚本块字面量。另查文件只含 ASCII（Windows PowerShell 5.1 按 ANSI 代码页读无 BOM 的文件）。
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { defaultPowerShellPath } from '../../src/hyperv/powershell.ts';

const HYPERV = fileURLToPath(new URL('../../hyperv/', import.meta.url));
const INSPECT = fileURLToPath(new URL('./fixtures/inspect-ps.ps1', import.meta.url));
const FILES = ['runner.ps1', 'DeepSeaHyperV.psm1', 'install-network-admin.ps1'];

interface Inspection {
  errors: string[];
  dynamic: string[];
  evaluators: string[];
  members: string[];
  buildCallsWithLiteralBlock: boolean[];
  vmNameParams: string[];
}

function inspect(file: string): Inspection {
  const r = spawnSync(defaultPowerShellPath(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', INSPECT, '-Path', file], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  expect(r.status, r.stderr).toBe(0);
  const last = r.stdout.trim().split(/\r?\n/).at(-1)!;
  const v = JSON.parse(last) as Record<string, unknown>;
  // ConvertTo-Json 把单元素数组和空数组写成别的样子，这里统一成数组
  const arr = <T>(x: unknown): T[] => (x === null || x === undefined ? [] : Array.isArray(x) ? (x as T[]) : [x as T]);
  return {
    errors: arr(v.errors),
    dynamic: arr(v.dynamic),
    evaluators: arr(v.evaluators),
    members: arr(v.members),
    buildCallsWithLiteralBlock: arr(v.buildCallsWithLiteralBlock),
    vmNameParams: arr(v.vmNameParams),
  };
}

describe('install-network-admin.ps1 的退出码', () => {
  // 名字不合格时在查管理员身份和碰 Hyper-V 之前就退出：这条在非管理员、没有 Hyper-V 的机器上也一样
  test('交换机名不合格：退出码 2，stderr 写明原因', () => {
    const r = spawnSync(
      defaultPowerShellPath(),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(HYPERV, 'install-network-admin.ps1'), '-SwitchName', 'Bad_Name'],
      { encoding: 'utf8', timeout: 60_000 },
    );
    expect(r.status, `stdout: ${r.stdout}\nstderr: ${r.stderr}`).toBe(2);
    expect(r.stderr).toContain('SwitchName must be');
    expect(r.stdout).not.toContain('Created');
  });
});

// 集成层只在 Windows 上跑，不按平台跳过：不在 Windows 上跑到这里就该失败
describe('manager/hyperv 的 PowerShell 文件', () => {
  for (const name of FILES) {
    test(`${name}：解析没有错误，不把字符串当代码执行，只含 ASCII`, () => {
      const file = path.join(HYPERV, name);
      const text = readFileSync(file);
      expect(text.every((b) => b < 0x80), '只含 ASCII').toBe(true);
      const r = inspect(file);
      expect(r.errors).toEqual([]);
      expect(r.evaluators).toEqual([]);
      expect(r.members).toEqual([]);
      if (name === 'DeepSeaHyperV.psm1') {
        expect(r.dynamic).toEqual(['$Body']);
        expect(r.buildCallsWithLiteralBlock.length).toBe(3);
        expect(r.buildCallsWithLiteralBlock.every((x) => x)).toBe(true);
        // 建 VM 之后一律对 New-VM 返回的对象操作，不按名字（Hyper-V 允许重名）
        expect(r.vmNameParams).toEqual([]);
      } else {
        expect(r.dynamic).toEqual([]);
      }
    }, 60_000);
  }

  test('检查本身有效：bad-eval.ps1 里每一种反例都能查出来', () => {
    const r = inspect(path.join(fileURLToPath(new URL('./fixtures/', import.meta.url)), 'bad-eval.ps1'));
    expect(r.evaluators).toEqual(['Invoke-Expression', 'powershell', 'pwsh', 'cmd', 'New-Module']);
    expect(r.dynamic).toEqual(['("Get-" + $Name)']);
    expect(r.members).toEqual(['[scriptblock]::Create($Text)', '$ExecutionContext.InvokeCommand.ExpandString($Text)']);
    expect(r.vmNameParams).toEqual(['Get-VM']);
  }, 60_000);

  test('模块导出的只有 Invoke-DeepSeaHyperVOp，每个 OPS 里的操作都有分支', async () => {
    const text = readFileSync(path.join(HYPERV, 'DeepSeaHyperV.psm1'), 'utf8');
    expect(text).toMatch(/^Export-ModuleMember -Function Invoke-DeepSeaHyperVOp$/m);
    const { OPS } = await import('../../src/hyperv/validate.ts');
    for (const op of Object.keys(OPS)) expect(text, op).toContain(`    '${op}' { return `);
  });
});
