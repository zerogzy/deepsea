# product-naming Specification

## Purpose

规定产品只用新名字 deepsea（显示名 DeepSea）：仓库里受版本管理的文件不再出现旧名字 Moor（例外写在一张清单里），旧名字的凭据、环境变量、cookie 和请求头不再有效。

## Requirements

### Requirement: 仓库里只用新名字

仓库里受版本管理的文件 MUST NOT 出现旧名字（`moor`，不分大小写），例外清单里的除外。例外清单 SHALL 只写在一处，每条写明原因，按"文件范围加允许的写法"放行：

- 已归档的变更（`openspec/changes/archive/`）：整个目录放行；
- 真实 claude 的录制文件：整个文件放行；
- 回放录制的测试文件：只放行录制文件里出现过的写法；
- 开发 VM 本身：`moor-dev` 这个写法在任何文件里都放行，`docs/dev-vm.md` 整个文件放行；
- `.gitleaksignore`：整个文件放行；
- 本能力的规格、场景测试和扫描工具自己的测试，以及 `docs/architecture.md` 里说明改名的那一处。

例外清单之外的文件里出现旧名字，或者例外文件里出现清单没放行的写法，扫描 MUST 报出文件、行号和这一处的写法。

#### Scenario: 扫描通过

- **WHEN** 对仓库里受版本管理的全部文件做旧名字扫描
- **THEN** 扫描结果是 0 处

#### Scenario: 新加的旧名字会被报出

- **WHEN** 一个不在例外清单里的文件里有三行，分别写着 `MOOR_TOKEN`、`Moor`、`moor-agent`
- **THEN** 扫描报出 3 处，每处带着文件、行号和写法

#### Scenario: 例外只放行清单里的写法

- **WHEN** 一个只放行"录制里出现过的写法"的测试文件里，出现了录制里没有的写法 `MOOR_TOKEN`
- **THEN** 扫描报出这一处；同一个文件里录制出现过的写法不报

#### Scenario: 开发 VM 的名字

- **WHEN** 一个不在例外清单里的文件里有一行写着 `ssh moor-dev`，另一行写着 `ssh moor-dev 'ls ~/moor-e2e'`
- **THEN** 第一行不报；第二行报出 `moor-e2e` 这一处

### Requirement: 旧名字的凭据和环境变量不再有效

系统 MUST NOT 接受旧前缀（`moor_at_`、`moor_rt_`、`moor_tk_`、`moor_as_`）的凭据，MUST NOT 读旧名字的环境变量（`MOOR_*`）、cookie（`moor_admin`）和请求头（`X-Moor-Admin`）。旧前缀的凭据按格式不对处理，和别的格式不对的凭据得到同样的结果，不另给提示。日志和审计的脱敏 SHALL 按新前缀（`deepsea_`）做。

#### Scenario: 旧前缀的接入凭据

- **WHEN** 中转端用 `moor_at_` 加 43 个 base64url 字符的凭据连中转端入口
- **THEN** 管理端拒绝这条连接，关闭方式和错误与用一串格式不对的凭据（比如 `not-a-token`）时相同

#### Scenario: 登记过的旧前缀接入凭据

- **WHEN** 管理端数据目录里有一台 VM 登记的接入凭据是 `moor_at_` 加 43 个 base64url 字符（改名前建的数据目录），中转端用它连中转端入口
- **THEN** 管理端拒绝这条连接，状态码和关闭方式与用 `not-a-token` 时相同

#### Scenario: 旧前缀的登录凭据和票据

- **WHEN** 使用端拿 `moor_rt_` 加 43 个 base64url 字符去换票据，或者拿 `moor_tk_` 加 43 个 base64url 字符连使用端入口
- **THEN** 两种的结果分别和用格式不对的登录凭据、格式不对的票据时相同：换不到票据，连接被拒绝

#### Scenario: 旧名字的后台 cookie

- **WHEN** 管理员登录后台拿到会话凭据，之后的请求把它放在名为 `moor_admin` 的 cookie 里，不带 `deepsea_admin`
- **THEN** 返回 401

#### Scenario: 旧名字的后台请求头

- **WHEN** 已登录的管理员发一个改数据的请求，Origin 正确，带 `X-Moor-Admin: 1`，不带 `X-DeepSea-Admin`
- **THEN** 返回 403，error 为 `missing_header`，请求没有执行

#### Scenario: 只设了旧名字的环境变量

- **WHEN** 运行命令行客户端时设了 `MOOR_TOKEN`、`MOOR_URL`、`MOOR_CA`，没有设任何 `DEEPSEA_*` 变量，也没有给命令行参数
- **THEN** 命令行以缺少 token 的用法错误退出，退出码和什么都没设时相同，标准错误里写的变量名是 `DEEPSEA_TOKEN`

#### Scenario: 审计按新前缀脱敏

- **WHEN** 管理端要写进审计的文本里带着 `deepsea_at_`、`deepsea_rt_`、`deepsea_tk_`、`deepsea_as_` 各加 43 个 base64url 字符的四个凭据
- **THEN** 写出去的文本里这四段都被换成 `[已打码:deepsea]`，凭据原文不出现

#### Scenario: 使用端日志按新前缀脱敏，切成两段写也一样

- **WHEN** 使用端的日志里有一个没登记过的 `deepsea_rt_` 加 43 个 base64url 字符的凭据，分两次写入，切分点取遍这个凭据的每一个位置（包括切在 `deepsea_rt_` 这 11 个字符中间的每一处）；对 `deepsea_tk_` 同样做一遍
- **THEN** 每一种切法写出去的内容里都没有凭据原文，也没有它去掉开头几个字符之后剩下的部分
