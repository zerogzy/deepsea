// 管理端对授权链接的兜底检查（p2-manager design.md 决策 12，规格 claude-sign-in「识别授权链接」）。
// 中转端已经筛过一遍，这里独立再查，不 import 中转端的识别代码（lessons「兜底扫描不和被查对象共用全部判定」）：
// 中转端被子账号控制时，交回来的链接不可信。
//
// 合格的链接，全部满足：
// - 字符串，最长 MAX_SIGN_IN_URL_LENGTH 个字符，只有可见的 ASCII 字符（没有空白、控制字符、非 ASCII、反斜杠）；
// - 原文以 `https://claude.ai/` 或 `https://claude.com/` 开头（逐字比较）：主机名必须小写，不能带用户名密码、端口，
//   也排除 `claude.ai.example.invalid` 这类后缀；
// - 原文里主机名后面紧跟着 `/oauth/authorize` 或 `/cai/oauth/authorize`，再往后是结尾、`?` 或 `#`
//   （不认 `/x/../oauth/authorize` 这类要规范化才相等的写法）；
// - 查询里的 redirect_uri 最多一个；有的话它能解析，主机不是本机（见 isLoopbackHost，第 1 轮审查 B7 前半、C5）。
import { BlockList, isIP } from 'node:net';
import { MAX_SIGN_IN_URL_LENGTH } from '@deepsea/protocol';

const ORIGINS = ['https://claude.ai', 'https://claude.com'];
const PATHS = ['/oauth/authorize', '/cai/oauth/authorize'];

/** 算本机的地址：127.0.0.0/8、0.0.0.0、::1、::，以及 IPv4 映射的 127.0.0.0/8 和 0.0.0.0。 */
const LOOPBACK = new BlockList();
LOOPBACK.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK.addAddress('0.0.0.0', 'ipv4');
LOOPBACK.addAddress('::1', 'ipv6');
LOOPBACK.addAddress('::', 'ipv6');
LOOPBACK.addSubnet('::ffff:127.0.0.0', 104, 'ipv6');
LOOPBACK.addAddress('::ffff:0.0.0.0', 'ipv6');

/**
 * 主机名是不是本机。主机名放进 http 地址里让 URL 规范化（127.1、0x7f.0.0.1 这类写法变成点分十进制），去掉末尾的点后：
 * localhost、*.localhost，或 LOOPBACK 里的地址。规范化不了的按本机处理。
 */
function isLoopbackHost(hostname: string): boolean {
  let host: string;
  try {
    host = new URL(`http://${hostname.replace(/\.+$/, '')}/`).hostname.toLowerCase().replace(/\.+$/, '');
  } catch {
    return true;
  }
  if (host === '') return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  const family = isIP(bare);
  if (family === 4) return LOOPBACK.check(bare, 'ipv4');
  if (family === 6) return LOOPBACK.check(bare, 'ipv6');
  return false;
}

export function checkSignInLink(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_SIGN_IN_URL_LENGTH) return false;
  if (!/^[\x21-\x7e]+$/.test(raw) || raw.includes('\\')) return false;
  const origin = ORIGINS.find((o) => raw.startsWith(`${o}/`));
  if (origin === undefined) return false;
  const rest = raw.slice(origin.length);
  const path = PATHS.find((p) => rest === p || rest.startsWith(`${p}?`) || rest.startsWith(`${p}#`));
  if (path === undefined) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  // 逐字检查过了，解析结果应当一致；不一致说明有解析上的歧义，不收
  if (url.origin !== origin || url.pathname !== path || url.username !== '' || url.password !== '' || url.port !== '') return false;
  const redirects = url.searchParams.getAll('redirect_uri');
  if (redirects.length > 1) return false;
  if (redirects.length === 1) {
    try {
      if (isLoopbackHost(new URL(redirects[0]!).hostname)) return false;
    } catch {
      return false;
    }
  }
  return true;
}
