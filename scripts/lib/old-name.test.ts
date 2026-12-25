// 旧名字工具的单元测试（rename-to-deepsea 任务 1.1）。本文件在例外表里整个放行：要拿旧名字当输入。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { OLD_NAME_EXCEPTIONS } from './old-name-exceptions.ts';
import {
  applyToBuffer,
  applyToText,
  diffLines,
  hasManualChanges,
  narrowToken,
  parseNameStatus,
  parseRange,
  renameText,
  scanFiles,
  scanText,
  selectFiles,
  summarize,
  verifyChanges,
  verifyContent,
  OldNameError,
} from './old-name.ts';
import type { ExceptionContext, ExceptionRule, FileChange } from './old-name.ts';

const NO_EXCEPTIONS: ExceptionContext = { rules: [], recordingTexts: [] };

function ctx(rules: ExceptionRule[], recordingTexts: string[] = []): ExceptionContext {
  return { rules, recordingTexts };
}

describe('替换规则', () => {
  test('三种大小写各按规则替换', () => {
    expect(renameText('MOOR_TOKEN')).toBe('DEEPSEA_TOKEN');
    expect(renameText('MoorClient launchMoor X-Moor-Admin')).toBe('DeepSeaClient launchDeepSea X-DeepSea-Admin');
    expect(renameText('@moor/protocol moor_at_ /home/moor')).toBe('@deepsea/protocol deepsea_at_ /home/deepsea');
  });

  test('一行里有多处、紧挨着的也都换', () => {
    expect(renameText('moor moor-MOOR Moormoor')).toBe('deepsea deepsea-DEEPSEA DeepSeadeepsea');
  });

  test('大小写混杂的写法不换（扫描会报出）', () => {
    expect(renameText('mOOr MoOR')).toBe('mOOr MoOR');
    expect(scanText('a.ts', 'mOOr', NO_EXCEPTIONS)).toEqual([{ file: 'a.ts', line: 1, token: 'mOOr' }]);
  });

  test('原文里有 $& 和 $` 时照字面处理', () => {
    expect(renameText('a$&moor$`b $$ moor$1')).toBe('a$&deepsea$`b $$ deepsea$1');
  });

  test('CRLF 和文件末尾没有换行的文件，替换后换行不变', () => {
    const crlf = Buffer.from('moor\r\nx Moor\r\n', 'utf8');
    expect(applyToBuffer('a.txt', crlf, NO_EXCEPTIONS)?.toString('utf8')).toBe('deepsea\r\nx DeepSea\r\n');
    const noEol = Buffer.from('line1\nMOOR', 'utf8');
    expect(applyToBuffer('a.txt', noEol, NO_EXCEPTIONS)?.toString('utf8')).toBe('line1\nDEEPSEA');
  });

  test('二进制文件（含 NUL 或不是合法 UTF-8）不动', () => {
    expect(applyToBuffer('a.png', Buffer.from([0x6d, 0x6f, 0x6f, 0x72, 0x00, 0x01]), NO_EXCEPTIONS)).toBeNull();
    expect(applyToBuffer('a.bin', Buffer.concat([Buffer.from('moor'), Buffer.from([0xff, 0xfe])]), NO_EXCEPTIONS)).toBeNull();
  });

  test('没有旧名字时返回 null（不写文件）', () => {
    expect(applyToBuffer('a.txt', Buffer.from('nothing'), NO_EXCEPTIONS)).toBeNull();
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
    expect(applyToText('openspec/changes/archive/x/design.md', 'Moor', c)).toBe('Moor');
    expect(scanText('openspec/changes/archive-old.md', 'Moor', c)).toHaveLength(1);
    expect(applyToText('openspec/changes/archive-old.md', 'Moor', c)).toBe('DeepSea');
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
    ]);
    expect(applyToText('a.ts', "ssh moor-dev 'ls ~/moor-e2e'", c)).toBe("ssh moor-dev 'ls ~/deepsea-e2e'");
  });

  test('回放测试只放行列出的、录制里出现过的完整短语：列出的不报，别的照报；不在文件表里的文件照报', () => {
    const rules: ExceptionRule[] = [{ kind: 'recorded', files: { 'agent/test/replay.test.ts': ['moor-bash-ok', 'Moor Test Org'] }, reason: 'r' }];
    const c = ctx(rules, ['{"text":"echo moor-bash-ok","org":"Moor Test Org"}']);
    const text = "expect(out).toBe('moor-bash-ok');\nexpect(org).toBe('Moor Test Org');\nimport { x } from '@moor/protocol';\nMOOR_TOKEN";
    expect(scanText('agent/test/replay.test.ts', text, c).map((f) => [f.line, f.token])).toEqual([
      [3, 'moor'],
      [4, 'MOOR_TOKEN'],
    ]);
    expect(scanText('agent/test/other.test.ts', text, c)).toHaveLength(4);
    expect(applyToText('agent/test/replay.test.ts', text, c)).toBe(
      "expect(out).toBe('moor-bash-ok');\nexpect(org).toBe('Moor Test Org');\nimport { x } from '@deepsea/protocol';\nDEEPSEA_TOKEN",
    );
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
    expect(applyToText('m/t.test.ts', "moor_at_ startMoorAgent", c)).toBe('moor_at_ startDeepSeaAgent');
  });

  test('按句子放行：只放行这句话里的那一处', () => {
    const c = ctx([{ kind: 'phrase', path: 'docs/architecture.md', phrase: '由 Moor 改名为 DeepSea', reason: 'r' }]);
    const text = '# Moor 总体设计\n2026-12-25 由 Moor 改名为 DeepSea。\n';
    expect(scanText('docs/architecture.md', text, c)).toEqual([{ file: 'docs/architecture.md', line: 1, token: 'Moor' }]);
    expect(applyToText('docs/architecture.md', text, c)).toBe('# DeepSea 总体设计\n2026-12-25 由 Moor 改名为 DeepSea。\n');
  });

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

describe('选文件', () => {
  test('不给路径时是全部；给目录时取目录下的，不取名字相近的', () => {
    const files = ['openspec/specs/a/spec.md', 'openspec/specs-x.md', 'docs/a.md'];
    expect(selectFiles(files, [])).toEqual(files);
    expect(selectFiles(files, ['openspec/specs'])).toEqual(['openspec/specs/a/spec.md']);
    expect(selectFiles(files, ['openspec\\specs\\'])).toEqual(['openspec/specs/a/spec.md']);
    expect(selectFiles(files, ['docs/a.md'])).toEqual(['docs/a.md']);
  });
});

describe('verify', () => {
  test('纯机械替换：没有手工改动', () => {
    expect(verifyContent('a.ts', Buffer.from('MOOR_X\nmoor\n'), Buffer.from('DEEPSEA_X\ndeepsea\n'), NO_EXCEPTIONS)).toBeNull();
  });

  test('工作区按 eol=crlf 检出：提交里是 LF、工作区是 CRLF，只差换行符的不算手工改动；多改的字照报', () => {
    expect(verifyContent('a.ps1', Buffer.from('# moor\nx\n'), Buffer.from('# deepsea\r\nx\r\n'), NO_EXCEPTIONS)).toBeNull();
    expect(verifyContent('a.ps1', Buffer.from('# moor\nx\n'), Buffer.from('# deepsea\r\ny\r\n'), NO_EXCEPTIONS)).not.toBeNull();
    // 提交里本来就有 \r 的不做换算：CRLF 改成 LF 也是改动
    expect(verifyContent('a.ps1', Buffer.from('# moor\r\n'), Buffer.from('# deepsea\n'), NO_EXCEPTIONS)).not.toBeNull();
  });

  test('多改了一个字：报出那一行', () => {
    const item = verifyContent('a.ts', Buffer.from('a\nmoor x\nb\n'), Buffer.from('a\ndeepsea y\nb\n'), NO_EXCEPTIONS);
    expect(item).toEqual({
      kind: 'lines',
      path: 'a.ts',
      mismatches: [
        { line: 2, expected: 'deepsea x' },
        { line: 2, actual: 'deepsea y' },
      ],
    });
  });

  test('多出和少了的行都报出', () => {
    expect(diffLines(['a', 'b', 'c'], ['a', 'c', 'd'])).toEqual([
      { line: 2, expected: 'b' },
      { line: 3, actual: 'd' },
    ]);
  });

  test('改了文件名：报出改名；按规则改的名字不算手工改动，别的改名算', () => {
    const changes: FileChange[] = [
      { status: 'R', oldPath: 'manager/hyperv/MoorHyperV.psm1', path: 'manager/hyperv/DeepSeaHyperV.psm1' },
    ];
    const files: Record<string, string> = {
      'base:manager/hyperv/MoorHyperV.psm1': 'function New-MoorError {}\n',
      'end:manager/hyperv/DeepSeaHyperV.psm1': 'function New-DeepSeaError {}\n',
    };
    const deps = { read: (rev: string | null, f: string) => Buffer.from(files[`${rev ?? 'wt'}:${f}`] ?? '') };
    const items = verifyChanges(changes, 'base', 'end', NO_EXCEPTIONS, deps);
    expect(items).toEqual([
      { kind: 'renamed', oldPath: 'manager/hyperv/MoorHyperV.psm1', path: 'manager/hyperv/DeepSeaHyperV.psm1', mechanical: true },
    ]);
    expect(hasManualChanges(items)).toBe(false);
    const odd = verifyChanges([{ status: 'R', oldPath: 'a/moor.ts', path: 'a/other.ts' }], 'base', 'end', NO_EXCEPTIONS, {
      read: () => Buffer.from('x'),
    });
    expect(odd).toEqual([{ kind: 'renamed', oldPath: 'a/moor.ts', path: 'a/other.ts', mechanical: false }]);
    expect(hasManualChanges(odd)).toBe(true);
  });

  test('新增、删除的文件算手工改动', () => {
    const items = verifyChanges(
      [
        { status: 'A', path: 'x.ts' },
        { status: 'D', path: 'y.ts' },
      ],
      'b',
      null,
      NO_EXCEPTIONS,
      { read: () => Buffer.alloc(0) },
    );
    expect(items).toEqual([
      { kind: 'added', path: 'x.ts' },
      { kind: 'deleted', path: 'y.ts' },
    ]);
    expect(hasManualChanges(items)).toBe(true);
  });

  test('核对时按例外：例外里保留的写法不算手工改动', () => {
    const c = ctx([{ kind: 'anywhere', text: 'moor-dev', reason: 'r' }]);
    expect(verifyContent('a.ts', Buffer.from('ssh moor-dev ~/moor-e2e'), Buffer.from('ssh moor-dev ~/deepsea-e2e'), c)).toBeNull();
  });

  test('解析 git diff --name-status -z', () => {
    expect(parseNameStatus('M\0a.ts\0R100\0b/moor.ts\0b/deepsea.ts\0A\0c.ts\0D\0d.ts\0')).toEqual([
      { status: 'M', path: 'a.ts' },
      { status: 'R', oldPath: 'b/moor.ts', path: 'b/deepsea.ts' },
      { status: 'A', path: 'c.ts' },
      { status: 'D', path: 'd.ts' },
    ]);
    expect(() => parseNameStatus('X\0a\0')).toThrow(OldNameError);
    expect(() => parseNameStatus('R100\0a\0')).toThrow(OldNameError);
  });

  test('范围：起点或起点..终点，别的写法报错', () => {
    expect(parseRange('HEAD')).toEqual({ base: 'HEAD', end: null });
    expect(parseRange('a..b')).toEqual({ base: 'a', end: 'b' });
    for (const bad of ['', 'a..', '..b', 'a...b', 'a..b..c', '--x']) expect(() => parseRange(bad)).toThrow(OldNameError);
  });
});
