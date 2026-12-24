// 摘自 orca src/main/claude-accounts/sign-in/claude-pasted-code-login.ts @ cb8c17e9（MIT）
// 改动：只留链接识别、10 分钟期限和 code 不完整的提示识别；通道换成 RPC，授权的状态由 SignInManager（sign-in-manager.ts）
// 持有。链接按行识别（调用方逐行交来，行已完整，不用 orca 的"链接后面要有空白"）；本机回调的判断并进这里，
// 回调地址是 localhost、127.0.0.1、[::1] 的都不合格（orca 只认 http 的 localhost、127.0.0.1）。加 code 的格式检查。
//
// 合格的授权链接（p2-manager design.md 决策 12，规格 claude-sign-in「识别授权链接」）：https，主机是 claude.ai 或
// claude.com，路径是 /oauth/authorize 或 /cai/oauth/authorize，redirect_uri 如果有，不能指向本机。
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
const LOCAL_CALLBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

// CSI（ESC [ ... 终止字节）、OSC（ESC ] ... BEL 或 ESC \）和其余两字节的 ESC 序列
// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

/** 去掉 ANSI 控制序列。 */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '');
}

/** redirect_uri 指向本机。解析不了的 redirect_uri 也按本机处理（不认识的就不信）。 */
function hasLocalCallback(url: URL): boolean {
  const redirect = url.searchParams.get('redirect_uri');
  if (redirect === null) return false;
  try {
    return LOCAL_CALLBACK_HOSTS.has(new URL(redirect).hostname.toLowerCase());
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
