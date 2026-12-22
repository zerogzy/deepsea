# agent-files Specification

## Purpose

规定中转端的文件操作，供使用端替换 claude-remote 里基于 SFTP 的功能：上传下载、列目录、查看文件信息、建目录、改名、删除、取真实路径。内容包括参数、路径怎样解析、返回什么、失败时回什么错误。

## Requirements

### Requirement: 路径的解析

文件操作的路径参数 SHALL 是非空字符串，按 UTF-8 编码不超过 4096 字节，不含 NUL 字符，也不含落单的代理项（没有配对的 UTF-16 高位或低位代理项）；不符合的回 `BAD_REQUEST`。落单的代理项会被 Node 的 fs 换成 U+FFFD，实际操作的就成了另一个路径。绝对路径按原样使用；相对路径（包括 `.`）按中转端进程用户的家目录解析。中转端不限制能访问哪些目录：VM 里的一切本来就按子账号读得到对待（`docs/architecture.md` 8.4），访问权限只受中转端进程用户的系统权限约束。中转端 MUST NOT 把 `~` 当作家目录展开。

#### Scenario: 相对路径按家目录解析
- **WHEN** 使用端调 `fs.stat`，`path` 为 `notes.txt`，中转端用户的家目录下有这个文件
- **THEN** 返回的是家目录下这个文件的信息

#### Scenario: 能访问家目录以外的路径
- **WHEN** 使用端调 `fs.list`，`path` 为中转端用户可读的另一个目录的绝对路径
- **THEN** 正常返回这个目录的条目

#### Scenario: 路径含 NUL
- **WHEN** 使用端调 `fs.stat`，`path` 里含 NUL 字符
- **THEN** 返回错误码 `BAD_REQUEST`

#### Scenario: 路径含落单的代理项
- **WHEN** 使用端调 `fs.remove`，`path` 为 `a\ud800`（JSON 转义写法），同一目录下有文件 `a\ufffd`
- **THEN** 返回错误码 `BAD_REQUEST`，`a\ufffd` 仍然存在

#### Scenario: 波浪号不展开
- **WHEN** 使用端调 `fs.stat`，`path` 为 `~`，家目录下没有名为 `~` 的条目
- **THEN** 返回错误码 `FS_FAILED`，`data.reason` 为 `not_found`

### Requirement: 文件操作失败时的错误

文件操作因文件系统原因失败时，中转端 SHALL 回 `FS_FAILED`，`data.reason` 取以下之一：
- `not_found`：不存在；
- `exists`：已存在；
- `not_dir`：路径中间的一段不是目录；
- `is_dir`：是目录，不能按文件操作；
- `not_empty`：目录不空；
- `permission`：没有权限；
- `no_space`：空间或配额不够；
- `other`：其他原因。

`message` MUST NOT 包含路径或文件内容。

#### Scenario: 不存在的路径
- **WHEN** 使用端调 `fs.stat`，`path` 为一个不存在的路径
- **THEN** 返回错误码 `FS_FAILED`，`data.reason` 为 `not_found`，`message` 里不含这个路径

#### Scenario: 没有权限
- **WHEN** 中转端进程不是 root，使用端调 `fs.list` 列一个权限为 `000` 的目录
- **THEN** 返回错误码 `FS_FAILED`，`data.reason` 为 `permission`

### Requirement: 列目录

中转端 SHALL 提供 `fs.list`，参数为 `path`，返回 `entries` 和 `truncated`。每个条目有：
- `name`：条目名；
- `type`：`file`、`dir`、`symlink` 或 `other`；
- `size`；
- `mtimeMs`、`atimeMs`。

条目的类型按条目本身判断，不跟随符号链接。结果包含以点开头的条目，不包含 `.` 和 `..`。名字不是合法 UTF-8 的条目不列出，个数记在 `omitted` 里。条目超过 10000 个时只返回 10000 个，`truncated` 为 true。

#### Scenario: 列出各种条目
- **WHEN** 目录里有文件 `a.txt`（5 字节）、子目录 `sub`、指向 `sub` 的符号链接 `link`、隐藏文件 `.hidden`，使用端调 `fs.list`
- **THEN** 返回这 4 个条目：`a.txt` 的 `type` 为 `file`、`size` 为 5；`sub` 为 `dir`；`link` 为 `symlink`；`.hidden` 为 `file`。`truncated` 为 false，`omitted` 为 0

#### Scenario: 名字不是合法 UTF-8
- **WHEN** 目录里有一个名字含字节 `0xFF` 的文件和一个普通文件，使用端调 `fs.list`
- **THEN** 只返回普通文件，`omitted` 为 1

#### Scenario: 条目太多
- **WHEN** 目录里有 10001 个文件，使用端调 `fs.list`
- **THEN** 返回 10000 个条目，`truncated` 为 true

#### Scenario: 列的不是目录
- **WHEN** 使用端对一个普通文件调 `fs.list`
- **THEN** 返回错误码 `FS_FAILED`，`data.reason` 为 `not_dir`

### Requirement: 查看文件信息

中转端 SHALL 提供 `fs.stat`，参数为 `path`，返回 `type`、`size`、`mtimeMs`、`atimeMs`，含义同列目录的条目。路径是符号链接时，跟随到它指向的目标。

#### Scenario: 查看文件
- **WHEN** 使用端对一个 5 字节的文件调 `fs.stat`
- **THEN** 返回 `type` 为 `file`，`size` 为 5

#### Scenario: 跟随符号链接
- **WHEN** 使用端对一个指向目录的符号链接调 `fs.stat`
- **THEN** 返回 `type` 为 `dir`

#### Scenario: 断开的符号链接
- **WHEN** 使用端对一个指向不存在路径的符号链接调 `fs.stat`
- **THEN** 返回错误码 `FS_FAILED`，`data.reason` 为 `not_found`

### Requirement: 建目录

中转端 SHALL 提供 `fs.mkdir`，参数为 `path` 和可选的 `recursive`（默认 false）。`recursive` 为 false 时，目标已存在回 `exists`，上一级不存在回 `not_found`；为 true 时，按需建好各级目录，目标已经是目录时照常成功。

#### Scenario: 建一级目录
- **WHEN** 使用端调 `fs.mkdir`，`path` 为一个已存在目录下的新名字
- **THEN** 返回成功，目录已建好

#### Scenario: 目录已存在
- **WHEN** 使用端对一个已存在的目录调 `fs.mkdir`，不带 `recursive`
- **THEN** 返回错误码 `FS_FAILED`，`data.reason` 为 `exists`

#### Scenario: 按需建好各级目录
- **WHEN** 使用端调 `fs.mkdir`，`path` 为 `a/b/c`，`a` 不存在，`recursive` 为 true
- **THEN** 返回成功，`a/b/c` 已建好；再调一次同样的请求也返回成功

### Requirement: 改名和移动

中转端 SHALL 提供 `fs.rename`，参数为 `from`、`to` 和可选的 `overwrite`（默认 false）。`overwrite` 为 false 时，`to` 已存在（包括指向不存在目标的符号链接）就回 `exists`，不改动任何东西。为 true 时，按系统的改名规则替换目标。

#### Scenario: 改名
- **WHEN** 使用端调 `fs.rename`，把文件 `a.txt` 改名为不存在的 `b.txt`
- **THEN** 返回成功，`b.txt` 的内容是原来 `a.txt` 的内容，`a.txt` 不存在

#### Scenario: 目标已存在
- **WHEN** 使用端调 `fs.rename`，`to` 是一个已存在的文件，不带 `overwrite`
- **THEN** 返回错误码 `FS_FAILED`，`data.reason` 为 `exists`；两个文件都没变

#### Scenario: 覆盖目标
- **WHEN** 使用端调 `fs.rename`，`to` 是一个已存在的文件，`overwrite` 为 true
- **THEN** 返回成功，`to` 的内容是原来 `from` 的内容

### Requirement: 删除

中转端 SHALL 提供 `fs.remove`，参数为 `path` 和可选的 `recursive`（默认 false）。
- `recursive` 为 false：删除文件或符号链接，或者删除空目录；目录不空回 `not_empty`。
- `recursive` 为 true：连同目录里的全部内容一起删除。

删除 MUST NOT 跟随符号链接：删的是链接本身，链接指向的内容不受影响。

#### Scenario: 删除不空的目录
- **WHEN** 使用端对一个不空的目录调 `fs.remove`，不带 `recursive`
- **THEN** 返回错误码 `FS_FAILED`，`data.reason` 为 `not_empty`；目录和内容都还在

#### Scenario: 递归删除
- **WHEN** 使用端对一个含子目录和文件的目录调 `fs.remove`，`recursive` 为 true
- **THEN** 返回成功，这个目录不存在

#### Scenario: 删除符号链接不影响目标
- **WHEN** 目录 `d` 里有一个指向外部目录 `t` 的符号链接 `link`，`t` 里有文件，使用端对 `d` 调 `fs.remove`，`recursive` 为 true
- **THEN** `d` 不存在，`t` 和它里面的文件都还在

### Requirement: 取真实路径

中转端 SHALL 提供 `fs.realpath`，参数为 `path`，返回解析掉符号链接、`.` 和 `..` 之后的绝对路径。`path` 为 `.` 时返回家目录的真实路径。

#### Scenario: 取家目录
- **WHEN** 使用端调 `fs.realpath`，`path` 为 `.`
- **THEN** 返回中转端用户家目录的绝对路径

#### Scenario: 解析符号链接
- **WHEN** 使用端对一个指向目录 `/tmp/x` 的符号链接调 `fs.realpath`
- **THEN** 返回 `/tmp/x` 的真实路径

### Requirement: 下载文件

中转端 SHALL 提供 `fs.download`，参数为 `streamId` 和 `path`，按流通道打开下载流。
- 打开成功时返回 `size` 和 `mtimeMs`，随后从头按顺序送出文件内容，读到文件末尾后发 END，载荷为 `{"bytes":<送出的字节数>}`。
- 打开时路径是目录，回 `is_dir`；是其他非普通文件（设备、管道、套接字），回 `other`。
- 打开 MUST NOT 因为路径是管道而卡住。

#### Scenario: 下载一个文件
- **WHEN** 使用端下载一个 100 KiB 的文件
- **THEN** 打开的结果 `size` 为 102400；收到的数据和文件内容一致；END 的 `bytes` 为 102400

#### Scenario: 下载空文件
- **WHEN** 使用端下载一个空文件
- **THEN** 打开的结果 `size` 为 0；不收到 DATA，直接收到 END，`bytes` 为 0

#### Scenario: 下载目录
- **WHEN** 使用端对一个目录调 `fs.download`
- **THEN** 返回错误码 `FS_FAILED`，`data.reason` 为 `is_dir`，没有流帧

#### Scenario: 下载管道
- **WHEN** 使用端对一个没有写入方的命名管道调 `fs.download`
- **THEN** 1 秒内返回错误码 `FS_FAILED`，`data.reason` 为 `other`

### Requirement: 上传文件

中转端 SHALL 提供 `fs.upload`，参数为 `streamId`、`path` 和可选的 `overwrite`（默认 false），按流通道打开上传流。上传过程如下：
- 收到的数据先写进目标所在目录的临时文件；
- 收到使用端的 END 后，再把临时文件放到目标路径，然后回 END，载荷为 `{"bytes":<写入的字节数>}`；
- 在这之前，目标路径上看不到这次上传的内容；
- 失败、取消或使用端断开时，删除临时文件，目标路径保持原样。例外：使用端已经发了 END、还没收到终止帧时取消或断开，中转端可能已经把临时文件放到了目标路径，这时不保证目标路径保持原样，使用端仍可能收到 `CANCELLED`。

打开时按以下规则检查：
- 上一级目录不存在，回 `not_found`；
- 目标是目录，回 `is_dir`；
- `overwrite` 为 false 且目标已存在，回 `exists`。

`overwrite` 为 false 时，放到目标路径的那一步 MUST NOT 覆盖上传期间出现的同名文件。

#### Scenario: 上传一个文件
- **WHEN** 使用端上传 3 MiB 数据到一个不存在的路径，发完后发 END
- **THEN** 使用端收到 END，`bytes` 为 3145728；目标文件的内容和上传的数据一致；目标目录里没有留下临时文件

#### Scenario: 发完之前看不到目标
- **WHEN** 上传已经发出一部分数据，还没发 END
- **THEN** 目标路径不存在

#### Scenario: 目标已存在
- **WHEN** 使用端调 `fs.upload`，目标文件已存在，不带 `overwrite`
- **THEN** 返回错误码 `FS_FAILED`，`data.reason` 为 `exists`，没有流帧；目标文件没变

#### Scenario: 覆盖已有的文件
- **WHEN** 使用端调 `fs.upload`，目标文件已存在，`overwrite` 为 true，上传新内容后发 END
- **THEN** 使用端收到 END；目标文件的内容是新上传的数据

#### Scenario: 上传期间有人建了同名文件
- **WHEN** 使用端打开上传，不带 `overwrite`；发 END 之前，另一个进程在目标路径建了文件
- **THEN** 使用端收到这个流的 ERROR，错误码 `FS_FAILED`，`data.reason` 为 `exists`；另一个进程建的文件没变，临时文件被删除

#### Scenario: 上一级目录不存在
- **WHEN** 使用端调 `fs.upload`，目标的上一级目录不存在
- **THEN** 返回错误码 `FS_FAILED`，`data.reason` 为 `not_found`

#### Scenario: 上传零字节
- **WHEN** 使用端打开上传后直接发 END
- **THEN** 使用端收到 END，`bytes` 为 0，目标是一个空文件
