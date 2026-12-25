import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import {
  finalOutcome,
  parseGitFileList,
  readRemoteScript,
  remoteCommand,
  SSH_OPTIONS,
  vmDirLabel,
  VM_SLUG_RE,
  vmScript,
  vmSlug,
} from './vm-sync.ts';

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
    expect(script.trimEnd().endsWith('pnpm test:linux 9>&-')).toBe(true);
    expect(script).not.toContain('\r');
  });
});

test('ssh 不交互：没有可用密钥时直接失败，不等输入密码', () => {
  expect(SSH_OPTIONS.join(' ')).toContain('BatchMode=yes');
  expect(SSH_OPTIONS.join(' ')).toMatch(/ConnectTimeout=\d+/);
});

describe('finalOutcome', () => {
  test('都成功时返回 0', () => {
    expect(finalOutcome(0, 0)).toEqual({ code: 0 });
  });

  test('ssh 连不上（255）时返回 255 并提示检查 VM，不看 tar', () => {
    const o = finalOutcome(1, 255);
    expect(o.code).toBe(255);
    expect(o.message).toContain('连不上开发 VM');
  });

  test('VM 里测试失败或拿不到锁时，ssh 的退出码原样返回', () => {
    expect(finalOutcome(1, 1)).toEqual({ code: 1 });
    expect(finalOutcome(0, 75)).toEqual({ code: 75 });
  });

  test('ssh 成功但 tar 失败时，结果不算数，返回 1', () => {
    const o = finalOutcome(2, 0);
    expect(o.code).toBe(1);
    expect(o.message).toContain('不算数');
  });
});

// p1b-followups design.md 决策 4：每个 worktree 在开发 VM 里用自己的目录 ~/deepsea-vm/<slug>。
describe('vmSlug', () => {
  const sha8 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 8);

  test('普通目录名：名字部分是目录名，哈希是绝对路径 SHA-256 的前 8 位', () => {
    expect(vmSlug('/home/u/deepsea-p1b-followups', 'linux')).toBe(`deepsea-p1b-followups-${sha8('/home/u/deepsea-p1b-followups')}`);
  });

  test('Windows 路径：哈希按转小写后的绝对路径算', () => {
    const slug = vmSlug('C:\\Users\\12953\\Desktop\\deepsea-p1b-followups', 'win32');
    expect(slug).toBe(`deepsea-p1b-followups-${sha8('c:\\users\\12953\\desktop\\deepsea-p1b-followups')}`);
  });

  test.each([
    ['大写', '/w/DeepSea-P1C', 'deepsea-p1c'],
    ['空格', '/w/my  work tree', 'my-work-tree'],
    ['中文', '/w/工作区deepsea二', 'deepsea'],
    ['点', '/w/deepsea.v2..x', 'deepsea-v2-x'],
    ['首尾的非法字符', '/w/__deepsea__', 'deepsea'],
    ['引号、$、反引号、分号', '/w/a"b$c`d;e', 'a-b-c-d-e'],
  ])('含%s的目录名：转小写，非法字符换成 -，连续的合成一个，去掉首尾', (_what, dir, name) => {
    const slug = vmSlug(dir, 'linux');
    expect(slug).toBe(`${name}-${sha8(dir)}`);
    expect(slug).toMatch(VM_SLUG_RE);
  });

  test('目录名含换行：换成 -，结果仍符合格式', () => {
    const dir = '/w/a\nb';
    expect(vmSlug(dir, 'linux')).toBe(`a-b-${sha8(dir)}`);
  });

  test.each([['全是中文', '/w/工作区'], ['全是符号', '/w/.._ _..'], ['根目录', '/']])('%s：名字部分用 wt', (_what, dir) => {
    const slug = vmSlug(dir, 'linux');
    expect(slug).toBe(`wt-${sha8(dir)}`);
    expect(slug).toMatch(VM_SLUG_RE);
  });

  test('Windows 的盘符根目录：名字部分用 wt', () => {
    expect(vmSlug('D:\\', 'win32')).toBe(`wt-${sha8('d:\\')}`);
  });

  test('超过 32 个字符：截到 32 个，截断后末尾的 - 去掉', () => {
    const long = 'a'.repeat(40);
    expect(vmSlug(`/w/${long}`, 'linux')).toBe(`${'a'.repeat(32)}-${sha8(`/w/${long}`)}`);
    // 第 32 个字符正好是 -
    const dashAt32 = `${'b'.repeat(31)}-${'c'.repeat(10)}`;
    expect(vmSlug(`/w/${dashAt32}`, 'linux')).toBe(`${'b'.repeat(31)}-${sha8(`/w/${dashAt32}`)}`);
  });

  test('不同父目录下的同名目录：名字部分相同，slug 不同', () => {
    const a = vmSlug('/x/deepsea', 'linux');
    const b = vmSlug('/y/deepsea', 'linux');
    expect(a.startsWith('deepsea-')).toBe(true);
    expect(b.startsWith('deepsea-')).toBe(true);
    expect(a).not.toBe(b);
  });

  test('Windows 上只差大小写的两个路径：slug 相同；Linux 上不同', () => {
    expect(vmSlug('C:\\Work\\DeepSea', 'win32')).toBe(vmSlug('c:\\work\\deepsea', 'win32'));
    expect(vmSlug('/Work/DeepSea', 'linux')).not.toBe(vmSlug('/work/deepsea', 'linux'));
  });

  test('末尾带分隔符和不带的是同一个目录', () => {
    expect(vmSlug('/w/deepsea/', 'linux')).toBe(vmSlug('/w/deepsea', 'linux'));
    expect(vmSlug('C:\\w\\deepsea\\', 'win32')).toBe(vmSlug('C:\\w\\deepsea', 'win32'));
  });

  test('默认按本机平台算，结果符合格式', () => {
    expect(vmSlug(process.cwd())).toMatch(VM_SLUG_RE);
    expect(vmSlug(process.cwd())).toBe(vmSlug(process.cwd(), process.platform));
  });
});

describe('vmScript', () => {
  test('第一行设 DEEPSEA_VM_ROOT 为 $HOME/deepsea-vm/<slug>，后面是原脚本', () => {
    const slug = vmSlug('/w/deepsea', 'linux');
    const out = vmScript(slug, 'echo hi\n');
    expect(out).toBe(`export DEEPSEA_VM_ROOT="$HOME/deepsea-vm/${slug}"\necho hi\n`);
  });

  test('不给脚本时用 test-vm-remote.sh', () => {
    const slug = vmSlug('/w/deepsea', 'linux');
    expect(vmScript(slug)).toBe(`export DEEPSEA_VM_ROOT="$HOME/deepsea-vm/${slug}"\n${readRemoteScript()}`);
  });

  test.each([
    ['引号', 'a"b-0123abcd'],
    ['$', 'a$b-0123abcd'],
    ['反引号', 'a`b-0123abcd'],
    ['空格', 'a b-0123abcd'],
    ['换行', 'ab-0123abcd\nrm -rf ~'],
    ['换行在前', 'x\nab-0123abcd'],
    ['末尾换行', 'ab-0123abcd\n'],
    ['非 ASCII', 'é-0123abcd'],
    ['斜杠', '../x-0123abcd'],
    ['大写', 'DeepSea-0123abcd'],
    ['没有哈希', 'deepsea'],
    ['哈希不是 8 位', 'deepsea-0123abc'],
    ['哈希含非十六进制', 'deepsea-0123abcg'],
    ['work', 'work'],
    ['空', ''],
  ])('<slug> 含%s或格式不对：抛错', (_what, slug) => {
    expect(() => vmScript(slug, 'echo hi\n')).toThrow(/VM 目录名不合格/);
  });

  test('vmDirLabel：~/deepsea-vm/<slug>', () => {
    expect(vmDirLabel('deepsea-0123abcd')).toBe('~/deepsea-vm/deepsea-0123abcd');
  });
});
