// 录制文件脱敏（design.md 决策 15）。scripts/redact-recording.ts 用它处理录下的原始文件，
// 2.6 的扫描测试用 findSecrets 检查已提交的录制文件。
//
// 替换规则（同一个文件里同一个值换成同一个占位符，回放时前后引用的 ID 仍然对得上）：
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
//   - 账号字段（email、organization 等键）和秘密字段（键名以 token、apiKey、secret、password、authorization、
//     cookie、credential、ticket 等结尾）的字符串值 → redacted，不看格式；数组元素沿用父键
//   - 文本里 NAME=value、Name: value 形式、名字以秘密词结尾的值 → redacted
//   - `Bearer `、`Basic ` 后面的内容 → REDACTED
//   - 键名按同样的规则替换（有的对象以 tool_use ID 作键）
//   - 账号配置（用户决定不进仓库）：commands、skills、plugins、mcp_servers、agents、slash_commands
//     这几个键的数组清空；tools 里 mcp__ 开头的工具（来自账号连接器）去掉；utilization 的数值换成 0；
//     credential_expires_at 换成固定值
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

/**
 * 账号信息字段：值整个换掉，不管格式。键名比较时忽略大小写和下划线。
 * 不含 displayName：初始化响应的模型列表也用这个键，那是模型名；账号对象里没有这个字段。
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
  'apikey',
  'secret',
  'password',
  'passwd',
  'passphrase',
  'authorization',
  'cookie',
  'credential',
  'credentials',
  'privatekey',
  'sessionkey',
  'accesskey',
  'ticket',
];

const normalizeKey = (k: string): string => k.toLowerCase().replace(/[_-]/g, '');
const isSecretKey = (k: string): boolean => {
  const n = normalizeKey(k);
  return n === 'auth' || SECRET_KEY_SUFFIXES.some((suffix) => n.endsWith(suffix));
};
const isWholeValueKey = (k: string): boolean => ACCOUNT_KEYS.has(normalizeKey(k)) || isSecretKey(k);

/**
 * 文本里的赋值形式：NAME=value、Name: value、"name":"value"，名字以秘密词结尾时把值换掉。
 * 值是纯数字（max_tokens=4096）、已经是占位符、或是 Bearer/Basic（由下面的规则处理）时不动。
 */
const SECRET_ASSIGNMENT =
  /\b([A-Za-z0-9_-]*?(?:token|api[_-]?key|secret|passw(?:or)?d|passphrase|authorization|cookie|credentials?|private[_-]?key|session[_-]?key|access[_-]?key|ticket))(["']?\s*[:=]\s*["']?)(?!(?:Bearer|Basic)\b)([^\s"',;&]+)/gi;
const BEARER = /\b((?:Bearer|Basic)\s+)[^\s"']+/g;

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

export class Redactor {
  private readonly emails = new Map<string, string>();
  private readonly uuids = new Map<string, string>();
  private readonly tokens = new Map<string, string>();

  private mapped(map: Map<string, string>, key: string, make: (n: number) => string): string {
    let v = map.get(key);
    if (v === undefined) {
      v = make(map.size + 1);
      map.set(key, v);
    }
    return v;
  }

  /** 替换一段文本里的邮箱、UUID 和形似 token 的字符串。 */
  text(s: string): string {
    return s
      .replace(BEARER, (_m, head: string) => `${head}REDACTED`)
      .replace(SECRET_ASSIGNMENT, (m, name: string, sep: string, value: string) =>
        /^[0-9]+$/.test(value) || /^(?:redacted|REDACTED)/.test(value) ? m : `${name}${sep}redacted`,
      )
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
      if (key === 'utilization' && typeof v === 'number') return 0;
      if (key === 'credential_expires_at' && typeof v === 'string') return FIXED_CREDENTIAL_EXPIRY;
    }
    if (typeof v === 'string') {
      return key !== undefined && isWholeValueKey(key) ? 'redacted' : this.text(v);
    }
    // 数组元素沿用父键：{"password": ["…"]} 的元素同样整个换掉。
    if (Array.isArray(v)) return v.map((e) => this.value(e, key));
    if (v !== null && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, e] of Object.entries(v)) out[this.text(k)] = this.value(e, k);
      return out;
    }
    return v;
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

/** 脱敏整个录制文件（JSONL）。每条记录的 line 字段按 stdio 内容处理，其余字段按 JSON 值处理。 */
export function redactRecording(jsonl: string): string {
  const r = new Redactor();
  const out: string[] = [];
  for (const raw of jsonl.split('\n')) {
    if (raw.trim() === '') continue;
    const rec = JSON.parse(raw) as Record<string, unknown>;
    const next: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      next[k] = k === 'line' && typeof v === 'string' ? r.line(v) : r.value(v, k);
    }
    out.push(JSON.stringify(next));
  }
  return out.length === 0 ? '' : `${out.join('\n')}\n`;
}

/** 已知的凭据开头：Anthropic 的 key 和 OAuth token、JWT。 */
const KNOWN_SECRET_PREFIX = /(?:sk-ant-|oat01-|eyJ[A-Za-z0-9_-]{8,})[A-Za-z0-9._-]*/g;
/** 紧挨着占位符、用 + / = 连着的残片：说明一个 base64 只被替换了一部分。 */
const PLACEHOLDER_FRAGMENT = /[A-Za-z0-9+/]{4,}[+/]REDACTED_\d+|REDACTED_\d+[+/=][A-Za-z0-9+/=]{4,}/g;
/** Bearer、Basic 后面不是占位符的内容。 */
const BEARER_LEFTOVER = /\b(?:Bearer|Basic)\s+(?!REDACTED\b)[^\s"'\\]+/g;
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
const SCAN_SECRET_KEY = /token|secret|passw|api_?key|credential|cookie|auth|ticket|private_?key|access_?key|session_?key/i;

/** 秘密键名下可以不报的值：已是占位符、太短、纯数字、时间戳。 */
function isHarmlessSecretValue(v: string): boolean {
  return v === 'redacted' || v.length < 8 || /^[0-9.]+$/.test(v) || /^\d{4}-\d{2}-\d{2}T[\d:.]+Z?$/.test(v);
}

/**
 * 解析 JSON，找出秘密键名下没有换掉的字符串值。以 { 或 [ 开头的字符串值（记录的 line、
 * 工具结果里 cat 出来的文件等）也尝试当 JSON 解析，逐层往下找。
 */
function secretFieldValues(text: string): string[] {
  const found: string[] = [];
  const walk = (v: unknown, key?: string): void => {
    if (typeof v === 'string') {
      if (key !== undefined && SCAN_SECRET_KEY.test(key) && !isHarmlessSecretValue(v)) found.push(v);
      if (/^\s*[[{]/.test(v)) {
        try {
          walk(JSON.parse(v));
        } catch {
          // 不是 JSON，只按文本扫描。
        }
      }
      return;
    }
    if (Array.isArray(v)) v.forEach((e) => walk(e, key));
    else if (v !== null && typeof v === 'object') for (const [k, e] of Object.entries(v)) walk(e, k);
  };
  for (const l of text.split('\n')) {
    try {
      walk(JSON.parse(l));
    } catch {
      // 不是 JSON 的行只按文本扫描。
    }
  }
  return found;
}

/**
 * 找出文本里残留的凭据和标识。宁可多报：扫描已提交的录制文件时，报出来的都要人看一眼。
 * 除了和脱敏共用的邮箱、UUID、形似 token 的规则，另有几条脱敏不用的规则作为兜底，脱敏漏掉的不会因为规则相同而一起漏掉：
 * 已知的凭据开头、Bearer 后的内容、标准 base64、秘密键名下没有换掉的值。
 */
export function findSecrets(text: string): string[] {
  const found: string[] = [];
  for (const m of text.matchAll(EMAIL)) found.push(m[0]);
  for (const m of text.matchAll(UUID)) if (!PLACEHOLDER_UUID.test(m[0])) found.push(m[0]);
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
  return [...new Set(found)];
}
