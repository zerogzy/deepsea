import { describe, expect, it } from 'vitest';
import { parseClaudeJson } from '../src/main/claude-json.ts';

describe('parseClaudeJson', () => {
  it('一行 JSON', () => {
    expect(parseClaudeJson('{"type":"result","result":"OK","is_error":false}\n')).toEqual({ type: 'result', result: 'OK', is_error: false });
  });
  it('verbose 时的数组取里面最后一个 result', () => {
    const out = JSON.stringify([{ type: 'system' }, { type: 'result', result: 'a' }, { type: 'result', result: 'b' }]);
    expect(parseClaudeJson(`warning\n${out}`).result).toBe('b');
  });
  it('前面有别的输出、最后一行坏了也能取到', () => {
    expect(parseClaudeJson('log line\n{"type":"result","result":"x"}\n{bad').result).toBe('x');
  });
  it('没有结果时报错', () => {
    expect(() => parseClaudeJson('nothing')).toThrow('没有读到 Claude 的结果');
    expect(() => parseClaudeJson('{"type":"system"}')).toThrow('没有读到 Claude 的结果');
  });
});
