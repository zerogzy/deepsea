// 旧名字扫描的单元测试（rename-to-deepsea 任务 1.1，8.4 删掉了替换和核对的部分）。本文件在例外表里整个放行：要拿旧名字当输入。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { OLD_NAME_EXCEPTIONS } from './old-name-exceptions.ts';
import { narrowToken, scanFiles, scanText, summarize } from './old-name.ts';
import type { ExceptionContext, ExceptionRule } from './old-name.ts';

const NO_EXCEPTIONS: ExceptionContext = { rules: [], recordingTexts: [] };

function ctx(rules: ExceptionRule[], recordingTexts: string[] = []): ExceptionContext {
  return { rules, recordingTexts };
}

describe('找出旧名字', () => {
  test('三种大小写、一行里的多处、紧挨着的、大小写混杂的都报出', () => {
    expect(scanText('a.ts', 'MOOR_TOKEN\nMoorClient @moor/protocol\nmoor moor-MOOR Moormoor mOOr', NO_EXCEPTIONS).map((f) => [f.line, f.token])).toEqual([
      [1, 'MOOR_TOKEN'],
      [2, 'MoorClient'],
      [2, 'moor'],
      [3, 'moor'],
      [3, 'moor-MOOR'],
      [3, 'moor-MOOR'],
      [3, 'Moormoor'],
      [3, 'Moormoor'],
      [3, 'mOOr'],
    ]);
  });
});

describe('写法', () => {
  test('写法扩到字母、数字、_、- 为止', () => {
    const line = "ssh moor-dev 'ls ~/moor-e2e'";
    expect(narrowToken(line, line.indexOf('moor-e2e'))).toBe('moor-e2e');
    expect(narrowToken('@moor/protocol', 1)).toBe('moor');
    expect(narrowToken('x MOOR_TOKEN=1', 2)).toBe('MOOR_TOKEN');
  });

  test('按写法汇总，多的在前', () => {
    const findings = scanText('a.ts', 'MOOR_A moor moor\nmoor', NO_EXCEPTIONS);
    expect(summarize(findings)).toEqual([
      ['moor', 3],
      ['MOOR_A', 1],
    ]);
  });
});

describe('例外的四种放行方式', () => {
  test('整个目录：放行目录下的，不放行目录外名字相近的', () => {
    const c = ctx([{ kind: 'dir', prefix: 'openspec/changes/archive/', reason: 'r' }]);
    expect(scanText('openspec/changes/archive/x/design.md', 'Moor', c)).toEqual([]);
    expect(scanText('openspec/changes/archive-old.md', 'Moor', c)).toHaveLength(1);
  });

  test('整个文件：放行这个文件，不放行同目录的别的文件', () => {
    const c = ctx([{ kind: 'file', path: 'docs/dev-vm.md', reason: 'r' }]);
    expect(scanText('docs/dev-vm.md', 'User moor', c)).toEqual([]);
    expect(scanText('docs/hyperv.md', 'User moor', c)).toHaveLength(1);
  });

  test('任何文件里的 moor-dev：放行它本身，不放行接着别的字符的写法和同一行的别处', () => {
    const c = ctx([{ kind: 'anywhere', text: 'moor-dev', reason: 'r' }]);
    expect(scanText('a.ts', 'ssh moor-dev', c)).toEqual([]);
    expect(scanText('a.ts', 'moor-dev.mshome.net ~/.ssh/moor-dev.pub', c)).toEqual([]);
    expect(scanText('a.ts', "ssh moor-dev 'ls ~/moor-e2e'", c)).toEqual([{ file: 'a.ts', line: 1, token: 'moor-e2e' }]);
    expect(scanText('a.ts', 'moor-devices', c)).toEqual([{ file: 'a.ts', line: 1, token: 'moor-devices' }]);
    expect(scanText('a.ts', 'xmoor-dev foo-moor-dev', c)).toEqual([
      { file: 'a.ts', line: 1, token: 'xmoor-dev' },
      { file: 'a.ts', line: 1, token: 'foo-moor-dev' },
    ]);  });

  test('回放测试只放行列出的、录制里出现过的完整短语：列出的不报，别的照报；不在文件表里的文件照报', () => {
    const rules: ExceptionRule[] = [{ kind: 'recorded', files: { 'agent/test/replay.test.ts': ['moor-bash-ok', 'Moor Test Org'] }, reason: 'r' }];
    const c = ctx(rules, ['{"text":"echo moor-bash-ok","org":"Moor Test Org"}']);
    const text = "expect(out).toBe('moor-bash-ok');\nexpect(org).toBe('Moor Test Org');\nimport { x } from '@moor/protocol';\nMOOR_TOKEN";
    expect(scanText('agent/test/replay.test.ts', text, c).map((f) => [f.line, f.token])).toEqual([
      [3, 'moor'],
      [4, 'MOOR_TOKEN'],
    ]);
    expect(scanText('agent/test/other.test.ts', text, c)).toHaveLength(4);
  });

  test('回放测试里光秃的产品名、短语的一部分、接长了的短语照报：录制里有 Moor Test Org、moor-mcp 也不放行 // Moor、moor-、moor-mcp-x', () => {
    const rules: ExceptionRule[] = [{ kind: 'recorded', files: { 't.test.ts': ['Moor Test Org', 'moor-mcp'] }, reason: 'r' }];
    const c = ctx(rules, ['{"org":"Moor Test Org","args":["moor-mcp"],"cut":"moor-"}']);
    const text = "// Moor 管理端\nconst p = 'moor-';\nconst n = 'moor-mcp-x';\nconst o = 'Moor Test Orgs';\nconst ok = ['moor-mcp', 'Moor Test Org Inc'];";
    expect(scanText('t.test.ts', text, c).map((f) => [f.line, f.token])).toEqual([
      [1, 'Moor'],
      [2, 'moor-'],
      [3, 'moor-mcp-x'],
      [4, 'Moor'],
    ]);
  });

  test('列出的短语录制里没有（或只是更长的词的一部分）时不放行', () => {
    const rules: ExceptionRule[] = [{ kind: 'recorded', files: { 't.test.ts': ['moor-test', 'moor-bash-ok'] }, reason: 'r' }];
    const c = ctx(rules, ['{"line":"authorize?moor-test-query","out":"xmoor-bash-ok"}']);
    expect(scanText('t.test.ts', "const a = 'moor-test';\nconst b = 'moor-bash-ok';", c).map((f) => [f.line, f.token])).toEqual([
      [1, 'moor-test'],
      [2, 'moor-bash-ok'],
    ]);
  });

  test('按写法放行：只放行列出的写法', () => {
    const c = ctx([{ kind: 'tokens', paths: ['m/t.test.ts'], tokens: ['moor_at_', 'X-Moor-Admin'], reason: 'r' }]);
    expect(scanText('m/t.test.ts', "'moor_at_' + 'X-Moor-Admin'", c)).toEqual([]);
    expect(scanText('m/t.test.ts', 'moor_rt_', c)).toHaveLength(1);
    expect(scanText('m/t.test.ts', 'moor_at_ startMoorAgent', c)).toEqual([{ file: 'm/t.test.ts', line: 1, token: 'startMoorAgent' }]);
  });

  test('按句子放行：只放行这句话里的那一处', () => {
    const c = ctx([{ kind: 'phrase', path: 'docs/architecture.md', phrase: '由 Moor 改名为 DeepSea', reason: 'r' }]);
    const text = '# Moor 总体设计\n2026-12-25 由 Moor 改名为 DeepSea。\n';
    expect(scanText('docs/architecture.md', text, c)).toEqual([{ file: 'docs/architecture.md', line: 1, token: 'Moor' }]);  });

  test('例外表本身：每条都有原因，工具自己的单元测试整个放行', () => {
    for (const r of OLD_NAME_EXCEPTIONS) expect(r.reason.length).toBeGreaterThan(0);
    expect(scanText('scripts/lib/old-name.test.ts', 'moor', { rules: OLD_NAME_EXCEPTIONS, recordingTexts: [] })).toEqual([]);
  });
});

describe('扫描文件', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'moor-test-old-name-'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function put(rel: string, content: string | Buffer): void {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), content);
  }

  test('报出文件、行号和写法；二进制只看文件名；文件名里的旧名字也报', () => {
    put('a.ts', 'x\nMOOR_TOKEN\r\nMoor and moor-agent\n');
    put('img/moor.png', Buffer.from([0x89, 0x00, 0x6d, 0x6f, 0x6f, 0x72]));
    const r = scanFiles(root, ['a.ts', 'img/moor.png', 'missing.ts'], []);
    expect(r.findings).toEqual([
      { file: 'a.ts', line: 2, token: 'MOOR_TOKEN' },
      { file: 'a.ts', line: 3, token: 'Moor' },
      { file: 'a.ts', line: 3, token: 'moor-agent' },
      { file: 'img/moor.png', line: 0, token: 'moor' },
    ]);
    expect(r.binaryFiles).toEqual(['img/moor.png']);
    expect(r.scannedFiles).toBe(1);
  });

  test('文件名里的 moor-dev 放行，前面接着字母或 - 的照报', () => {
    put('ssh/moor-dev.pub', 'x\n');
    put('ssh/xmoor-dev.pub', 'x\n');
    put('ssh/a-moor-dev.pub', 'x\n');
    const rules: ExceptionRule[] = [{ kind: 'anywhere', text: 'moor-dev', reason: 'r' }];
    const r = scanFiles(root, ['ssh/moor-dev.pub', 'ssh/xmoor-dev.pub', 'ssh/a-moor-dev.pub'], rules);
    expect(r.findings).toEqual([
      { file: 'ssh/xmoor-dev.pub', line: 0, token: 'xmoor-dev' },
      { file: 'ssh/a-moor-dev.pub', line: 0, token: 'a-moor-dev' },
    ]);
  });

  test('录制数据从录制目录里现取，说明文档不算', () => {
    const rules: ExceptionRule[] = [
      { kind: 'recordings', prefix: 'rec/', reason: 'r' },
      { kind: 'recorded', files: { 't.test.ts': ['moor-perm-ok', 'moor-from-readme'] }, reason: 'r' },
    ];
    put('rec/a.jsonl', '{"x":"moor-perm-ok"}\n');
    put('rec/README.md', 'moor-from-readme\n');
    put('t.test.ts', "'moor-perm-ok'\n'moor-from-readme'\n");
    const r = scanFiles(root, ['rec/a.jsonl', 'rec/README.md', 't.test.ts'], rules);
    expect(r.findings).toEqual([{ file: 't.test.ts', line: 2, token: 'moor-from-readme' }]);
  });
});

