# 审查记录

按 `docs/review-and-testing.md` 记录每轮每条意见、采纳与否、理由和对应的提交。按 tasks.md，本变更不逐组审查，任务 11.2 统一审查一次。意见编号的前缀：

- 功能审查：F-protocol、F-client（client-core）、F-cli（命令行和 test-kit）、F-agent、F-manager；
- 安全审查：S-client（使用端三个包）、S-agent、S-gw（protocol 和 manager）。

## 统一审查（任务 11.2）

### 第 1 轮

审查范围：`git diff dda320d..8fee5a0`（任务 1.1–11.1）。八个只读审查子代理：功能审查 protocol、client-core、cli 和 test-kit、agent、manager 各一个，安全审查使用端三个包、agent、protocol 和 manager 各一个。

| 意见 | 内容 | 处理 | 理由 | 提交 |
|---|---|---|---|---|
| S-client-1 | 流在打开中收到违规帧或终止帧后，打开的 RPC 再失败或超时，ID 和名额不释放，`closed` 不完成 | 采纳 | 必须改。打开失败的处理不论之前状态都走一遍：已收尾的不再重复，仍在登记的按失败原因释放或等终止帧 | 4764c54 |
| F-client-1 | 打开的结果形状不合格（bad_response）时直接释放名额，不发 CANCEL，中转端那头的流（比如 exec.stream 的进程）一直不收尾 | 采纳 | 按打开成功处理：发 CANCEL，等终止帧再释放 | 4764c54 |
| F-client-2 | 调用方销毁 Readable 却不调 `cancel()`，之后的数据被丢掉、不补额度，中转端停在窗口满 | 采纳（只写文档） | 和 Node 的 Readable 一样由调用方负责；文件头写明要取消流 | f805eda |
| F-client-3 | stdout、stderr 共用额度，只读一路时另一路写满窗口后整个流停住 | 采纳（只写文档） | 共用额度是决策 3 定的；文件头写明两路都要读 | f805eda |
| F-client-4 | 上传流收到 DATA、上传收到的额度超过已发、ERROR 载荷不合格、上传在打开中被取消，这几个分支没有用例 | 采纳 | 补 4 个用例，各自做变异检查 | e7c6242 |
| F-client-5 | 打开超时后立即释放名额，管理端还登记着，可能短时间内超出管理端的 8 个流 | 采纳（只写文档） | 迟到的响应 `call` 层已经交不出来，修要改 RPC 层；超出时管理端拒绝打开，不越过上限。文件头写明 | f805eda |
| F-client-6 | source 的 `next()` 一直不返回时，取消、断开都不会让上传退出 | 采纳（只写文档） | 迭代器协议没法打断挂住的 `next()`；文件头写明 source 要自己能结束 | f805eda |
| F-client-7、S-client-4 | END 的 bytes 不和实际收到的字节数核对，下载总量不和 size 比 | 不采纳 | design 写明以实际读到的为准；不老实的中转端本来就能伪造内容 | — |
| S-client-2 | open 状态违规后等终止帧才释放，没有超时，恶意中转端能占满名额 | 不采纳 | 本地提前释放后管理端仍占着名额，只是把失败挪到管理端的拒绝上；而且只影响连到这台中转端的这个子账号自己 | — |
| S-client-3、F-cli-4 | 不覆盖时只在连接前 lstat 一次，最后的 rename 会覆盖下载期间被建出来的目标 | 采纳 | 决策 14 补：不覆盖时 link 到目标再删临时文件，EEXIST 时提示 local file exists、退出 1；不支持硬链接时先 lstat 再 rename | c6c493c、f8eb427 |
| S-client-5 | 连接失败时上传已打开的本地文件句柄不显式关闭 | 不采纳 | 连接失败后进程马上退出，句柄随之释放 | — |
| F-cli-1、S-client-6 | 下载的临时文件名比目标名多 20 字节，目标名 236～255 字节时建不出来 | 采纳 | 临时文件名的规则抽到 protocol 的 `partFileName`，按 UTF-8 不超过 255 字节，名字按字符截；决策 6、14 补一句 | c6c493c、1d24c59、f8eb427 |
| F-cli-2 | upload、download 按 Ctrl+C 的处理没有测试 | 采纳 | 子代理补场景测试 | ffa7159 |
| F-cli-3 | ls 截断、有名字不是 UTF-8 时的两行提示，CLI 这一侧没有测试 | 采纳 | 子代理补场景测试 | ffa7159 |
| F-cli-5 | lstat 的错误不是 ENOENT 时也提示 local file exists | 采纳 | 决策 14 补：打印 cannot write local file，退出 1，不连接 | c6c493c、f8eb427 |
| F-cli-6 | exec --stream 的本地输出被关掉（EPIPE）时，CLI 以未捕获异常退出并打印堆栈 | 采纳 | 给 stdout、stderr 挂 error 监听：取消流、等终止帧、以 1 退出 | 98f32bc |
| F-cli-7 | ZWJ、变体选择符也被转义，组合 emoji 显示成 `\u{fe0f}` | 不采纳 | 和决策 14 的字面一致：Default_Ignorable 的字符一律转义，防止名字看起来一样 | — |
| F-protocol-1 | END、ERROR 载荷的 JSON 不限嵌套层数，和 JSON 帧不一致 | 采纳 | 解析后按 MAX_JSON_DEPTH 检查；valueDepthExceeds 先单独挪到 json-depth.ts | 64fc867、c841410 |
| F-protocol-2 | 路径里落单的代理项能通过校验，Node 的 fs 把它换成 U+FFFD，操作的是另一个文件 | 待用户定 | 是收紧决策 12 的路径格式校验，属于安全设计，先问用户 | — |
| F-agent-1 | 流式执行超时后 1 秒兜底销毁管道，等额度时暂停读管道，已产生的输出被丢掉 | 采纳 | 兜底改为管道空闲时才计时，读到数据时取消、发完重新计；新增 linux 测试，修复前 4 次都失败 | 285f8cf |
| F-agent-2、S-agent-2 | opened、openFailed 按 (cid, streamId) 找流，会误伤同一个键上别的流 | 采纳 | 每次打开请求生成一个标记，登记时记下，opened、openFailed 只处理标记相同的流 | fdb368f |
| F-agent-3、S-agent-1 | 上传收到 END、正在落盘时又收到 CANCEL 或断开，目标可能已经放好，使用端却收到取消 | 待用户定 | 两种改法（END 之后忽略 CANCEL；或规格写明 END 之后的取消不保证目标不变）都改对外可见的语义 | — |
| F-agent-4 | 上传的临时文件名比目标名多 20 字节，目标名超过约 235 字节时建不出来 | 采纳 | 用 protocol 的 `partFileName` | d87d90e |
| S-agent-3 | 覆盖原本是 0600 的文件时新文件按 0666 & ~umask 建，权限位丢失 | 不采纳 | 0o666 是 design 定的，审查员也只是提示 | — |
| F-manager-1 | 中转端重新上线时对仍暂停的使用端连接补发 client_flow paused，design 和测试都没有 | 采纳 | 决策 8 第 3 条补这一句（补充细节）；补测试，去掉补发那一行时失败 | a23b274、6b8ecfe |
| F-manager-2 | client_flow 没发出去（中转端不在线）也记日志 | 采纳 | 只在发出去时记；决策 8 第 3 条同时写明 | a23b274、43945b7 |
| F-manager-3、S-gw-2 | 打开流的结果超过转发上限、改回 INTERNAL 时，流仍登记着，中转端那头不收尾 | 采纳 | 改回 INTERNAL 后注销流，并向中转端发这条连接的 CANCEL；去掉注销、去掉 CANCEL 各自让新用例失败 | e1ccefe |
| F-manager-4 | 方向不对的流帧每帧记一条 frame_dropped，日志量大 | 不采纳 | 和格式不合格的帧现在的做法一样；日志量的控制属于 architecture.md 8.3，留到 P2 | — |
| F-manager-5 | 中转端路径上的 send_buffer_full 不再有测试 | 不采纳 | 代码路径和使用端共用，使用端那条有测试 | — |
| S-gw-1 | 中转端拥塞解除后按加入顺序处理使用端连接，后面的可能一直轮不到 | 不采纳 | 属于"中转端拥塞"那条设计例外，受影响的都是绑定同一台中转端的同一个子账号 | — |
| S-gw-3 | 中转端拥塞期间，绑定它、队列里有帧的使用端连接不判心跳超时 | 待用户定 | 要改规格里的场景，先问用户 | — |
