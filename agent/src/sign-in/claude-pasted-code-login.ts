// 摘自 orca src/main/claude-accounts/sign-in/claude-pasted-code-login.ts @ cb8c17e9（MIT）
// 改动：只留链接识别、10 分钟期限和 code 不完整的提示识别；通道换成 RPC，授权的状态由 SignInManager（sign-in-manager.ts）
// 持有。链接按行识别（调用方逐行交来，行已完整，不用 orca 的"链接后面要有空白"）；本机回调的判断并进这里，
// 按解析出的主机判断（见 isLocalHostname；orca 只认 http 的 localhost、127.0.0.1）。加 code 的格式检查。
//
// 合格的授权链接（p2-manager design.md 决策 12，规格 claude-sign-in「识别授权链接」）：https，主机是 claude.ai 或
// claude.com，路径是 /oauth/authorize 或 /cai/oauth/authorize，redirect_uri 如果有，只能出现一次、不能指向本机
// （第 1 轮审查 B7 前半、C5）。
// 管理端另有一份独立写的检查（manager/src/agent-ops/link-check.ts），两边不共用代码。

/** 从开始授权起多久结束 claude 进程（orca：和桌面登录窗口一致，留时间在别的设备上登录）。 */
export const LOGIN_TIMEOUT_MS = 600_000;
/** 开始授权后多久找不到链接就结束进程，回 no_link。 */
export const LINK_TIMEOUT_MS = 60_000;
/** 提交 code 后最多等多久。 */
export const SUBMIT_TIMEOUT_MS = 60_000;
/** code 最长多少个字符（和 protocol 的 MAX_SIGN_IN_CODE_LENGTH 一致）。 */
export const MAX_CODE_LENGTH = 4096;

const CLAUDE_AUTHORIZE_HOSTS = new Set(['claude.com', 'claude.ai']);
// Claude 2.1.330+ 把完整的 /cai/ 链接缩成不带 code 和 redirect_uri 的 /oauth/authorize。
const CLAUDE_AUTHORIZE_PATHS = new Set(['/cai/oauth/authorize', '/oauth/authorize']);

// CSI（ESC [ ... 终止字节）、OSC（ESC ] ... BEL 或 ESC \）和其余两字节的 ESC 序列
// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

/** 去掉 ANSI 控制序列。 */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '');
}

/** IPv6 地址（不带方括号，new URL 规范化过的写法）展开成 8 个 16 位数；不是这种写法时返回 null。 */
function ipv6Groups(text: string): number[] | null {
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const part = (s: string): string[] => (s === '' ? [] : s.split(':'));
  const head = part(halves[0]!);
  const tail = halves.length === 2 ? part(halves[1]!) : [];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null;
  const all = [...head, ...Array<string>(halves.length === 2 ? fill : 0).fill('0'), ...tail];
  if (!all.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return null;
  return all.map((g) => parseInt(g, 16));
}

/**
 * 主机名是不是本机。先按 http 地址规范化（127.1、0x7f.0.0.1、2130706433 这类写法都变成 127.0.0.1），去掉末尾的点：
 * localhost 或以 .localhost 结尾、127.0.0.0/8、0.0.0.0、[::1]、[::]、IPv4 映射的 127.0.0.0/8 和 0.0.0.0 都算本机。
 * 规范化不了的也按本机处理（不认识的就不信）。
 */
function isLocalHostname(hostname: string): boolean {
  let host: string;
  try {
    host = new URL(`http://${hostname.replace(/\.+$/, '')}/`).hostname.toLowerCase();
  } catch {
    return true;
  }
  host = host.replace(/\.+$/, '');
  if (host === '' || host === 'localhost' || host.endsWith('.localhost')) return true;
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (v4 !== null) return v4[1] === '127' || host === '0.0.0.0';
  if (host.startsWith('[') && host.endsWith(']')) {
    const g = ipv6Groups(host.slice(1, -1));
    if (g === null) return true;
    const zeros = (n: number): boolean => g.slice(0, n).every((x) => x === 0);
    if (zeros(7) && (g[7] === 0 || g[7] === 1)) return true; // :: 和 ::1
    // ::ffff:a.b.c.d：a 是 127，或整个是 0.0.0.0
    if (zeros(5) && g[5] === 0xffff) return g[6]! >> 8 === 127 || (g[6] === 0 && g[7] === 0);
  }
  return false;
}

/** redirect_uri 出现不止一次，或指向本机。解析不了的 redirect_uri 也按本机处理（不认识的就不信）。 */
function hasLocalCallback(url: URL): boolean {
  const redirects = url.searchParams.getAll('redirect_uri');
  if (redirects.length === 0) return false;
  if (redirects.length > 1) return true;
  try {
    return isLocalHostname(new URL(redirects[0]!).hostname);
  } catch {
    return true;
  }
}

/** 这条链接是不是合格的授权链接。 */
export function isSignInLink(text: string): boolean {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return false;
  }
  return url.protocol === 'https:' && CLAUDE_AUTHORIZE_HOSTS.has(url.hostname) && CLAUDE_AUTHORIZE_PATHS.has(url.pathname) && !hasLocalCallback(url);
}

/** 从一行输出里找第一条合格的授权链接（先去掉 ANSI 控制序列）；没有时返回 null。 */
export function parseSignInLink(line: string): string | null {
  for (const match of stripAnsi(line).matchAll(/https:\/\/\S+/g)) {
    if (isSignInLink(match[0])) return match[0];
  }
  return null;
}

/** 这一行是不是 claude 说 code 不完整的提示（"doesn't look like the full code"，不区分大小写）。 */
export function isIncompleteCodeMessage(line: string): boolean {
  return /doesn['’]t look like the full code/i.test(stripAnsi(line));
}

/** code 是 1 到 MAX_CODE_LENGTH 个字符、不含空白和控制字符（写进 stdin 时不会多出一行）。 */
export function isValidCode(code: string): boolean {
  // eslint-disable-next-line no-control-regex
  return code.length >= 1 && code.length <= MAX_CODE_LENGTH && !/[\s\x00-\x1f\x7f-\x9f]/u.test(code);
}
