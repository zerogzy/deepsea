# Design

## Context

仓库里目前只有文档，没有代码。总体设计见 `docs/architecture.md`，动机见 proposal.md，行为要求见本变更的 specs。

影响方案的约束：

- 开发机是 Windows 11，有 Node 26、pnpm 11、Git Bash、Hyper-V，没有 WSL。
- 中转端的正式运行环境是 Linux VM。P0 用一台手动建的 Hyper-V Linux 开发 VM 跑中转端和真实 claude，管理端和命令行客户端跑在宿主机上。
- `CLAUDE.md` 的测试规则要求：单元和集成测试用按真实输出录制的模拟 claude；端到端测试单独手动跑；测试不碰宿主机已有资源；P0 搭测试框架时要定下"相关单项测试怎么认定""测试资源怎么清理""中转端测试在哪跑"三件事（见决策 3、4、5）。
- orca 的 `claude-stream-json-connection.ts` 证明了 `query()` 加消息队列的做法可行，但它带着进程树回收、relay、准入等大量 orca 特有逻辑，P0 只取骨架。

## Goals / Non-Goals

**Goals:**

- 用最少的代码验证 `docs/architecture.md` 第 7 节 P0 的验收项：发消息、流式收回复、中途中断、断线重连后补发、执行一条 exec。
- 定下以后各阶段沿用的东西：仓库结构、协议包、测试框架和命令、模拟 claude 的录制和回放、开发 VM 的用法。
- 客户端的连接、重连和补发逻辑放进一个独立的包，P1 的使用端直接复用。

**Non-Goals:**

- 中转端的打包、systemd 服务、自动更新（P3 做黄金镜像时再定）。
- 性能调优和压力测试。
- 管理端的持久化。P0 的管理端没有数据库，配置全部来自一个 JSON 文件。

## Decisions

### 1. 仓库和工具链：pnpm 工作区，TypeScript 源码直接用 Node 运行

```
agent/                  @moor/agent        中转端
manager/                @moor/manager      管理端（P0 只有网关）
packages/protocol/      @moor/protocol     帧定义、校验、错误码
packages/client-core/   @moor/client-core  客户端连接、RPC、订阅、重连补发
packages/cli/           @moor/cli          命令行客户端
packages/test-kit/      @moor/test-kit     测试脚手架、模拟 claude、录制回放
scripts/                开发脚本（生成证书和 token、同步到开发 VM、脱敏录制）
```

TypeScript 只用可擦除的语法（`erasableSyntaxOnly`），源码用 Node 24 以上自带的类型擦除直接运行，P0 不需要构建步骤；类型检查用 `tsc --noEmit`。

- 备选：`tsc` 编译出 JS 再运行，或用 `tsx`。前者多一个构建步骤，开发 VM 里也要构建；后者多一个运行时依赖。P0 不需要这两样。P1 的 Electron 要用 `client-core` 时，再给它加构建输出。

### 2. 测试框架：vitest，按文件名分层

| 层 | 文件名 | 在哪跑 |
|---|---|---|
| 单元 | `*.test.ts` | 宿主机 |
| 集成 | `*.int.test.ts` | 宿主机 |
| Linux 专有 | `*.linux.test.ts` | 开发 VM |
| 端到端 | `*.e2e.test.ts` | 开发 VM 加宿主机，真实 claude |

命令（具体写进根目录的 `package.json`，并回填到 `CLAUDE.md` 的测试规则）：

- 单项：`pnpm test:related <改动的文件...>`，加上当前能力的场景测试目录。
- 全量基准：`pnpm test:full`，依次跑类型检查、宿主机上的单元和集成测试、`pnpm test:vm`（开发 VM 里的 Linux 专有测试）。
- 端到端：`pnpm test:e2e`，必须设置 `MOOR_E2E=1` 才会运行，跑之前先经用户同意。

按平台排除测试写在 vitest 的配置里：Linux 专有测试只在 `process.platform === 'linux'` 时被收进去，测试代码里不写 skip。

- 备选：jest。vitest 原生支持 TypeScript 和 ESM，自带按依赖关系找测试的 `related`，配置更少。

### 3. 中转端测试在哪跑

和平台无关的逻辑（协议、会话状态、事件缓冲、网关路由、客户端重连）都在宿主机上跑单元和集成测试。中转端在宿主机测试时 exec 用 Git Bash 的 `bash`，shell 路径可配置。

依赖 Linux 行为的测试放进 `*.linux.test.ts`，例如 exec 超时结束整个进程组、在真正的 Linux shell 下的输出。`pnpm test:vm` 把工作区里的文件（已跟踪的和新增未忽略的）用 `tar` 经 ssh 同步到开发 VM，必要时在 VM 里装依赖，再在 VM 里跑这一组测试。

- 备选：全部测试都在 VM 里跑。和正式环境最接近，但每改一次都要同步，开发循环太慢。

### 4. "相关的单项测试"怎么认定

单项测试由两部分合成：

- `vitest related` 按 import 依赖图找出受改动文件影响的单元和集成测试。改了 `packages/protocol`，引用它的三端测试都会被找出来。
- 当前正在实现的能力的场景测试，统一放在 `<包>/test/scenarios/<能力名>/` 下，按目录整个跑。

### 5. 测试资源的清理

P0 的测试不创建 Hyper-V 资源，会用到的是临时目录、端口和子进程：

- 每次测试运行生成一个运行编号，临时目录命名为 `moor-test-<运行编号>-*`，目录里写一个 pid 文件记录测试进程。
- 端口一律监听 0，由系统分配。
- test-kit 登记自己启动的每个子进程，测试结束时按 PID 结束。
  - Windows 上通过 Node 持有的进程句柄只结束直接子进程，不用 `taskkill /T`（它按父 PID 找进程树，父 PID 被复用时会误杀别的进程）。
  - 其他平台上子进程自成进程组，只在组长还没退出时按组发信号。组长退出后仍留着的孙进程、以及忽略 SIGTERM 而组长已经退出的孙进程不会被清理。所以测试启动的辅助进程要自己结束它启动的子进程，不能把进程留在后台。
  - worker 收到 SIGINT、SIGTERM、SIGHUP 时先结束登记的子进程再退出；SIGKILL 无法捕获，这时子进程会留下。不跨运行按 PID 补杀，因为没有可靠的进程创建时间，PID 复用时会误杀。
- vitest 的全局准备阶段扫描临时目录：pid 文件记录的进程已经不在的 `moor-test-*` 目录才删除，正在跑的另一次测试的目录不碰。
- 测试用的 CA 和证书每次运行临时生成，放在测试自己的临时目录里，不写系统证书存储。

### 6. 管理端和中转端之间的帧：管理端改写请求 ID，中转端按客户端连接寻址

管理端给每个客户端连接分配一个连接 ID `cid`。

- 客户端到中转端：管理端先按协议严格校验并去掉多余字段（客户端塞进去的路由字段在这一步就没了），再把请求 ID 换成管理端自己生成的 ID，并记下"管理端 ID → (cid, 原请求 ID)"，然后转发给中转端，同时带上 `cid`。
- 中转端到客户端：
  - RPC 响应只认管理端发出去、尚未完成的 ID，按记录找回 `cid` 和原 ID，其他的丢弃；
  - 会话事件带 `cid`，管理端检查这个 `cid` 是否连在这台中转端上、是否成功订阅过这个会话或者这个会话的 `session.subscribe` 正在进行中（已转发、响应还没回来），不满足就丢弃，满足就去掉 `cid` 后投递。订阅进行中也要投递，因为中转端先补发事件、再回订阅的响应（决策 9）；订阅失败后不再投递。订阅响应因超过转发上限改回 `INTERNAL` 时按失败处理。
- 管理端发给中转端的 `ctl` 帧：`client_gone {cid}`，中转端据此取消该连接的订阅。
- 管理端发给客户端的 `ctl` 帧：`agent_status {online}`。

这样客户端无法指定目标，中转端也无法把东西投递给不属于它的连接，对应 `gateway-routing` 的两条"不信任"要求。

- 备选：中转端按会话广播事件，由管理端按订阅关系分发。补发是按连接各自的 `afterSeq` 进行的，广播做不了，所以中转端还是要按连接寻址。

### 7. 客户端发消息和中断都用 RPC

`docs/architecture.md` 3.3 原来的设计是客户端发不带 ID 的 `{ch:'session', sid, cmd}` 指令帧。P0 改成 RPC：`session.send`、`session.interrupt`。用户消息的内容格式仍与 claude stream-json 输入相同，使用端的消息构造代码不受影响。改成 RPC 是因为指令出错（会话不存在、已结束、格式不对）时要能回报给发起方，不带 ID 的指令帧做不到。`docs/architecture.md` 3.3 在本分支上同步修改。

P0 的 RPC 方法：`session.open`、`session.send`、`session.interrupt`、`session.close`、`session.list`、`session.subscribe`、`exec`。

帧校验的补充限制：

- JSON 的嵌套深度（对象和数组）不超过 64 层，超过的帧按非法帧丢弃。深度在 `JSON.parse` 之前对原文线性扫描得出。原因：用户消息、会话事件的 `msg` 和响应的 `result` 都原样转发，管理端转发时要重新编码，而 `JSON.stringify` 处理深层嵌套的耗时随深度平方增长，帧大小上限内的 800 万层嵌套能让管理端卡住几分钟。真实的 stream-json 消息远达不到 64 层。层数的数法：帧对象本身算第 1 层，每进入一层对象或数组加 1，所以会话事件的 `msg` 自身最多 63 层。
- 请求 ID、会话 ID、连接 ID 只能由字母、数字和 `.`、`_`、`-` 组成，首字符必须是字母或数字，免得写进日志时注入换行或控制字符。即便如此，ID 也不得直接拼进文件路径（`a..b` 之类在 Windows 上仍有设备名等问题），按 ID 查表一律用 `Map`，不用普通对象。嵌套过深、id 不合法的请求丢弃且不回复（规格 wire-protocol 有对应场景）。
- exec 的 `command`、`cwd` 和 `session.open` 的 `cwd`、`model` 不能含 NUL 字符（Node 的 `spawn` 和 `fs` 遇到 NUL 会同步抛异常），在协议层回 `BAD_REQUEST`。
- 传输层（ws 的 `maxPayload`）必须设成和解码时相同的上限，否则超大消息在协议包检查大小之前已经整条缓存进内存。
- 管理端转发时会改写帧（换请求 ID、加或去掉 `cid`），帧可能变大。所以接收方分两种上限：管理端收使用端和中转端的帧用 `MAX_FRAME_BYTES`；中转端和使用端收管理端转发来的帧用 `FORWARDED_FRAME_MAX_BYTES`（`MAX_FRAME_BYTES` 加 1 KiB 的余量，够放 `cid` 和两个最长 ID 的差）。发送方保证自己发出的帧不超过对端的上限：使用端和中转端发出的帧不超过 `MAX_FRAME_BYTES`，管理端改写后再检查一次：量的是实际编码出来的字符串按 UTF-8 的字节数，不能用"原帧大小加 ID 差"估算，因为解码后重新编码会改变非规范的写法（例如数字 `1e20` 展开成 21 位），帧可能放大到原来的 4 倍以上，1 KiB 余量只覆盖 ID 和 `cid` 的变化。超过 `FORWARDED_FRAME_MAX_BYTES` 的不转发（请求回 `BAD_REQUEST`，响应回 `INTERNAL`，事件丢弃并记日志，正常的中转端不会出现后两种）。

### 8. 中转端会话：query() 加消息队列，生产环境用 SDK 自己的 spawn

每个会话：

- 一个用户消息队列（摘自 orca 的 `claude-agent-sdk-user-message-queue.ts`，去掉 `writeEach`）；
- 一次 `query()` 调用，`prompt` 传队列，`options` 带 `cwd`、`model`、`permissionMode: 'bypassPermissions'` 加 `allowDangerouslySkipPermissions: true`（SDK 0.3.330 要求两者同时给，任务 2.5 验证）、`includePartialMessages: true`（流式增量要靠它）、`persistSession: false`（claude 不把对话写进 VM 的 `~/.claude/projects`，免得 VM 再分配后留给下一个人；P0 不需要恢复会话）和 `pathToClaudeCodeExecutable`；
- 一个读循环，把 SDK 吐出的每条消息编号后放进事件缓冲，再推给订阅者。

状态转换：`session.send` 把会话置为 `running`，读到 `result` 消息回到 `idle`，关闭或进程退出后为 `ended`。读循环结束或抛错，就判定 claude 进程退出，追加 `moor_session_state` 结束事件。

- 中断：调用 query 的 `interrupt()`，超时 30 秒。超时处理照 orca 的 `claude-agent-sdk-control-requests.ts` 简化。
- 关闭：先结束队列，等进程退出，最多等 5 秒，超时强制结束。关闭时读循环抛错也按正常关闭处理：任务 2.5 实测，中断之后紧接着关闭，claude 在 stdin 结束后以退出码 1 退出，SDK 在读下一条消息时抛 `Claude Code returned an error result`。结束事件的原因按"是谁先发起的"定：已经调用了关闭的，记为关闭，不记为进程意外退出。
- 中断后会话照常可用：任务 2.5 实测，中断那一轮的 `result` 是 `error_during_execution`，之后再发消息正常回复。
- `spawnClaudeCodeProcess` 只在测试（模拟 claude）和录制（旁路记录）时注入。orca 的进程树回收证明、relay、准入这些逻辑都不移植。
- 中转端必须以非 root 用户运行：claude 拒绝在 root 下跳过权限确认。

### 9. 事件缓冲：每个会话一个内存环形缓冲

容量按条数计，默认 10000，可配置。订阅时先在缓冲里找 `afterSeq` 之后的事件：早于最早保留的就返回 `STREAM_GAP`。

补发按发送积压分批进行（统一审查第 2 轮安全-1、功能-1：原来在一次同步循环里写出全部补发，补发量超过下面的积压上限时，管理端读得再快也会断线，重连后从几乎相同的序号重新订阅，又断，停不下来）。逐端：

- **中转端（SessionEvents）**：订阅时同步做完检查（`BAD_REQUEST`、`STREAM_GAP`），同步登记这个订阅为"补发中"，游标指向 `afterSeq + 1`。同一个 cid 已有订阅（补发中或实时）的，先取消旧的。之后按游标逐条写出：每写一条之前看到管理端连接的发送积压（`bufferedAmount`），不低于 `REPLAY_PAUSE_BYTES`（1 MiB）就停下，过 5 ms 再看。游标追上最新序号的那一刻（同步地）把订阅转为实时订阅者，然后回订阅的响应 `{}`；响应仍在全部补发的事件之后发出，和原来一样。
  - 补发中的订阅不接收实时推送：新事件进缓冲，由游标按序取到，所以不缺不重。
  - 补发停下等待期间，缓冲又写进了超过容量的新事件、游标指向的事件已被淘汰时，取消这个订阅，订阅请求回 `STREAM_GAP`（data 为当时的 `oldestSeq`）。client-core 按已有规则提示缺口，再从 `oldestSeq - 1` 续订。
  - 补发中途被取消（`client_gone`、与管理端断开、同一 cid 重新订阅、会话被释放）时停止补发，原来的订阅请求回 `{}`（连接已断时这个响应发不出去，也不需要）。
  - 内存：所有补发共用同一个积压判断，补发造成的积压不超过 `REPLAY_PAUSE_BYTES` 加一帧（约 17 MiB），给实时事件留出约 15 MiB 的余量。
- **管理端**：没有变化。订阅请求在途时事件照常投递（决策 6），订阅响应在补发的事件之后到达。管理端因中转端限速暂停读取时，中转端的积压升高，补发自动停下，不会因此断线。
- **client-core**：没有变化。订阅响应可能晚于原来（要等补发写完），RPC 超时对它和原来一样适用：补发量很大、链路很慢时订阅请求可能超时，按已有规则当作订阅失败，重连或中转端上线后以最后序号续订，每一轮都有进展。
- 仍会断线的情况：补发占着约 17 MiB 时，实时事件又在短时间里积压超过 15 MiB（例如连续两条接近 16 MiB 的大消息），或者管理端真的不读数据。断开后使用端以最后收到的序号续订，已经送达的部分不会重发。

中转端把 claude 的消息放进事件缓冲之前，先检查编码成事件帧后是否超过 `MAX_FRAME_BYTES`、`msg` 放进帧后的嵌套是否超过协议的深度上限；超限的消息换成占位事件 `{type:'moor_event_omitted', reason, bytes?}` 再放进缓冲，序号照常占用，补发时也是占位事件（规格 session-event-stream「事件原样转发」的例外）。检查顺序：先用协议包的 `valueDepthExceeds` 对 SDK 交来的消息对象做迭代式深度检查（`msg` 自身超过 63 层就是 `too_deep`，查到超限立即停，不再编码），因为深层对象的 `JSON.stringify` 耗时随深度平方增长，先编码会让中转端卡住；深度合格后再编码，按编码结果量大小。`bytes` 只在 `too_large` 时带，是 `JSON.stringify(消息对象)` 按 UTF-8 的字节数；`too_deep` 时不编码，中转端从 SDK 拿到的只有解析后的对象、没有原文，所以不带 `bytes`。量大小时帧里的 `cid` 按最长 ID 估算。

**资源的最小防护**（用户决定，2026-12-21；统一审查第 1 轮安全-3、安全-4，中转端）：

- **发送积压**：中转端发帧（事件、响应）前检查 `bufferedAmount + 这一帧的字节数`，超过 `2 × MAX_FRAME_BYTES` 就不发这一帧，`terminate()` 到管理端的连接，日志记 `send_buffer_full`，然后照常退避重连。断开时取消全部订阅（上面已有的规则），使用端在中转端重新上线后以最后序号重新订阅，补发的是缓冲里的事件，不缺不重。这样反复订阅、从头补发造成的放大，或者管理端读得慢，都不会让中转端的内存无限增长。补发本身按积压分批进行（见上），正常的补发量不会碰到这个上限。
- **已结束的会话**：最多保留 16 个已结束的会话（连同它们的事件缓冲），再有会话结束时，释放结束得最早的那个。释放后它不再出现在 `session.list` 里，对它的任何方法都回 `NO_SUCH_SESSION`。进行中的会话不受影响。
- 不做的：按字节限制事件缓冲、限制同时进行的会话数。攻击者只能是绑定这台 VM 的使用端，它本来就能用 exec 占满自己的 VM，P0 不再细分（`docs/architecture.md` 8.3）。

`docs/architecture.md` 3.3 里的磁盘事件日志不在 P0 做，它要等"中转端重启后接续会话"一起做才有意义。

### 10. exec

- 用配置的 shell 执行：Linux 默认 `/bin/bash -lc <command>`。先检查 `cwd` 是否存在，不存在返回 `EXEC_FAILED`。
- Linux 上以独立进程组启动，超时后向整个进程组发送 SIGKILL。Windows 只在测试时用，超时只结束 shell 进程本身；"子进程一并结束"的场景测试是 Linux 专有测试。
- 输出按字节累计，超过 8 MiB 的部分丢弃，结束时按 UTF-8 解码，无法解码的字节替换为替换字符。
  - 替换字符占 3 个字节，解码后的文本按 UTF-8 编码可能超过 8 MiB，这时在字符边界上再截短到 8 MiB 以内，`truncated` 为 true。
  - stdout 和 stderr 各 8 MiB，加上 JSON 转义（控制字符写成 `\u00XX` 是 6 个字节），整条响应编码后可能超过 16 MiB 的帧上限，管理端会因此关掉整条中转端连接。所以中转端发送前计算响应编码后的大小，超过 `MAX_FRAME_BYTES`（响应帧不带 `cid`，按管理端改写后的大小留在转发余量之内）时继续截短较长的那一路输出，直到放得下，`truncated` 为 true。

### 11. 管理端：HTTPS 服务器加 WebSocket，token 只存哈希

- 一个 HTTPS 服务器，两个接入路径：`/agent` 和 `/client`。握手时校验 `Authorization: Bearer <token>`，失败直接返回 401，不升级为 WebSocket。
- 配置文件只存 token 的 SHA-256 哈希，校验时算出收到的 token 的哈希，用固定时间比较。
- 明文 token 只由初始化脚本生成一次，写进中转端和客户端各自的 token 文件。

配置示例（`.dev/manager.json`，已被忽略，不进仓库）：

```json
{
  "listen": { "host": "0.0.0.0", "port": 8443 },
  "tls": { "cert": "server.crt", "key": "server.key" },
  "agents": [{ "id": "dev-vm", "tokenSha256": "<哈希>" }],
  "clients": [{ "name": "cli", "tokenSha256": "<哈希>", "agentId": "dev-vm" }]
}
```

`tls` 里的相对路径相对配置文件所在的目录。`limits`、`heartbeat` 可以省略，省略时用下面的默认值。配置里不认识的键、重复的中转端 ID 或客户端名、绑定到不存在的中转端、同一个哈希出现两次（一个 token 就能当两个身份用），都拒绝启动，错误信息只写字段路径。

管理端日志由一个统一的日志函数写出，它在输出前删掉名为 `token`、`authorization` 等的字段。鉴权失败只记时间、来源地址和接入路径。

- 备选：配置里存明文 token。这样配置文件一旦泄露，所有 token 跟着泄露，存哈希没有额外成本。

**接收限速**（规格 gateway-routing「每条连接的接收速率有上限」）。每条连接两个令牌桶，一个按帧数、一个按字节数：

| 连接 | 字节：每秒补充 / 最大积累 | 帧数：每秒补充 / 最大积累 |
|---|---|---|
| 使用端 | 1 MiB / 32 MiB | 20 / 100 |
| 中转端 | 4 MiB / 64 MiB | 1000 / 20000 |

数值写在 `manager.json` 的 `limits` 里，可以改，测试里调小。启动时校验：补充量大于 0，帧数的最大积累量至少为 1，字节的最大积累量不小于 `MAX_FRAME_BYTES`，不满足就拒绝启动。

逐端的处理：

- **计数的位置**：在 ws 交出一条完整消息（`maxPayload` 已经限住单条大小）之后、解码之前。字节数取消息负载的字节长度；二进制帧、非法帧、会被丢弃的帧都计入，因为它们同样占用了接收和 `JSON.parse` 的开销。
- **使用端超限**：令牌不够就不处理这一帧，用 1008 关闭连接，记一条日志（连接 ID、接入路径、超出的是帧数还是字节数），不记帧内容。使用端正常使用碰不到这个上限：最大积累量够连发两条最大的帧，也够重连后一次性重新订阅所有会话。client-core 照常按退避规则重连（限速不算鉴权失败），进行中的 RPC 按连接断开处理。
- **中转端超限**：令牌不够时，这一帧和之后收到的帧都进一个按序队列，调用 ws 的 `pause()` 停止读 socket（`pause()` 之后仍可能交出已经缓冲的消息，一样进队列）。按令牌补充的速度安排定时器，令牌够了就按序处理队列，队列清空后 `resume()`。管理端暂停读取后，中转端的发送会被 TCP 背压挡住、积在中转端自己的发送缓冲里，这部分内存来自中转端已经持有的事件，不会凭空放大。
- **心跳**：暂停期间管理端照常每 15 秒发 ping。中转端收到 ping 就算"收到了对方的数据"，不会判管理端超时。管理端这一侧暂停期间不按"30 秒没收到数据"判中转端超时，恢复读取后重新计时。按上面的默认值，最大积累量不小于一帧，所以一次暂停最多等 `MAX_FRAME_BYTES ÷ 每秒补充量`（4 秒左右）。
- **放大**：使用端发很便宜的 `session.subscribe`，可以让中转端补发大量事件。这部分流量走中转端连接，被中转端的限速兜住，影响的只是绑定这台中转端的使用端。
- **其他方向**：管理端发给中转端的请求来自使用端，已经被使用端的限速兜住；发给使用端的事件来自中转端，已经被中转端的限速兜住，所以不再单独限速。

**每个使用端的并发连接数**（规格 gateway-routing「每个使用端的并发连接数有上限」，用户决定，2026-12-21）。限速按单条连接计算，同一个 token 开 N 条连接就有 N 倍额度（统一审查第 1 轮安全-2：50 条连接各发 100 帧，全部放行）。

- 上限写在 `limits.client.maxConnections`，默认 8，至少为 1。按客户端名（即 token）计数，在鉴权通过之后、升级之前检查，达到上限回 HTTP 429，不升级；日志记 `too_many_connections`：客户端名、接入路径。连接关闭时计数减 1。
- client-core 把 429 当作普通的连接失败，照常按退避重连（不是鉴权失败）。
- 残留：被 1008 关闭后立即重连，新连接又拿到满的令牌桶。重连要付一次 TLS 握手和鉴权的开销，并发数又限住了总量，P0 接受；以后要按身份合计限速时再做（`docs/architecture.md` 8.3）。

**发送积压上限**（规格 gateway-routing「对端不读数据时断开」，用户决定，2026-12-21）。限速只限住了增长速度，没限住积累量：对端不读数据时，发不出去的数据先填满内核缓冲，然后全部积在管理端进程里（ws 的 `bufferedAmount`）。持有使用端 token 的人只要连上后不读、定时发 ping 保活、再不停发输出很大的 `exec`，管理端的内存就按中转端限速（4 MiB/s）一直涨，最后整个管理端 OOM（统一审查第 1 轮安全-1，实测每 5 秒约 15 MB）。

- 每次发帧前检查 `bufferedAmount + 这一帧的字节数`，超过 `2 × MAX_FRAME_BYTES`（32 MiB）就不发这一帧，直接 `terminate()` 这条连接。对端不读数据，关闭握手也完不成，所以不走 `close()`。日志记 `send_buffer_full`：连接 ID、接入路径。
- 两个方向都查：发给使用端的响应、事件、`agent_status`，发给中转端的请求、`client_gone`。中转端连接因此断开时，按中转端掉线处理（进行中的请求回 `AGENT_OFFLINE`），中转端自己会重连。
- 上限是常量，不放进配置：正常读数据的对端积压不会超过一两帧，留两帧的余量足够；配成别的值没有意义。
- 上限按单条连接算，限住的是一条连接占的内存；连接数另由「每个使用端的并发连接数有上限」限住。

### 12. TLS 和开发用 CA

`scripts/dev-init.ts` 用 `@peculiar/x509` 生成：

- 一个开发 CA（ECDSA P-256）；
- 一张管理端证书，主机名包括 `localhost`、`127.0.0.1` 和开发 VM 访问宿主机用的地址；
- 各端的 token。

这些文件都写进 `.dev/`，该目录加入 `.gitignore`。

中转端和客户端用 `ca` 选项信任开发 CA，代码里任何地方都不出现 `rejectUnauthorized: false`，这一点列为安全审查必查项。P2、P3 的管理端正式生成自签 CA 时，继续用同一个库。

- 备选：用 Git Bash 自带的 `openssl` 生成。它依赖 PATH，测试里也不好用，管理端正式运行时还得再找一个库。

### 13. 心跳

用 WebSocket 的 ping 和 pong。管理端对每条连接、中转端对管理端，都每 15 秒发一次 ping；30 秒内没有收到对方的任何数据或 pong，就关闭连接。两个时间可以配置，测试里调短。

超时只在发 ping 的定时器里检查，上一次收到 pong 离检查时大约一个间隔，所以配置必须满足 `timeoutMs > intervalMs`，否则正常回 pong 的连接也会被判超时；`intervalMs` 不超过 2^31−1（再大 `setInterval` 会退化成 1 毫秒）。管理端和中转端的配置不满足时拒绝启动。

### 14. client-core 和命令行客户端

`client-core` 负责：

- 连接，以及按退避规则重连（鉴权失败不重连）；
- 带超时的 RPC 调用；
- 订阅。每个订阅记住最后收到的 `seq`，并丢弃 `seq` 不大于它的事件作为兜底。重连成功或收到中转端上线的通知后，自动以 `afterSeq = 最后的 seq` 重新订阅。收到 `STREAM_GAP` 时，先回调告知调用方，再从 `oldestSeq - 1` 接着订阅。

命令行客户端 `moor` 有三个子命令：`chat [--session <sid>]`、`exec -- <命令>`、`sessions`。

- 地址和 CA 从 `--url`、`--ca` 或 `MOOR_URL`、`MOOR_CA` 读取；token 从 `MOOR_TOKEN` 或 `--token-file` 读取。CA 文件必须含 PEM 证书（`-----BEGIN CERTIFICATE-----`），否则报错退出；`createClient` 同样拒绝这样的 `ca`。原因：Node 在 `ca` 为空字符串时退回系统根证书，CA 文件为空或被截断时客户端会悄悄信任所有公网证书（统一审查第 1 轮安全-2，中转端和客户端）。
- 打印回复时以 `text_delta` 增量为准，按消息 ID 记下已经显示过增量的消息；补发从一条消息的中间开始、拿不到开头的增量时，改用这条完整消息的文本。这样历史回放和断线补发都不会重复显示。
- 终端输出的过滤（用户决定，2026-12-21；统一审查第 1 轮安全-1，客户端）：服务端给的字符串（错误信息、结束原因、信号名）写进 `moor:` 提示行之前去掉所有控制字符（含换行），回复文字去掉 `\n`、`\t` 以外的控制字符，防止被攻破的 VM 或被提示注入的 claude 伪造 `moor:` 提示行、用 ESC 序列改写剪贴板或清屏。exec 的远端输出照 ssh 的惯例原样输出，不过滤。

### 15. 模拟 claude：录制真实 stdio，按脚本回放

- **录制**：
  - 录制脚本 `scripts/sdk-spike.ts` 在 SDK 和真实 claude 之间加一层旁路（test-kit 的 `createRecordingSpawn`），把双方的 stdio 逐行记成 JSONL：方向、内容、相对时间。正式的中转端入口不支持录制（review.md 第 2 组第 1 轮的待办）。中转端自己不把对话写到磁盘；claude 的会话记录由 `persistSession: false` 关掉（决策 8）。SDK 设了 `DEBUG_CLAUDE_AGENT_SDK` 时会往 `~/.claude/debug` 写调试日志，中转端的运行环境不设这个变量。
  - 录制只在开发 VM 里、先经用户同意后进行，claude 用开发 VM 自己的登录，不用宿主机上主代理会话的登录。
- **脱敏**：`scripts/redact-recording.ts` 把会话 ID、账号信息（邮箱、组织 ID）和任何形似 token 的字符串换成占位符，录制文件必须先过这一步才能提交。另有一个单元测试扫描所有已提交的录制文件，查不到邮箱和 token 形式的字符串。
  - 两层（用户决定，2026-12-21）：
    - 第一层：按账号的真实值精确替换。录制都来自固定的提示词，能出现在录制里的真实秘密就是录制用的那个账号自己的，这一层保证它们不进仓库。
    - 第二层：按格式猜的规则（邮箱、UUID、形似 token、秘密键名、文本里的赋值形式等），尽量多抓，不保证完整。以后审查再提第二层的格式漏洞，只有录制里实际可能出现时才采纳。
  - 各端手里有什么、做什么：
    - 录制端（开发 VM，录制旁路）：原样写进权限 700 的原始录制目录，不做处理。
    - 脱敏端（开发 VM，`redact-recording`）：
      - 输入是原始录制，加上命令行显式给出的两个账号文件：`.claude.json` 和 `.credentials.json`。缺任何一个、或读不出 OAuth token（`claudeAiOauth.accessToken`）和邮箱就报错退出，防止给错文件、悄悄少了第一层。
      - 读出的真实值只留在内存里，不打印、不写文件，错误信息里也不带。真实值包括：
        - `.credentials.json` 里键名含 token、secret、client、uuid 的字符串；
        - `.claude.json` 的 `oauthAccount` 里的 accountUuid、emailAddress、organizationUuid、organizationName；
        - 顶层的 userID 和 machineID。
      - 只用 8 个字符以上的值（邮箱不受这个限制），按子串找，不分大小写；邮箱另找 URL 编码的写法。更短的值不用（用户决定，2026-12-21）：按整词替换短值会撞上 `user`、`max`、VM 用户名这类协议字段、模型名和路径，悄悄改坏回放。所以显示名和全名不进第一层，由第二层按键名替换：fullName 是账号键名；displayName 模型列表也用，在 JSON 里只在账号对象里（同一个对象里有 emailAddress 或 accountUuid）才整个换掉；扫描判断账号对象比脱敏宽（对象里有键名含 email 或 account 的键就算）。不是 JSON 的文本里（如 Read 工具带行号的输出、grep 的结果），`displayName: …`、`"displayName": "…"` 这种写法的值一律换掉（不带引号时换到行尾），fullName、organizationName、accountName 同样处理，扫描也认这种写法。文本里的赋值写法还要认转义过的引号（`\"…\"`，没写完的 partial_json 里就是这样）和没有收尾引号的值。
      - 第一层只替换值，不替换键名。
      - 替换后的占位符和第二层一致：UUID 换成占位 UUID，邮箱换成 redacted-email-n，其余换成 REDACTED_n。
    - 流式分片：claude 的流式输出把一段文字拆成很多 `content_block_delta`，每片十几个字符，单看哪一片都认不出秘密。
      - 脱敏端：按内容块（`parent_tool_use_id` 加 `index`，遇到同一块的 `content_block_start` 重新开始）把 `text_delta.text`、`thinking_delta.thinking`、`input_json_delta.partial_json` 按顺序拼起来，用两层规则一起处理。
      - 三种分片都只在拼起来的整体上处理，单个分片不再过任何规则（单看一片，规则会误判：驼峰词被切开后像 token，JSON 的转义和键值会被改坏）。拼起来没有要换的，分片原样保留；有要换的，把替换后的全文放进这一块的第一片，其余分片的这个字段换成空串。回放时仍是合法的流，只是分片边界变了。
      - 拼起来的内容能解析成 JSON 的按 JSON 值处理；`partial_json` 不能解析的（中断时没写完）本来就不是合法 JSON，回放时也不会被解析，照常过两层规则。
    - 字段值里嵌套的 JSON（例如工具结果里 cat 出来的配置文件）：以 `{`、`[` 开头、能解析的，只按 JSON 值递归处理，不再交给文本规则。有要换的才重新编码，原文有换行时按 2 格缩进；没有要换的原样保留。
    - 扫描：
      - 脱敏端写出之前，用真实值和第二层规则扫描输出，包括拼起来的分片。还有残留就不写输出，只报条数和行号，不报内容。
      - 宿主机上的单元测试拿不到真实值，只跑第二层规则，同样会把分片拼起来扫。
      - 流式分片的内容以拼起来的整段为准，不再单独扫每一片：脱敏已经不逐片处理，单看一片时，切开的驼峰词会被误报成 token，让正常的录制脱敏不了。
      - 第二层的扫描规则有一部分独立于脱敏规则（已知前缀、更宽的键名、文本赋值），脱敏的规则漏了，扫描不会因为规则相同而一起漏。
  - 账号的配置也不进仓库（用户决定，2026-12-21）：初始化消息里从 claude.ai 同步来的命令、技能、插件、连接器和子代理列表（键 `commands`、`skills`、`plugins`、`mcp_servers`、`agents`、`slash_commands`）清空成空数组，`tools` 里来自账号连接器的 `mcp__` 开头的工具去掉；用量百分比（`utilization`）换成 0，登录凭据的过期时间（`credential_expires_at`）换成固定值。回放不依赖这些内容，7.1 用 SDK 实际回放时确认。
- **回放**：
  - test-kit 提供一个 `spawnClaudeCodeProcess` 实现，返回一个假的子进程对象。SDK 每写入一行，它就按脚本吐出随后的 claude 输出；`request_id` 这类动态字段按实际收到的请求替换。
  - 脚本可以注入故障，比如在第 k 行退出或在某行前延迟，用来测试中断和进程崩溃。注入故障属于"在真实录制基础上修改"，要在脚本文件头注明依据。
- **要录制的场景**：
  - 单轮纯文本回复；
  - 两轮对话；
  - 回复中途中断；
  - 调用 Bash 工具的一轮（跳过审批模式）。
- 录制文件绑定 SDK 和 claude 的版本，升级任何一个都要重新录制。

- 备选：手写假的 claude 输出。规则禁止凭空编造，而且 SDK 和 CLI 之间的初始化握手细节很容易编错。

### 16. 开发 VM

完整步骤写进 `docs/dev-vm.md`，由用户手动完成：

- Ubuntu Server 24.04 LTS，Hyper-V 第二代虚拟机，接 Default Switch。
- 建一个非 root 用户 `moor`；装 Node 24 以上、pnpm 和与 SDK 版本匹配的 claude CLI。
- 开发期间开 openssh-server，只允许密钥登录，供 `pnpm test:vm` 和同步代码用。这只是开发 VM 的便利，不代表正式 VM 的做法。
- 中转端从 VM 连宿主机上的管理端时，地址优先用 Default Switch 提供的 `<主机名>.mshome.net`，宿主机重启后它不变；不可用时改用宿主机在 Default Switch 上的 IP，IP 变了要重新生成证书。
- 宿主机需要一条防火墙规则放行管理端端口。由用户手动添加，测试代码不改防火墙。

### 17. 摘用 orca 代码

摘两处：

- `claude-agent-sdk-user-message-queue.ts`：几乎原样；
- `claude-agent-sdk-control-requests.ts` 的超时处理：只取 interrupt 用到的部分。

按 `CLAUDE.md` 在文件头标注来源和 commit `cb8c17e9`，并新建 `THIRD_PARTY_NOTICES` 登记。`@anthropic-ai/claude-agent-sdk` 精确锁定为 0.3.330，与 orca 对齐。

## Risks / Trade-offs

- **SDK 0.3.330 和开发 VM 里 claude CLI 的版本不匹配，初始化握手失败。** → 实现阶段第一个和 SDK 有关的任务，先在开发 VM 里用一个最小脚本跑通"`query()` 加队列、两轮对话、中断"，顺带完成第一次录制。版本搭配写进 `docs/dev-vm.md`。
- **SDK 对 `bypassPermissions` 有额外要求**（例如另需一个显式允许的开关）。→ 在上一条的最小脚本里一并验证，按实际情况调整会话的选项。
- **模拟 claude 和真实行为有偏差，测试全过、真实环境出错。** → 模拟只回放真实录制；端到端测试是 P0 收尾的必要步骤，在开发 VM 里用真实 claude 跑一遍全部验收项。
- **事件缓冲只在内存里**：中转端重启后会话和事件全部丢失，长时间断线超过 10000 条事件也会产生缺口。→ P0 接受；缺口有明确的 `STREAM_GAP` 告知，不会悄悄丢失。
- **宿主机上跑的 exec 测试用的是 Git Bash**，和 Linux 的 bash 有差异。→ 依赖 Linux 行为的断言只写在 Linux 专有测试里，在开发 VM 里跑。
- **开发 VM 开了 sshd**，和正式 VM"不开入站端口"的要求不一致。→ 只限开发 VM，只允许密钥登录，`docs/dev-vm.md` 和正式镜像的设计（P3）分开写。
- **`<主机名>.mshome.net` 不一定在所有环境都能解析。** → 有退路：改用 IP，IP 变了就重新生成证书。
- **限速按连接计，不按账号计**：一个使用端 token 可以同时开多条连接，每条都有自己的额度。→ P0 接受，开发环境只有用户自己。按账号限制并发连接数放到有多个子账号的阶段再做。
- **`docs/architecture.md` 8.1 的订阅凭据问题在开发 VM 上同样存在。** → P0 不处理，开发 VM 只有用户自己使用。

## Migration Plan

新建代码，没有迁移。回退：丢弃 `change/p0-relay-poc` 分支。

## Open Questions

- 开发 VM 访问宿主机，最终用 `mshome.net` 还是固定 IP：实现时按实测结果选，不影响规格和任务划分。
