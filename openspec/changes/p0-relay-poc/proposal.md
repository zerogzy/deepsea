# Proposal

## Why

Moor 的核心假设是：中转端用 Agent SDK 的 `query()` 加消息队列驱动常驻 claude，经管理端转发后，远端客户端能像本地一样流式对话、中断、断线后不丢事件。这条链路没跑通之前，后面的使用端改造（P1）、管理端（P2）和 VM 编排（P3）都建立在未验证的假设上。P0 用最小实现把整条链路跑通，同时搭好三端共用的协议、测试框架和开发环境。

## What Changes

- 新建 pnpm monorepo 和测试框架（单元、集成、端到端三层，能分别跑单项、全量、端到端）。
- 新增三端共用协议包：帧格式、运行时校验、错误码。
- 新增中转端（agent）：
  - 主动用 WSS 连管理端，校验管理端证书，心跳检测，断线自动重连；
  - 用 `query()` 加消息队列驱动常驻 claude，支持开会话、发消息、流式事件、中断、关会话；
  - 每个会话的事件带递增序号，客户端按序号订阅，断线重连后补发；
  - 提供 exec RPC，在 VM 里执行一条命令并返回输出。
- 新增只做路由的管理端（manager）：中转端和客户端都用配置文件里的固定 token 鉴权，客户端只能连到它的 token 绑定的那台中转端。TLS 在管理端终结。
- 新增命令行客户端：连上管理端后对话、看流式回复、中断、断线重连并补发、执行命令。
- 新增测试用的模拟 claude：按真实 claude 录制的输出回放，单元和集成测试不消耗订阅额度。
- 新增开发 VM 的搭建说明：手动建一台 Hyper-V Linux VM 跑中转端和真实 claude，用于 Linux 专有的测试、录制和端到端测试。

不在 P0 范围内：文件 RPC、工具审批和提问、中断以外的控制指令、会话空闲回收、事件的磁盘日志、中转端重启后接续会话、用量记录、Claude 登录流程、子账号和数据库、审计、frp、Electron 使用端、Hyper-V 编排，以及 `docs/architecture.md` 8.1 的订阅凭据问题。

## Capabilities

### New Capabilities

- `wire-protocol`：三端共用的帧格式、运行时校验和错误码。
- `agent-connection`：中转端主动连接管理端：鉴权、证书校验、心跳和断线重连。
- `agent-session`：中转端驱动常驻 claude 的会话：开会话、发消息、中断、关会话、claude 进程异常的处理。
- `session-event-stream`：会话事件的编号、订阅、断线补发和缺口处理。
- `agent-exec`：中转端执行命令的 RPC。
- `gateway-routing`：管理端网关：中转端和客户端两类连接的鉴权，按绑定关系路由，连接之间互相隔离。
- `cli-client`：命令行客户端：连接、对话、中断、断线重连补发、执行命令。

### Modified Capabilities

无（目前还没有已生效的规格）。

## Impact

- 新增目录：`agent/`、`manager/`、`packages/protocol/`、`packages/client-core/`、`packages/cli/`、`packages/test-kit/`、`scripts/`，以及根目录的 pnpm 工作区和测试配置。
- 新增依赖：`@anthropic-ai/claude-agent-sdk`（与 orca 对齐，0.3.330）、`ws`、`zod`、`@peculiar/x509`、`typescript`、`vitest`。
- 摘用 orca 的消息队列和控制指令代码，按 `CLAUDE.md` 标注来源并登记 `THIRD_PARTY_NOTICES`。
- 开发环境：
  - 用户需要手动建一台 Hyper-V Linux 开发 VM，装 Node 和 claude，并在 VM 里登录一次 Claude 订阅（录制和端到端测试用，各自先经用户同意）。
  - 开发 VM 为了同步代码和远程跑测试会开 sshd。这只是开发环境的便利，正式的 VM 仍然不开入站端口、不跑 sshd。
  - 宿主机要放行管理端端口，让开发 VM 能连进来，由用户手动加防火墙规则。
- 本地配置（token、证书私钥）只放在被 `.gitignore` 忽略的目录，不进仓库。
