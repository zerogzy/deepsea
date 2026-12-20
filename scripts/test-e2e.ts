// 端到端测试：真实 claude、开发 VM，消耗订阅额度。必须显式设置 MOOR_E2E=1，跑之前先经用户同意。
import { runVitest } from './lib/run-vitest.ts';

if (process.env.MOOR_E2E !== '1') {
  console.error('端到端测试会使用真实 claude 并消耗订阅额度，需要先经用户同意，再设置 MOOR_E2E=1 运行。');
  process.exit(2);
}
process.exit(runVitest(['run', '--project', 'e2e', ...process.argv.slice(2)]));
