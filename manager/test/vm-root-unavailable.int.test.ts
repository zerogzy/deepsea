// VM 根目录建不出来时管理端照常启动（app.ts hypervSetup；统一审查 F9）：设置 hyperv.vmRoot 指到不存在的盘、
// 拔掉的盘时，管理端不能因此起不来，否则后台也打不开、改不回设置。这时 Hyper-V 部分不可用（新建 VM 回 503 no_provider），
// 其余照常，后台能把设置改回来。用一个普通文件下面的路径模拟"建不出来"。
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { createFakeHyperV, makeTempDir, startTestManager } from '../../packages/test-kit/src/index.ts';
import type { TestManager } from '../../packages/test-kit/src/index.ts';

let tm: TestManager | undefined;
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
});

describe('VM 根目录建不出来', () => {
  test('管理端照常启动，新建 VM 回 503 no_provider，后台能把 hyperv.vmRoot 改回来', async () => {
    const work = makeTempDir('vmroot-bad');
    const file = path.join(work, 'deepsea-test-not-a-dir');
    writeFileSync(file, 'x');
    const hv = createFakeHyperV();
    tm = await startTestManager({
      hyperv: { runner: hv.runner, infra: { readiness: () => ({ ok: true }), agentImage: () => file } },
      settings: { 'hyperv.vmRoot': path.join(file, 'vms') },
    });
    const s = await tm.adminSession();
    const res = await s.post('/admin/api/vms', { name: 'deepsea-test-a', cpuCount: 2, memoryMiB: 4096, diskGiB: 64 });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ error: 'no_provider' });
    const put = await s.put('/admin/api/settings', { 'hyperv.vmRoot': '' });
    expect(put.status).toBe(200);
  });
});
