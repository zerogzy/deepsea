// 场景测试（单元层）：product-naming / 仓库里只用新名字（四个场景）
// 依据：openspec/changes/rename-to-deepsea/specs/product-naming/spec.md「仓库里只用新名字」，design.md 决策 2、7、8。
// 接口：scripts/lib/old-name.ts 的 scanRepo(root, rules)、scanFiles(root, files, rules)；
// 例外表一律用真实的 scripts/lib/old-name-exceptions.ts 的 OLD_NAME_EXCEPTIONS。
//
// 本文件不在例外表里，「扫描通过」会扫到它自己：源码里不写旧名字的字面量，旧名字和各种大小写都用 OLD 拼出来。
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test } from 'vitest';
import { canonicalTmpdir, makeTempDir, TEMP_PREFIX } from '../../../../packages/test-kit/src/index.ts';
import { OLD_NAME_EXCEPTIONS } from '../../../lib/old-name-exceptions.ts';
import { OLD, scanFiles, scanRepo } from '../../../lib/old-name.ts';
import type { ExceptionRule, Finding } from '../../../lib/old-name.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

const UPPER = OLD.toUpperCase();
const CAPITAL = OLD[0]!.toUpperCase() + OLD.slice(1);

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    // 只删自己建的临时目录：断言在系统临时目录下、名字带 deepsea-test- 前缀。
    const tmp = canonicalTmpdir();
    expect(path.dirname(dir)).toBe(tmp);
    expect(path.basename(dir).startsWith(TEMP_PREFIX)).toBe(true);
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

/** 在临时目录里造一个"仓库"：files 是 仓库相对路径 → 内容。返回根目录。 */
function makeRepo(files: Record<string, string>): string {
  const root = makeTempDir('oldname');
  tempDirs.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, ...rel.split('/'));
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

// 要读仓库里全部受管文件（上千个），超过单元层 0.1 秒的预算；本机实测约 0.4 秒（扫 900 多个文件），留足余量给 CI 的慢 runner 和并发时的磁盘争用。
test('product-naming / 仓库里只用新名字 / 扫描通过', { timeout: 30_000 }, () => {
  const { findings, scannedFiles, binaryFiles } = scanRepo(REPO_ROOT, OLD_NAME_EXCEPTIONS);
  // 确实扫到了仓库（不是空列表侥幸通过）。
  expect(scannedFiles).toBeGreaterThan(100);
  // 只看文件名、不看内容的只能是图片和图标：UTF-16 之类不是 UTF-8 的文本（如 Windows PowerShell 写出的脚本）混进来时这里失败
  const notImages = binaryFiles.filter((f) => !/\.(png|ico|icns)$/.test(f));
  expect(notImages, '不是图片却被当成二进制跳过的文件').toEqual([]);
  expect(findings, `扫描报出 ${findings.length} 处，前 20 处：\n${JSON.stringify(findings.slice(0, 20), null, 2)}`).toEqual([]);
});

test('product-naming / 仓库里只用新名字 / 新加的旧名字会被报出', () => {
  const file = 'agent/src/x.ts';
  const t1 = `${UPPER}_TOKEN`;
  const t2 = CAPITAL;
  const t3 = `${OLD}-agent`;
  const root = makeRepo({ [file]: `const a = process.env.${t1};\n// ${t2}\nconst b = '${t3}';\n` });

  const { findings } = scanFiles(root, [file], OLD_NAME_EXCEPTIONS);
  expect(findings).toEqual<Finding[]>([
    { file, line: 1, token: t1 },
    { file, line: 2, token: t2 },
    { file, line: 3, token: t3 },
  ]);
});

test('product-naming / 仓库里只用新名字 / 例外只放行清单里的写法', () => {
  // 这条规则没了（或文件表空了），下面的断言就测不到"只放行录制里出现过的写法"。
  const recorded = OLD_NAME_EXCEPTIONS.find((r): r is Extract<ExceptionRule, { kind: 'recorded' }> => r.kind === 'recorded');
  expect(recorded).toBeDefined();
  const recordedFiles = Object.keys(recorded!.files);
  expect(recordedFiles.length).toBeGreaterThan(0);
  const recordings = OLD_NAME_EXCEPTIONS.find((r): r is Extract<ExceptionRule, { kind: 'recordings' }> => r.kind === 'recordings');
  expect(recordings).toBeDefined();

  const testFile = recordedFiles[0]!;
  const listed = recorded!.files[testFile]![0]!;
  const recordingFile = `${recordings!.prefix}x.jsonl`;
  const unlisted = `${OLD}-bash-ok-x`;
  const newToken = `${UPPER}_TOKEN`;
  const root = makeRepo({
    [recordingFile]: `${JSON.stringify({ type: 'result', a: listed, b: unlisted })}\n`,
    [testFile]: `const a = '${listed}';\nconst env = '${newToken}';\nconst b = '${unlisted}';\n// ${UPPER.charAt(0)}${OLD.slice(1)}\n`,
  });

  // 清单里列出、录制里也有的放行；录制里有但没列出的、光秃的产品名照报
  const { findings } = scanFiles(root, [recordingFile, testFile], OLD_NAME_EXCEPTIONS);
  expect(findings).toEqual<Finding[]>([
    { file: testFile, line: 2, token: newToken },
    { file: testFile, line: 3, token: unlisted },
    { file: testFile, line: 4, token: `${UPPER.charAt(0)}${OLD.slice(1)}` },
  ]);
});

test('product-naming / 仓库里只用新名字 / 开发 VM 的名字', () => {
  const file = 'docs/x.md';
  const root = makeRepo({ [file]: `ssh ${OLD}-dev\nssh ${OLD}-dev 'ls ~/${OLD}-e2e'\n` });

  const { findings } = scanFiles(root, [file], OLD_NAME_EXCEPTIONS);
  expect(findings).toEqual<Finding[]>([{ file, line: 2, token: `${OLD}-e2e` }]);
});
