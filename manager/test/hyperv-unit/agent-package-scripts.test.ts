// 中转端包（agent 镜像和在线升级装的 agent.tar）里的 package.json 不能有装依赖时跑的脚本：VM 里的 install-agent.sh 跑
// `pnpm install --prod --frozen-lockfile --filter "@deepsea/agent..."`，pnpm 带 --filter 也跑根项目的 postinstall，
// 而包里只有 isAgentPackageFile 选出的文件（没有 scripts/ 等），脚本一跑就失败（p3b-vm-access 第 17 组之后重建镜像时发现）。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { agentPackageFiles, gitLsFiles } from '../../src/hyperv/image/agent-package.ts';
import { REPO_ROOT } from '../../src/hyperv/image/inputs.ts';

/** pnpm install 时会跑的生命周期脚本。 */
const INSTALL_LIFECYCLE = ['preinstall', 'install', 'postinstall', 'prepare', 'preprepare', 'postprepare', 'pnpm:devPreinstall'];

test('中转端包里的 package.json 都没有装依赖时会跑的脚本', () => {
  const manifests = agentPackageFiles(gitLsFiles(REPO_ROOT)).filter((f) => f === 'package.json' || f.endsWith('/package.json'));
  // 前提：根、agent、protocol 三个都在包里
  expect(manifests).toEqual(expect.arrayContaining(['package.json', 'agent/package.json', 'packages/protocol/package.json']));
  for (const rel of manifests) {
    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, ...rel.split('/')), 'utf8')) as { scripts?: Record<string, string> };
    const found = INSTALL_LIFECYCLE.filter((k) => pkg.scripts !== undefined && Object.hasOwn(pkg.scripts, k));
    expect(found, `${rel} 的 scripts`).toEqual([]);
  }
});
