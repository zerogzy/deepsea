// pnpm test:vm 的纯逻辑部分，单独成模块以便单元测试（design.md 决策 3）。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** 开发 VM 的 ssh 别名，见 docs/dev-vm.md。 */
export const VM_HOST = 'moor-dev';

/**
 * ssh 的选项：不交互（没有密钥时直接失败，不卡在输入密码），连不上时 10 秒内放弃，
 * 长时间跑测试时保持连接。
 */
export const SSH_OPTIONS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=30'];

/** ssh 连不上、认证失败时的退出码。 */
export const SSH_CONNECT_FAILED = 255;

/**
 * 解析 `git ls-files -z --cached --others --exclude-standard` 的输出，得到要同步的文件。
 * 已跟踪但在工作区里删掉的文件（还没提交删除）不同步。
 */
export function parseGitFileList(output: string, exists: (relPath: string) => boolean): string[] {
  return output.split('\0').filter((p) => p !== '' && exists(p));
}

/** VM 里执行的脚本，见 test-vm-remote.sh。 */
export function readRemoteScript(): string {
  return readFileSync(fileURLToPath(new URL('./test-vm-remote.sh', import.meta.url)), 'utf8');
}

/**
 * 把脚本包成一条远程命令。ssh 会把命令交给 VM 上用户的登录 shell 解释，脚本里的引号、
 * `$` 和换行经过 Windows 命令行和远程 shell 两道转义容易出错；编码成 base64 后命令里
 * 只剩 [A-Za-z0-9+/=]，在 VM 里解码后交给 bash。标准输入留给 tar。
 */
export function remoteCommand(script: string): string {
  const b64 = Buffer.from(script, 'utf8').toString('base64');
  return `bash -c "$(printf %s ${b64} | base64 -d)"`;
}
