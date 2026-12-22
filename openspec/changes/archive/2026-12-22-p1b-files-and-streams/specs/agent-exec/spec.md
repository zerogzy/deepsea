## ADDED Requirements

### Requirement: 流式执行命令

中转端 SHALL 提供 `exec.stream` RPC，参数为 `streamId`、`command`，可选 `stdin`、`cwd`、`timeoutMs`，按流通道打开一个执行流。
- 执行方式和 `exec` 相同：同样的 shell，同样的系统用户；
- `stdin` 在打开时一次给完，写入后关闭；没给时立即关闭；
- 命令的标准输出用 DATA 帧、标准错误用 DATA_STDERR 帧，边产生边送，不设总量上限；
- 命令结束、两路输出都送完后发 END，载荷为 `{"exitCode":<整数或 null>,"signal":<信号名或 null>,"timedOut":<布尔>}`；
- 工作目录不存在或 shell 启动失败时，打开的 RPC 回 `EXEC_FAILED`。

#### Scenario: 输出边产生边送
- **WHEN** 使用端流式执行 `echo a; sleep 2; echo b`
- **THEN** 使用端在命令开始后 1.5 秒内收到 `a\n`，之后收到 `b\n`，最后收到 END，`exitCode` 为 0，`timedOut` 为 false

#### Scenario: 标准输出和标准错误分开
- **WHEN** 使用端流式执行 `echo out; echo err >&2; exit 3`
- **THEN** DATA 帧合起来是 `out\n`，DATA_STDERR 帧合起来是 `err\n`，END 的 `exitCode` 为 3

#### Scenario: 传入标准输入
- **WHEN** 使用端流式执行 `cat`，`stdin` 为 `abc`
- **THEN** DATA 帧合起来是 `abc`，END 的 `exitCode` 为 0

#### Scenario: 输出超过 exec 的上限
- **WHEN** 使用端流式执行一条向标准输出写 20 MiB 数据的命令，收到数据就补回额度
- **THEN** 收到的 20 MiB 和命令写出的完全一致，END 的 `exitCode` 为 0

#### Scenario: 工作目录不存在
- **WHEN** 使用端调 `exec.stream`，`cwd` 指向不存在的目录
- **THEN** RPC 返回错误码 `EXEC_FAILED`，没有流帧

### Requirement: 流式执行的超时

`exec.stream` 不给 `timeoutMs` 时 SHALL 不设超时：命令一直运行，直到自己结束、使用端取消或使用端断开。给了 `timeoutMs` 时，取值范围和 `exec` 相同，超出最大值回 `BAD_REQUEST`。超时时，中转端结束该命令和它启动的全部子进程，送完已产生的输出，然后发 END，`timedOut` 为 true。例外：超时 10 秒后仍没送完（使用端一直不补额度，或者逃出进程组的子进程还在写），中转端断开两路管道，已经交给发送的数据照常送完再发 END，管道里还没读出的输出丢弃。

#### Scenario: 命令超时
- **WHEN** 使用端流式执行 `echo started; sleep 100 & sleep 100; wait`，`timeoutMs` 为 500
- **THEN** 使用端收到 `started\n`；大约 0.5 秒后收到 END，`timedOut` 为 true；命令启动的两个 `sleep` 进程都已结束

#### Scenario: 超时取值超出范围
- **WHEN** 使用端调 `exec.stream`，`timeoutMs` 大于 10 分钟
- **THEN** RPC 返回错误码 `BAD_REQUEST`，没有执行命令
