// 录制文件脱敏（design.md 决策 15）。scripts/redact-recording.ts 用它处理录下的原始文件，
// 2.6 的扫描测试用 findSecrets 检查已提交的录制文件。
//
// 两层（决策 15）：第一层按录制账号的真实值精确替换（loadAccountValues 从账号文件读出，交给 Redactor），
// 保证账号自己的秘密不进仓库；第二层是下面按格式猜的规则，尽量多抓，不保证完整。
//
// 第一层：只用 8 个字符以上的真实值（邮箱不受这个限制），按子串找，不分大小写；邮箱另找 URL 编码的写法。只替换值，不替换键名。
// 更短的值不用：按整词替换短值会撞上 user、max 这类协议字段和模型名，悄悄改坏回放（显示名、全名因此不进第一层，
// 由第二层按键名替换；displayName 只在账号对象里换）。
// UUID 形式的换成占位 UUID，邮箱换成 redacted-email-<n>，其余换成 REDACTED_<n>，和第二层共用编号。
//
// 第二层替换规则（同一个文件里同一个值换成同一个占位符，回放时前后引用的 ID 仍然对得上）：
//   - 邮箱                        → redacted-email-<n>
//   - UUID（会话 ID、组织 ID 等）   → 00000000-0000-4000-8000-<n，补足 12 位>
//   - 形似 token 的字符串：一串 [A-Za-z0-9_-] 里，按 _ 和 - 切开后有一段至少 16 个字符且同时有字母和数字
//     （`sk-ant-…`、`msg_01…`、`req_…` 都满足；`ephemeral_1h_input_tokens` 这类单词拼成的键名不满足）；
//     真正的驼峰标识符不算：小写单词开头，至少有一个首字母大写的单词，单词至少 2 个字母，
//     数字段最多 2 位（`cacheCreationEphemeral1hInputTokens`）；全小写的十六进制、base36 不会被当成驼峰；
//     某一段至少 16 个字符、大小写混合（纯字母的随机串）也算；整串至少 20 个字符、字符种类混杂、
//     又不是全由单词拼成的也算（随机 base64url 会被 - 和 _ 切成短段）；
//     含 + 或 / 的标准 base64 先整串判断、整串替换（按 + 和 / 切开后全是单词的路径不算）
//                                 → 只保留 msg_、toolu_、srvtoolu_、req_、file_、sk- 这几个已知前缀，其余换成 REDACTED_<n>
//   - 账号字段（email、organization 等键）和秘密字段（键名以 token、apiKey、secret、password、pwd、authorization、
//     cookie、credential、ticket 等或其复数结尾，或就是 auth、pass）的字符串值 → redacted，不看格式；数组元素沿用父键
//   - 文本里 NAME=value、Name: value 形式、名字以秘密词结尾的值 → redacted（值带引号时换掉引号里的全部）
//   - Authorization、Cookie 请求头冒号后面到行尾的整个值 → redacted
//   - `Bearer `（不分大小写）、`Basic ` 后面的内容 → REDACTED；URL 查询参数里 code= 的值 → redacted
//   - {"name": <秘密键名>, "value": …} 这种键值对，value 按秘密键处理
//   - 键名按同样的规则替换（有的对象以 tool_use ID 作键）
//   - 账号配置（用户决定不进仓库）：commands、skills、plugins、mcp_servers、agents、slash_commands
//     这几个键的数组清空；tools 里 mcp__ 开头的工具（来自账号连接器）去掉；
//     用量百分比：键名含 utilization 或 percent（不分大小写，如 utilization_precise、percent_of_limit）的数值换成 0，
//     不是数字的值（null 等）不动；credential_expires_at 换成固定值
//
// 录制里 SDK 和 claude 之间的每一行通常是 JSON。先解析成对象，对每个字符串值做替换再重新编码，
// 不在编码后的文本上直接替换：那样会把 `\n` 这类转义的一半替换掉，弄坏 JSON。

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const UUID = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;
const TOKEN_RUN = /[A-Za-z0-9_-]{16,}/g;
/** 标准 base64：+ 和 / 会把它切成几段，要整串看。 */
const STD_BASE64_RUN = /[A-Za-z0-9+/]{16,}={0,2}/g;
const PLACEHOLDER_UUID = /^00000000-0000-4000-8000-\d{12}$/;
/** 替换 token 时保留的前缀：只认 Anthropic 的 ID 和 key 前缀，别的前缀可能是随机 token 的开头。 */
const TOKEN_PREFIX = /^(?:msg_|toolu_|srvtoolu_|req_|file_|sk-)/;
/** 驼峰标识符：小写单词开头，后面是首字母大写的单词（至少 3 个字母）或 1–2 位数字（可带一个小写后缀，如 1h），且至少有一个大写字母。 */
const CAMEL_IDENTIFIER = /^(?=.*[A-Z])[a-z]{2,}(?:[A-Z][a-z]{2,}|[0-9]{1,2}[a-z]?)+$/;
/** 用量百分比的键名（P0 用户决定：用量百分比换成 0）：含 utilization 或 percent，不分大小写。 */
const USAGE_PERCENT_KEY = /utilization|percent/i;

/**
 * 账号信息字段：值整个换掉，不管格式。键名比较时忽略大小写和下划线。
 * 不含 displayName：初始化响应的模型列表也用这个键，那是模型名。账号对象里的 displayName 见 isAccountObject。
 */
const ACCOUNT_KEYS = new Set([
  'email',
  'emailaddress',
  'organization',
  'organizationname',
  'orgname',
  'accountname',
  'fullname',
]);

/**
 * 秘密字段：键名（忽略大小写、_ 和 -）以这些词结尾的，字符串值整个换掉，不管格式。
 * 按后缀匹配，ANTHROPIC_API_KEY、CLAUDE_CODE_OAUTH_TOKEN、frpToken、secretAccessKey 都能命中；
 * input_tokens 这类键的值是数字，不受影响。
 */
const SECRET_KEY_SUFFIXES = [
  'token',
  'tokens',
  'apikey',
  'apikeys',
  'secret',
  'secrets',
  'password',
  'passwords',
  'passwd',
  'pwd',
  'passphrase',
  'passcode',
  'authorization',
  'cookie',
  'cookies',
  'credential',
  'credentials',
  'privatekey',
  'privatekeys',
  'sessionkey',
  'sessionkeys',
  'accesskey',
  'accesskeys',
  'ticket',
  'tickets',
];

const normalizeKey = (k: string): string => k.toLowerCase().replace(/[_-]/g, '');
const isSecretKey = (k: string): boolean => {
  const n = normalizeKey(k);
  return n === 'auth' || n === 'pass' || SECRET_KEY_SUFFIXES.some((suffix) => n.endsWith(suffix));
};
const isWholeValueKey = (k: string): boolean => ACCOUNT_KEYS.has(normalizeKey(k)) || isSecretKey(k);

/**
 * 账号对象（如 .claude.json 的 oauthAccount）：同一个对象里有 emailAddress 或 accountUuid。
 * 这种对象里的 displayName 是账号的显示名，整个换掉；模型列表里的 displayName 不受影响（决策 15）。
 */
const isAccountObject = (o: object): boolean =>
  Object.keys(o).some((k) => ['emailaddress', 'accountuuid'].includes(normalizeKey(k)));
const isAccountDisplayName = (o: object, k: string): boolean =>
  normalizeKey(k) === 'displayname' && isAccountObject(o);

/**
 * 文本里的赋值形式：NAME=value、Name: value、"name": "value"，名字以秘密词（含复数、pwd、单独的 pass）结尾时把值换掉。
 * 值带引号时换掉引号里的全部（口令里可能有空格）；引号可以是转义过的 \"，也可以没有收尾（被截断）。值是纯数字（max_tokens=4096）、已经是占位符、
 * 或是 Bearer/Basic（由 BEARER 处理）时不动。
 */
const SECRET_ASSIGNMENT =
  /\b([A-Za-z0-9_-]*?(?:tokens?|api[_-]?keys?|secrets?|passw(?:or)?ds?|passphrase|passcode|(?<![A-Za-z])pwd|(?<![A-Za-z])pass|authorization|cookies?|credentials?|private[_-]?keys?|session[_-]?keys?|access[_-]?keys?|tickets?))(\\?["']?\s*[:=]\s*)(?!\\?["']?(?:Bearer|Basic)\b)(\\"(?:[^"\\\n]|\\[^"\n])*(?:\\"|$)|"[^"\n]*(?:"|$)|'[^'\n]*(?:'|$)|[^\s"'\\,;&]+)/gi;
/**
 * 不是 JSON 的文本里（Read 工具带行号的输出、grep、jq -r）的账号名字写法：displayName、fullName、
 * organizationName、accountName，值整个换掉（决策 15）。JSON 里的 displayName 按对象判断（isAccountDisplayName），
 * 模型列表的不动；到了这里的文本已经不是能解析的 JSON。不带引号的值取到行尾（名字里可能有空格、撇号、逗号）。
 */
const ACCOUNT_NAME_TEXT =
  /\b(display_?name|full_?name|organization_?name|org_?name|account_?name)(\\?["']?[ \t]*[:=][ \t]*)(\\"(?:[^"\\\n]|\\[^"\n])*(?:\\"|$)|"[^"\n]*(?:"|$)|'[^'\n]*(?:'|$)|[^\s"'\\][^\n\r]*)/gi;

/**
 * Authorization、Cookie 这类请求头：不管认证方式是什么（Token、Digest、多个 cookie），值整个换掉，只留开头的认证方式名。
 * 值前面有引号（"authorization": "…"）时换到引号为止，否则换到行尾。
 */
const AUTH_HEADER =
  /\b((?:proxy-)?authorization|set-cookie|cookie)(\\?["']?[ \t]*:[ \t]*)(?:(\\?["'])((?:[A-Za-z][A-Za-z-]*[ \t]+)?)([^\n\r"'\\]*)|((?:[A-Za-z][A-Za-z-]*[ \t]+)?)([^\n\r]*))/gi;
/** Bearer、Basic 后面的内容。bearer 不分大小写（请求头里常写成小写）；basic 只认 Basic，免得误伤正文里的英文单词。 */
const BEARER = /\b((?:[Bb]earer|BEARER|Basic)\s+)[^\s"']+/g;
/** URL 查询参数里的 code（登录回调带的授权码，CLAUDE.md 列为凭据）。只认 ?、&、# 后面的，不碰任意键名 code。 */
const URL_CODE = /([?&#]code=)[^&#\s"'\\]+/g;

/**
 * `claude auth status --json` 的账号字段换成的固定假值（p2-manager design.md 决策 18「录制」）。
 * 回放时中转端照常解析出邮箱和组织，测试才能断言健康信息和重复账号。邮箱用保留的 .invalid 域名，不会是真的。
 * 扫描（findSecrets）只放过和这几个值完全相同的字符串。
 * 这几个值已经写进了仓库里的录制（rename-to-deepsea 决策 7：录制不动），所以保持录制时的旧名字；重新录制时再一起换。
 */
export const AUTH_STATUS_PLACEHOLDERS = {
  email: 'moor-test@example.invalid',
  orgId: '00000000-0000-0000-0000-000000000000',
  orgName: 'Moor Test Org',
} as const;
const AUTH_PLACEHOLDER_VALUES: ReadonlySet<string> = new Set(Object.values(AUTH_STATUS_PLACEHOLDERS));

/** 授权链接的查询部分换成的固定假值：stdout 里的短链接带的是不透明的 ID（p2-manager design.md 决策 18）。已写进录制，保持旧名字（同上）。 */
export const SIGN_IN_LINK_QUERY = 'moor-test-query';
/**
 * claude.ai、claude.com 的授权链接，查询部分换成固定假值。只认这两个主机和两条授权路径。
 * 原来有 redirect_uri 的保留它（回调地址不是秘密，链接校验要看它是不是本机），其余参数（state、code_challenge 等）都去掉。
 */
const SIGN_IN_LINK = /(https:\/\/claude\.(?:ai|com)(?:\/cai)?\/oauth\/authorize)\?([^\s"'<>\\]*)/g;

function signInLinkQuery(query: string): string {
  const redirect = /(?:^|&)(redirect_uri=[^&#]*)/.exec(query)?.[1];
  return redirect === undefined ? SIGN_IN_LINK_QUERY : `${SIGN_IN_LINK_QUERY}&${redirect}`;
}

/** auth status 的结构：有布尔的 loggedIn，也有 authMethod 这个键。 */
const isAuthStatusObject = (v: unknown): v is JsonObject => isObject(v) && typeof v.loggedIn === 'boolean' && 'authMethod' in v;

/**
 * 录制里 stdout 拼起来是一个 auth status 对象时，把 email、orgId、orgName 的字符串值换成固定假值。
 * 在通用规则之后做：通用规则已经把它们换成了 redacted 之类，这里整个覆盖，所以再脱敏一遍结果不变。
 * 原文是多行（缩进 2 格）的就按多行写回，行数对不上时不动。直接改 records 里的 line。
 */
function applyAuthStatusFields(records: JsonObject[]): void {
  const outs = records.filter((r) => r.dir === 'out' && typeof r.line === 'string');
  // 结尾的空行不算 JSON 的一部分。
  while (outs.length > 0 && (outs.at(-1)!.line as string).trim() === '') outs.pop();
  if (outs.length === 0) return;
  const joined = outs.map((r) => r.line as string).join('\n');
  let parsed: unknown;
  try {
    parsed = JSON.parse(joined);
  } catch {
    return;
  }
  if (!isAuthStatusObject(parsed)) return;
  for (const k of ['email', 'orgId', 'orgName'] as const) {
    if (typeof parsed[k] === 'string') parsed[k] = AUTH_STATUS_PLACEHOLDERS[k];
  }
  const multi = outs.length > 1;
  const lines = (multi ? JSON.stringify(parsed, null, 2) : JSON.stringify(parsed)).split('\n');
  if (lines.length !== outs.length) return;
  outs.forEach((r, i) => {
    r.line = lines[i];
  });
}

/** 从 claude.ai 同步来的账号配置列表，值是数组时整个清空。按原样比较键名。 */
const ACCOUNT_LIST_KEYS = new Set(['commands', 'skills', 'plugins', 'mcp_servers', 'agents', 'slash_commands']);
const FIXED_CREDENTIAL_EXPIRY = '2000-01-01T00:00:00.000Z';

/**
 * 像单词的段：小写单词、全大写常量名、纯数字（如模型 ID 里的日期 20251001）、1–2 位数字带一个小写后缀（如 1h）、
 * 一个字母加 1–2 位数字（如 v2）、大驼峰单词串（大写字母开头）、驼峰标识符。
 */
const WORDISH = /^(?:[a-z]+|[A-Z]+|[0-9]+|[0-9]{1,2}[a-z]|[A-Za-z][0-9]{1,2}|[A-Z][a-z]{2,}(?:[A-Z][a-z]{2,}|[0-9]{1,2}[a-z]?)*)$/;

function isWordish(seg: string): boolean {
  return WORDISH.test(seg) || CAMEL_IDENTIFIER.test(seg);
}

/** 字符种类混杂：大小写字母都有，或者字母和数字都有。 */
function isMixed(x: string): boolean {
  return (/[A-Z]/.test(x) && /[a-z]/.test(x)) || (/[A-Za-z]/.test(x) && /[0-9]/.test(x));
}

function looksLikeToken(s: string): boolean {
  const segs = s.split(/[_-]/);
  // 某一段本身就像随机串。
  if (segs.some((seg) => seg.length >= 16 && isMixed(seg) && !isWordish(seg))) return true;
  // 随机 base64url 里的 - 和 _ 会把它切成很多短段，所以整串再看一次：字符种类混杂，且不是全由单词拼成。
  return s.length >= 20 && isMixed(s) && !segs.every((seg) => seg === '' || isWordish(seg));
}

/** 含 + 或 / 的一串，字符种类混杂，按 + 和 / 切开后又不全是单词（排除 a/b/c 这类路径）。 */
function looksLikeStdBase64(s: string): boolean {
  if (!/[+/]/.test(s) || !isMixed(s)) return false;
  return !s
    .replace(/=+$/, '')
    .split(/[+/]/)
    .every((seg) => seg === '' || isWordish(seg));
}


type JsonObject = Record<string, unknown>;

const isObject = (v: unknown): v is JsonObject => v !== null && typeof v === 'object' && !Array.isArray(v);

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 第一层只用这么长以上的值（决策 15）。 */
const MIN_ACCOUNT_VALUE_LENGTH = 8;

/** 第一层用不用这个值：8 个字符以上的，或邮箱（含 URL 编码的写法，邮箱不受长度限制）。 */
const usableAccountValue = (v: string): boolean =>
  v.length >= MIN_ACCOUNT_VALUE_LENGTH || v.includes('@') || v.includes('%40');

/** 第一层的匹配规则：按子串找，不分大小写；用不上的短值（见 usableAccountValue）不用。 */
function knownValuePatterns(values: readonly string[]): RegExp[] {
  const unique = [...new Set(values.map((v) => v.trim()).filter(usableAccountValue))];
  // 长的先换：一个值是另一个值的一部分时，先把整个换掉。
  unique.sort((a, b) => b.length - a.length);
  return unique.map((v) => new RegExp(escapeRegExp(v), 'gi'));
}

/** 账号文件格式不对或缺了必需的值。message 里不带文件内容。 */
export class AccountFileError extends Error {}

/**
 * 从开发 VM 的 Claude 账号文件读出第一层要替换的真实值（决策 15）。参数是两个文件的内容。
 * 读不出 OAuth token 或邮箱时抛 AccountFileError：多半是给错了文件，不能悄悄少了第一层。
 */
export function loadAccountValues(claudeJsonText: string, credentialsJsonText: string): string[] {
  const parse = (text: string, name: string): Record<string, unknown> => {
    try {
      const v: unknown = JSON.parse(text);
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
    } catch {
      // 下面统一报错，不带解析错误的 message（里面有原文片段）。
    }
    throw new AccountFileError(`${name} 不是 JSON 对象`);
  };
  const claudeJson = parse(claudeJsonText, '.claude.json');
  const credentials = parse(credentialsJsonText, '.credentials.json');
  const values: string[] = [];

  // .credentials.json：键名含 token、secret、client、uuid 的字符串，不管在哪一层。
  const walk = (v: unknown, key?: string): void => {
    if (typeof v === 'string') {
      if (key !== undefined && /token|secret|client|uuid/i.test(key)) values.push(v);
    } else if (Array.isArray(v)) v.forEach((e) => walk(e, key));
    else if (v !== null && typeof v === 'object') for (const [k, e] of Object.entries(v)) walk(e, k);
  };
  walk(credentials);

  const account = claudeJson.oauthAccount;
  const accountObj = account !== null && typeof account === 'object' ? (account as Record<string, unknown>) : {};
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);
  for (const k of ['accountUuid', 'organizationUuid', 'organizationName']) {
    const v = str(accountObj[k]);
    if (v !== undefined) values.push(v);
  }
  const email = str(accountObj.emailAddress);
  if (email !== undefined) values.push(email, encodeURIComponent(email));
  for (const k of ['userID', 'machineID']) {
    const v = str(claudeJson[k]);
    if (v !== undefined) values.push(v);
  }

  // 只认订阅的 OAuth token；MCP 连接器的 accessToken 不算，否则没有订阅 token 时也能通过。
  const oauth = credentials.claudeAiOauth;
  const oauthToken = isObject(oauth) && typeof oauth.accessToken === 'string' && oauth.accessToken.length >= MIN_ACCOUNT_VALUE_LENGTH;
  if (!oauthToken) throw new AccountFileError('.credentials.json 里没有 OAuth token（claudeAiOauth.accessToken）');
  if (email === undefined) throw new AccountFileError('.claude.json 里没有账号邮箱（oauthAccount.emailAddress）');
  return values.filter((v) => usableAccountValue(v.trim()));
}

/**
 * 文本赋值的替换：值换成 redacted，保留原来的引号写法。引号可能是转义过的 \"（没写完的 partial_json 里），
 * 也可能没有收尾（在字符串结尾被截断）。纯数字、已是占位符的不动。
 */
function redactAssignedValue(m: string, name: string, sep: string, value: string): string {
  const open = /^(?:\\"|["'])/.exec(value)?.[0] ?? '';
  const close = open !== '' && value.length >= 2 * open.length && value.endsWith(open) ? open : '';
  const inner = value.slice(open.length, value.length - close.length).trim();
  if (inner === '' || /^[0-9]+$/.test(inner) || /^(?:redacted|REDACTED)/.test(inner)) return m;
  return `${name}${sep}${open}redacted${close}`;
}

export class Redactor {
  private readonly emails = new Map<string, string>();
  private readonly uuids = new Map<string, string>();
  private readonly tokens = new Map<string, string>();
  private readonly known: RegExp[];

  /** accountValues：第一层要精确替换的真实值，由 loadAccountValues 读出。不给时只用第二层。 */
  constructor(accountValues: readonly string[] = []) {
    this.known = knownValuePatterns(accountValues);
  }

  /** 第一层：把账号的真实值换成占位符。 */
  private replaceKnown(s: string): string {
    let out = s;
    for (const re of this.known) {
      out = out.replace(re, (m) => {
        if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(m)) {
          return this.mapped(this.uuids, m.toLowerCase(), (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`);
        }
        if (/^[^@\s]+@[^@\s]+$/.test(m)) return this.mapped(this.emails, m.toLowerCase(), (n) => `redacted-email-${n}`);
        return this.mapped(this.tokens, m.toLowerCase(), (n) => `REDACTED_${n}`);
      });
    }
    return out;
  }

  private mapped(map: Map<string, string>, key: string, make: (n: number) => string): string {
    let v = map.get(key);
    if (v === undefined) {
      v = make(map.size + 1);
      map.set(key, v);
    }
    return v;
  }

  /** 先按第一层换掉账号的真实值，再按第二层替换邮箱、UUID 和形似 token 的字符串。 */
  text(s: string): string {
    return this.formatRules(this.replaceKnown(s));
  }

  /** 第二层：按格式替换。键名只过这一层（决策 15：第一层不替换键名）。 */
  private formatRules(s: string): string {
    return s
      .replace(SIGN_IN_LINK, (_m, head: string, query: string) => `${head}?${signInLinkQuery(query)}`)
      .replace(
        AUTH_HEADER,
        (m, name: string, sep: string, quote?: string, qScheme?: string, qRest?: string, scheme?: string, rest?: string) => {
          const value = quote !== undefined ? qRest! : rest!;
          if (value.trim() === '' || /^(?:redacted|REDACTED)\b/.test(value)) return m;
          return `${name}${sep}${quote ?? ''}${quote !== undefined ? qScheme! : scheme!}REDACTED`;
        },
      )
      .replace(BEARER, (_m, head: string) => `${head}REDACTED`)
      .replace(URL_CODE, (_m, head: string) => `${head}redacted`)
      .replace(SECRET_ASSIGNMENT, redactAssignedValue)
      .replace(ACCOUNT_NAME_TEXT, redactAssignedValue)
      .replace(EMAIL, (m) => this.mapped(this.emails, m.toLowerCase(), (n) => `redacted-email-${n}`))
      .replace(UUID, (m) =>
        PLACEHOLDER_UUID.test(m)
          ? m
          : this.mapped(this.uuids, m.toLowerCase(), (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`),
      )
      .replace(STD_BASE64_RUN, (m) => {
        if (!looksLikeStdBase64(m)) return m;
        return this.mapped(this.tokens, m, (n) => `REDACTED_${n}`);
      })
      .replace(TOKEN_RUN, (m) => {
        if (!looksLikeToken(m) || PLACEHOLDER_UUID.test(m)) return m;
        const prefix = TOKEN_PREFIX.exec(m)?.[0] ?? '';
        return this.mapped(this.tokens, m, (n) => `${prefix}REDACTED_${n}`);
      });
  }

  /** 递归处理 JSON 值：字符串做文本替换，账号字段的字符串值整个换掉，键名也做文本替换。 */
  value(v: unknown, key?: string): unknown {
    if (key !== undefined) {
      if (ACCOUNT_LIST_KEYS.has(key) && Array.isArray(v)) return [];
      // tools 里 mcp__ 开头的是账号连接器提供的工具，和 mcp_servers 一样不进仓库；内置工具保留。
      if (key === 'tools' && Array.isArray(v)) {
        return v.filter((t) => !(typeof t === 'string' && t.startsWith('mcp__'))).map((e) => this.value(e));
      }
      if (USAGE_PERCENT_KEY.test(key) && typeof v === 'number') return 0;
      if (key === 'credential_expires_at' && typeof v === 'string') return FIXED_CREDENTIAL_EXPIRY;
    }
    if (typeof v === 'string') {
      if (key !== undefined && isWholeValueKey(key)) return 'redacted';
      return this.string(v);
    }
    // 数组元素沿用父键：{"password": ["…"]} 的元素同样整个换掉。
    if (Array.isArray(v)) return v.map((e) => this.value(e, key));
    if (v !== null && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      // {"name": "ANTHROPIC_API_KEY", "value": "…"} 这种键值对：value 按 name 当键名处理。
      const pairName = (v as JsonObject).name ?? (v as JsonObject).key;
      const pairKey = typeof pairName === 'string' && isWholeValueKey(pairName) ? pairName : undefined;
      for (const [k, e] of Object.entries(v)) {
        out[this.formatRules(k)] =
          typeof e === 'string' && isAccountDisplayName(v, k)
            ? 'redacted'
            : this.value(e, k === 'value' && pairKey !== undefined ? pairKey : k);
      }
      return out;
    }
    return v;
  }

  /** 处理一个字符串：能解析成 JSON 的按 JSON 值处理，否则按文本过两层规则。 */
  string(s: string): string {
    return this.nestedJson(s) ?? this.text(s);
  }

  /**
   * 字段值本身是 JSON（工具结果里 cat 出来的配置文件等）时，按 JSON 值递归处理，账号和秘密键名才认得出。
   * 有要换的才重新编码（原文有换行时按 2 格缩进），没有要换的原样返回；返回 undefined 表示不是 JSON，按文本处理。
   */
  private nestedJson(s: string): string | undefined {
    if (!/^\s*[[{]/.test(s)) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(s);
    } catch {
      return undefined;
    }
    const redacted = this.value(parsed);
    // 能解析的 JSON 只按 JSON 值处理：没有要换的就原样返回，不能再交给文本规则（会改坏转义和键值）。
    if (JSON.stringify(redacted) === JSON.stringify(parsed)) return s;
    return JSON.stringify(redacted, null, s.includes('\n') ? 2 : undefined);
  }

  /** 处理一行 stdio 内容：是 JSON 就按 JSON 处理，否则按文本。 */
  line(s: string): string {
    let parsed: unknown;
    try {
      parsed = JSON.parse(s);
    } catch {
      return this.text(s);
    }
    return JSON.stringify(this.value(parsed));
  }
}

/** 流式分片里装内容的字段，按 delta 的类型。signature_delta 是不透明的签名，不拼。 */
const DELTA_FIELDS: Record<string, string> = {
  text_delta: 'text',
  thinking_delta: 'thinking',
  input_json_delta: 'partial_json',
};


/** 一条 claude 输出如果是流式事件，返回它的事件和所属的子代理（parent_tool_use_id）。 */
function streamEvent(line: unknown): { event: JsonObject; parent: string } | undefined {
  if (!isObject(line) || line.type !== 'stream_event' || !isObject(line.event)) return undefined;
  return { event: line.event, parent: typeof line.parent_tool_use_id === 'string' ? line.parent_tool_use_id : '' };
}

/**
 * 把同一内容块的流式分片拼起来，用两层规则处理（决策 15）：单看一片太短，认不出被拆开的 token 和邮箱。
 * 拼起来没有要换的，分片原样留给逐行处理；有要换的，替换后的全文放进第一片，其余分片的内容换成空串。
 * 直接改 lines 里解析好的对象。返回已经在整体上处理过的分片和它的内容字段，逐行处理时不再碰这些内容。
 */
function redactStreamGroups(r: Redactor, lines: (unknown | undefined)[]): Map<JsonObject, string> {
  const handled = new Map<JsonObject, string>();
  const groups: { field: string; deltas: JsonObject[] }[] = [];
  const open = new Map<string, { field: string; deltas: JsonObject[] }>();
  for (const line of lines) {
    const se = streamEvent(line);
    if (se === undefined) continue;
    const { event, parent } = se;
    if (event.type === 'message_start') {
      for (const k of [...open.keys()]) if (k.startsWith(`${parent}|`)) open.delete(k);
      continue;
    }
    const key = `${parent}|${String(event.index)}`;
    if (event.type === 'content_block_start') {
      open.delete(key);
      continue;
    }
    if (event.type !== 'content_block_delta' || !isObject(event.delta)) continue;
    const field = DELTA_FIELDS[String(event.delta.type)];
    if (field === undefined || typeof event.delta[field] !== 'string') continue;
    let g = open.get(key);
    if (g === undefined || g.field !== field) {
      g = { field, deltas: [] };
      open.set(key, g);
      groups.push(g);
    }
    g.deltas.push(event.delta);
  }

  for (const { field, deltas } of groups) {
    // 只在整体上处理，单个分片不再过任何规则（redactLine 把它们的内容原样放回）：单看一片，
    // 驼峰词被切开后像 token，JSON 的转义和键值会被改坏。
    for (const d of deltas) handled.set(d, field);
    const whole = deltas.map((d) => d[field] as string).join('');
    // 能解析成 JSON 的按 JSON 值处理；中断时没写完的 partial_json 本来就不是合法 JSON，照常过两层规则。
    const redacted = r.string(whole);
    if (redacted === whole) continue;
    deltas.forEach((d, i) => {
      d[field] = i === 0 ? redacted : '';
    });
  }
  return handled;
}

/** 处理解析好的一行；已经在整体上处理过的流式分片，内容原样放回。 */
function redactLine(r: Redactor, parsed: unknown, handled: Map<JsonObject, string>): unknown {
  const delta = streamEvent(parsed)?.event.delta;
  const field = isObject(delta) ? handled.get(delta) : undefined;
  if (!isObject(delta) || field === undefined) return r.value(parsed);
  const out = r.value(parsed) as { event: { delta: JsonObject } };
  out.event.delta[field] = delta[field];
  return out;
}

/**
 * 脱敏整个录制文件（JSONL）。每条记录的 line 字段按 stdio 内容处理，其余字段按 JSON 值处理。
 * claude 输出的流式分片先按内容块拼起来处理（redactStreamGroups）。
 * accountValues 是第一层要精确替换的真实值（loadAccountValues 读出）。
 */
export function redactRecording(jsonl: string, accountValues: readonly string[] = [], r: Redactor = new Redactor(accountValues)): string {
  const records = jsonl
    .split('\n')
    .filter((raw) => raw.trim() !== '')
    .map((raw) => JSON.parse(raw) as JsonObject);
  const lines = records.map((rec) => {
    if (rec.dir !== 'out' || typeof rec.line !== 'string') return undefined;
    try {
      return JSON.parse(rec.line) as unknown;
    } catch {
      return undefined;
    }
  });
  const handled = redactStreamGroups(r, lines);

  const out = records.map((rec, i) => {
    const next: JsonObject = {};
    for (const [k, v] of Object.entries(rec)) {
      if (k === 'line' && typeof v === 'string') {
        const parsed = lines[i];
        next[k] = parsed === undefined ? r.line(v) : JSON.stringify(redactLine(r, parsed, handled));
      } else {
        next[k] = r.value(v, k);
      }
    }
    return next;
  });
  applyAuthStatusFields(out);
  return out.length === 0 ? '' : `${out.map((r) => JSON.stringify(r)).join('\n')}\n`;
}

/**
 * 会话记录里保留的条目类型（p1c design.md 决策 14）。其余条目（attachment、api-request*、session-owner、cost-state 等）
 * 带的是账号同步下来的插件、技能、claude.ai 连接器、会话上下文（含账号邮箱）和整份系统提示，
 * 和对话内容无关，不进仓库：先整条去掉，再做格式脱敏。白名单而不是黑名单：claude 新加的条目类型默认不保留。
 */
export const TRANSCRIPT_KEPT_TYPES: ReadonlySet<string> = new Set(['user', 'assistant', 'ai-title', 'last-prompt']);

/** 指向别的条目 uuid 的字段：去掉条目后，改成指向最近的保留祖先。 */
const TRANSCRIPT_LINK_KEYS = ['parentUuid', 'logicalParentUuid', 'leafUuid', 'sourceToolAssistantUUID'] as const;

/**
 * 去掉 TRANSCRIPT_KEPT_TYPES 以外的条目。被去掉的条目如果在 parentUuid 链上，保留条目的链接字段
 * 改指向它最近的保留祖先（没有就是 null），getSessionMessages 沿 parentUuid 找回的消息不受影响。
 */
export function filterTranscriptEntries(entries: unknown[]): unknown[] {
  const isEntry = (e: unknown): e is JsonObject => isObject(e);
  const dropped = new Map<string, string | null>();
  for (const e of entries) {
    if (!isEntry(e) || TRANSCRIPT_KEPT_TYPES.has(String(e.type))) continue;
    if (typeof e.uuid === 'string') dropped.set(e.uuid, typeof e.parentUuid === 'string' ? e.parentUuid : null);
  }
  const resolve = (id: string | null): string | null => {
    const seen = new Set<string>();
    let cur = id;
    while (cur !== null && dropped.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = dropped.get(cur) ?? null;
    }
    return cur !== null && dropped.has(cur) ? null : cur;
  };
  return entries
    .filter((e) => isEntry(e) && TRANSCRIPT_KEPT_TYPES.has(String(e.type)))
    .map((e) => {
      const out = { ...(e as JsonObject) };
      for (const k of TRANSCRIPT_LINK_KEYS) if (typeof out[k] === 'string') out[k] = resolve(out[k] as string);
      return out;
    });
}

/**
 * 脱敏 claude 的会话记录（~/.claude/projects 下的 JSONL，每行一个 JSON 值，p1c design.md 决策 14）。
 * 先按 filterTranscriptEntries 去掉和对话无关的条目，再把每行按 JSON 值处理（确定是 JSON 的不交给文本规则）。
 * 传入同一个 Redactor 可以和录制共用占位符的编号，录制和会话记录里同一个 UUID 换成同一个占位 UUID。
 * 有一行不是 JSON 就抛错。
 */
export function redactTranscript(jsonl: string, accountValues: readonly string[] = [], r: Redactor = new Redactor(accountValues)): string {
  const entries = jsonl
    .split('\n')
    .filter((raw) => raw.trim() !== '')
    .map((raw) => JSON.parse(raw) as unknown);
  const out = filterTranscriptEntries(entries).map((e) => JSON.stringify(r.value(e)));
  return out.length === 0 ? '' : `${out.join('\n')}\n`;
}

/** 已知的凭据开头：Anthropic 的 key 和 OAuth token、JWT。 */
const KNOWN_SECRET_PREFIX = /(?:sk-ant-|oat01-|eyJ[A-Za-z0-9_-]{8,})[A-Za-z0-9._-]*/g;
/** 紧挨着占位符、用 + / = 连着的残片：说明一个 base64 只被替换了一部分。 */
const PLACEHOLDER_FRAGMENT = /[A-Za-z0-9+/]{4,}[+/]REDACTED_\d+|REDACTED_\d+[+/=][A-Za-z0-9+/=]{4,}/g;
/** Bearer、Basic 后面不是占位符的内容。 */
const BEARER_LEFTOVER = /\b(?:[Bb]earer|BEARER|Basic)\s+(?!REDACTED\b)[^\s"'\\]+/g;
/** 标准 base64：至少 20 个字符，含 + 或 /。 */
const BASE64_RUN = /[A-Za-z0-9+/]{20,}={0,2}/g;

/**
 * 扫描自己的 base64 判断，不用脱敏的 isWordish：字符种类混杂，且按 / 和 + 切开后
 * 不全是普通单词（首字母可大写的纯字母词、纯数字），排除 Users/Desktop/MyApp 这类路径。
 */
function isBase64Secret(s: string): boolean {
  if (!/[+/]/.test(s) || !isMixed(s)) return false;
  return !s
    .replace(/=+$/, '')
    .split(/[+/]/)
    .every((seg) => /^(?:[A-Za-z][a-z]*|[A-Z]+|[0-9]+)?$/.test(seg));
}

/**
 * 扫描用的秘密键名：比脱敏的后缀列表宽，键名里包含这些词就算（myAuthHeaderValue、tokenRef 都算）。
 * 和脱敏的规则分开写，脱敏的键名列表漏了的，扫描仍能报出来。
 */
const SCAN_SECRET_KEY =
  /token|secret|passw|passcode|pwd|(?:^|[_-])pass(?:[_-]|$)|api[_-]?key|credential|cookie|auth|ticket|private[_-]?key|access[_-]?key|session[_-]?key/i;

/**
 * 扫描用的文本赋值：NAME=value、Name: value、"name": "value"（含录制文件里转义过的引号），名字里含秘密词就算。
 * 和脱敏的 SECRET_ASSIGNMENT 分开写、范围更宽（名字包含即可、含 pwd、单独的 pass 和复数），脱敏漏了的写法这里仍能报出。
 */
const SCAN_TEXT_ASSIGNMENT =
  /([A-Za-z0-9_.-]*(?:passw|passcode|pwd|(?<![A-Za-z])pass(?![A-Za-z])|token|secret|auth|api[_-]?key|private[_-]?key|access[_-]?key|session[_-]?key|cookie|credential|ticket)[A-Za-z0-9_.-]*)\\*["']?[ \t]*[:=][ \t]*(?:\\*["']((?:[^"'\\\n]|\\[^"'\\])*)|([^\s"'\\,;&]+))/gi;

/** 扫描用的文本里的账号名字写法（displayName、fullName、organizationName 等）：只对解析不成 JSON 的文本用，见 secretFieldValues。 */
const SCAN_ACCOUNT_NAME_TEXT =
  /(?:display_?name|full_?name|organization_?name|org_?name|account_?name)\\*["']?[ \t]*[:=][ \t]*(?:\\*["']((?:[^"'\\\n]|\\[^"'\\])*)|([^\n\r]+))/gi;

/** 文本赋值的值里可以不报的：占位符、布尔值和空值、JSON 的开头。 */
function isHarmlessAssignedValue(v: string): boolean {
  return (
    isHarmlessSecretValue(v) ||
    /^(?:redacted|REDACTED)/.test(v) ||
    /^(?:true|false|null|none|undefined)$/i.test(v) ||
    /^[[{]/.test(v) ||
    // JSON 里最后一个键是数字时，不带引号的值会连上后面收尾的括号，如 "maxOutputTokens":128000}}（p1c 的 /context 录制）
    /^[0-9.]+[\]}]+$/.test(v)
  );
}

/**
 * 扫描用的账号键名：邮箱、组织名、全名、账号名。displayName 只在账号对象里才查（模型列表也用这个键），见 secretFieldValues。
 */
const SCAN_ACCOUNT_KEY = /email|organization|org_?name|full_?name|account_?name/i;

/** 秘密键名下可以不报的值：已是占位符、太短、纯数字、时间戳。 */
function isHarmlessSecretValue(v: string): boolean {
  return (
    v === 'redacted' ||
    AUTH_PLACEHOLDER_VALUES.has(v) ||
    // auth status 的 "authMethod": "claude.ai"：键名里有 auth（p2-manager 任务 2.3）；只放过完全相同的值。
    v === 'claude.ai' ||
    /^redacted-email-\d+$/.test(v) ||
    PLACEHOLDER_UUID.test(v) ||
    v.length < 8 ||
    /^[0-9.]+$/.test(v) ||
    /^\d{4}-\d{2}-\d{2}T[\d:.]+Z?$/.test(v)
  );
}

/**
 * 解析 JSON，找出秘密键名和账号键名下没有换掉的字符串值。以 { 或 [ 开头的字符串值（记录的 line、
 * 工具结果里 cat 出来的文件等）也尝试当 JSON 解析，逐层往下找。
 */
function secretFieldValues(text: string): string[] {
  const found: string[] = [];
  // 不是 JSON 的文本里的账号名字写法。JSON 里的 displayName 按对象判断，模型列表的不报。
  const displayNames = (s: string): void => {
    for (const m of s.matchAll(SCAN_ACCOUNT_NAME_TEXT)) {
      const value = (m[1] ?? m[2] ?? '').trim();
      // 显示名可能很短，不按长度放过。auth status 的固定假组织名只放过完全相同的。
      if (value !== '' && !/^(?:redacted|REDACTED)/.test(value) && !AUTH_PLACEHOLDER_VALUES.has(value)) found.push(value);
    }
  };
  const walk = (v: unknown, key?: string, accountObject = false): void => {
    if (typeof v === 'string') {
      const accountKey = key !== undefined && (SCAN_ACCOUNT_KEY.test(key) || (accountObject && /display_?name/i.test(key)));
      if (key !== undefined && (SCAN_SECRET_KEY.test(key) || accountKey) && !isHarmlessSecretValue(v)) {
        found.push(v);
      }
      let parsed: unknown;
      let isJson = false;
      if (/^\s*[[{]/.test(v)) {
        try {
          parsed = JSON.parse(v);
          isJson = true;
        } catch {
          // 不是 JSON，按文本扫描。
        }
      }
      if (isJson) walk(parsed);
      else displayNames(v);
      return;
    }
    if (Array.isArray(v)) v.forEach((e) => walk(e, key));
    else if (v !== null && typeof v === 'object') {
      // 扫描自己判断账号对象（键名里含 email 或 account），比脱敏的 isAccountObject 宽。
      const account = Object.keys(v).some((k) => /email|account/i.test(k));
      for (const [k, e] of Object.entries(v)) walk(e, k, account);
    }
  };
  for (const l of text.split('\n')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(l);
    } catch {
      // 不是 JSON 的行只按文本扫描。
      displayNames(l);
      continue;
    }
    walk(parsed);
  }
  return found;
}

/**
 * 扫描一段文本（findSecrets 用）。给了 accountValues 时先查这些真实值。宁可多报：扫描已提交的录制文件时，报出来的都要人看一眼。
 * 除了和脱敏共用的邮箱、UUID、形似 token 的规则，另有几条脱敏不用的规则作为兜底，脱敏漏掉的不会因为规则相同而一起漏掉：
 * 已知的凭据开头、Bearer 后的内容、标准 base64、秘密和账号键名下没有换掉的值、文本里的秘密赋值。
 */
function scanText(text: string, accountValues: readonly string[]): string[] {
  const found: string[] = [];
  // 第一层的真实值一处都不能留。
  for (const re of knownValuePatterns(accountValues)) for (const m of text.matchAll(re)) found.push(m[0]);
  // auth status 的固定假邮箱和全零的组织 ID 只放过完全相同的（AUTH_STATUS_PLACEHOLDERS）。
  for (const m of text.matchAll(EMAIL)) if (m[0] !== AUTH_STATUS_PLACEHOLDERS.email) found.push(m[0]);
  for (const m of text.matchAll(UUID)) if (!PLACEHOLDER_UUID.test(m[0]) && m[0] !== AUTH_STATUS_PLACEHOLDERS.orgId) found.push(m[0]);
  for (const m of text.matchAll(TOKEN_RUN)) if (looksLikeToken(m[0])) found.push(m[0]);
  for (const m of text.matchAll(KNOWN_SECRET_PREFIX)) found.push(m[0]);
  for (const m of text.matchAll(BEARER_LEFTOVER)) found.push(m[0]);
  for (const m of text.matchAll(PLACEHOLDER_FRAGMENT)) {
    // 去掉占位符后剩下的部分像随机串才报；路径里挨着占位符的单词（projects/REDACTED_1）不算。
    const rest = m[0].replace(/REDACTED_\d+/, '');
    if (looksLikeStdBase64(`/${rest}`) || looksLikeToken(rest.replace(/[+/=]/g, ''))) found.push(m[0]);
  }
  for (const m of text.matchAll(BASE64_RUN)) if (isBase64Secret(m[0])) found.push(m[0]);
  found.push(...secretFieldValues(text));
  for (const m of text.matchAll(SCAN_TEXT_ASSIGNMENT)) {
    // 引号里的值取到下一个引号（含转义过的）为止，可以带空格；没有引号的取到空白为止。
    const value = (m[2] ?? m[3] ?? '').trim();
    if (!isHarmlessAssignedValue(value)) found.push(value);
  }
  return found;
}

/**
 * 扫描用的分片拼接，和脱敏的 redactStreamGroups 分开写：凡是 delta 里的 text、thinking、partial_json
 * 字符串都按（子代理、内容块序号）接起来，内容块重新开始时另起一段。不看 delta 的类型，宁可多拼。
 */
function assembleStreamText(text: string): string[] {
  const done: string[] = [];
  const open = new Map<string, string>();
  for (const raw of text.split('\n')) {
    let event: unknown;
    let parent = '';
    try {
      const rec = JSON.parse(raw) as { line?: unknown };
      if (typeof rec.line !== 'string') continue;
      const line = JSON.parse(rec.line) as { event?: unknown; parent_tool_use_id?: unknown };
      event = line.event;
      parent = String(line.parent_tool_use_id ?? '');
    } catch {
      continue;
    }
    if (event === null || typeof event !== 'object') continue;
    const ev = event as { type?: unknown; index?: unknown; delta?: Record<string, unknown> };
    const key = `${parent}|${String(ev.index)}`;
    if (ev.type === 'content_block_start' || ev.type === 'content_block_stop') {
      const prev = open.get(key);
      if (prev !== undefined) done.push(prev);
      open.delete(key);
      continue;
    }
    if (ev.delta === null || typeof ev.delta !== 'object') continue;
    for (const f of ['text', 'thinking', 'partial_json']) {
      const piece = ev.delta[f];
      if (typeof piece === 'string') open.set(key, (open.get(key) ?? '') + piece);
    }
  }
  return [...done, ...open.values()];
}

/**
 * 找出文本里残留的凭据和标识。text 是录制文件（JSONL）或其中的一段。流式分片的内容不逐片查，
 * 按内容块拼起来查，被拆开的 token 和邮箱也能报出。给了 accountValues（脱敏端有）时，先查这些真实值有没有残留。
 */
export function findSecrets(text: string, accountValues: readonly string[] = []): string[] {
  const found = scanText(withoutStreamPieces(text), accountValues);
  for (const piece of assembleStreamText(text)) found.push(...scanText(piece, accountValues));
  return [...new Set(found)];
}

/**
 * 把录制里流式分片的内容清空，其余照旧（决策 15）：分片以拼起来的整段为准（assembleStreamText），
 * 单看一片时，切开的驼峰词会被误报成 token。清空的范围和 assembleStreamText 拼接的一致。
 */
function withoutStreamPieces(text: string): string {
  return text
    .split('\n')
    .map((raw) => {
      try {
        const rec = JSON.parse(raw) as { line?: unknown };
        if (typeof rec.line !== 'string') return raw;
        const line = JSON.parse(rec.line) as { event?: { type?: unknown; delta?: Record<string, unknown> } };
        // assembleStreamText 不拼 content_block_start/stop 的内容，这里也不清空，留给逐条扫描。
        if (line.event?.type === 'content_block_start' || line.event?.type === 'content_block_stop') return raw;
        const delta = line.event?.delta;
        if (delta === null || typeof delta !== 'object') return raw;
        let changed = false;
        for (const f of ['text', 'thinking', 'partial_json']) {
          if (typeof delta[f] === 'string') {
            delta[f] = '';
            changed = true;
          }
        }
        return changed ? JSON.stringify({ ...rec, line: JSON.stringify(line) }) : raw;
      } catch {
        return raw;
      }
    })
    .join('\n');
}
