# Design

## Context

现在三端的帧都是 JSON 文本，各端的解码函数（`packages/protocol/src/codec.ts`）一律丢弃二进制消息。中转端只有一次性返回的 `exec`：输出攒在内存里，每路最多 8 MiB，整条响应要放进一帧（`agent/src/exec.ts`）。

P0 留下的流控只做了最小防护（p0-relay-poc design.md 决策 9、11）：
- 使用端超过接收限速时被 1008 关闭；中转端超过时暂停读取（`manager/src/gateway.ts`）。
- 两个方向的发送积压超过 32 MiB 就 terminate。
- 管理端往使用端转发时不看使用端的积压。
- 中转端补发会按自己的积压分批（`agent/src/events.ts` 的 `REPLAY_PAUSE_BYTES`），实时推送不会：一条事件在同一次调用里写给所有订阅者。

claude-remote 的用法决定了本变更的范围（`reference/claude-remote/src/ssh.js`）：
- `execStream`：
  - `main.js` 的 `askBtw`（`/btw`）：stdin 一次写完，读 stdout 和 stderr，监听 `close`，取消时调 `ch.close()`；
  - `runClaude`：P1c 换成会话，不再用 `execStream`；
  - tmux 模式的 `tail -f`：v1 不做。
- SFTP：`list` 用 readdir，前端过滤隐藏文件；`stat`；`mkdir`；`rename`；`realpath('.')` 取家目录；`fastPut`、`fastGet` 带进度。`remove` 走的是 exec 的 `rm -rf`。
- 直接调 `sftp().fastPut` 的地方（`main.js` 的 `caps:skillAdd`）：写到确定的路径，覆盖已有的文件。
- 文件访问范围由使用端主进程检查（`insideRoot`：家目录或工作目录）。

orca 的做法（路径相对 `reference/orca/src`）：
- 浏览器网络隧道：
  - `shared/browser/network/tunnels/browser-network-tunnel-protocol.ts`：二进制帧，固定帧头，每帧数据最多 64 KiB；
  - `main/browser/network/tunnels/browser-network-tunnel-stream-state.ts`：按流的额度窗口。和终端共用一条 socket 时，每个流 512 KiB、整条连接 4 MiB；超额发送判为违规；
  - `paired-runtime-browser-network-transport.ts`：文本消息走 JSON 控制，二进制消息走隧道帧。
- 守护进程的背压（`main/daemon/transport/stream/daemon-stream-backpressure.ts`）：暂停产生数据的一方，合计高水位 4 MiB、低水位 1 MiB。
- 发送队列（`shared/network/websocket/ws-outbound-backpressure-queue.ts`）：每 25 ms 查一次积压。
- 本机文件访问限定在项目根目录（`main/ipc/filesystem/access/`），防的是被攻破的渲染进程。
- Windows 文件名规则：`main/filesystem/windows-entry-name.ts`。

## Goals / Non-Goals

**Goals:**
- P1c 的 `agent-remote.js` 能用这些接口拼出 `Remote` 类：
  - `execStream`；
  - `list`、`stat`、`mkdir`、`rename`、`remove`；
  - `upload`、`download`；
  - `homeDir`（`fs.realpath('.')`）；
  - 直接调 `sftp()` 的地方。

  拼不出来的地方，在本变更里补齐，不留给 P1c。
- 慢的使用端只拖慢它自己的连接，不让同一台 VM 的其他连接收到 `AGENT_OFFLINE`。
- 每项行为都能在宿主机上用模拟对象测。依赖 Linux 的（进程组、管道、权限、非 UTF-8 文件名）写成 `*.linux.test.ts`。

**Non-Goals:**
- 管理端不核对流的额度：额度由两端各自核对，管理端的内存由发送积压的规则兜底（决策 3）。
- 不做 SFTP 那样的句柄式随机读写：claude-remote 只整文件读写。
- 管理端不解析流数据：P2 审计算哈希时再加（决策 9）。

## Decisions

### 1. 流帧用二进制消息

照 orca 的隧道，流帧用 WebSocket 二进制消息；RPC、会话事件、`ctl` 照旧是 JSON 文本。格式（多字节整数都是大端）：

| 偏移 | 长度 | 字段 |
|---|---|---|
| 0 | 1 | 版本，固定 1 |
| 1 | 1 | 操作码：1 DATA、2 DATA_STDERR、3 CREDIT、4 END、5 ERROR、6 CANCEL |
| 2 | 4 | 流 ID，1 到 2³²−1 |
| 6 | 1 | 只在管理端⇄中转端：cid 长度 n，1 到 128 |
| 7 | n | 只在管理端⇄中转端：cid，ASCII，符合 `ID_PATTERN` |
| — | — | 载荷 |

每种操作码的载荷：

| 操作码 | 载荷 |
|---|---|
| DATA、DATA_STDERR | 1 到 65536 字节 |
| CREDIT | 4 字节无符号整数，1 到 524288 |
| END | 空，或不超过 1024 字节的 UTF-8 JSON 对象 |
| ERROR | 不超过 1024 字节的 UTF-8 JSON，形状同 RPC 错误 |
| CANCEL | 空 |

帧头和载荷长度在每一跳都校验，不合格就丢弃。END 和 ERROR 载荷里的 JSON 只由最终接收方解析：管理端只转发，不解析。

编解码放在 `packages/protocol/src/stream-frames.ts`：
- `encodeStreamFrame(frame, cid?)`；
- `decodeStreamFrame(bytes, { withCid })`，返回帧或丢弃原因。

现有的四个解码函数遇到二进制消息时改为交给它，返回值增加 `kind: 'stream'`。

**为什么不用 JSON 加 base64**：
- base64 多三分之一的流量；
- 每个 64 KiB 的块都要做一次 JSON 编解码，管理端还要校验嵌套深度；
- 用二进制帧，管理端只读 7 到 135 字节的帧头。

**为什么不另开一条 WebSocket 专门传流**：会多一套鉴权、绑定和连接数限制，流和会话也没法共用 cid 的生命周期。

### 2. 用 RPC 打开流，流 ID 由使用端选

orca 的 Open 帧只带"主机加端口"。我们打开时要带命令、路径、cwd 和覆盖选项：
- 走 RPC，参数校验、错误码、`BAD_REQUEST` 的回复方式都沿用现有的；
- P2 审计可以直接从请求参数里拿路径和命令。

流 ID 放在参数 `streamId` 里，由使用端选定。这样使用端在发出请求之前就能登记这个流，结果和数据先到哪个都不会丢。client-core 按连接从 1 开始递增分配，同一条连接上不重复使用。

打开的方法和结果：

| 方法 | 参数 | 结果 | END 载荷 |
|---|---|---|---|
| `exec.stream` | `streamId, command, stdin?, cwd?, timeoutMs?` | `{}` | `{exitCode, signal, timedOut}` |
| `fs.download` | `streamId, path` | `{size, mtimeMs}` | `{bytes}` |
| `fs.upload` | `streamId, path, overwrite?` | `{}` | `{bytes}` |

### 3. 额度窗口

数值取 orca"和终端共用一条 socket"的那一档：我们的流和会话事件、审批共用一条连接，情况相同。

- 每个流 512 KiB（`STREAM_WINDOW_BYTES`），每帧数据最多 64 KiB（`STREAM_MAX_DATA_BYTES`）。
- 每条使用端连接最多 8 个流（`MAX_STREAMS_PER_CONNECTION`），合计 4 MiB，正好是 orca 这一档的连接级窗口。不另做连接级的额度池。
- 初始窗口是协议常量，打开后双方直接按它发。
- 接收方在数据被消费后补额度，攒满 128 KiB 补一次（`STREAM_CREDIT_BATCH_BYTES`）：
  - 使用端：交给调用方的 Readable 被读走之后；
  - 中转端（上传）：写进临时文件之后。
- 往返 100 ms 时，单个流约 5 MiB/s，比默认限速高，所以瓶颈是限速，不是窗口。

两端各自核对（规格 stream-channel「超出额度只结束这一个流」）：
- 接收方：收到的总数 > 窗口 + 已补总数，判违规；
- 发送方：收到的额度总数 > 已发总数，判违规。

违规只结束这个流，不像 orca 那样关掉整条隧道，因为这条连接上还有会话订阅。

**管理端不核对额度**：管理端的内存由发送积压规则兜底（决策 8）。中转端不守额度、给使用端灌数据时，最多让那条使用端连接因积压超过 32 MiB 被断开，伤到的只是这个子账号自己。管理端核对额度要在两个方向记账，还要处理"判了违规但中转端还在发"的过渡状态，收益不抵复杂度。

### 4. 流的生命周期

**中转端**：流的状态放在 `agent/src/streams.ts`，按 `(cid, streamId)` 登记。

- 登记的时机：打开的处理函数一开始就同步登记，状态是"打开中"。打开中收到 CANCEL 或 `client_gone`，就记下"已取消"；打开完成后看到这个标记，立即收尾（结束进程、关文件、删临时文件），RPC 回 `CANCELLED`。
- 帧的处理顺序：连接层收到的流帧和 RPC、`client_gone` 走同一条微任务队列，按收到的顺序处理（踩坑要点"同一来源、彼此有先后依赖的消息走同一条队列"）。否则同一次读取里排在 CANCEL 前面的打开请求，会在 CANCEL 之后才登记。
- 终止帧：每个流恰好一个 END 或 ERROR，发出后注销。
- `client_gone`：结束这个 cid 的全部流，不发帧。
- 和管理端的连接断开：结束全部流。重连后，旧连接的 cid 不再有效。
- 发流数据之前，先看额度，再看自己到管理端的积压：不低于 1 MiB（沿用 `REPLAY_PAUSE_BYTES`）就每 5 ms 再看一次。
- 对未登记的流的帧，以及这类流不该收到的操作码（例如下载流收到 DATA）：未登记的直接丢弃；已登记的按违规结束，回 ERROR `BAD_REQUEST`。

**管理端**：在路由状态里登记 `(cid, streamId) → {agent, kind}`。
- 转发打开请求时登记，满 8 个或 ID 重复就直接回 `BAD_REQUEST`。
- 以下情况注销：
  - 打开的 RPC 回了错误；
  - 打开的 RPC 的结果改写后超过转发上限、改回 `INTERNAL` 时：中转端那头的流已经打开，管理端注销登记，并替这条使用端连接向中转端发这个流的 CANCEL，让中转端收尾；
  - 中转端发了 END 或 ERROR；
  - 使用端断开；
  - 中转端离线（同时对每个流给使用端发 ERROR `AGENT_OFFLINE`）。
- 未登记的流的帧悄悄丢弃，不写日志：流结束前后，CREDIT、DATA 和终止帧在路上交错是正常的，每帧写一行日志没有上限（8.3 的日志量问题）。格式不合格的二进制消息仍按非法帧记 `frame_dropped`。

**使用端（client-core）**：
- 打开的 RPC 超时后，对这个流发 CANCEL，让中转端收尾，再以 `timeout` 失败。
- 打开的 RPC 回了结果、但结果形状不合格时，中转端那头的流已经打开：发 CANCEL，以 `bad_response` 失败，等中转端的终止帧再释放 ID 和名额。打开中已经收尾（违规、终止帧、取消）的流，打开再失败时不重复收尾。
- 连接断开时，所有未结束的流以 `ClientError('disconnected')` 失败。
- 中转端的 ERROR 帧，转成 `RpcCallError`（带错误码和 `data`）交给调用方。
- 中转端违规，或者终止帧的载荷不合格：发 CANCEL，以 `ClientError('bad_response')` 失败。
- 同时超过 8 个流时，本地排队，不发出去让管理端拒绝。

### 5. 流式执行

`agent/src/exec-stream.ts`，复用 `exec.ts` 的启动方式（`<shell> -lc command`，Linux 上自成进程组）。

- `stdin` 写入后关闭。
- stdout、stderr 的数据按 64 KiB 切块，用 DATA、DATA_STDERR 发出，两路共用一个流的额度。额度用完或积压高时，暂停读这两个管道，子进程写满管道后自然停下。
- 结束：进程退出，并且两路管道都读完、数据都发出去之后，再发 END。
- 超时、取消、`client_gone`、和管理端断开，都向整个进程组发 SIGKILL。超时的 END 带 `timedOut: true`；其他三种情况，进程结束后只收尾，不再发帧（取消时发 ERROR `CANCELLED`）。
- 超时后的兜底：Windows 上只能结束 shell 本身，Linux 上自己 `setsid` 逃出进程组的子进程也杀不到，它们可能还拿着管道，`close` 一直不来。所以超时后：
  - 管道空闲 1 秒就断开两路管道。"空闲"指没有正在发的数据（等额度、等积压期间不算空闲），也没读到新数据。这样超时时已经产生、还在等额度的输出不会被丢掉。
  - 不论是否空闲，超时 10 秒后一律断开两路管道，免得一直在写的孤儿进程让流永远不结束。已经交给发送的数据照常送完，再发 END。代价是管道里还没读出的输出（最多约一个管道缓冲，64 KiB）丢弃，规格「流式执行的超时」写明了这个例外。
- `timeoutMs` 的范围和 `exec` 相同。不给就不超时：claude-remote 的 `/btw` 跑 `claude -p`，可能要几分钟。使用端断开最迟在心跳超时后被发现，进程随之结束。
- 输出不设总量上限：额度会让发送跟着接收方的速度走。

### 6. 下载和上传

**下载**（`agent/src/files.ts`）：
- 用 `O_RDONLY | O_NONBLOCK` 打开：管道没有写入方时，不带 `O_NONBLOCK` 的打开会一直卡住。`fstat` 不是普通文件就关掉，目录回 `is_dir`，其他回 `other`。对普通文件，`O_NONBLOCK` 没有影响。Windows 上没有 `O_NONBLOCK`（`fs.constants.O_NONBLOCK` 是 `undefined`），只用 `O_RDONLY` 打开：中转端只跑在 Linux 上，Windows 只是宿主机跑测试的环境，那里也没有会卡住打开的命名管道。
- 结果的 `size`、`mtimeMs` 取自 `fstat`。
- 之后从同一个文件描述符顺序读，每次最多 64 KiB，读到文件末尾就发 END，`bytes` 是实际发出的字节数。文件在下载过程中变长或变短，以读到的为准。

**上传**：
- 打开时先 `lstat` 目标：是目录回 `is_dir`；已存在且不覆盖，回 `exists`。
- 在目标目录建临时文件 `.<目标名>.moor-<8 位随机十六进制>.part`，用 `O_CREAT | O_EXCL | O_WRONLY`，权限 `0o666`（再由 umask 收窄）。上一级目录不存在时，这一步得到 `ENOENT`，回 `not_found`。
  - 临时文件名按 UTF-8 不超过 255 字节：目标名太长时，只取它的开头一段（按字符截，不切断 UTF-8），否则合法的目标名会因为临时文件名超长（`ENAMETOOLONG`）上传不了。
- 收到的 DATA 按顺序写入，写完补额度。
- 收到使用端的 END 后关闭文件，再放到目标路径：
  - 覆盖：`rename`；
  - 不覆盖：`link` 到目标再删临时文件。目标已存在时 `link` 失败（`EEXIST`），回 ERROR `FS_FAILED`、`exists`。`link` 不会覆盖，所以不覆盖的语义没有竞态。VM 的 ext4 和宿主机测试用的 NTFS 都支持硬链接。
- 失败、取消、`client_gone`、和管理端断开时，关闭文件、删除临时文件。
  - 收到 END、正在放到目标时又取消或断开：不等放到目标完成，照常回 ERROR `CANCELLED`（断开时不发帧）。这时目标可能已经放好，规格「上传文件」写明了这个例外。用户在最后一刻按 Ctrl+C 才会碰上，影响只限于这个子账号自己的文件。
- 覆盖时，新文件的权限按新建文件算，不保留原文件的权限。claude-remote 的 `fastPut` 也不保留。

**为什么写临时文件再改名**：上传中途失败或断线时，不留下半截的目标文件，已有的文件也保持原样。这是 orca 上传管道（`agent-session-attachment-upload`）的 commit/abort 两步，换成了文件系统上的做法。

### 7. 文件 RPC

`agent/src/files.ts`：

| 方法 | 参数 | 结果 | 做法 |
|---|---|---|---|
| `fs.list` | `path` | `{entries, truncated, omitted}` | `opendir`，名字按 Buffer 读，用 `TextDecoder('utf-8', {fatal:true})` 判断，不合法的计入 `omitted`；每个条目 `lstat`；满 10000 个（`FS_LIST_MAX_ENTRIES`）停下，`truncated` 为 true |
| `fs.stat` | `path` | `{type, size, mtimeMs, atimeMs}` | `stat`（跟随符号链接） |
| `fs.mkdir` | `path, recursive?` | `{}` | `mkdir` |
| `fs.rename` | `from, to, overwrite?` | `{}` | 不覆盖时先 `lstat(to)`，存在就回 `exists`，再 `rename` |
| `fs.remove` | `path, recursive?` | `{}` | `lstat`：目录加 `recursive` 用 `rm({recursive:true})`；目录不加 `recursive` 用 `rmdir`；其他用 `unlink`。都不跟随符号链接 |
| `fs.realpath` | `path` | `{path}` | `realpath` |

- 条目的 `type`：`file`、`dir`、`symlink`、`other`。`size` 是 `lstat` 的大小，`mtimeMs`、`atimeMs` 取整毫秒。
- 路径：
  - 非空，按 UTF-8 不超过 4096 字节（`FS_PATH_MAX_BYTES`），不含 NUL，不符合的由协议层回 `BAD_REQUEST`；
  - 绝对路径原样用，相对路径相对 `os.homedir()` 解析；
  - 不展开 `~`，和 SFTP 一致：claude-remote 的 `resolve` 在使用端把 `~` 换成 `homeDir()`。
- 错误映射：

  | errno | `reason` |
  |---|---|
  | `ENOENT` | `not_found` |
  | `EEXIST` | `exists` |
  | `ENOTDIR` | `not_dir` |
  | `EISDIR` | `is_dir` |
  | `ENOTEMPTY` | `not_empty` |
  | `EACCES`、`EPERM` | `permission` |
  | `ENOSPC`、`EDQUOT` | `no_space` |
  | 其他 | `other` |

  `message` 固定写"file operation failed"，不带路径和 errno 原文。
- `fs.list` 的结果最大约 10000 × 400 字节 ≈ 4 MB，放得进一帧。协议层校验 `entries` 用 `failFastArray`（踩坑要点"对端数据里的数组用 `failFastArray`"）。

### 8. 网关流控

五条规则一起，目标是"慢的连接只拖慢自己"。

1. **使用端超过接收限速：暂停读取，不再 1008 关闭**。
   - `serveClient` 改成和 `serveAgent` 一样：超限后，后来的帧按序排队，暂停读取 socket，令牌够了再按序处理；暂停期间不判心跳超时。
   - 默认值从每秒 1 MiB、20 帧（最多攒 100），改为每秒 4 MiB、200 帧（最多攒 1000）。字节最多攒 32 MiB，不变。
   - 上传 4 MiB/s 时，约 64 个数据帧加 32 个 CREDIT。
2. **中转端连接积压时，暂停读取绑定它的使用端**。
   - 每次往中转端发帧后，看它的 `bufferedAmount`：达到 4 MiB，这台中转端标为"拥塞"；之后每 25 ms 查一次，降到 1 MiB 以下就解除。
   - 拥塞期间，绑定它的使用端连接全部 `pause()`，已经读到的帧留在各自的队列里不处理。解除后按原顺序处理，再 `resume()`。
   - 每处理一帧都重新看拥塞状态，所以积压最多是 4 MiB 加一帧，到不了 32 MiB。
   - 数值用 orca 守护进程的合计值（4 MiB 和 1 MiB）。管理端到中转端是 VM 网络，正常时积压很小。
3. **使用端连接积压时，通知中转端**。
   - 每次往使用端发帧后，看它的 `bufferedAmount`：达到 8 MiB，向它的中转端发 `client_flow`（`paused: true`），之后每 25 ms 查一次；降到 6 MiB 以下，发 `paused: false`。
   - 中转端收到后，暂停向这个 cid 推送会话事件（决策 10）。流的数据不在这里管，有额度限着。RPC 响应也不在这里管，见 Risks。
   - 中转端（重新）上线时，新连接不知道之前的暂停状态：管理端对绑定它、仍处在暂停中的使用端连接补发一次 `paused: true`，之后照常在降到 6 MiB 以下时发 `paused: false`。
   - 中转端不在线、`client_flow` 没发出去时不记 `client_flow` 日志。
   - 两个值都定在流的额度之和（4 MiB）以上：8 个流同时满速下载时，管理端为这条连接积着的流数据最多约 4 MiB，只要会话事件没堆起来，就不会触发暂停，也不会因为下载一直停着会话事件。
4. **积压在减少的连接，不按心跳判超时**。
   - 每次心跳检查时，`bufferedAmount` 比上次检查时小，就记下"积压减少"的时间。超过心跳超时没收到对端的数据或 pong 时，如果最近 4 倍心跳超时以内积压减少过，不断开；否则断开。
   - 原因：慢链路上，管理端发出的 ping 排在几 MiB 的数据后面，对端的 pong 也就晚到。数据一直在送达，说明对端活着。
   - 为什么是 4 倍，不是"比上次检查时少"就行：两端的内核替连接缓存了几 MiB。对端读的是内核里的数据时，管理端自己的积压会一动不动。开发 VM 实测：对端稳定地每秒读约 1.6 MiB，管理端的积压停了约 1.9 秒没变（任务 5.1）。默认 30 秒的超时下，慢于每秒约 100–200 KiB 的链路就会被误断。放宽到 4 倍（默认 2 分钟）后，能覆盖到每秒约 25–50 KiB 的链路。Windows 上内核一次收下整个 send，管理端的积压很快归零，这条规则在 Windows 上基本不起作用。管理端部署在 Linux 上，所以对应的场景测试只在开发 VM 上跑。
   - 对端完全不读时，积压不动，最迟 4 倍心跳超时后断开。代价是：带着积压死掉的对端，最长要 2 分钟才发现。内存仍然由 client_flow 和 32 MiB 的上限兜底。
5. **兜底**：积压超过 32 MiB 就 terminate，这条保留。按上面几条，只剩"使用端自己同时发出很多大输出的请求又不读"会触发。

**为什么不在使用端慢时暂停整条中转端连接**：一个慢设备会卡住同一台 VM 的所有连接；中转端自己的发送缓冲会涨到上限，导致所有使用端都收到 `AGENT_OFFLINE`。

**落在代码里**：
- `Peer` 增加 `bufferedAmount`；
- 路由状态在发帧之后调网关给的回调，网关在回调里判断水位；
- 25 ms 的轮询只在拥塞或暂停期间运行。

### 9. 审计的前提

架构 4.3 写明，上传下载每个流记一条：路径、大小和哈希；哈希由管理端按自己转发的数据计算。本变更不实现审计，但保证管理端能看到每个流的全部数据，并且是按顺序的明文：二进制帧只是换了编码，不加密。打开请求的参数（路径、命令）也经过管理端。P2 在路由的流登记里加上哈希状态就行。

### 10. 中转端的游标推送

`agent/src/events.ts` 的订阅状态由两种变成三种：

| 状态 | 怎样收事件 | 有没有等着的 Promise |
|---|---|---|
| 补发中 | 游标逐条发 | 有：`session.subscribe` 的响应在补发完成后才回 |
| 实时 | `publish` 时直接发 | 没有 |
| 落后 | 游标逐条发 | 没有 |

- 新增一个整个中转端共用的流控对象 `FlowControl`：
  - `isPaused(cid)`：这个 cid 是否被管理端暂停；
  - `backlog()`：到管理端的发送积压；
  - `onResume(cid, listener)`：这个 cid 恢复时通知。

  中转端连接层收到 `client_flow` 时更新它；收到 `client_gone`、和管理端断开时，清掉对应的暂停状态。
- `publish`：对每个实时订阅者，先看这个 cid 是否暂停、积压是否不低于 1 MiB。是的话，把它转为"落后"，游标停在这条事件；否则直接发。
- 游标的推进（补发中和落后共用一个 `pump`）：
  - cid 暂停时停下，等 `onResume`；
  - 积压高时停下，每 5 ms 再看；
  - 追上最新序号：补发中的转为实时，并完成 Promise；落后的转为实时。
- 淘汰：`publish` 往环形缓冲追加之后，检查补发中和落后的游标是否早于保留的最早序号。
  - 补发中的：以 `STREAM_GAP` 失败，和现在一样；
  - 落后的：取消订阅，经连接层发 `subscription_lost`（cid、sid、`oldestSeq`）。

  暂停期间没有 `pump` 在跑，所以淘汰要在 `publish` 时检查。
- 订阅者数（P1a 无人值守的计时用）里，落后的也算。

### 11. client-core 的接口

在 `MoorClient` 上增加（`packages/client-core/src/streams.ts`）：

```ts
execStream(params: { command: string; stdin?: string; cwd?: string; timeoutMs?: number }): Promise<{
  stdout: Readable; stderr: Readable;
  result: Promise<{ exitCode: number | null; signal: string | null; timedOut: boolean }>;
  cancel(): void;
}>;
download(path: string): Promise<{ size: number; mtimeMs: number; data: Readable; result: Promise<{ bytes: number }>; cancel(): void }>;
upload(path: string, source: AsyncIterable<Uint8Array>, options?: { overwrite?: boolean; onProgress?: (bytes: number) => void }): {
  result: Promise<{ bytes: number }>; cancel(): void;
};
```

- 外层的 Promise 在打开的 RPC 有结果时完成。打开失败时，中转端回了错误的以 `RpcCallError` 失败；超时、结果不合格、连接断开等以 `ClientError`（`timeout`、`bad_response`、`disconnected` 等）失败，见决策 4。
- `result` 在 END 到来时完成，在 ERROR、断开、违规时失败。
- 额度在 Readable 被读走时补；用 `'data'` 事件读，就是读一块补一块。
- 上传按额度从 `source` 取数据，切成不超过 64 KiB 的块发出，`source` 读完后发 END。
- 普通文件 RPC 直接用现有的 `call`。
- 三种 handle 另有 `closed: Promise<void>`：这个流的 ID 和名额释放时完成，也就是收到终止帧（END、ERROR）、打开失败、排队中被取消、连接断开或客户端关闭时；不会失败。`cancel()` 之后用它等中转端回应 CANCEL 的终止帧（命令行按 Ctrl+C 时最多等 5 秒，见决策 14）。
- `subscription_lost`：按 `STREAM_GAP` 同样处理，调 `onGap(oldestSeq)`，把 `lastSeq` 置为 `oldestSeq - 1`，再订阅。
- `isUsableLocalName(name)`：本地文件名校验，摘自 orca `src/main/filesystem/windows-entry-name.ts` 的 `isWindowsUnusableEntryName`（MIT，文件头写明来源，登记进 `THIRD_PARTY_NOTICES`）。
  - 改动一：不看当前平台，一律按 Windows 规则判断。使用端以 Windows 为主，在 Linux 上开发和测试时，规则也要一样。
  - 改动二：另外拒绝空名字、`.`、`..`、含 `/` 或 `\` 的、含 U+0000 到 U+001F 的、按 UTF-8 超过 255 字节的。

P1c 的 `agent-remote.js` 在这些接口上拼出 `Remote` 类：
- `execStream` 包成 ssh2 通道的样子（`data`、`stderr.data`、`close(code)`、`close()`）；
- `upload` 先用 `fs.stat` 选出不重名的文件名，再上传；
- `download` 写到 `.part` 后改名；
- `list` 在使用端过滤隐藏文件；
- `homeDir` 用 `fs.realpath('.')`。

### 12. 路径范围：中转端不限，使用端校验文件名

orca 把本机文件访问限定在项目根目录，防的是权限更低的渲染进程。Moor 的情况不同：
- 中转端执行的 `exec` 本来就能读写 VM 里的任何文件；
- VM 里的一切按子账号读得到对待（架构 8.4）。

在中转端限制目录不增加安全性，反而挡住 claude-remote 现有的用法（例如查看 `/tmp` 下的任务输出）。所以：
- 中转端只校验路径的格式：非空、不含 NUL、UTF-8 不超过 4096 字节、不含落单的代理项（`isWellFormed()`）。最后一条是因为 Node 的 fs 把落单的代理项换成 U+FFFD，`a\ud800` 实际操作的是 `a\ufffd`；
- 能访问哪些目录，由使用端主进程决定：P1c 保留 claude-remote 的 `insideRoot`；
- 远端给的文件名要写到本地时，先经 `isUsableLocalName` 校验。威胁是被攻破的 VM 给出 `con`、`a:b`、`x.` 这样的名字，在 Windows 上打开设备、写进隐藏的数据流，或者留下资源管理器删不掉的文件。

### 13. 协议的增量

- `METHODS` 加：`exec.stream`、`fs.download`、`fs.upload`、`fs.list`、`fs.stat`、`fs.mkdir`、`fs.rename`、`fs.remove`、`fs.realpath`。
- 错误码加：`FS_FAILED`（`data.reason` 用 schema 校验）、`CANCELLED`。
- `ctl` 加：`client_flow`（管理端到中转端）、`subscription_lost`（中转端到管理端带 cid，管理端到使用端不带）。
- 各端的解码函数：

  | 函数 | 新接受的 |
  |---|---|
  | `decodeFromClient` | 流帧（不带 cid） |
  | `decodeFromAgent` | 流帧（带 cid）、`subscription_lost` |
  | `decodeAtAgent` | 流帧（带 cid）、`client_flow` |
  | `decodeAtClient` | 流帧（不带 cid）、`subscription_lost` |

  方向不对的 `ctl` 由 schema 拒绝，丢弃。
- 常量：
  - `STREAM_WINDOW_BYTES` 524288
  - `STREAM_MAX_DATA_BYTES` 65536
  - `STREAM_CREDIT_BATCH_BYTES` 131072
  - `STREAM_CONTROL_PAYLOAD_MAX_BYTES` 1024
  - `MAX_STREAMS_PER_CONNECTION` 8
  - `FS_PATH_MAX_BYTES` 4096
  - `FS_LIST_MAX_ENTRIES` 10000
- 管理端的水位（4/1 MiB、8/6 MiB）和 25 ms 的检查间隔是 `manager/src/gateway.ts` 里的常量，不进配置：调这些值要同时考虑流的额度，不该由部署的人随手改。

### 14. 命令行客户端

```
moor upload [--overwrite] [连接选项] <本地文件> <远端路径>
moor download [--overwrite] [连接选项] <远端路径> [<本地路径>]
moor ls [连接选项] <远端路径>
moor exec --stream [连接选项] -- <命令...>
```

- `upload`：
  - 先打开本地文件，读不出来时打印 `moor: cannot read local file`，以 1 退出，不连接；
  - 成功时不输出，以 0 退出。
- `download`：
  - 不给本地路径时，取远端路径最后一段；过不了 `isUsableLocalName` 的，打印 `moor: remote name cannot be used as a local file name; give a local path`，以 2 退出；
  - 本地目标已存在且没有 `--overwrite`：打印 `moor: local file exists (use --overwrite)`，以 1 退出，不连接；
  - 下载先写到目标所在目录的 `.<名字>.moor-<随机>.part`，END 到了再放到目标；失败、取消时删除临时文件。临时文件名和中转端一样，按 UTF-8 不超过 255 字节，名字太长时只取开头一段。
  - 放到目标：加了 `--overwrite` 用 `rename`；没加时和中转端的上传一样，`link` 到目标再删临时文件，目标在下载期间被建出来时 `link` 得到 `EEXIST`，打印 `moor: local file exists (use --overwrite)`，以 1 退出，不覆盖。文件系统不支持硬链接（如 FAT、exFAT）时，先 `lstat` 确认目标不存在再 `rename`。
  - 连接前查本地目标时，`lstat` 的错误不是 `ENOENT`（如 `ENOTDIR`、`EACCES`）的，打印 `moor: cannot write local file`，以 1 退出，不连接。
- `ls`：
  - 每行 `<类型> <大小> <修改时间> <名字>`。类型：`d` 目录、`-` 文件、`l` 符号链接、`?` 其他。修改时间是 UTC 的 ISO 8601。按名字的码点排序。
  - 名字里的转义：控制字符（C0、DEL、C1）写成 `\xHH`；双向控制字符和其他不可见字符写成 `\u{HHHH}`；反斜杠写成 `\\`。
  - `truncated` 时，标准错误打印 `moor: listing truncated`；`omitted` 大于 0 时，打印 `moor: <n> entries with non-UTF-8 names omitted`。
- `exec --stream`：
  - 远端输出原样写到本地的标准输出和标准错误。不过滤：和现在的 `exec` 一样，这是用户自己要看的命令输出；
  - 退出码规则和 `exec` 相同；
  - SIGINT 时取消流，等 ERROR 到达（最多 5 秒）后以 130 退出；
  - 本地的标准输出或标准错误被关掉（例如接了 `| head`，写入得到 EPIPE）：不再往本地写，取消流（远端已经结束的不用取消），等终止帧（最多 5 秒）后以 1 退出，不打印堆栈。
- `upload`、`download` 在 SIGINT 时同样取消流、等终止帧（最多 5 秒），`download` 删掉本地的临时文件，以 130 退出。
- FS 错误打印成 `moor: FS_FAILED (<reason>)`，其他 RPC 和流的错误沿用现在的 `describe`。
- 都不显示进度：命令行只用来验收。进度在 P1c 的使用端界面里显示，client-core 的 `onProgress` 已经提供。

### 15. 新的测试手段

- **测试连接收发流帧**：test-kit 网关脚手架的 `TestConnection` 增加 `sendStream(frame)` 和 `nextStream(pred)`，用协议包的编解码收发流帧。测试替身中转端也用它们回流帧。
- **慢的对端**：沿用 P0 `send-buffer.int.test.ts` 的办法，暂停测试连接底层的 socket。test-kit 增加 `readSlowly(conn, { resumeMs, pauseMs })`：反复暂停、恢复，模拟慢链路，用于"积压在减少时不判超时"和"积压降下来后恢复"的场景。实测（任务 5.1）：`readSlowly` 恢复的几毫秒里就能读走好几 MiB，在宿主机和开发 VM 上都慢不下来；需要真正慢读的场景改为在测试里按块读（每读到一小块就暂停 socket，过 10 ms 再恢复）。断言积压变化的场景（慢链路上的大量数据）放在 `*.linux.test.ts`，因为 Windows 内核一次收下整个 send，管理端看不到积压。断言前先确认前提成立：积压确实超过了阈值（踩坑要点"依赖输入形态的测试先断言这个形态"）。
- **事件推送的场景**：在 `SessionEvents` 这一层测，用假的发送函数和假的 `FlowControl`：
  - 假的积压可以手动设置，也可以按已发字节累加、按时间减少；
  - 不需要模拟 claude 产生 4 MiB 的消息。

  接口定义（`SessionEvents` 的构造参数和 `FlowControl`）由主代理先写好，交给写测试的子代理。
- **流管理的场景**：中转端的 `streams.ts` 同样用假的发送函数和假的积压测"积压高时暂停发流数据"。端到端的流行为（额度、取消、断开）用 test-kit 启动的真实管理端和中转端，在集成测试里测。
- **只在 Linux 上测的**（`*.linux.test.ts`，由 `pnpm test:vm` 在开发 VM 跑）：
  - 进程组被结束；
  - 下载命名管道不卡住；
  - 权限为 `000` 的目录（中转端不是 root）；
  - 名字含 `0xFF` 字节的文件；
  - 符号链接相关的场景。

  Windows 上建符号链接要特权，所以放在 Linux 上。
- **不需要新的录制**：本变更没有"claude 会怎样"的前提，都是中转端和管理端自己的行为。
- **端到端**：在开发 VM 上，用命令行客户端：
  - 上传、下载一个 50 MiB 的文件，比对哈希；
  - `ls` 家目录；
  - `exec --stream` 跑 `claude -p`，确认输出是边产生边显示的。

### 16. 跟变更一起改的总体设计

`docs/architecture.md`：
- 3.3 信封里 `stream` 那行，改成二进制流帧的说明；列出 P1b 的 RPC 方法和新的 `ctl`；
- 3.4：
  - 方法列表改成本变更的；
  - 安全性一段补上：中转端不限制目录，使用端校验本地文件名（决策 12）；
- 4.3「记什么」表的「exec 和文件」行，改成用户确认过的文字：
  > 使用端发起的每条 exec 命令，含流式执行；改名、删除、建目录记路径；上传下载每个流记一条：路径、大小和哈希。哈希由管理端按自己转发的数据计算，不用中转端报的。不存文件内容。列目录、stat、realpath 不记。
- 第 7 节 P1b 那行补上网关流控；
- 8.3：
  - 删掉已经解决的三条：
    - 发送积压上限假定积压只有一两帧（决策 8 的第 2 条）；
    - 管理端转发给使用端不看积压（第 3 条）；
    - 实时推送一次写给多个订阅者（决策 10）。
  - 第一条（1008 关闭后重连拿到满的令牌桶）改写：使用端已改为暂停读取，按身份合计限速仍待 P2。
  - 新增"RPC 响应不受流控"和"上传的临时文件在中转端崩溃时留下"（见 Risks）。

单独提交（任务 1.1）。

## Risks / Trade-offs

- [RPC 响应不受流控：使用端同时发出几个大输出的 `exec`，又在慢链路上，积压可能超过 32 MiB 被断开，重连后重试又断] → 大输出改用 `exec.stream`，P1c 的 `agent-remote.js` 对已知输出大的命令（历史记录、jsonl）用流式。记进 8.3。
- [中转端连接的接收限速每秒 4 MiB，等于一台 VM 所有下载的总吞吐上限] → 限速可以在管理端配置里调。P0 定这个值是为了防中转端把管理端打满，二进制帧不用 JSON 解析以后，调高的代价不大，等有实测数据再改。
- [管理端不核对额度：不守额度的中转端能让自己的使用端连接因积压被断开] → 伤到的只是这个子账号自己（架构 8.4）。两端各自核对，正常的中转端不会出现。
- [`fs.rename` 不覆盖时是先检查再改名，中间有竞态] → VM 只有这个子账号在用，竞态只会来自它自己的进程。上传用 `link`，没有这个问题。
- [中转端被 SIGKILL 或崩溃时，上传的临时文件 `.*.moor-*.part` 留在目标目录] → 名字以点开头，`list` 在使用端默认被过滤。记进 8.3，和"exec 的进程组没人结束"放在一起，以后由中转端启动时清理。
- [不是 UTF-8 的路径没法访问：协议里的路径是 JSON 字符串] → `fs.list` 报出 `omitted` 个数，使用端能提示。claude-remote 走 SFTP 时也按 UTF-8 解码名字，没有退步。
- [不给 `timeoutMs` 的 `exec.stream`，进程一直跑到使用端断开] → 使用端断开最迟在心跳超时后被发现，进程组随之结束；中转端崩溃时同 8.3 的进程组问题。
- [慢链路上 25 ms 的轮询] → 只在拥塞或暂停期间轮询，一条连接一个定时器。
- [`isUsableLocalName` 在 Linux 上也拒绝 Windows 不能用的名字] → 是有意的：使用端以 Windows 为主，同一份远端数据在两边的行为要一样。命令行客户端可以给出本地路径绕开。

## Migration Plan

只影响开发环境和测试：
- 使用端超过限速时，不再收到 1008；
- 二进制消息不再一律丢弃；
- 断言旧行为的测试在协议组和网关组里按新规格改。

回退的办法是丢弃 `change/p1b-files-and-streams` 分支，或者回退它的合并提交。
