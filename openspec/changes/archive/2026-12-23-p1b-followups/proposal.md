# Proposal

## Why

P1b 合回 main 后留下三处规格和测试没对齐的地方，另外 `pnpm test:vm` 所有 worktree 共用 VM 里的同一个目录和同一把锁。接下来 P1c、P2、P3a 要在三个 worktree 里并行开发，两个 worktree 同时跑 `test:vm` 时，后跑的那个拿不到锁，以 75 退出，跑不了测试。这几件事都改 cli-client 规格或测试脚本，放进 P1c 会和 P2 改同一份规格，所以先单独做完，再开始并行。

## What Changes

- cli-client「上传文件」「下载文件」补按 Ctrl+C 的场景：取消传输，以 130 退出，不留下临时文件，也不出现目标文件。P1b 已经实现了这个行为，测试也有（`transfer-ctrl-c.linux.test.ts`，审查意见 F-cli-2），这次只补场景，并把测试名改成和场景对上。
- cli-client「断线自动重连并补发」补两种情况：
  - 补发从一条消息的中间开始时，这条消息的文字不会丢。现在的做法（P1b design.md 决策 14）是：拿不到开头的流式增量先不显示，等这条消息的完整内容到来时一次补齐。这次保持这个做法，补场景把它固定下来。
  - 接着订阅时又超出保留范围（又返回 `STREAM_GAP`）的，再提示一次，按新的 `oldestSeq` 接着订阅。先收到 `subscription_lost` 的也一样处理。client-core 补连续两次缺口的单元测试。
- `pnpm test:vm` 改成每个 worktree 用开发 VM 里自己的目录 `~/moor-vm/<slug>`。`<slug>` 由 worktree 的目录名和绝对路径的哈希组成，开始时打印出来。不同 worktree 可以同时跑；同一个 worktree 同时跑两次，后一次照旧以 75 退出。
  - VM 里的脚本不再有默认目录，没有传 `MOOR_VM_ROOT` 时以非 0 退出。
  - 端到端测试照旧用 `~/moor-e2e`，同一时间只跑一个。
  - 改 `docs/dev-vm.md` 和代码注释里写着 `~/moor-vm/work` 的地方，并写明旧目录可以手动删。

没有破坏性改动。使用端、管理端、中转端的行为都不变。

## Capabilities

### New Capabilities

（无）

### Modified Capabilities

- `cli-client`：
  - 「上传文件」「下载文件」加按 Ctrl+C 的要求和场景；
  - 「断线自动重连并补发」加两条：补发从消息中间开始时怎样显示，以及接着订阅时又报告缺口的怎样处理。各配两个场景。

`session-event-stream` 不改：连续两次缺口是客户端的处理方式，服务端的行为不变。

## Impact

- 测试：
  - `packages/cli/test/scenarios/cli-client/`：
    - `transfer-ctrl-c.linux.test.ts` 改测试名；
    - `reconnect.int.test.ts` 加 4 个场景；
    - `fake-agent.ts` 可能要加一个回错误的帮手。
  - `packages/client-core/test/client.int.test.ts` 加连续缺口的用例。
  - `scripts/lib/vm-sync.test.ts`、`scripts/lib/test-vm-remote.linux.test.ts` 加 VM 目录相关的用例。
- 脚本：
  - `scripts/test-vm.ts`、`scripts/lib/vm-sync.ts`：算出 VM 目录，加在脚本前面，并打印出来；
  - `scripts/lib/test-vm-remote.sh`：没有 `MOOR_VM_ROOT` 时报错退出。
- 文档和注释：
  - `docs/dev-vm.md`；
  - `scripts/sdk-spike.ts`、`packages/test-kit/src/recording.ts`、`packages/test-kit/src/vm.ts` 里的注释。
- 功能代码预计不改：上面这些行为 P1b 已经实现，这次补的测试用来把它们固定下来。如果新测试暴露出缺陷，按 design.md 的规则处理。
- 开发 VM：每个 worktree 第一次跑 `test:vm` 时要在新目录里装一次依赖。`~/moor-vm/work` 等旧文件不再使用，可以手动删。
