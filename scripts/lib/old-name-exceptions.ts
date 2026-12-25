// 旧名字的例外表（rename-to-deepsea design.md 决策 2）：scan、apply、verify 都只读这一张表。
// 每条写明原因。旧名字用 OLD 拼出来，本文件自己不含旧名字的字面量。
import { OLD } from './old-name.ts';
import type { ExceptionRule } from './old-name.ts';

const Old = OLD[0]!.toUpperCase() + OLD.slice(1);

export const OLD_NAME_EXCEPTIONS: readonly ExceptionRule[] = [
  { kind: 'dir', prefix: 'openspec/changes/archive/', reason: '已归档的变更是历史记录' },
  { kind: 'recordings', prefix: 'packages/test-kit/recordings/', reason: '真实 claude 的录制和它的故障改写、说明，逐字节不动（决策 7）' },
  { kind: 'recordings', prefix: 'packages/test-kit/fixtures/transcripts/', reason: '真实 claude 写下的会话记录，逐字节不动（决策 7）' },
  { kind: 'recordings', prefix: 'packages/test-kit/fixtures/claude-cli/', reason: '真实 claude 命令行的录制，逐字节不动（决策 7）' },
  {
    kind: 'recorded',
    paths: [],
    reason: '回放录制的测试和测试工具：和录制内容相同的字面量必须保持录制时的写法（决策 7）',
  },
  { kind: 'anywhere', text: `${OLD}-dev`, reason: '开发 VM 的真实名字（Hyper-V 名、主机名、ssh 别名），这台机器不改名（决策 8）' },
  { kind: 'file', path: 'docs/dev-vm.md', reason: '记的是开发 VM 这台真实机器的现状：用户、家目录、ssh 密钥名（决策 8）' },
  { kind: 'file', path: '.gitleaksignore', reason: '指纹指向历史提交里的路径和行' },
  { kind: 'dir', prefix: 'openspec/changes/rename-to-deepsea/', reason: '这次改名自己的提案、设计和规格要写出旧名字' },
  { kind: 'dir', prefix: 'openspec/specs/product-naming/', reason: '改名能力的规格要写出旧名字' },
  { kind: 'file', path: 'scripts/lib/old-name.test.ts', reason: '扫描库自己的单元测试要拿旧名字当输入' },
  {
    kind: 'phrase',
    path: 'docs/architecture.md',
    phrase: `由 ${Old} 改名为 DeepSea`,
    reason: '总体设计里留一句改名的说明',
  },
];
