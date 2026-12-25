// 场景测试（单元层）：desktop-client「凭据不进日志和数据文件」里脱敏层的判定（tasks 15.0 的 T3，p1c design.md 决策 3）。
// 放在单元层：判定是纯函数，不需要启动应用；"登录、添加 MCP 后日志和数据目录里找不到"在 secrets.ui.test.ts（界面层）。
//
// 接口按 tasks 15.0 定的（实现之前 tsc 也要能过，所以动态加载 client/src/main/log-redact.ts，按 LogRedactApi 调用）：
// - createRedactor() 返回 { addSecret(value), redact(text), writer(sink) }；
// - redact(text) 把已知秘密的原文替换成 [REDACTED]；
// - writer(sink) 返回 { write(chunk), flush() }：write 把末尾可能是某个秘密开头的一段留到下一次写入再判断，
//   flush 写出留下的部分。sink 是接收脱敏后文字的函数（假设：(text: string) => void）。
// 秘密都是假的。
import { expect, test } from 'vitest';

interface LogWriter {
  write(chunk: string): void;
  flush(): void;
}

interface Redactor {
  addSecret(value: string): void;
  redact(text: string): string;
  writer(sink: (text: string) => void): LogWriter;
}

interface LogRedactApi {
  createRedactor(): Redactor;
}

const MODULE = new URL('../../../src/main/log-redact.ts', import.meta.url).href;

/** 加载 log-redact.ts（还没实现时这里抛"找不到模块"）。 */
async function logRedact(): Promise<LogRedactApi> {
  return (await import(/* @vite-ignore */ MODULE)) as LogRedactApi;
}

const REDACTED = '[REDACTED]';
const TOKEN = 'deepsea-test-token-plain';
const WRONG_TOKEN = 'deepsea-test-token-wrong';
const MCP_SECRET = 'deepsea-mcp-secret';

/** 建一个 writer，返回它和 sink 收到的各段。 */
function capture(r: Redactor): { w: LogWriter; chunks: string[] } {
  const chunks: string[] = [];
  return { w: r.writer((t) => chunks.push(t)), chunks };
}

test('凭据不进日志和数据文件 / 脱敏层：按已知 token 精确替换', async () => {
  const { createRedactor } = await logRedact();
  const r = createRedactor();
  r.addSecret(TOKEN);
  r.addSecret(WRONG_TOKEN);
  r.addSecret(MCP_SECRET);

  // 出现几次替换几次，前后文字不动
  expect(r.redact(`connect wss://localhost:1/client token=${TOKEN}; retry with ${TOKEN}\n`)).toBe(`connect wss://localhost:1/client token=${REDACTED}; retry with ${REDACTED}\n`);
  expect(r.redact(`auth failed for ${WRONG_TOKEN}`)).toBe(`auth failed for ${REDACTED}`);
  expect(r.redact(`{"env":{"API_KEY":"${MCP_SECRET}"}}`)).toBe(`{"env":{"API_KEY":"${REDACTED}"}}`);
  // 只差一个字符的不是这个秘密，原样保留
  expect(r.redact('deepsea-test-token-plai deepsea-test-token-plaim')).toBe('deepsea-test-token-plai deepsea-test-token-plaim');
  // 秘密里的字符按原文比较，不当正则
  const special = 'deepsea-test.sec+ret(1)';
  r.addSecret(special);
  expect(r.redact('deepsea-testXsecccret(1) deepsea-test.sec+ret(1)')).toBe(`deepsea-testXsecccret(1) ${REDACTED}`);
  // 没有加进来的串不替换
  expect(r.redact('deepsea-test-token-other')).toBe('deepsea-test-token-other');
});

test('凭据不进日志和数据文件 / 脱敏层：跨两次写入拼起来的 token 也被替换', async () => {
  const { createRedactor } = await logRedact();
  const r = createRedactor();
  r.addSecret(TOKEN);

  // 切在 token 中间的两次写入
  const cut = 'Authorization: Bearer deepsea-test-tok'.length;
  const line = `Authorization: Bearer ${TOKEN} rejected\n`;
  const a = capture(r);
  a.w.write(line.slice(0, cut));
  a.w.write(line.slice(cut));
  a.w.flush();
  expect(a.chunks.join('')).toBe(`Authorization: Bearer ${REDACTED} rejected\n`);
  // 写出的任何一段里都没有 token 的前半截
  for (const c of a.chunks) expect(c).not.toContain('deepsea-test-tok');

  // 切成三段，最后一段只是 token 的结尾，之后 flush
  const b = capture(r);
  b.w.write('x deepsea-');
  b.w.write('test-token-pl');
  b.w.write('ain');
  b.w.flush();
  expect(b.chunks.join('')).toBe(`x ${REDACTED}`);
  for (const c of b.chunks) expect(c).not.toContain('test-token');
});

test('凭据不进日志和数据文件 / 脱敏层：不含 token 的文字原样输出', async () => {
  const { createRedactor } = await logRedact();
  const r = createRedactor();
  r.addSecret(TOKEN);
  r.addSecret(MCP_SECRET);

  // 普通日志、中文、换行，以及末尾像是 token 开头但后面接不上的写入：flush 之后拼起来和输入一样
  const inputs = ['2026-12-23T00:00:00.000Z uncaughtException: Error: boom\n', '连接断开，正在重连 deepsea-', 'test-xyz\n', 'trailing deepsea-test-tok'];
  const c = capture(r);
  for (const s of inputs) c.w.write(s);
  c.w.flush();
  expect(c.chunks.join('')).toBe(inputs.join(''));

  // redact 对不含秘密的文字原样返回
  for (const s of inputs) expect(r.redact(s)).toBe(s);

  // 没有加任何秘密时同样原样
  const empty = createRedactor();
  const d = capture(empty);
  d.w.write('deepsea-test-token-plain is not registered\n');
  d.w.flush();
  expect(d.chunks.join('')).toBe('deepsea-test-token-plain is not registered\n');
});
