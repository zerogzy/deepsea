// 管理端的统一日志函数（design.md 决策 11）。
//
// 每条日志是一行 JSON：{"time":"<ISO 时间>","level":"info|warn|error","event":"<事件名>", ...字段}。
// 输出前删掉名字像凭据的字段（token、authorization、password、secret、cookie、key 等，不分大小写，
// 嵌套对象里的也删），所以调用方即使误把这些字段传进来也不会写出去。帧内容不进日志。
// 留下的每个字符串值再过一遍审计的两条打码规则（audit/redact.ts 的 redactText，p2-manager design.md 决策 11 的第二道防线）。
import { redactText } from './audit/redact.ts';
//
// 网关写的事件（场景测试按 event 名查找）：
//   auth_failed    鉴权失败：remote（来源地址）、path（接入路径 /agent 或 /client）
//   agent_online   中转端上线：agentId
//   agent_offline  中转端离线：agentId
//   agent_replaced 同一台中转端的新连接替换旧连接：agentId
//   client_connected / client_disconnected：cid、client（配置里的名字）
//   rate_limited / client_resumed 使用端超限暂停读取、恢复：cid、path、kind（'frames' 或 'bytes'）
//   agent_paused / agent_resumed 中转端超限暂停读取、恢复：agentId、kind
//   agent_congested / agent_uncongested 中转端连接积压达到高水位、降到低水位以下：agentId
//   client_flow    向中转端发了 client_flow：cid、paused
//   frame_dropped  丢弃的帧：path、reason（解码给出的简短原因，不含帧内容）
//   frame_too_large 改写后超过转发上限没有转发：path、what（'request'|'response'|'event'）
//   connection_closed_oversize 收到超过帧大小上限的帧，关闭发送方连接：path
//   too_many_connections 使用端并发连接数已到上限，新连接的握手回 429：client（配置里的名字）、path
//   send_buffer_full 发送积压超过上限，断开这条连接：path，使用端连接加 cid，中转端连接加 agentId
//   internal_error 处理帧时的未预料异常：path、errorName（只记异常类型名，不记 message 和堆栈）

export type LogLevel = 'info' | 'warn' | 'error';

/** 日志的去向：收到一整行（不带换行符）。默认写到 stderr。 */
export type LogSink = (line: string) => void;

export interface Logger {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

/** 名字像凭据的字段。按字段名匹配，不分大小写。 */
const SECRET_FIELD = /token|authorization|password|passwd|secret|cookie|credential|(?:^|_)key$|privatekey|apikey/i;

function scrub(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return redactText(value);
  if (typeof value !== 'object' || value === null) return value;
  if (depth > 8) return '[nested]';
  if (Array.isArray(value)) return value.map((v) => scrub(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_FIELD.test(k)) continue;
    out[k] = scrub(v, depth + 1);
  }
  return out;
}

/** 去掉名字像凭据的字段后的副本（导出给单元测试）。 */
export function redactFields(fields: Record<string, unknown>): Record<string, unknown> {
  return scrub(fields, 0) as Record<string, unknown>;
}

export function createLogger(sink: LogSink = (line) => process.stderr.write(`${line}\n`)): Logger {
  const write = (level: LogLevel, event: string, fields?: Record<string, unknown>): void => {
    const safe = fields === undefined ? {} : redactFields(fields);
    // time、level、event 放在后面覆盖，调用方传同名字段也改不掉
    let line: string;
    try {
      line = JSON.stringify({ ...safe, time: new Date().toISOString(), level, event });
    } catch {
      line = JSON.stringify({ time: new Date().toISOString(), level, event, note: 'unserializable fields' });
    }
    sink(line);
  };
  return {
    info: (e, f) => write('info', e, f),
    warn: (e, f) => write('warn', e, f),
    error: (e, f) => write('error', e, f),
  };
}
