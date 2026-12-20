// 录制文件脱敏（design.md 决策 15）。scripts/redact-recording.ts 用它处理录下的原始文件，
// 2.6 的扫描测试用 findSecrets 检查已提交的录制文件。
//
// 替换规则（同一个文件里同一个值换成同一个占位符，回放时前后引用的 ID 仍然对得上）：
//   - 邮箱                        → redacted-email-<n>
//   - UUID（会话 ID、组织 ID 等）   → 00000000-0000-4000-8000-<n，补足 12 位>
//   - 形似 token 的字符串：至少 24 个 [A-Za-z0-9_-] 且同时有字母和数字
//                                 → 保留 `msg_`、`toolu_`、`sk-` 这类前缀，其余换成 REDACTED_<n>
//   - 账号字段（email、organization、displayName 等键）的字符串值 → redacted
//
// 录制里 SDK 和 claude 之间的每一行通常是 JSON。先解析成对象，对每个字符串值做替换再重新编码，
// 不在编码后的文本上直接替换：那样会把 `\n` 这类转义的一半替换掉，弄坏 JSON。

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const UUID = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;
const TOKEN_RUN = /[A-Za-z0-9_-]{24,}/g;
const PLACEHOLDER_UUID = /^00000000-0000-4000-8000-\d{12}$/;
const TOKEN_PREFIX = /^[A-Za-z]{2,10}[_-]/;

/** 账号信息字段：值整个换掉，不管格式。键名比较时忽略大小写和下划线。 */
const ACCOUNT_KEYS = new Set([
  'email',
  'emailaddress',
  'organization',
  'organizationname',
  'orgname',
  'displayname',
  'accountname',
  'fullname',
]);

const normalizeKey = (k: string): string => k.toLowerCase().replace(/_/g, '');

function looksLikeToken(s: string): boolean {
  return /[A-Za-z]/.test(s) && /[0-9]/.test(s);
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
      .replace(EMAIL, (m) => this.mapped(this.emails, m.toLowerCase(), (n) => `redacted-email-${n}`))
      .replace(UUID, (m) =>
        PLACEHOLDER_UUID.test(m)
          ? m
          : this.mapped(this.uuids, m.toLowerCase(), (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`),
      )
      .replace(TOKEN_RUN, (m) => {
        if (!looksLikeToken(m) || PLACEHOLDER_UUID.test(m)) return m;
        const prefix = TOKEN_PREFIX.exec(m)?.[0] ?? '';
        return this.mapped(this.tokens, m, (n) => `${prefix}REDACTED_${n}`);
      });
  }

  /** 递归处理 JSON 值：字符串做文本替换，账号字段的字符串值整个换掉。键名不改。 */
  value(v: unknown, key?: string): unknown {
    if (typeof v === 'string') {
      return key !== undefined && ACCOUNT_KEYS.has(normalizeKey(key)) ? 'redacted' : this.text(v);
    }
    if (Array.isArray(v)) return v.map((e) => this.value(e));
    if (v !== null && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, e] of Object.entries(v)) out[k] = this.value(e, k);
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

/**
 * 找出文本里残留的邮箱、非占位的 UUID 和形似 token 的字符串。
 * 在原始文本上扫描（不解析 JSON），宁可多报：扫描已提交的录制文件时，报出来的都要人看一眼。
 */
export function findSecrets(text: string): string[] {
  const found: string[] = [];
  for (const m of text.matchAll(EMAIL)) found.push(m[0]);
  for (const m of text.matchAll(UUID)) if (!PLACEHOLDER_UUID.test(m[0])) found.push(m[0]);
  for (const m of text.matchAll(TOKEN_RUN)) if (looksLikeToken(m[0])) found.push(m[0]);
  return found;
}
