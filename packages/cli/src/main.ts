// 命令行客户端 moor（规格 cli-client，design.md 决策 14）。
//
// 用法：
//   node packages/cli/src/main.ts chat [--session <sid>] [--cwd <目录>] [--model <模型>] [连接选项]
//   node packages/cli/src/main.ts exec [连接选项] -- <命令和参数...>
//   node packages/cli/src/main.ts sessions [连接选项]
// 连接选项：--url <wss://主机:端口/client>（或环境变量 MOOR_URL）、--ca <CA 证书文件>（或 MOOR_CA）、
//   --token-file <文件>（或 MOOR_TOKEN 直接给 token）。两者都有时 --token-file 优先。
//   没有 --token 之类从命令行传 token 的选项；出现 --token 按参数错误处理。也没有关闭证书校验的选项。
//
// 输出约定（场景测试按这些判断）：
// - 标准输出只放内容：chat 的回复文字和结束标记、exec 的远端标准输出、sessions 的列表。
// - 提示和错误都写标准错误，每条一行，以 "moor: " 开头。不出现 token。
//   - 缺少 token：            moor: missing token (set MOOR_TOKEN or use --token-file)
//   - 鉴权失败：              moor: authentication failed
//   - 断线（之后自动重连）：  moor: disconnected, reconnecting
//   - 重连成功：              moor: reconnected
//   - 有事件丢失（STREAM_GAP）：moor: events lost, resuming from seq <oldestSeq>
//   - 中转端离线 / 恢复：     moor: agent offline / moor: agent online
//   - chat 开了新会话或接上会话后：moor: session <sid>
// - 退出码：参数错误、缺少 token、配置文件读不出来为 2；鉴权失败、连接失败、RPC 失败为 1；
//   exec 为远端命令的退出码（远端被信号结束或超时为 1，并在标准错误说明）；正常结束为 0。
//
// chat：
// - 不带 --session 时调 session.open（可带 --cwd、--model）开新会话；带 --session 时接上已有会话。
//   然后以 afterSeq 0 订阅（接上已有会话时先显示保留范围内的历史），再逐行读标准输入，每行非空的输入
//   作为一条用户消息 session.send（content 为这行文字）。
// - 显示：收到 content_block_delta 的 text_delta 就把文字立即写到标准输出（不加换行）；按消息 ID 记下
//   已经显示过增量的消息，完整的 assistant 消息到来时，这条消息的增量没显示过（例如补发从消息中间开始、
//   拿不到开头）才改为显示它的文字。读到 result 时（必要时先换行）输出一行结束标记 "[end]"。
//   工具调用等非文本内容不显示。
// - 回复进行中收到 Ctrl+C（SIGINT）：调 session.interrupt，
//   不退出，这一轮以 result 结束后照常输出 "[end]"，回到等待输入。没有进行中的轮次时收到 Ctrl+C：
//   退出码 0 退出，不关闭会话。会话还没开好、订阅还没就绪时按 Ctrl+C 同样按空闲处理，以 0 退出。
// - "回复进行中"按事件流判断，不按本地发出的条数（会话可能由别的连接发起、或接上时正在回复）：
//   本连接发出消息、或收到 stream_event / assistant / user 事件后为进行中；读到 result 或会话结束事件后不再
//   进行中。带 --session 接上时，session.list 里这个会话为 running 也算进行中，这时回放历史里序号不大于
//   list 给的 lastSeq 的 result 属于之前的轮次，不结束它。下一行输入等进行中的轮次结束后才发出。
// - 标准输入结束（EOF）：等当前轮次结束后以 0 退出，不关闭会话。
// - 断线、STREAM_GAP、中转端离线和恢复按上面的提示输出，订阅由 client-core 自动接续，显示不重复、不缺失
//   （STREAM_GAP 丢失的部分除外）。
//
// 终端输出的过滤（design.md 决策 14，sanitize.ts）：服务端给的字符串（错误信息、结束原因、信号名）写进 `moor:`
//   提示行之前去掉所有控制字符（含换行）；回复文字去掉 \n、\t 以外的控制字符；exec 的远端输出原样输出。
//
// exec：把 -- 之后的参数用空格连接成一条命令，调 exec RPC。远端标准输出原样写到本地标准输出，
//   远端标准错误原样写到本地标准错误；输出被截短时标准错误多一行 "moor: output truncated"。
//
// sessions：调 session.list，每个会话一行写到标准输出："<sid>\t<state>\t<lastSeq>"，没有表头。
import { createInterface } from 'node:readline';
import process from 'node:process';
import { EXEC_MAX_TIMEOUT_MS } from '@moor/protocol';
import { ClientError, RpcCallError, createClient } from '@moor/client-core';
import type { MoorClient } from '@moor/client-core';
import { USAGE, UsageError, parseCliArgs, resolveConnection } from './args.ts';
import type { Command, Connection } from './args.ts';
import { ReplyRenderer } from './render.ts';
import { cleanLine } from './sanitize.ts';

const CONNECT_TIMEOUT_MS = 30_000;

function say(text: string): void {
  process.stderr.write(`moor: ${text}\n`);
}

/** 失败的说明：只用错误码和固定文字，不带 token。 */
function describe(err: unknown): string {
  if (err instanceof RpcCallError) return `${err.code}: ${cleanLine(err.message)}`;
  if (err instanceof ClientError) {
    return err.kind === 'auth_failed' ? 'authentication failed' : err.kind === 'timeout' ? 'request timed out' : err.kind;
  }
  return 'unexpected error';
}

/** 连上管理端，并把连接状态的变化打印成提示。鉴权失败时打印并失败。 */
async function connect(conn: Connection): Promise<MoorClient> {
  const client = createClient({ url: conn.url, ca: conn.ca, token: conn.token });
  let down = false;
  client.onStatus((s) => {
    if (s.type === 'disconnected' && !down) {
      down = true;
      say('disconnected, reconnecting');
    } else if (s.type === 'connected' && s.reconnect) {
      down = false;
      say('reconnected');
    } else if (s.type === 'auth_failed') {
      say('authentication failed');
    } else if (s.type === 'agent_status') {
      say(s.online ? 'agent online' : 'agent offline');
    }
  });
  try {
    await client.waitConnected(CONNECT_TIMEOUT_MS);
  } catch (err) {
    await client.close();
    // 鉴权失败已经由状态监听打印过
    if (!(err instanceof ClientError && err.kind === 'auth_failed')) say(`cannot connect: ${describe(err)}`);
    throw err;
  }
  return client;
}

async function runSessions(client: MoorClient): Promise<number> {
  const { sessions } = await client.call('session.list', {});
  for (const s of sessions) process.stdout.write(`${s.sid}\t${s.state}\t${s.lastSeq}\n`);
  return 0;
}

async function runExec(client: MoorClient, command: string): Promise<number> {
  const r = await client.call('exec', { command }, { timeoutMs: EXEC_MAX_TIMEOUT_MS + 30_000 });
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  if (r.truncated) say('output truncated');
  if (r.timedOut) {
    say('command timed out');
    return 1;
  }
  if (r.exitCode === null) {
    say(`command terminated by ${r.signal === null ? 'signal' : cleanLine(r.signal)}`);
    return 1;
  }
  return r.exitCode;
}

function runChat(client: MoorClient, cmd: Extract<Command, { kind: 'chat' }>): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    let sid: string;
    /** 有进行中的轮次（见文件头）。 */
    let turnActive = false;
    /** 接上时会话正在回复：序号不大于它的 result 属于之前的轮次。 */
    let runningAfterSeq = 0;
    let inputEnded = false;
    let ended = false;
    let finished = false;
    /** 会话已开、订阅已就绪，可以发消息了。 */
    let started = false;
    const lines: string[] = [];
    const renderer = new ReplyRenderer((t) => process.stdout.write(t));
    const rl = createInterface({ input: process.stdin, terminal: process.stdin.isTTY === true });
    // 会话期间 token 失效（鉴权失败不重连）：没法继续了
    const offStatus = client.onStatus((s) => {
      if (s.type === 'auth_failed') finish(1);
    });

    const finish = (code: number): void => {
      if (finished) return;
      finished = true;
      process.off('SIGINT', onSigint);
      offStatus();
      rl.close();
      process.stdin.destroy();
      resolve(code);
    };

    const pump = (): void => {
      if (finished || !started || turnActive) return;
      const line = lines.shift();
      if (line === undefined) {
        if (inputEnded) finish(0);
        return;
      }
      if (ended) {
        say('session has ended');
        pump();
        return;
      }
      turnActive = true;
      client
        .call('session.send', { sid, message: { type: 'user', message: { role: 'user', content: line } } })
        .catch((err: unknown) => {
          say(`send failed: ${describe(err)}`);
          turnActive = false;
          pump();
        });
    };

    function onSigint(): void {
      if (turnActive) {
        client.call('session.interrupt', { sid }).catch((err: unknown) => say(`interrupt failed: ${describe(err)}`));
        return;
      }
      // 空闲：退出，不关闭会话
      finish(0);
    }

    const start = async (): Promise<void> => {
      if (cmd.session === undefined) {
        sid = (await client.call('session.open', { ...(cmd.cwd === undefined ? {} : { cwd: cmd.cwd }), ...(cmd.model === undefined ? {} : { model: cmd.model }) })).sid;
        if (finished) return;
      } else {
        sid = cmd.session;
        // 接上时会话可能正在回复（还没有事件能看出来）
        const { sessions } = await client.call('session.list', {});
        if (finished) return;
        const listed = sessions.find((s) => s.sid === sid);
        if (listed?.state === 'running') {
          turnActive = true;
          runningAfterSeq = listed.lastSeq;
        }
      }
      say(`session ${sid}`);
      const sub = client.subscribe(sid, 0, {
        onEvent: (seq, msg) => {
          if (msg['type'] === 'moor_session_state' && msg['state'] === 'ended') {
            ended = true;
            turnActive = false;
            say(`session ended (${typeof msg['reason'] === 'string' ? cleanLine(msg['reason']) : 'unknown'})`);
            pump();
            return;
          }
          const type = msg['type'];
          if (type === 'stream_event' || type === 'assistant' || type === 'user') turnActive = true;
          if (renderer.handle(msg).turnEnded && seq > runningAfterSeq) {
            turnActive = false;
            pump();
          }
        },
        onGap: (oldestSeq) => {
          renderer.gap();
          say(`events lost, resuming from seq ${oldestSeq}`);
        },
        onError: (err) => {
          // 首次订阅失败由 ready 失败、main 统一打印一次；断线、中转端离线时的订阅失败由 client-core 在重连或上线后重试
          if (!started) return;
          if (!(err instanceof ClientError && err.kind === 'disconnected') && !(err instanceof RpcCallError && err.code === 'AGENT_OFFLINE')) {
            say(`subscribe failed: ${describe(err)}`);
          }
        },
      });
      await sub.ready;
      if (finished) return;
      started = true;
      pump();
    };
    // 一开始就接管 Ctrl+C：否则非终端输入时进程被信号直接结束，终端输入时 readline 只暂停读取、没有反应
    process.on('SIGINT', onSigint);
    rl.on('SIGINT', onSigint);
    // readline 一创建就开始读：先登记，会话就绪之前读到的行先排队
    rl.on('line', (line) => {
      if (line.trim() === '') return;
      lines.push(line);
      pump();
    });
    rl.on('close', () => {
      inputEnded = true;
      pump();
    });
    start().catch((err: unknown) => {
      // 已经因为 Ctrl+C、鉴权失败等结束的，之后的失败不再上报
      if (finished) return;
      finished = true;
      process.off('SIGINT', onSigint);
      offStatus();
      rl.close();
      process.stdin.destroy();
      reject(err);
    });
  });
}

async function main(): Promise<void> {
  process.exitCode = 1;
  let args;
  let conn: Connection;
  try {
    args = parseCliArgs(process.argv.slice(2));
    conn = resolveConnection(args, process.env);
  } catch (err) {
    say(err instanceof UsageError ? err.message : 'invalid arguments');
    if (!(err instanceof UsageError && err.message.startsWith('missing token'))) process.stderr.write(`${USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  let client: MoorClient;
  try {
    client = await connect(conn);
  } catch {
    process.exitCode = 1;
    return;
  }
  let code = 1;
  try {
    const cmd = args.command;
    if (cmd.kind === 'sessions') code = await runSessions(client);
    else if (cmd.kind === 'exec') code = await runExec(client, cmd.command);
    else code = await runChat(client, cmd);
  } catch (err) {
    say(describe(err));
    code = 1;
  } finally {
    await client.close();
  }
  process.exitCode = code;
}

setImmediate(() => void main());
