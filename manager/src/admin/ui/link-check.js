// 后台网页显示授权链接前的检查（p2-manager design.md 决策 7「网页」、决策 12）。和管理端的
// manager/src/agent-ops/link-check.ts 规则相同，独立再写一遍：浏览器里不能 import 服务端的 TypeScript，而且
// 页面是最后一道，接口那边出了问题这里也不设 href。
//
// 合格的链接，全部满足：
// - 字符串，最长 8192 个字符，只有可见的 ASCII 字符（没有空白、控制字符、非 ASCII、反斜杠）；
// - 原文以 `https://claude.ai/` 或 `https://claude.com/` 开头（逐字比较，主机名小写，不能带用户名密码、端口）；
// - 主机名后面紧跟 `/oauth/authorize` 或 `/cai/oauth/authorize`，再往后是结尾、`?` 或 `#`；
// - new URL() 解析的 origin、pathname 和逐字检查的一致，没有用户名、密码、端口；
// - 查询里有 redirect_uri 时，它能解析，主机不是 localhost、127.0.0.1、[::1]。

export const MAX_LINK_LENGTH = 8192;
const ORIGINS = ['https://claude.ai', 'https://claude.com'];
const PATHS = ['/oauth/authorize', '/cai/oauth/authorize'];
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** 是否可以把这个字符串设成 <a> 的 href。 */
export function isSignInLink(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_LINK_LENGTH) return false;
  if (!/^[\x21-\x7e]+$/.test(raw) || raw.includes('\\')) return false;
  const origin = ORIGINS.find((o) => raw.startsWith(`${o}/`));
  if (origin === undefined) return false;
  const rest = raw.slice(origin.length);
  const path = PATHS.find((p) => rest === p || rest.startsWith(`${p}?`) || rest.startsWith(`${p}#`));
  if (path === undefined) return false;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.origin !== origin || url.pathname !== path || url.username !== '' || url.password !== '' || url.port !== '') return false;
  const redirect = url.searchParams.get('redirect_uri');
  if (redirect !== null) {
    try {
      if (LOCAL_HOSTS.has(new URL(redirect).hostname.toLowerCase())) return false;
    } catch {
      return false;
    }
  }
  return true;
}
