// 生成 manager/hyperv/rules.json（runner.ps1 再校验一次用的规则，design.md 决策 2）。
// 改了 validate.ts 的 RULES 或 OPS 之后跑：node manager/src/hyperv/write-rules.ts
// 单元测试（manager/test/hyperv-unit/validate.test.ts）检查文件内容和 rulesJson() 一致。
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rulesJson } from './validate.ts';

export const RULES_JSON_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../hyperv/rules.json');

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  writeFileSync(RULES_JSON_PATH, rulesJson());
  console.log(`已写 ${RULES_JSON_PATH}`);
}
