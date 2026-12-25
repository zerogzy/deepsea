// MCP 名、插件名、Skill 名的规则（p1c 审查意见 M9）：以 - 开头的会被 claude 的命令行当成选项，不接受。
import { describe, expect, it } from 'vitest';
import { MCP_NAME_RE, PLUGIN_ID_RE } from '../src/main/caps.ts';

describe('MCP 名', () => {
  it('字母、数字、下划线、短横线，不能以 - 开头', () => {
    for (const ok of ['deepsea-mcp', 'a', '_x', 'A1_b-2', 'x'.repeat(64)]) expect(MCP_NAME_RE.test(ok), ok).toBe(true);
    for (const bad of ['-x', '--help', '', 'a b', 'a,b', 'x'.repeat(65)]) expect(MCP_NAME_RE.test(bad), bad).toBe(false);
  });
});

describe('插件名', () => {
  it('原来允许的字符照旧，不能以 - 开头', () => {
    for (const ok of ['formatter@deepsea-market', 'a/b:c+d.e', '_p', 'x'.repeat(200)]) expect(PLUGIN_ID_RE.test(ok), ok).toBe(true);
    for (const bad of ['-x', '--scope=user', '', 'a b', "a'b", 'x'.repeat(201)]) expect(PLUGIN_ID_RE.test(bad), bad).toBe(false);
  });
});
