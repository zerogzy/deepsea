// 日志脱敏层（p1c design.md 决策 3；p2-manager design.md 决策 17）：主进程写的日志都先过这里。
// - 第一层：按已知的真实秘密精确替换（lessons「脱敏先按已知的真实秘密精确替换」）：这次登录的密码、记住登录的凭据、
//   每张票据，由 addSecret 登记；票据过期后由 removeSecret 移出（集合不随重连一直涨）；
// - 第二层：格式规则，`deepsea_rt_`、`deepsea_tk_` 开头的串（记住登录的凭据、连接票据）整段换掉，兜住没登记到的。
// 日志是一段一段写出去的，秘密可能被切在两次写入之间：writer 把末尾「可能是某个秘密开头」的一段留下（已知秘密的开头，
// 或格式规则能接上的 deepsea_ 前缀），和下一次写入拼起来再判断；flush 时写出留下的部分（照样过两层）。

export const REDACTED = '[REDACTED]';

/** 格式规则：deepsea_rt_ / deepsea_tk_ 加上 base64url 字符。 */
const FORMAT_RE = /deepsea_(?:rt|tk)_[A-Za-z0-9_-]*/g;
/** 格式规则认的两个前缀。 */
const FORMAT_PREFIXES = ['deepsea_rt_', 'deepsea_tk_'];
/** 末尾是完整前缀加 base64url 字符：下一次写入可能接着写这个凭据。 */
const FORMAT_TAIL_RE = /deepsea_(?:rt|tk)_[A-Za-z0-9_-]*$/;
/** 末尾最多留这么长等下一次写入（凭据和票据是前缀 11 个字符加 43 个 base64url 字符）；更长的照样写出（已整段替换）。 */
const MAX_FORMAT_HOLD = 128;

export interface LogWriter {
  write(chunk: string): void;
  flush(): void;
}

export interface Redactor {
  addSecret(value: string): void;
  /** 不再按它精确替换（过期的票据，第 1 轮审查 D5）；格式规则照样兜底。 */
  removeSecret(value: string): void;
  redact(text: string): string;
  writer(sink: (text: string) => void): LogWriter;
}

const redactFormat = (text: string): string => text.replace(FORMAT_RE, REDACTED);

export function createRedactor(): Redactor {
  const secrets = new Set<string>();

  const redactExact = (text: string): string => {
    let out = String(text);
    // 长的先换：一个秘密包含另一个时，不会只换掉里面那一段
    for (const s of [...secrets].sort((a, b) => b.length - a.length)) out = out.split(s).join(REDACTED);
    return out;
  };

  // text 末尾最长的一段，它是某个已知秘密的开头（但不是整个秘密）；没有就是 0
  const heldLength = (text: string): number => {
    let best = 0;
    for (const s of secrets) {
      for (let k = Math.min(s.length - 1, text.length); k > best; k--) {
        if (text.endsWith(s.slice(0, k))) { best = k; break; }
      }
    }
    return best;
  };

  // 末尾可能接成格式规则匹配的一段的长度：完整前缀加 base64url 字符，或者某个前缀的开头几个字符（切在前缀中间，
  // 从 1 个字符到少 1 个字符的每一种长度都算；按前缀表算，不逐字符手写，前缀改了不会漏）
  const formatTail = (text: string): number => {
    const m = FORMAT_TAIL_RE.exec(text);
    if (m !== null) return m[0].length > MAX_FORMAT_HOLD ? 0 : m[0].length;
    for (let k = Math.min(text.length, Math.max(...FORMAT_PREFIXES.map((p) => p.length)) - 1); k > 0; k--) {
      if (FORMAT_PREFIXES.some((p) => k < p.length && text.endsWith(p.slice(0, k)))) return k;
    }
    return 0;
  };

  return {
    addSecret(value: string) {
      if (typeof value === 'string' && value !== '') secrets.add(value);
    },
    removeSecret(value: string) {
      secrets.delete(value);
    },
    redact: (text: string) => redactFormat(redactExact(text)),
    writer(sink) {
      let held = '';
      return {
        write(chunk: string) {
          const text = redactExact(held + String(chunk));
          const k = Math.max(heldLength(text), formatTail(text));
          held = k > 0 ? text.slice(text.length - k) : '';
          const out = redactFormat(k > 0 ? text.slice(0, text.length - k) : text);
          if (out !== '') sink(out);
        },
        flush() {
          if (held !== '') sink(redactFormat(held));
          held = '';
        },
      };
    },
  };
}
