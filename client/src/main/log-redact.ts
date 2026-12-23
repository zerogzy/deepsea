// 日志脱敏层（p1c design.md 决策 3）：主进程写的日志都先过这里，把已知秘密（客户端 token 等）的原文换掉。
// 先按已知的真实秘密精确替换（lessons「脱敏先按已知的真实秘密精确替换」），不靠格式猜。
// 日志是一段一段写出去的，秘密可能被切在两次写入之间：writer 把末尾「可能是某个秘密开头」的一段留下，
// 和下一次写入拼起来再判断；flush 时写出留下的部分。

export const REDACTED = '[REDACTED]';

export interface LogWriter {
  write(chunk: string): void;
  flush(): void;
}

export interface Redactor {
  addSecret(value: string): void;
  redact(text: string): string;
  writer(sink: (text: string) => void): LogWriter;
}

export function createRedactor(): Redactor {
  const secrets = new Set<string>();

  const redact = (text: string): string => {
    let out = String(text);
    // 长的先换：一个秘密包含另一个时，不会只换掉里面那一段
    for (const s of [...secrets].sort((a, b) => b.length - a.length)) out = out.split(s).join(REDACTED);
    return out;
  };

  // text 末尾最长的一段，它是某个秘密的开头（但不是整个秘密）；没有就是 0
  const heldLength = (text: string): number => {
    let best = 0;
    for (const s of secrets) {
      for (let k = Math.min(s.length - 1, text.length); k > best; k--) {
        if (text.endsWith(s.slice(0, k))) { best = k; break; }
      }
    }
    return best;
  };

  return {
    addSecret(value: string) {
      if (typeof value === 'string' && value !== '') secrets.add(value);
    },
    redact,
    writer(sink) {
      let held = '';
      return {
        write(chunk: string) {
          const text = redact(held + String(chunk));
          const k = heldLength(text);
          held = k > 0 ? text.slice(text.length - k) : '';
          const out = k > 0 ? text.slice(0, text.length - k) : text;
          if (out !== '') sink(out);
        },
        flush() {
          if (held !== '') sink(held);
          held = '';
        },
      };
    },
  };
}
