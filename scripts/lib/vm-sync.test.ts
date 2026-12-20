import { describe, expect, test } from 'vitest';
import { parseGitFileList, readRemoteScript, remoteCommand, SSH_OPTIONS } from './vm-sync.ts';

describe('parseGitFileList', () => {
  test('按 \\0 切分，去掉末尾的空项', () => {
    expect(parseGitFileList('a.ts\0dir/b c.ts\0', () => true)).toEqual(['a.ts', 'dir/b c.ts']);
  });

  test('工作区里已删除（还没提交删除）的文件不同步', () => {
    const exists = (p: string) => p !== 'gone.ts';
    expect(parseGitFileList('a.ts\0gone.ts\0b.ts\0', exists)).toEqual(['a.ts', 'b.ts']);
  });

  test('空输出得到空清单', () => {
    expect(parseGitFileList('', () => true)).toEqual([]);
  });
});

describe('remoteCommand', () => {
  test('命令里除了固定的外壳只有 base64 字符，解码后就是原脚本', () => {
    const script = `set -e\necho "it's $HOME" \`date\`\n# 中文注释\n`;
    const cmd = remoteCommand(script);
    const m = /^bash -c "\$\(printf %s ([A-Za-z0-9+/=]+) \| base64 -d\)"$/.exec(cmd);
    expect(m).not.toBeNull();
    expect(Buffer.from(m![1]!, 'base64').toString('utf8')).toBe(script);
  });

  test('VM 脚本能读到，用 bash 严格模式并在最后跑 Linux 专有测试', () => {
    const script = readRemoteScript();
    expect(script).toContain('set -euo pipefail');
    expect(script.trimEnd().endsWith('pnpm test:linux')).toBe(true);
    expect(script).not.toContain('\r');
  });
});

test('ssh 不交互：没有可用密钥时直接失败，不等输入密码', () => {
  expect(SSH_OPTIONS.join(' ')).toContain('BatchMode=yes');
  expect(SSH_OPTIONS.join(' ')).toMatch(/ConnectTimeout=\d+/);
});
