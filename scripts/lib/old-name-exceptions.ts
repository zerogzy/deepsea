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
    files: {
      'agent/test/health-parts.test.ts': [`claude.ai ${Old} Test Docs`],
      'agent/test/scenarios/agent-connection/mgr-methods.int.test.ts': [`${OLD}-test@example.invalid`],
      'agent/test/scenarios/agent-session/list-permissions.int.test.ts': [`${OLD}-bash-ok`],
      'agent/test/scenarios/claude-sign-in/derived-recordings.ts': [`${OLD}-test-query`],
      'agent/test/scenarios/session-approval/request-answer.int.test.ts': [`${OLD}-perm-dir`, `${OLD}-perm-ok`],
      'agent/test/scenarios/session-approval/settle.int.test.ts': [`${OLD}-perm-dir`, `${OLD}-perm-ok`],
      'agent/test/scenarios/session-control/controls.int.test.ts': [`${OLD}-no-such-model`],
      'agent/test/scenarios/vm-health/connectors.int.test.ts': [`claude.ai ${Old} Test Docs`],
      'agent/test/scenarios/vm-health/health.int.test.ts': [`${OLD}-test@example.invalid`],
      'agent/test/sessions.int.test.ts': [`${OLD}-no-such-model`],
      'client/test/scenarios/desktop-client/caps-cli.int.test.ts': [`${OLD}-mcp`],
      'client/test/scenarios/desktop-client/caps-fixtures.ts': [`${OLD}-mcp`],
      'client/test/scenarios/desktop-client/links.ui.test.ts': [`${OLD}-bash-ok`],
      'manager/test/scenarios/claude-sign-in/duplicate.int.test.ts': [`${OLD}-test@example.invalid`],
      'manager/test/scenarios/vm-health/admin-only.int.test.ts': [`${OLD}-test@example.invalid`, `${Old} Test Org`],
      'packages/test-kit/src/redact.ts': [`${OLD}-test@example.invalid`, `${Old} Test Org`, `${OLD}-test-query`],
      'packages/test-kit/test/cli-replay.test.ts': [`${OLD}-test-query`, `claude.ai ${Old} Test Docs`],
      'packages/test-kit/test/recordings.test.ts': [`${OLD}-test@example.invalid`, `${Old} Test Org`, `claude.ai ${Old} Test Docs`, `plugin:${OLD}-test:`],
      'packages/test-kit/test/redact.test.ts': [`${OLD}-test@example.invalid`, `${Old} Test Org`],
      'scripts/redact-recording.test.ts': [`${OLD}-test@example.invalid`, `${Old} Test Org`, `${OLD}-test-query`],
    },
    reason: '回放录制的测试和测试工具：和录制内容相同的字面量（假账号、假连接器、命令和输出、MCP 名）必须保持录制时的写法（决策 7）',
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
    kind: 'phrase',
    path: 'packages/test-kit/test/redact.test.ts',
    phrase: `${OLD}-test@example.com`,
    reason: '反例"别的域名的同名邮箱"：录制里的假邮箱（保持旧名字，决策 7）换一个域名',
  },
  {
    kind: 'phrase',
    path: 'packages/test-kit/test/redact.test.ts',
    phrase: `${Old} Test Orgs`,
    reason: '反例"后面多了字符的组织名"：录制里的假组织名（保持旧名字，决策 7）后面加一个字符',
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
    tokens: [`${OLD}_admin`, `X-${Old}-Admin`, `${OLD}_as_`],
    reason: 'product-naming「旧名字的凭据和环境变量不再有效」的场景测试拿旧名字的 cookie、请求头和旧前缀的会话凭据当输入',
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
