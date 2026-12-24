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
// - 查询里有 redirect_uri 时，它能解析，主机不是 localhost、127.0.0.1、[::1]。
import { MAX_SIGN_IN_URL_LENGTH } from '@moor/protocol';

const ORIGINS = ['https://claude.ai', 'https://claude.com'];
const PATHS = ['/oauth/authorize', '/cai/oauth/authorize'];
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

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
