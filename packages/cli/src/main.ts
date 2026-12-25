// 命令行客户端 deepsea（规格 cli-client，design.md 决策 14）。
//
// 用法：
//   node packages/cli/src/main.ts chat [--session <sid> | --resume <对话 ID>] [--cwd <目录>] [--model <模型>]
//                                      [--permission-mode <模式>] [--effort <级别>] [连接选项]
//   node packages/cli/src/main.ts exec [--stream] [连接选项] -- <命令和参数...>
//   node packages/cli/src/main.ts sessions [连接选项]
//   node packages/cli/src/main.ts upload [--overwrite] [连接选项] <本地文件> <远端路径>
//   node packages/cli/src/main.ts download [--overwrite] [连接选项] <远端路径> [<本地路径>]
//   node packages/cli/src/main.ts ls [连接选项] <远端路径>
// 连接选项：--url <wss://主机:端口/client>（或环境变量 DEEPSEA_URL）、--ca <CA 证书文件>（或 DEEPSEA_CA）、
//   --token-file <文件>（或 DEEPSEA_TOKEN 直接给 token）。两者都有时 --token-file 优先。
//   没有 --token 之类从命令行传 token 的选项；出现 --token 按参数错误处理。也没有关闭证书校验的选项。
//
// 输出约定（场景测试按这些判断）：
// - 标准输出只放内容：chat 的回复文字和结束标记、exec 的远端标准输出、sessions 的列表、ls 的条目。
// - 提示和错误都写标准错误，每条一行，以 "deepsea: " 开头。不出现 token。
//   - 缺少 token：            deepsea: missing token (set DEEPSEA_TOKEN or use --token-file)
//   - 鉴权失败：              deepsea: authentication failed
//   - 断线（之后自动重连）：  deepsea: disconnected, reconnecting
//   - 重连成功：              deepsea: reconnected
//   - 有事件丢失（STREAM_GAP，或收到当前会话的 subscription_lost）：deepsea: events lost, resuming from seq <oldestSeq>
//   - 中转端离线 / 恢复：     deepsea: agent offline / deepsea: agent online
//   - chat 开了新会话或接上会话后：deepsea: session <sid> conversation <claudeSessionId>；接上已有会话时
//     （--session，或 --resume 的对话已经有未结束的会话）末尾加 " (attached)"（p1a design.md 决策 10）
//   - 会话休眠：              deepsea: session dormant (<reason>)
//   - 待回答的请求、控制指令：见下面 chat 的说明
//   - 文件操作失败（FS_FAILED）：deepsea: FS_FAILED (<reason>)；其他 RPC 和流的错误：deepsea: <错误码>: <信息>
//   - upload、download、ls、exec --stream 的提示：见下面各自的说明
// - 退出码：参数错误（含不认识的权限模式和 effort）、缺少 token、配置文件读不出来、download 的远端名字不能用作本地文件名
//   为 2；鉴权失败、连接失败、RPC 失败、本地文件读写失败为 1；exec 为远端命令的退出码（远端被信号结束或超时为 1，
//   并在标准错误说明）；upload、download、exec --stream 按 Ctrl+C 为 130；正常结束为 0。
//
// chat：
// - 不带 --session 时调 session.open（可带 --cwd、--model、--permission-mode、--effort，以及按 Claude 对话 ID
//   接上旧对话的 --resume）开新会话；带 --session 时接上已有会话。--session 和 --resume 不能同时用。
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
//   本连接发出消息、或收到 stream_event / assistant / user 事件后为进行中（isReplay 为 true 的 user 事件不算：那是 claude
//   回显的本地命令输出，例如切换模型后的 "Set model to ..."，后面没有 result）；读到 result 或会话结束事件后不再
//   进行中。带 --session 接上时，session.list 里这个会话为 running 也算进行中，这时回放历史里序号不大于
//   list 给的 lastSeq 的 result 属于之前的轮次，不结束它。下一行输入等进行中的轮次结束后才发出。
// - 待回答的请求（control_request，p1a design.md 决策 6、10，requests.ts）：在标准错误打印，每个请求一段，按收到的
//   顺序排队。队首请求的提示打印之后输入的下一行就是它的回答（不等这一轮结束）；提示打印之前已经输入、还在排队的行
//   仍是普通消息（或控制指令），排在后面处理；第一次打印队首请求的提示时有这样的行，先打印
//   deepsea: <N> earlier line(s) will be handled after this request, not as its answer（重问、下一题不再打印）。
//   重问、下一题的提示同样算一次打印，之后读到的行才是回答：
//   - 审批：先打印 deepsea: allow <工具名>? [y/n]，再完整打印参数的 JSON（缩进格式，每行缩进两格），最后再打印一次
//     deepsea: allow <工具名>? [y/n]。JSON 里的不可见字符和字符串里连续超过 8 个的空白（含 U+2800、组合符号）写成 \uXXXX。y 允许，
//     n 拒绝（message "denied by user"），其他输入提示 "deepsea: please answer y or n" 后重问；
//   - 计划（ExitPlanMode）：先打印计划正文（每行缩进两格），再打印 deepsea: approve plan? [y/n]。y 允许，
//     n 拒绝（message "plan rejected by user"）；
//   - 提问（AskUserQuestion）：逐题打印 "deepsea: <题目>"（多选题后面加 " (numbers separated by commas)"）和
//     "deepsea:   <编号>. <label> - <description>"。每题读一行：编号选对应选项的 label，多选题用逗号分隔几个编号
//     （回答是几个 label 以 ", " 连接），其他内容当作自己写的回答。全部读完后以 {...input, answers: {题目: 回答}} 允许；
//   - 在别处结束：收到队首或队中请求的 deepsea_request_settled（不是本连接回答的）时提示
//     deepsea: request <ID> settled elsewhere，把它移出队列；回答返回 NO_SUCH_REQUEST 时同样提示；
//   - 回答没送到（其他失败）：提示 deepsea: answer failed: <原因>，请求放回队首，重新打印提示，从头重答；回答在途时请求
//     已经在别处结束的，再提示 deepsea: request <ID> settled elsewhere，不重答；
//   - 补发历史期间只排队，不打印；订阅就绪后打印还待回答的队首请求。
//   - 等回答时的输出（held.ts）：队首请求的提示打印之后，到读到有效回答（不等 session.answer 返回）、请求在别处结束、会话休眠或结束、客户端退出之前，
//     回复文字先存着不写出，之后一次写出（在下一个提示之前），免得顶格输出的回复文字伪造出最后一行提示；存着的超过
//     256 KiB 时只留开头和末尾各一半，中间提示 deepsea: <N> characters of output omitted while waiting for an answer。
// - 控制指令行（p1a design.md 决策 7、10）：:model [<模型>]（不带表示恢复默认）、:effort [<级别>]（不带表示恢复默认）、
//   :mode <模式>、:stop <任务 ID>，调对应的 RPC，不发给 claude，不等这一轮结束。成功打印 deepsea: ok，
//   失败打印 deepsea: <错误码>，不退出；不认识的指令提示后忽略。以 :: 开头的行去掉一个冒号后当作普通消息发送。
// - 会话休眠（deepsea_session_state dormant）：提示后不退出，这一轮不再算进行中（无人值守的休眠没有 result），
//   清空待回答的请求；之后的消息照常发送，由中转端接上。
// - 标准输入结束（EOF）：等当前轮次结束后以 0 退出，不关闭会话；有待回答的请求时（这一轮等不到结束）立即以 0 退出，
//   这时提示之前输入、还在排队的行不再发送。
// - 断线、STREAM_GAP、中转端离线和恢复按上面的提示输出，订阅由 client-core 自动接续，显示不重复、不缺失
//   （STREAM_GAP 丢失的部分除外）。
//
// 终端输出的过滤（design.md 决策 14，p1a design.md 决策 10「显示内容的过滤」，sanitize.ts）：服务端给的字符串
//   （错误信息、结束原因、信号名、请求里的工具名、题目、选项）写进 `deepsea:` 提示行之前去掉所有控制字符（含换行）
//   和不可见的字符（格式字符、行段分隔符、默认可忽略的字符、韩文填充符）；回复文字和计划正文去掉 \n、\t 以外的
//   控制字符和双向控制字符；审批参数的 JSON 里这些字符写成 \uXXXX（requests.ts）；exec 的远端输出原样输出。
//
// exec：把 -- 之后的参数用空格连接成一条命令，调 exec RPC。远端标准输出原样写到本地标准输出，
//   远端标准错误原样写到本地标准错误；输出被截短时标准错误多一行 "deepsea: output truncated"。
//
// sessions：调 session.list，每个会话一行写到标准输出："<sid>\t<state>\t<lastSeq>\t<claudeSessionId>\t<pending>"，没有表头。
//
// 文件和流式执行（p1b design.md 决策 14，transfer.ts）。都不显示进度。
// - upload：先打开本地文件，读不出来（含不是普通文件）时打印 deepsea: cannot read local file，以 1 退出，不连接；
//   上传中途读失败同样打印这一行。成功时不输出，以 0 退出。远端已存在且没有 --overwrite：deepsea: FS_FAILED (exists)。
// - download：不给本地路径时取远端路径最后一段（"/" 之后），过不了 isUsableLocalName 的打印
//   deepsea: remote name cannot be used as a local file name; give a local path，以 2 退出（不打印用法）。
//   本地目标已存在（任何类型）且没有 --overwrite：deepsea: local file exists (use --overwrite)，以 1 退出，不连接；
//   查不了本地目标（lstat 的错误不是 ENOENT）：deepsea: cannot write local file，以 1 退出，不连接。
//   先写到目标所在目录的 .<名字>.deepsea-<8 位十六进制>.part（名字太长时只取开头一段，不超过 255 字节），END 到了再放到
//   目标：--overwrite 用 rename；不覆盖时 link 到目标再删临时文件，目标在下载期间被建出来时同样打印 local file exists，
//   以 1 退出（不支持硬链接的文件系统先 lstat 再 rename）。失败、取消时删除临时文件。
//   本地写失败：deepsea: cannot write local file，以 1 退出。成功时不输出。
// - ls：每个条目一行 "<类型> <大小> <修改时间> <名字>"，类型 d 目录、- 文件、l 符号链接、? 其他；修改时间是 UTC 的
//   ISO 8601；按名字的码点排序。名字里控制字符写成 \xhh、双向控制和其他不可见字符写成 \u{hhhh}、反斜杠写成 \\。
//   截断时标准错误打印 deepsea: listing truncated；有名字不是 UTF-8 的条目没列出时打印
//   deepsea: <n> entries with non-UTF-8 names omitted。
// - exec --stream：远端输出边收边原样写到本地的标准输出和标准错误（不过滤），退出码规则同 exec。本地输出被关掉
//   （EPIPE 等）时取消流，以 1 退出，不再输出。
// - upload、download、exec --stream 按 Ctrl+C（SIGINT）：取消流，等中转端的终止帧（最多 5 秒）后以 130 退出。
import { createInterface } from 'node:readline';
import process from 'node:process';
import { EXEC_MAX_TIMEOUT_MS, parseFsFailedData } from '@deepsea/protocol';
import { ClientError, RpcCallError, createClient } from '@deepsea/client-core';
import type { DeepSeaClient } from '@deepsea/client-core';
import { USAGE, UsageError, parseCliArgs, resolveConnection } from './args.ts';
import type { Command, Connection } from './args.ts';
import { HeldOutput } from './held.ts';
import { ReplyRenderer } from './render.ts';
import { RequestQueue } from './requests.ts';
import { cleanLine } from './sanitize.ts';
import { execExitCode, prepareDownload, prepareUpload, runExecStream, runLs } from './transfer.ts';
import type { Prepared } from './transfer.ts';

const CONNECT_TIMEOUT_MS = 30_000;

function say(text: string): void {
  process.stderr.write(`deepsea: ${text}\n`);
}

/** 失败的说明：只用错误码和固定文字，不带 token。 */
function describe(err: unknown): string {
  if (err instanceof RpcCallError) {
    if (err.code === 'FS_FAILED') {
      const d = parseFsFailedData(err.data);
      if (d.ok) return `FS_FAILED (${d.data.reason})`;
    }
    return `${err.code}: ${cleanLine(err.message)}`;
  }
  if (err instanceof ClientError) {
    if (err.kind === 'auth_failed') return 'authentication failed';
    if (err.kind === 'timeout') return 'request timed out';
    // 字符串 token 只会因握手 409 走到 token_unavailable（p2-manager 决策 16）
    if (err.kind === 'token_unavailable') return 'no VM assigned';
    if (err.kind === 'closed_by_manager') return 'account disabled';
    return err.kind;
  }
  return 'unexpected error';
}

/** 连上管理端，并把连接状态的变化打印成提示。鉴权失败时打印并失败。 */
async function connect(conn: Connection): Promise<DeepSeaClient> {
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
    } else if (s.type === 'token_unavailable') {
      say('no VM assigned');
    } else if (s.type === 'closed_by_manager' && s.code === 4001) {
      say('account disabled');
    } else if (s.type === 'agent_status') {
      say(s.online ? 'agent online' : 'agent offline');
    }
  });
  try {
    await client.waitConnected(CONNECT_TIMEOUT_MS);
  } catch (err) {
    await client.close();
    // 鉴权失败、没有 VM 已经由状态监听打印过
    if (!(err instanceof ClientError && (err.kind === 'auth_failed' || err.kind === 'token_unavailable'))) say(`cannot connect: ${describe(err)}`);
    throw err;
  }
  return client;
}

async function runSessions(client: DeepSeaClient): Promise<number> {
  const { sessions } = await client.call('session.list', {});
  for (const s of sessions) process.stdout.write(`${s.sid}\t${s.state}\t${s.lastSeq}\t${s.claudeSessionId}\t${s.pending}\n`);
  return 0;
}

/** 控制指令行（`:model` 等）对应的 RPC；不认识的指令返回 undefined。 */
function controlCall(sid: string, line: string): { method: 'session.setModel' | 'session.setEffort' | 'session.setPermissionMode' | 'session.stopTask'; params: Record<string, unknown> } | undefined {
  const m = /^:(\S+)(?:\s+(.*))?$/.exec(line.trim());
  if (m === null) return undefined;
  const arg = m[2]?.trim() ?? '';
  switch (m[1]) {
    case 'model':
      // 不带模型表示恢复默认
      return { method: 'session.setModel', params: arg === '' ? { sid } : { sid, model: arg } };
    case 'effort':
      // 不带级别表示恢复默认；级别由中转端校验
      return { method: 'session.setEffort', params: { sid, effort: arg === '' ? null : arg } };
    case 'mode':
      return arg === '' ? undefined : { method: 'session.setPermissionMode', params: { sid, mode: arg } };
    case 'stop':
      return arg === '' ? undefined : { method: 'session.stopTask', params: { sid, taskId: arg } };
    default:
      return undefined;
  }
}

async function runExec(client: DeepSeaClient, command: string): Promise<number> {
  const r = await client.call('exec', { command }, { timeoutMs: EXEC_MAX_TIMEOUT_MS + 30_000 });
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  if (r.truncated) say('output truncated');
  return execExitCode(r);
}

function runChat(client: DeepSeaClient, cmd: Extract<Command, { kind: 'chat' }>): Promise<number> {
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
    /** 读到的输入行，n 为第几行（从 0 起）。 */
    const lines: { n: number; text: string }[] = [];
    let lineCount = 0;
    /** 已经打印了提示的队首请求，以及打印时已经读到几行：编号不小于它的行才是回答（见文件头）。 */
    let promptedId: string | undefined;
    let promptedAt = 0;
    /** 待回答的请求；队首请求的回答就是下一行输入（见文件头）。 */
    const requests = new RequestQueue();
    /** 本连接回答过的请求：收到它的 settled 时不提示"在别处结束"。 */
    const answeredHere = new Set<string>();
    /** 一条控制指令或回答正在进行：下一行等它返回再处理。 */
    let busy = false;
    /** 队首请求的提示打印之后到它了结之前，回复文字先存着（见文件头）。 */
    const held = new HeldOutput(
      (t) => process.stdout.write(t),
      (n) => say(`${n} characters of output omitted while waiting for an answer`),
    );
    const renderer = new ReplyRenderer((t) => held.out(t));
    const rl = createInterface({ input: process.stdin, terminal: process.stdin.isTTY === true });
    // 会话期间 token 失效（鉴权失败不重连）、没有 VM 了、被管理端以 4001 断开（都不再重连）：没法继续了
    const offStatus = client.onStatus((s) => {
      if (s.type === 'auth_failed' || s.type === 'token_unavailable' || (s.type === 'closed_by_manager' && s.code === 4001)) finish(1);
    });

    const finish = (code: number): void => {
      if (finished) return;
      finished = true;
      process.off('SIGINT', onSigint);
      offStatus();
      rl.close();
      process.stdin.destroy();
      held.release();
      resolve(code);
    };

    /** 打印一段提示，之后读到的行才算回答。 */
    const showPrompt = (ls: string[]): void => {
      for (const l of ls) process.stderr.write(`${l}\n`);
      promptedAt = lineCount;
    };

    /** 队首请求的提示还没打印过就打印。只由 pump 调用，所以补发历史期间、回答或控制指令进行中不打印。 */
    const printPrompt = (): void => {
      if (!started || busy || finished) return;
      const head = requests.headId;
      if (head === undefined || head === promptedId) return;
      promptedId = head;
      held.hold();
      // 提示之前输入、还在排队的行（都在这时之前读到）不算回答，告诉用户它们之后才处理（p1a design.md 决策 10）
      const earlier = lines.length > 0 ? [`deepsea: ${lines.length} earlier line(s) will be handled after this request, not as its answer`] : [];
      showPrompt([...earlier, ...requests.prompt()]);
    };

    /** 待回答的请求清空或换了队首后要重新打印；打印过的提示了结了，存着的回复文字写出。 */
    const resetPrompt = (): void => {
      promptedId = undefined;
      held.release();
    };

    const pump = (): void => {
      if (finished || !started || busy) return;
      // 有待回答的请求时，提示之后的下一行是它的回答，不等这一轮结束
      if (requests.size > 0 && !ended) {
        printPrompt();
        const i = lines.findIndex((l) => l.n >= promptedAt);
        if (i < 0) {
          // 输入已经结束，请求再也等不到回答：退出，不关闭会话（请求留给别的使用端）
          if (inputEnded) finish(0);
          return;
        }
        const [line] = lines.splice(i, 1);
        const r = requests.feed(line!.text);
        if (r.kind === 'more') {
          showPrompt(r.lines);
          pump();
          return;
        }
        resetPrompt();
        const requestId = r.requestId;
        answeredHere.add(requestId);
        busy = true;
        client
          .call('session.answer', { sid, requestId, response: r.response })
          .then(
            () => requests.answered(requestId),
            (err: unknown) => {
              answeredHere.delete(requestId);
              if (err instanceof RpcCallError && err.code === 'NO_SUCH_REQUEST') {
                // 回答到达之前请求已经在别处结束
                requests.remove(requestId);
                say(`request ${cleanLine(requestId)} settled elsewhere`);
                return;
              }
              say(`answer failed: ${describe(err)}`);
              // 回答在途时请求已经在别处结束（settled 先到）：没有东西可重答了
              if (!requests.restore(requestId)) say(`request ${cleanLine(requestId)} settled elsewhere`);
            },
          )
          .finally(() => {
            busy = false;
            pump();
          });
        return;
      }
      const next = lines[0]?.text;
      // 控制指令不发给 claude，也不等这一轮结束；`::` 开头的去掉一个冒号当作普通消息
      if (next !== undefined && next.startsWith(':') && !next.startsWith('::') && !ended) {
        lines.shift();
        const call = controlCall(sid, next);
        if (call === undefined) {
          say('unknown command (use :model, :effort, :mode or :stop)');
          pump();
          return;
        }
        busy = true;
        (client.call as (m: string, p: unknown) => Promise<unknown>)(call.method, call.params)
          .then(
            () => say('ok'),
            (err: unknown) => say(err instanceof RpcCallError ? cleanLine(err.code) : describe(err)),
          )
          .finally(() => {
            busy = false;
            // 控制指令进行中来的请求由 pump 打印
            pump();
          });
        return;
      }
      if (turnActive) return;
      const raw = lines.shift()?.text;
      if (raw === undefined) {
        if (inputEnded) finish(0);
        return;
      }
      if (ended) {
        say('session has ended');
        pump();
        return;
      }
      const line = raw.startsWith('::') ? raw.slice(1) : raw;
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
        const opened = await client.call('session.open', {
          ...(cmd.cwd === undefined ? {} : { cwd: cmd.cwd }),
          ...(cmd.model === undefined ? {} : { model: cmd.model }),
          ...(cmd.resume === undefined ? {} : { resume: cmd.resume }),
          ...(cmd.permissionMode === undefined ? {} : { permissionMode: cmd.permissionMode }),
          ...(cmd.effort === undefined ? {} : { effort: cmd.effort }),
        });
        if (finished) return;
        sid = opened.sid;
        say(`session ${sid} conversation ${opened.claudeSessionId}${opened.attached ? ' (attached)' : ''}`);
        // 接上的会话可能正在回复
        if (opened.attached) {
          const listed = (await client.call('session.list', {})).sessions.find((s) => s.sid === sid);
          if (finished) return;
          if (listed?.state === 'running') {
            turnActive = true;
            runningAfterSeq = listed.lastSeq;
          }
        }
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
        // 会话不存在时由下面的订阅失败报告
        if (listed !== undefined) say(`session ${sid} conversation ${listed.claudeSessionId} (attached)`);
      }
      const sub = client.subscribe(sid, 0, {
        onEvent: (seq, msg) => {
          if (msg['type'] === 'control_request') {
            // 补发历史期间只排队，订阅就绪后再打印还待回答的那个
            requests.add(msg);
            pump();
            return;
          }
          if (msg['type'] === 'deepsea_request_settled') {
            const id = msg['request_id'];
            if (typeof id !== 'string') return;
            const { removed, wasHead } = requests.remove(id);
            if (answeredHere.delete(id) || !removed || !started) return;
            say(`request ${cleanLine(id)} settled elsewhere`);
            if (wasHead) {
              resetPrompt();
              pump();
            }
            return;
          }
          if (msg['type'] === 'deepsea_session_state' && msg['state'] === 'dormant') {
            // 无人值守的休眠会结束进行中的轮次（没有 result）；之后的消息照常发，由中转端接上
            turnActive = false;
            requests.clear();
            resetPrompt();
            say(`session dormant (${typeof msg['reason'] === 'string' ? cleanLine(msg['reason']) : 'unknown'})`);
            pump();
            return;
          }
          if (msg['type'] === 'deepsea_session_state' && msg['state'] === 'ended') {
            ended = true;
            turnActive = false;
            requests.clear();
            resetPrompt();
            say(`session ended (${typeof msg['reason'] === 'string' ? cleanLine(msg['reason']) : 'unknown'})`);
            pump();
            return;
          }
          const type = msg['type'];
          // isReplay 的 user 消息是 claude 回显的本地命令输出（例如切换模型后的 "Set model to ..."），后面没有 result
          if (type === 'stream_event' || type === 'assistant' || (type === 'user' && msg['isReplay'] !== true)) turnActive = true;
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
      lines.push({ n: lineCount++, text: line });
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
    if (!(err instanceof UsageError && (!err.showUsage || err.message.startsWith('missing token')))) process.stderr.write(`${USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  // 连接之前的本地检查（upload、download）
  const cmd = args.command;
  let prepared: Prepared | undefined;
  if (cmd.kind === 'upload') prepared = await prepareUpload(cmd);
  else if (cmd.kind === 'download') prepared = await prepareDownload(cmd);
  if (prepared !== undefined && 'code' in prepared) {
    process.exitCode = prepared.code;
    return;
  }
  let client: DeepSeaClient;
  try {
    client = await connect(conn);
  } catch {
    process.exitCode = 1;
    return;
  }
  let code = 1;
  try {
    if (prepared !== undefined) code = await prepared.run(client);
    else if (cmd.kind === 'sessions') code = await runSessions(client);
    else if (cmd.kind === 'exec') code = cmd.stream === true ? await runExecStream(client, cmd.command) : await runExec(client, cmd.command);
    else if (cmd.kind === 'ls') code = await runLs(client, cmd.path);
    else if (cmd.kind === 'chat') code = await runChat(client, cmd);
  } catch (err) {
    say(describe(err));
    code = 1;
  } finally {
    await client.close();
  }
  process.exitCode = code;
}

setImmediate(() => void main());
