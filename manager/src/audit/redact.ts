// 凭据打码（p2-manager design.md 决策 11；规格 audit-log「凭据打码」）。
//
// 两条格式规则，依次替换：
//   deepsea_(at|rt|tk|as)_ 加 43 个 base64url 字符 → [已打码:deepsea]
//   sk-ant-<3 到 8 个小写字母><2 位数字>-<20 个以上 base64url 字符> → [已打码:claude]
//     （sk-ant-oat01-、sk-ant-ort01-、sk-ant-api03-、sk-ant-admin01- 等）
// 管理端手里没有大多数凭据的原文（只存哈希），审计只能按格式打码。日志模块对每个字符串字段过同样的规则，作第二道防线。
//
// mcp add-json 的 stdin（决策 10）：按 JSON 解析，env、headers 下的每个值换成 [已打码]，再序列化；解析不了的整段换成
// [无法解析，已省略]。确定是 JSON 的只按 JSON 值处理，不再交给文本规则（lessons「确定是 JSON 的字符串……」）——
// 但其余字符串值照样经过 redactDeep（写入时对整条记录做），所以 command 里的凭据格式仍会被打码。

export const DEEPSEA_TOKEN_PATTERN = /deepsea_(?:at|rt|tk|as)_[A-Za-z0-9_-]{43}/g;
export const CLAUDE_TOKEN_PATTERN = /sk-ant-[a-z]{3,8}[0-9]{2}-[A-Za-z0-9_-]{20,}/g;

export const DEEPSEA_MASK = '[已打码:deepsea]';
export const CLAUDE_MASK = '[已打码:claude]';
export const VALUE_MASK = '[已打码]';
export const UNPARSABLE_MASK = '[无法解析，已省略]';

/** 一段文本按两条规则打码。 */
export function redactText(text: string): string {
  if (!text.includes('deepsea_') && !text.includes('sk-ant-')) return text;
  return text.replace(DEEPSEA_TOKEN_PATTERN, DEEPSEA_MASK).replace(CLAUDE_TOKEN_PATTERN, CLAUDE_MASK);
}

/**
 * 截断后的文本末尾是凭据的开头部分（`deepsea_` 或 `sk-ant-` 起、一直到末尾都是凭据里能出现的字符）时，把这段换成
 * 打码标记：半截凭据不再匹配上面的格式规则，不换就会原样留下（第 1 轮审查 B10）。只在确实截断过的文本上调。
 */
export function redactTruncatedTail(text: string): string {
  if (!text.includes('deepsea_') && !text.includes('sk-ant-')) return text;
  return text.replace(/deepsea_[A-Za-z0-9_-]*$/, DEEPSEA_MASK).replace(/sk-ant-[A-Za-z0-9_-]*$/, CLAUDE_MASK);
}

/**
 * 遍历一个 JSON 值，所有字符串值和对象的键都打码，返回新值；不改原值。键打码后和已有的键撞名时，
 * 在后面加 `#2`、`#3`……直到不撞，值都留着（第 1 轮审查 B9）。
 */
export function redactDeep<T>(value: T): T {
  return walk(value) as T;
}

function walk(v: unknown): unknown {
  if (typeof v === 'string') return redactText(v);
  if (Array.isArray(v)) return v.map(walk);
  if (v !== null && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      const base = redactText(k);
      let key = base;
      for (let n = 2; Object.hasOwn(out, key); n++) key = `${base}#${n}`;
      out[key] = walk(x);
    }
    return out;
  }
  return v;
}

/** 命令行是否含 `mcp add-json`（中间可以有多个空白）。 */
export function isMcpAddJson(command: string): boolean {
  return /\bmcp\s+add-json\b/.test(command);
}

/** mcp add-json 的 stdin：env、headers 下每个值换成 [已打码]；不是 JSON 对象的整段换成 [无法解析，已省略]。 */
export function redactMcpStdin(stdin: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdin);
  } catch {
    return UNPARSABLE_MASK;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return UNPARSABLE_MASK;
  const o = { ...(parsed as Record<string, unknown>) };
  for (const key of ['env', 'headers']) {
    const sub = o[key];
    if (sub !== null && typeof sub === 'object' && !Array.isArray(sub)) {
      o[key] = Object.fromEntries(Object.keys(sub as Record<string, unknown>).map((k) => [k, VALUE_MASK]));
    } else if (sub !== undefined) {
      o[key] = VALUE_MASK;
    }
  }
  return JSON.stringify(o);
}
