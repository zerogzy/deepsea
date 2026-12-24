// 后台网页显示授权链接前的检查（p2-manager design.md 决策 7「网页」、决策 12）。和管理端的
// manager/src/agent-ops/link-check.ts 规则相同，独立再写一遍：浏览器里不能 import 服务端的 TypeScript，而且
// 页面是最后一道，接口那边出了问题这里也不设 href。
//
// 合格的链接，全部满足：
// - 字符串，最长 8192 个字符，只有可见的 ASCII 字符（没有空白、控制字符、非 ASCII、反斜杠）；
// - 原文以 `https://claude.ai/` 或 `https://claude.com/` 开头（逐字比较，主机名小写，不能带用户名密码、端口）；
// - 主机名后面紧跟 `/oauth/authorize` 或 `/cai/oauth/authorize`，再往后是结尾、`?` 或 `#`；
// - new URL() 解析的 origin、pathname 和逐字检查的一致，没有用户名、密码、端口；
// - 查询里的 redirect_uri 最多一个；有的话它能解析，主机不是本机（见 isLocalHost，第 1 轮审查 B7 前半、C5）。

export const MAX_LINK_LENGTH = 8192;
const ORIGINS = ['https://claude.ai', 'https://claude.com'];
const PATHS = ['/oauth/authorize', '/cai/oauth/authorize'];

/** 规范化过的 IPv6（不带方括号）展开成 8 个 16 位数；不是这种写法返回 null。 */
function expandIpv6(text) {
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] === '' ? [] : halves[0].split(':');
  const tail = halves.length === 2 && halves[1] !== '' ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const groups = head.concat(new Array(halves.length === 2 ? missing : 0).fill('0'), tail);
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

/**
 * 主机名是不是本机：放进 http 地址让 URL 规范化（127.1 这类写法变成点分十进制），去掉末尾的点后，localhost、*.localhost、
 * 127.0.0.0/8、0.0.0.0、[::1]、[::]、IPv4 映射的 127.0.0.0/8 和 0.0.0.0 都算；规范化不了的按本机处理。
 */
function isLocalHost(hostname) {
  let host;
  try {
    host = new URL(`http://${hostname.replace(/\.+$/, '')}/`).hostname.toLowerCase().replace(/\.+$/, '');
  } catch {
    return true;
  }
  if (host === '' || host === 'localhost' || host.endsWith('.localhost')) return true;
  const v4 = /^(\d+)\.\d+\.\d+\.\d+$/.exec(host);
  if (v4) return v4[1] === '127' || host === '0.0.0.0';
  if (host.startsWith('[') && host.endsWith(']')) {
    const g = expandIpv6(host.slice(1, -1));
    if (g === null) return true;
    const firstZero = (n) => g.slice(0, n).every((x) => x === 0);
    if (firstZero(7) && g[7] <= 1) return true;
    if (firstZero(5) && g[5] === 0xffff) return g[6] >> 8 === 127 || (g[6] === 0 && g[7] === 0);
  }
  return false;
}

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
  const redirects = url.searchParams.getAll('redirect_uri');
  if (redirects.length > 1) return false;
  if (redirects.length === 1) {
    try {
      if (isLocalHost(new URL(redirects[0]).hostname)) return false;
    } catch {
      return false;
    }
  }
  return true;
}
