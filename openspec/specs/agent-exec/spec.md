# agent-exec Specification

## Purpose

规定中转端执行命令的 RPC：客户端在 VM 里执行一条 shell 命令，拿回退出码和输出。使用端的很多功能（历史记录、模型列表等）要靠它实现。

## Requirements

### Requirement: 执行一条命令

中转端 SHALL 提供 `exec` RPC，参数为 `command`，可选 `stdin`、`cwd`、`timeoutMs`。中转端用配置的 shell 以中转端进程的系统用户身份执行该命令，返回 `exitCode`、`signal`、`stdout`、`stderr`、`timedOut`、`truncated`。命令以非 0 退出是正常结果，不算 RPC 错误。

#### Scenario: 执行成功
- **WHEN** 客户端调用 `exec`，`command` 为 `echo hi`
- **THEN** 返回 `exitCode` 为 0，`stdout` 为 `hi\n`，`timedOut` 和 `truncated` 为 false

#### Scenario: 命令以非 0 退出
- **WHEN** 客户端调用 `exec`，`command` 为 `echo oops >&2; exit 3`
- **THEN** RPC 成功返回，`exitCode` 为 3，`stderr` 为 `oops\n`

#### Scenario: 传入标准输入
- **WHEN** 客户端调用 `exec`，`command` 为 `cat`，`stdin` 为 `abc`
- **THEN** 返回的 `stdout` 为 `abc`

#### Scenario: 工作目录不存在
- **WHEN** 客户端调用 `exec`，`cwd` 指向不存在的目录
- **THEN** 返回错误码 `EXEC_FAILED`

### Requirement: 命令超时后整组结束

`timeoutMs` 默认 60 秒，最大 10 分钟，超出最大值返回 `BAD_REQUEST`。命令超时时，中转端 SHALL 结束该命令及其启动的全部子进程，并返回 `timedOut` 为 true 和超时前已产生的输出。

#### Scenario: 命令超时
- **WHEN** 客户端调用 `exec`，`command` 为 `sleep 100 & sleep 100; wait`，`timeoutMs` 为 500
- **THEN** 大约 0.5 秒后返回，`timedOut` 为 true；命令启动的两个 `sleep` 进程都已结束

### Requirement: 输出有上限

`stdout` 和 `stderr` SHALL 各有上限，默认 8 MiB。超过上限的部分被丢弃，`truncated` 为 true，命令本身照常运行到结束或超时。输出按 UTF-8 解码，无法解码的字节替换为替换字符。

#### Scenario: 输出超过上限
- **WHEN** 客户端执行一条向标准输出写入超过 8 MiB 数据的命令
- **THEN** 返回的 `stdout` 按 UTF-8 编码后不超过 8 MiB，`truncated` 为 true，`exitCode` 为命令的真实退出码
