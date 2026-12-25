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
    paths: [
      'agent/test/health-parts.test.ts',
      'agent/test/scenarios/agent-connection/mgr-methods.int.test.ts',
      'agent/test/scenarios/agent-session/list-permissions.int.test.ts',
      'agent/test/scenarios/claude-sign-in/derived-recordings.ts',
      'agent/test/scenarios/session-approval/request-answer.int.test.ts',
      'agent/test/scenarios/session-approval/settle.int.test.ts',
      'agent/test/scenarios/vm-health/connectors.int.test.ts',
      'agent/test/scenarios/vm-health/health.int.test.ts',
      'agent/test/sessions.int.test.ts',
      'client/test/scenarios/desktop-client/caps-cli.int.test.ts',
      'client/test/scenarios/desktop-client/caps-fixtures.ts',
      'client/test/scenarios/desktop-client/links.ui.test.ts',
      'manager/test/scenarios/claude-sign-in/duplicate.int.test.ts',
      'manager/test/scenarios/vm-health/admin-only.int.test.ts',
      'packages/test-kit/src/redact.ts',
      'packages/test-kit/test/cli-replay.test.ts',
      'packages/test-kit/test/recordings.test.ts',
      'packages/test-kit/test/redact.test.ts',
      'scripts/redact-recording.test.ts',
    ],
    reason: '回放录制的测试和测试工具：和录制内容相同的字面量必须保持录制时的写法（决策 7）',
  },
  { kind: 'anywhere', text: `${OLD}-dev`, reason: '开发 VM 的真实名字（Hyper-V 名、主机名、ssh 别名），这台机器不改名（决策 8）' },
  { kind: 'file', path: 'docs/dev-vm.md', reason: '记的是开发 VM 这台真实机器的现状：用户、家目录、ssh 密钥名（决策 8）' },
  { kind: 'file', path: '.gitleaksignore', reason: '指纹指向历史提交里的路径和行' },
  { kind: 'dir', prefix: 'openspec/changes/rename-to-deepsea/', reason: '这次改名自己的提案、设计和规格要写出旧名字' },
  { kind: 'dir', prefix: 'openspec/specs/product-naming/', reason: '改名能力的规格要写出旧名字（归档后规格从变更目录合到这里）' },
  { kind: 'file', path: 'scripts/lib/old-name.test.ts', reason: '扫描库自己的单元测试要拿旧名字当输入' },
  {
    kind: 'tokens',
    paths: ['packages/test-kit/test/redact.test.ts'],
    tokens: [`x${OLD}-test`],
    reason: '反例"前面多了字符的邮箱"：在录制里的假邮箱（保持旧名字，决策 7）前面加一个字符',
  },
  {
    kind: 'tokens',
    paths: ['manager/test/scenarios/product-naming/old-credentials.int.test.ts'],
    tokens: [`${OLD}_at_`, `${OLD}_rt_`, `${OLD}_tk_`],
    reason: 'product-naming「旧名字的凭据和环境变量不再有效」的场景测试拿旧前缀的凭据当输入',
  },
  {
    kind: 'tokens',
    paths: ['manager/test/scenarios/product-naming/old-admin.int.test.ts'],
    tokens: [`${OLD}_admin`, `X-${Old}-Admin`],
    reason: 'product-naming「旧名字的凭据和环境变量不再有效」的场景测试拿旧名字的 cookie 和请求头当输入',
  },
  {
    kind: 'tokens',
    paths: ['packages/cli/test/scenarios/product-naming/old-env.int.test.ts'],
    tokens: [`${OLD.toUpperCase()}_TOKEN`, `${OLD.toUpperCase()}_URL`, `${OLD.toUpperCase()}_CA`],
    reason: 'product-naming「旧名字的凭据和环境变量不再有效」的场景测试拿旧名字的环境变量当输入',
  },
  {
    kind: 'phrase',
    path: 'docs/architecture.md',
    phrase: `由 ${Old} 改名为 DeepSea`,
    reason: '总体设计里留一句改名的说明',
  },
];
