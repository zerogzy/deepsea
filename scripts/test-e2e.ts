// 端到端测试：真实 claude、开发 VM，消耗订阅额度。必须显式设置 DEEPSEA_E2E=1，跑之前先经用户同意。
import { runVitest } from './lib/run-vitest.ts';

if (process.env.DEEPSEA_E2E !== '1') {
  console.error('端到端测试会使用真实 claude 并消耗订阅额度，需要先经用户同意，再设置 DEEPSEA_E2E=1 运行。');
  process.exit(2);
}
// 测试文件按顺序跑：每个文件都要同步到 VM 的同一个目录（test-vm-remote.sh 持锁，第二个会直接失败），
// 并行跑多个真实 claude 会话也只会多耗额度。
process.exit(runVitest(['run', '--project', 'e2e', '--no-file-parallelism', ...process.argv.slice(2)]));
