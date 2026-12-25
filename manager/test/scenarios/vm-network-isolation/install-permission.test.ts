// 场景测试：vm-network-isolation / 网络安装 / 没有权限建交换机
// 依据：openspec/changes/p3a-vm-infra/specs/vm-network-isolation/spec.md「网络安装」；
// design.md 决策 2（错误码 permission）、决策 8（网络安装）、Risks 第 1 条（提示以管理员身份跑 install-network-admin.ps1）；
// manager/src/hyperv/vms.ts 里 installNetwork 的接口注释。
// 单元层：注入记录调用的假 runner，不启动 PowerShell，不碰真的 Hyper-V。
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { getRunId, makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import { HyperVOpError } from '../../../src/hyperv/errors.ts';
import { validateOpParams } from '../../../src/hyperv/validate.ts';
import type { OpName } from '../../../src/hyperv/validate.ts';
import { installNetwork } from '../../../src/hyperv/vms.ts';
import type { OpRunner } from '../../../src/hyperv/vms.ts';

interface Call {
  op: OpName;
  params: Record<string, unknown>;
}

/**
 * 假 runner：模拟"当前用户没有权限建虚拟交换机"。
 * 每次调用先按 OPS 表校验参数（和 runner.ps1 一样），再记录；
 * getSwitch 回答交换机不存在，createSwitch 以 permission 失败，其余返回 null。
 */
function noPermissionRunner(): { run: OpRunner; calls: Call[] } {
  const calls: Call[] = [];
  const run: OpRunner = async (op, params) => {
    validateOpParams(op, params);
    calls.push({ op, params });
    if (op === 'getSwitch') return null;
    if (op === 'createSwitch') throw new HyperVOpError('createSwitch', 'permission', 'access denied (fake)');
    return null;
  };
  return { run, calls };
}

describe('vm-network-isolation / 网络安装 / 没有权限建交换机', () => {
  test('以 permission 错误失败，信息写明 install-network-admin.ps1，不留下路由 VM 和它的目录', async () => {
    const runId = getRunId();
    const switchName = `deepsea-test-${runId}-sw`;
    const routerName = `deepsea-test-${runId}-router`;
    const dir = makeTempDir('netperm');
    const vmRoot = path.join(dir, 'vms');
    mkdirSync(vmRoot);
    const routerImage = path.join(dir, 'router-test.vhdx');
    writeFileSync(routerImage, 'fake router image');

    const { run, calls } = noPermissionRunner();
    let caught: unknown;
    try {
      await installNetwork({ switchName, routerName, routerImage, vmRoot, relayPort: 7443 }, { runner: run });
    } catch (err) {
      caught = err;
    }

    // 1. 以错误失败
    expect(caught).toBeInstanceOf(Error);
    // 4. 错误码是 permission（接口注释：抛 HyperVOpError，code 'permission'）
    expect(caught).toBeInstanceOf(HyperVOpError);
    expect((caught as HyperVOpError).code).toBe('permission');
    // 2. 信息写明要以管理员身份运行哪个脚本
    expect((caught as Error).message).toContain('install-network-admin.ps1');

    // 确实走到了"建交换机被拒"这一步，而不是在别处失败
    expect(calls.map((c) => c.op)).toContain('createSwitch');
    // 3. 不留下半建好的路由 VM：没有调 createRouterVm，也没有路由 VM 的目录
    expect(calls.filter((c) => c.op === 'createRouterVm')).toEqual([]);
    expect(existsSync(path.join(vmRoot, routerName))).toBe(false);
  });
});
