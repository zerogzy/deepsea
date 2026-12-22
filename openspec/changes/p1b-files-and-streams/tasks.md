# Tasks

每组是一个功能，组内的做法：
1. 先由子代理按规格写场景测试；
2. 再写实现和单元测试；
3. 单项测试（`pnpm test:related <改动的文件...> <本组的场景测试目录>`）通过后一起提交，tasks.md 的勾选随这次提交；
4. 接着做下一组，不逐组审查。

全部完成后在第 11 组统一审查。审查记录写进本变更目录的 `review.md`。标"需用户"的任务，要先经用户同意或由用户完成。

## 1. 设计文档（不写场景测试：这一组只改文档）

- [x] 1.1 按 design.md 决策 16 修改 `docs/architecture.md`：
  - 3.3 的信封和方法列表；
  - 3.4 的方法列表和安全性一段；
  - 4.3「exec 和文件」行，用决策 16 里的原文；
  - 第 7 节 P1b 那行；
  - 8.3 的删改和新增。

  单独提交。验证：
  - 这次提交只改了 `docs/architecture.md`；
  - 3.3 列出的方法和 `ctl` 与 design.md 决策 13 一致；
  - 4.3 的文字和决策 16 的引文逐字相同；
  - 8.3 不再有"管理端转发给使用端不看使用端的积压"和"把一条实时事件推给多个订阅者时在同一次调用里连续写出"两条

## 2. 协议包（wire-protocol；stream-channel 的帧格式）

- [x] 2.1 主代理写接口定义：
  - `packages/protocol/src/stream-frames.ts`：操作码、`StreamFrame` 类型、`encodeStreamFrame`、`decodeStreamFrame` 的签名，以及决策 13 的常量；
  - `METHODS` 和 `MethodSpec` 加决策 13 的九个方法，参数和结果的 schema 先写成拒绝一切的占位；
  - 错误码加 `FS_FAILED`、`CANCELLED`，`FS_FAILED` 的 `data.reason` 类型；
  - `ctl` 加 `client_flow`、`subscription_lost` 两种类型；
  - 四个解码函数的返回值加 `kind: 'stream'`。

  不含实现。验证：`pnpm typecheck` 通过
- [x] 2.2 列出断言了旧形状的测试：grep "二进制消息被丢弃""1008"（使用端限速）、错误码列表、`decodeAt*` 返回值的断言。范围包括 `*.linux.test.ts`、测试替身手写的回应（`packages/cli/test/fake-agent.ts` 等）和 P0、P1a 的场景测试。把清单写进本任务下面，作为 2.5 的输入。验证：清单里每一项都写了文件和断言的位置

  清单（2.2 的结果）：
  - 二进制消息被丢弃。这些用例发的都是"JSON 原样作为二进制消息"，按新规则首字节 `{` 不是版本 1，仍然丢弃，断言本身不用改；用例名和注释要按 MODIFIED 的「二进制消息」改成"不符合流帧格式的二进制消息"：
    - `packages/protocol/test/scenarios/wire-protocol/validation.test.ts` 437–447 行，`describe('二进制消息')` 的两个 `it.each`（场景测试，子代理改）；
    - `packages/protocol/test/scenarios/wire-protocol/frame-size.test.ts` 63–66 行，"未超过上限的二进制消息仍然丢弃"（场景测试，子代理改）；
    - `manager/test/scenarios/wire-protocol/invalid-frames.int.test.ts` 36 行（使用端发）、72 行（中转端发），以及 48 行的注释（场景测试，子代理改）；
    - `agent/test/connection.int.test.ts` 118–123 行"二进制消息丢弃"（主代理改）；
    - `packages/client-core/test/client.int.test.ts` 177–189 行"非法帧和二进制消息丢弃"（主代理改）。
  - 错误码列表：`packages/protocol/test/scenarios/wire-protocol/error-response.test.ts` 18–32 行，"错误码正好是规格列出的十一个"，要加 `FS_FAILED`、`CANCELLED`（场景测试，子代理改）。
  - 1008（使用端限速），留到 5.1：`manager/test/scenarios/gateway-routing/rate-limit.int.test.ts` 24–45、67–87、101–114 行；`manager/test/gateway.int.test.ts` 29 行起"使用端超限被 1008 关闭后不回关闭帧"（主代理的集成测试，5.2 改）。同属第 5 组的限速默认值：`packages/test-kit/test/gateway.test.ts` 60 行断言使用端默认 `framesPerSec` 为 20（意图是"没给的用默认值"，5.2 改默认值时改成和 `DEFAULT_LIMITS` 比）。
  - 查过、不用改的：
    - `decodeAt*`、`decodeFrom*` 返回值的断言（`frame-format.test.ts`、`validation.test.ts`、`codec.test.ts`、`p1a-methods.test.ts`、`p1a-error-codes.test.ts`、`agent/test/scenarios/agent-exec/timeout.test.ts`）：都是 `kind` 为 `ok`、`drop`、`reply`、`close` 的 JSON 帧，新增的 `kind: 'stream'` 只对二进制消息出现。`validation.test.ts` 456 行"管理端从中转端不接受 ctl"断言的是 `agent_status`、`client_gone` 被丢弃，新规则下仍成立；
    - 测试替身：`manager/test/scenarios/helpers.ts` 70 行、`send-buffer.int.test.ts` 58 行的模拟中转端忽略二进制消息，P0/P1a 的场景用不到流帧；`packages/cli/test/fake-agent.ts` 没有手写 `ctl` 或二进制消息；
    - `*.linux.test.ts`：没有断言二进制消息、错误码列表或解码结果的。
- [x] 2.3 派子代理按 `specs/wire-protocol` 和 `specs/stream-channel` 写场景测试：
  - `packages/protocol/test/scenarios/wire-protocol/`：
    - 按 MODIFIED 改「二进制消息」；
    - 新增「合法的流帧」「客户端认得新增的错误码」「FS_FAILED 带原因」，以及「连接层通知的种类」的三个场景（在解码函数这一层测）。
  - `packages/protocol/test/scenarios/stream-channel/`：「格式不对的流帧」的编解码部分，每种不合格的情况各一个用例。
  
  stream-channel 其余场景的去处：
  - 「合法的数据帧」「结束帧的载荷不合格」「中转端超出额度」「使用端断线」：第 9 组；
  - 「管理端和中转端之间的帧带 cid」：第 4 组；
  - 「格式不对的流帧」里"连接保持、其他流照常"的部分：第 4 组（管理端）和第 9 组（使用端）；
  - 其余：第 6、7 组。
  
  验证：测试能运行，并且因为还没有实现而失败
- [x] 2.4 实现：
  - 流帧的编解码；
  - 九个方法的参数和结果 schema：路径规则按决策 7，`fs.list` 的 `entries` 用 `failFastArray`；
  - 新错误码和 `ctl` 的 schema；
  - 四个解码函数接受二进制消息。管理端、中转端、client-core 收到 `kind: 'stream'` 先按丢弃处理，分别到第 4、6、9 组再实现。
  
  补单元测试：
  - 每个方法的合法参数，以及缺字段、取值不对、多余字段被去掉；
  - `streamId` 为 0、超过 2³²−1；
  - 路径含 NUL、超过 4096 字节；
  - `timeoutMs` 超过 10 分钟。
  
  验证：
  - 单项测试全部通过：协议包相关的单元测试，加上 wire-protocol、stream-channel 场景测试；
  - 用"帧上限内塞满非法元素的 `fs.list` 结果"测解码耗时，和 P0 的同类测试用一样的上限；
  - 对每种操作码，用长度刚好在上限、超过上限 1 字节的载荷各测一次
- [x] 2.5 按 2.2 的清单改旧断言：
  - 派子代理按 MODIFIED 的 wire-protocol「二进制消息」，只改场景测试里的断言和公共辅助函数，不补新场景；
  - 主代理改自己写的单元测试和测试替身里的旧形状。
  
  断言 1008 关闭的限速测试，在本组不受影响（网关到第 5 组才改），留到 5.1 按 MODIFIED 的规格改。验证：协议包、manager、agent、cli、client-core 的相关测试全部通过；`pnpm test:vm` 通过

## 3. 测试工具（不写场景测试：测试工具）

- [x] 3.1 test-kit 的 `TestConnection`：
  - 增加 `sendStream(frame)`、`nextStream(pred)`，用协议包的编解码收发流帧；
  - 已有的 `next(pred)` 收到二进制消息时，仍按原样交出 Buffer。
  
  验证：单元测试经 test-kit 网关在两条测试连接之间收发每种操作码的流帧，编解码结果和发出的一致

  注（实施时补充）：管理端到 4.3 才转发流帧，所以本组的单元测试（`packages/test-kit/test/streams.test.ts`）先在一对本地 ws 连接之间收发；"经 test-kit 网关在两条测试连接之间收发"的用例随 4.3 一起提交（`packages/test-kit/test/gateway-streams.int.test.ts`）。
- [x] 3.2 test-kit 增加 `readSlowly(conn, { resumeMs, pauseMs })`：反复暂停、恢复测试连接底层的 socket，返回停止函数。验证：单元测试确认开启后，这条连接收到 4 MiB 数据的时间比不开启时长，停止后恢复正常速度

## 4. 网关：流的转发（gateway-routing；stream-channel 里管理端的部分）

- [x] 4.1 主代理写接口定义：
  - 路由状态里流登记的类型；
  - `Router.handleClientMessage`、`handleAgentMessage` 对二进制消息的分支（签名不变，只加注释说明行为）；
  - `Peer` 加 `bufferedAmount`。
  
  验证：`pnpm typecheck` 通过
- [x] 4.2 派子代理按 `specs/gateway-routing` 写场景测试，放在 `manager/test/scenarios/gateway-routing/`：
  - 「流只在打开它的使用端连接和中转端之间转发」「每条使用端连接的流有上限」「流帧的方向」「中转端离线时结束经过它的流」「事件丢失的通知只发给订阅了这个会话的连接」的全部场景；
  - `specs/stream-channel` 的「管理端和中转端之间的帧带 cid」；
  - 「格式不对的流帧」里管理端这一侧：连接保持，同一连接上的其他流照常。
  
  测试用 test-kit 网关、模拟中转端和使用端的测试连接，以及 3.1 的流帧收发。验证：测试能运行，并且因为还没有实现而失败
- [x] 4.3 实现 design.md 决策 4 里管理端的部分：
  - 流登记；
  - 满 8 个和 ID 重复时回 `BAD_REQUEST`；
  - 按方向过滤操作码；
  - 加 cid、去 cid；
  - 终止帧、打开失败、使用端断开、中转端离线时注销；
  - 中转端离线时发 ERROR `AGENT_OFFLINE`；
  - 未登记的流帧悄悄丢弃，格式不对的记 `frame_dropped`；
  - 转发 `subscription_lost` 并去掉订阅。
  
  验证：
  - 本组的场景测试全部通过；
  - 路由的单元测试覆盖"打开请求转发后、响应回来前流已登记""中转端被新连接替换时旧连接上的流都收到 `AGENT_OFFLINE`"；
  - 日志里没有流的载荷

## 5. 网关：流控（gateway-routing）

- [x] 5.1 派子代理按 `specs/gateway-routing` 修改和补充 `manager/test/scenarios/gateway-routing/`：
  - 按 MODIFIED 改「使用端发帧过快」「中转端不读数据」；
  - 新增「中转端连接积压时暂停读取使用端」「使用端连接积压时通知中转端」「发送积压在减少的连接不按心跳判超时」的场景。
  
  测试用 3.2 的 `readSlowly`、暂停 socket 的办法和调短的心跳配置，断言前先确认前提成立（积压确实超过了阈值）。验证：测试能运行，并且因为还没有实现而失败

  实施注明：`readSlowly` 在宿主机和开发 VM 上都慢不下来，测试改为按块读；「慢链路上的大量数据」和"积压先减少后停住"放在 `slow-link.linux.test.ts`（Windows 内核一次收下整个 send，见 design 决策 15、lessons）。实测发现第 4 条"比上次检查时少"会误断慢连接，经用户决定改为"最近 4 倍心跳超时以内减少过"（提交 8bb6e00）。
- [x] 5.2 实现 design.md 决策 8：
  - 使用端超限时暂停读取，和中转端共用排队逻辑；
  - 改限速的默认值；
  - 中转端拥塞时暂停读取绑定它的使用端；
  - 使用端积压时发 `client_flow`；
  - 心跳检查算上积压减少；
  - 25 ms 的轮询只在拥塞或暂停期间运行。
  
  同时更新 `gateway.ts` 文件头的说明。验证：
  - 本组的场景测试全部通过；
  - 按踩坑要点"加'超过就断开'的上限前……"，列出所有往使用端连接和中转端连接写数据的路径，写进 `gateway.ts` 文件头；
  - 测"合法的最大突发"不被误断：8 个流各送满 512 KiB 的同时，回一条 16 MiB 的响应，连接不断开；可以发 `client_flow`，但积压降下来后要发 `paused: false`，会话事件随后照常送达（用户决定，2026-12-22：一条 16 MiB 的响应交给 ws 时积压就超过 8 MiB，按决策 8 第 3 条必然发 `client_flow`；"满速下载不触发"由场景「积压没到 8 MiB 不通知」保证）；
  - 对决策 8 的第 2、3、4 条各做一次变异检查：去掉这一条，守着它的测试失败

## 6. 中转端：流管理和流式执行（stream-channel 中转端的部分；agent-exec）

- [x] 6.1 主代理写接口定义：
  - `agent/src/streams.ts` 的流登记、额度记账、发送函数（带积压检查）、取消和收尾的签名；
  - `agent/src/exec-stream.ts` 的处理函数签名；
  - 连接层发流帧、收流帧的入口；
  - 共用的 `FlowControl` 接口（决策 10，第 8 组用）。
  
  验证：`pnpm typecheck` 通过
- [x] 6.2 派子代理写场景测试：
  - `agent/test/scenarios/agent-exec/`：「流式执行命令」「流式执行的超时」的全部场景。「命令超时」里"两个 sleep 都已结束"写成 `*.linux.test.ts`。
  - `agent/test/scenarios/stream-channel/`：
    - 「接收方不补额度时发送方停下」「补回额度后接着发」：用流式执行；
    - 「取消流式执行」「打开后不等结果立即取消」「流式执行中使用端断开」：进程是否结束要在 Linux 上查，写成 `*.linux.test.ts`；
    - 「中转端和管理端断开」：用 test-kit 的 `startTcpProxy` 切断，进程是否结束写成 `*.linux.test.ts`；
    - 「积压高时暂停发流数据」：用 `streams.ts` 的接口，配假的积压。
  
  集成测试用 test-kit 的网关、中转端和使用端测试连接（3.1）。验证：测试能运行，并且因为还没有实现而失败
- [x] 6.3 实现 design.md 决策 4 里中转端的部分：
  - 连接层收发二进制消息，流帧和 RPC、`client_gone` 走同一条微任务队列；
  - 流登记，打开中就登记；
  - 两种额度违规的判断；
  - 终止帧；
  - `client_gone` 和断开时收尾；
  - 发数据前看积压。
  
  验证：「积压高时暂停发流数据」通过；单元测试覆盖：
  - 打开中收到 CANCEL；
  - 未登记的流帧被丢弃；
  - 已登记的流收到不该收的操作码，回 `BAD_REQUEST`
- [x] 6.4 实现 design.md 决策 5（`exec.stream`）。验证：本组的全部场景测试通过，含 `pnpm test:vm` 跑的 Linux 测试

## 7. 中转端：文件操作（agent-files；stream-channel 里上传下载的部分）

- [x] 7.1 主代理写接口定义：`agent/src/files.ts` 的各处理函数签名、错误映射函数，以及家目录的注入方式（测试用临时目录当家目录）。验证：`pnpm typecheck` 通过
- [x] 7.2 派子代理写场景测试：
  - `agent/test/scenarios/agent-files/`：`specs/agent-files` 的全部场景。以下几个写成 `*.linux.test.ts`：
    - 「没有权限」：要求中转端不是 root，测试先断言这一点；
    - 「名字不是合法 UTF-8」；
    - 「下载管道」；
    - 符号链接的场景（「列出各种条目」「跟随符号链接」「断开的符号链接」「删除符号链接不影响目标」「解析符号链接」）。
  - `agent/test/scenarios/stream-channel/`：
    - 「结果先于数据」「打开失败」「大量数据按顺序送达」「补回的额度超过收到的数据」「下载结束」；
    - 「读文件中途出错」：写成 `*.linux.test.ts`，下载 `/proc/self/mem`，偏移 0 读出 EIO；
    - 「上传时不等额度」「取消上传」「上传中使用端断开」；
    - 「管理端读得慢时下载照常完成」：调低 test-kit 网关对中转端的限速。
  
  验证：测试能运行，并且因为还没有实现而失败
- [x] 7.3 实现 design.md 决策 7 的六个普通文件 RPC 和错误映射。验证：agent-files 里这六个方法的场景测试通过；单元测试确认 `FS_FAILED` 的 `message` 里不含路径和 errno 原文
- [x] 7.4 实现 design.md 决策 6（下载和上传）。验证：本组的全部场景测试通过，含 `pnpm test:vm` 跑的 Linux 测试；单元测试确认失败、取消、断开三种情况下目标目录里都没有临时文件（名字形如 `.<目标名>.moor-<8 位十六进制>.part`）
  - 实施中的调整：
    - `fs.list` 先读出全部名字（最多 10000 个），再以 32 的并发做 `lstat`，结果按读出的顺序排。一个接一个 `lstat` 时，宿主机并行跑测试的负载下 10000 个条目要 28～38 秒，「条目太多」超时；改后单独 0.6 秒，负载下通过。
    - `fs.list` 读出名字之后条目被删掉（`lstat` 得到 `ENOENT`）的跳过；`lstat` 的其他失败（例如目录没有 x 权限）按 `FS_FAILED` 回。
    - 「管理端读得慢时下载照常完成」：配置校验要求 `bytesBurst` 不小于 16 MiB，单调字节限速对 8 MiB 的数据不生效，测试改用帧数限速（每秒 16 帧、突发 16 帧，约每秒 1 MiB），并先断言管理端日志里有 `agent_paused`。
    - 7.2 的 `/proc/self/mem`：开发 VM 上偏移 0 读出 EIO，照原计划用。

## 8. 中转端：游标推送（session-event-stream）

- [x] 8.1 主代理写接口定义：
  - `SessionEvents` 的构造参数改为接受 `FlowControl`；
  - "落后"状态的类型；
  - 连接层发 `subscription_lost` 的入口。
  
  先 grep 出 `publish`、`subscribe`、`unsubscribe` 的全部调用方，确认它们依赖的前提在新设计下仍然成立：`publish` 同步返回序号；订阅的响应在补发完成后才回。把结论写进 `events.ts` 文件头。验证：`pnpm typecheck` 通过
- [x] 8.2 派子代理按 `specs/session-event-stream` 写场景测试，放在 `agent/test/scenarios/session-event-stream/`：三条新需求的全部场景。在 `SessionEvents` 这一层测，用假的发送函数和假的 `FlowControl`（design.md 决策 15）；「暂停太久」把保留上限设为 10。验证：测试能运行，并且因为还没有实现而失败
- [x] 8.3 实现 design.md 决策 10：
  - 三种订阅状态，补发和落后共用 `pump`；
  - `publish` 对每个订阅者看暂停和积压；
  - 在 `publish` 时检查淘汰并发 `subscription_lost`；
  - 连接层收到 `client_flow` 时更新 `FlowControl`，收到 `client_gone`、断开时清除。
  
  验证：
  - session-event-stream 的全部场景测试通过，P0 和 P1a 的同目录测试也照常通过；
  - `connection.int.test.ts` 补一个用例：经真实管理端收到 `client_flow` 后，这个 cid 不再收到事件；
  - 无人值守计时的测试照常通过（落后的订阅者也算订阅者）
  - 实施中的调整：
    - 「经真实管理端」的用例：模拟的 claude 一轮吐出 64 条约 1 MiB 的事件，使用端暂停读取，以管理端日志里的 `client_flow` 作前提；没有游标推送时，管理端到这条连接的积压超过 32 MiB 被断开（变异检查确认）。另加一个保留上限为 16 的用例，确认使用端经管理端收到 `subscription_lost`、之后不再收到这个会话的事件。
    - `events.test.ts`「等待期间游标指向的事件被淘汰」的 `oldestSeq` 由 4 改为 2：按决策 10 在 `publish` 时检查补发中游标的淘汰，第一条被挤出时就失败，那时保留的最早序号是 2。测试同时断言 `publish` 那一刻就已失败。
    - `SessionManager` 的选项 `sendBacklog` 换成必填的 `flow` 和 `sendSubscriptionLost`。

## 9. client-core：流接口（stream-channel 里使用端的部分）

- [x] 9.1 主代理写接口定义：
  - `MoorClient` 加 `execStream`、`download`、`upload`（design.md 决策 11）；
  - `isUsableLocalName`；
  - `subscription_lost` 的处理写进文件头的约定。
  
  验证：`pnpm typecheck` 通过
- [x] 9.2 派子代理写场景测试，放在 `packages/client-core/test/scenarios/stream-channel/`：
  - 「合法的数据帧」「结束帧的载荷不合格」「中转端超出额度」「使用端断线」；
  - 「格式不对的流帧」里使用端这一侧（连接保持，其他流照常）。
  
  中转端用测试连接模拟，经真实的 test-kit 网关。`isUsableLocalName` 不在场景里单独测，由 cli-client「远端名字不能用作本地文件名」（第 10 组）覆盖。验证：测试能运行，并且因为还没有实现而失败
- [x] 9.3 实现 design.md 决策 11：
  - 流 ID 分配；
  - 额度在 Readable 被读走时补；
  - 超过 8 个流本地排队；
  - 打开超时时发 CANCEL；
  - 违规和断开的处理；
  - 上传按额度从 `source` 取数据；
  - `subscription_lost` 按 `STREAM_GAP` 处理。
  
  验证：本组的场景测试通过；`client.int.test.ts` 补用例：
  - 第 9 个流排队，前一个结束后才发出；
  - 打开超时后发出了 CANCEL；
  - 收到 `subscription_lost` 后以 `oldestSeq - 1` 重新订阅
  - 实施中的调整：
    - 流 ID 每条连接从 1 起递增，断开后重新从 1 起；一个流从发出打开请求起占 ID 和名额，到终止帧、打开失败或连接断开才释放（取消、违规发了 CANCEL 的也等终止帧）。
    - ws 一次交出的多条消息里，流的终止帧可能先于打开 RPC 的结果被处理：外层 Promise 照常按 RPC 结果结算，流上的 ERROR 只让 `result` 失败。
    - 终止帧（END）的载荷不合格时也发 CANCEL，但管理端收到 END 时已注销这个流，CANCEL 会被丢弃；中转端那边流已结束，不影响。
    - `subscription_lost` 与 `STREAM_GAP` 共用一段处理：真的丢了事件才回调 `onGap`，把 lastSeq 置为 `oldestSeq - 1` 再订阅；再订阅时又遇到 `STREAM_GAP` 就按错误里的 `oldestSeq` 照此再来一次。
- [x] 9.4 `isUsableLocalName`：从 orca `src/main/filesystem/windows-entry-name.ts` 摘用，按决策 11 改动；文件头写明来源和改动，`THIRD_PARTY_NOTICES` 登记。验证：
  - 单元测试覆盖保留设备名（含带扩展名、带尾随空格和点、`com¹`）、结尾的点和空格、`<>:"|?*`、`/` 和 `\`、控制字符、`.` 和 `..`、空名字、超过 255 字节，以及一组普通名字（含中文）能通过；
  - 在 Linux 上（`pnpm test:vm`）结果相同

## 10. 命令行客户端（cli-client）

- [x] 10.1 派子代理按 `specs/cli-client` 修改和补充 `packages/cli/test/scenarios/cli-client/`：
  - 按 MODIFIED 补「收到事件丢失的通知」；
  - 新增「上传文件」「下载文件」「列目录」「流式执行命令」的全部场景。「按 Ctrl+C」写成 `*.linux.test.ts`。
  
  测试以子进程方式运行 CLI，连 test-kit 启动的管理端和中转端，远端文件放在测试自己的临时目录。输出格式以 design.md 决策 14 为准。验证：测试能运行，并且因为还没有实现而失败
- [x] 10.2 实现 design.md 决策 14：
  - `upload`、`download`、`ls`、`exec --stream` 的参数解析和执行；
  - 下载的临时文件和改名；
  - `ls` 名字的转义；
  - SIGINT 时取消流；
  - `subscription_lost` 的提示复用 `STREAM_GAP` 的那一行。
  
  同时更新 `main.ts` 文件头的约定和 `USAGE`。验证：
  - cli-client 的全部场景测试通过，含 `pnpm test:vm` 跑的 Linux 测试；
  - `args` 的单元测试覆盖新子命令：缺参数、多余参数以 2 退出，并打印用法
  - 实施中的调整：
    - 「名字含控制字符」也写成 `*.linux.test.ts`：Windows 上建不出名字含控制字符的文件。
    - client-core 的 handle 加了 `closed`（决策 11 的补充，ec79f0a、029cc21），`exec --stream` 按 Ctrl+C 后用它等终止帧最多 5 秒；`upload`、`download` 按 Ctrl+C 同样处理，`download` 删临时文件（决策 14 的补充）。
    - 远端名字不能用作本地文件名时以 2 退出，不打印用法；本地写失败打印 `moor: cannot write local file`，以 1 退出。
    - `ls` 的转义用小写十六进制（`\x1b`、`\u{202e}`），和审批参数里的 `\uXXXX` 一致。

## 11. 收尾

- [x] 11.1 派子代理在端到端测试里补 design.md 决策 15 的几项。验证：测试在 `MOOR_E2E=1` 下能运行，不设时不运行。几项如下：
  - 上传、下载一个 50 MiB 的文件，比对哈希；
  - `ls` 家目录；
  - `exec --stream` 跑 `claude -p`，确认输出是边产生边显示的。
  - 实施中的调整：测试只确认了不设 `MOOR_E2E` 时不运行、类型检查通过；真正运行在 11.4。"边产生边显示"的判据：文字增量至少分成 5 阵到达（相隔不到 50 ms 的算一阵），第一条和最后一条相隔至少 1 秒。
- [x] 11.2 统一审查：按 `docs/review-and-testing.md`「审查循环」做功能审查和安全审查，改动从提案提交算起（`git diff <提案提交>..HEAD`）。量大，按模块拆给多个审查子代理：protocol、manager、agent、client-core 和 cli、test-kit。记录写进 `review.md`。安全审查除了必查项，还要查：
  - 流帧只在登记过的连接之间转发，cid 不能由使用端伪造，中转端不能把流帧发给别的连接；
  - 二进制帧的解码对任意输入不抛异常、不越界读，耗时和长度成正比；
  - 日志和错误响应里没有流的载荷、文件内容、路径和 errno 原文；
  - `exec.stream` 的命令作为单个参数交给 shell，不经过拼接；
  - 取消、断开、超时之后没有留下进程、文件描述符和临时文件；
  - 下载落盘前用了 `isUsableLocalName`，临时文件和目标在同一目录；
  - 流控的几条规则不会让一个使用端拖慢绑同一台中转端的其他使用端，除了"中转端连接拥塞"这一条（设计如此）。
  
  验证：本轮没有采纳的意见
- [x] 11.3 用 merge 把最新的 main 合进分支，再跑 `pnpm test:full`。验证：全部通过
- [x] 11.4 需用户：经用户同意后，在开发 VM 加真实 claude 的环境下跑 `MOOR_E2E=1 pnpm test:e2e`，会用到订阅额度。验证：全部通过。发现问题要改代码的，改完再过单项测试和审查
  - 实施中的调整：第一次运行 claude -p 的提示词被 `--tools` 吞掉，1be4929 加 `--` 后重跑这个文件通过；实测文字增量分 28 阵到达，首末相隔约 2.5 秒，是边产生边显示的。
- [ ] 11.5 向用户报告：完成了哪些功能、全量测试和端到端测试的结果、审查记录的位置、过程中改过的设计。验证：用户回复确认

## Workflow follow-up

- 用户确认后，在分支上归档变更（`/openspec-archive-change`），再用 `git merge --no-ff` 合回 main。
- 合并提交的说明写明：变更名、包含的功能、全量测试和端到端测试的结果，以及审查记录的位置。
