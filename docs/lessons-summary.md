# 踩坑要点

`docs/lessons.md` 里每条记录的一行要点，由 CLAUDE.md 自动加载。完整的现象、原因和做法按关键词去 `docs/lessons.md` 里找。写到相关的代码，或者只看要点拿不准怎么做时，先读那条完整记录。

## 工具和参考代码

- 参考代码只从 `reference/` 读，不读 `C:\Users\12953\Desktop\orca` 或其他工作区。
- 不对整个 `reference/` 跑 `du` 或不带路径的搜索，先定位到子目录。
- 不对 Temp、用户目录跑 `du`、`find`；TaskStop 只停外层 shell，停掉后台命令后查一遍它的子进程再跑测试。
- 改中文或多行文本用 Edit；用 sed 改完要 grep 确认生效。
- 改代码、测试和文档一律用 Edit 或 Write，不写 python、node、sed 一次性脚本；变异检查也用 Edit 改，先 `git diff` 确认生效再跑测试。
- 宿主机的 `python3` 是商店占位程序，不执行也不报错；只在开发 VM 上用 `python3`。
- 确实要脚本批量改文件时不用 `String.replace(a, b)`：替换串里的 `` $` ``、`$&` 会被解释；写成 `.cjs` 文件，用 `indexOf` 加 `slice` 拼接。
- 子代理在工作区里干活时不 stash、checkout、reset 工作区；验证部分暂存的提交用 `git show :<文件>` 取暂存内容查。
- 挑块暂存用带上下文的补丁（至少 `-U1`），不用 `-U0`；暂存后 grep 暂存内容核对每处插入的位置。
- Edit 的原文和替换文本都不以空白结尾，末尾的空格会被吞掉；把后面紧跟的内容一起写进去。
- 新 worktree 先 `pnpm install --frozen-lockfile` 再跑 `node scripts/dev-init.ts`，否则报缺依赖；删 worktree 后留下的 `node_modules` 目录要手动删。
- 往 Hyper-V VM 控制台输入用逐键 `TypeKey` 并检查返回值，`TypeText` 返回 0 也可能没送到；看不到 VM 里面时先截屏幕缩略图，不凭日志猜。
- Hyper-V 串口会丢字节：客户机分小块写并 `tcdrain`，宿主机 `\n`、`\r` 都切行；/run 带 noexec，那里的脚本用 `python3 <文件>` 跑；加退路时不吞错误输出。
- 判包装没装看 `dpkg-query -W -f='${db:Status-Status}'`，不看 `-W` 的退出码；claude 原生安装自己写 `autoUpdates: false`，断言第三方配置前先在临时 HOME 里装一遍看。

## 测试脚本和 Node 进程

- 测试脚本对拿不准的输入一律非 0 退出；写完用几种错误输入实际跑一遍。
- 遍历目录自己写递归，跳过符号链接（pnpm 的 junction）和 `node_modules`、`.git`、`.dev`、`reference/`；删除前先 `lstat`。
- 等子进程结束用 `exit` 不用 `close`；脚本开头设 `process.exitCode = 1`；故意放一个失败的测试，确认退出码不是 0。
- 子进程的输出流交给另一个子进程后，立即 `destroy()` 父进程这端；用提前退出的假下游测。
- 脚本主体用 `setImmediate(main)` 推迟执行，出错设 `process.exitCode` 后返回，不调 `process.exit`。
- `writeFileSync` 的 `mode` 只对新建文件生效，写秘密文件后再 `chmodSync(0o600)`。
- 靠前一个命令成败决定是否提交时不接管道（`| tail` 吞掉失败），或先 `set -o pipefail`；提交前看 `git diff --stat` 的行数。
- 每个提交前都跑 `npx tsc --noEmit -p .`，只改测试也跑：vitest 不做类型检查。
- 测试以"文件出现"为信号时，写方先写临时文件再 `renameSync`；`copyFileSync`、`writeFileSync` 直接写目标会被读到半截。
- 用 Playwright 启动 Electron：`-r` 预加载里把 `showErrorBox` 换成退出、先写下 PID，`launch` 失败时按 PID 结束；打包产物不依赖 `node_modules`。
- 全量测试到处超时、每次不同：先看只起一个子进程的单元测试是否也超时，再用 `--maxWorkers` 小并发对照；调 `maxWorkers` 用 `Math.min(上限, CPU 数 - 1)`，写死的数字在小机器上反而变大。
- 要回放停住、等测试做完准备再继续，用 hold 故障由测试放行，不用 delay 故障赛跑；Playwright 输入后页面 `document.hasFocus()` 会变 true，不能在后台窗口里发消息。
- `expect.poll` 默认只等 1 秒：能在同一进程里按顺序做完的就做完再断言，要轮询就写明本层的期限常量；分段等待共用一个比用例期限短的总期限，收尾才来得及结束进程。
- 测试里要拿路径做字符串比较时，用 `makeTempDir` 或 `canonicalTmpdir()`，不直接用 `os.tmpdir()`：Windows runner 上它是 8.3 短名，和被测代码报出的长名对不上。
- 断言内核行为（TCP 缓冲、积压变化）的测试，按规格分情况断言，不把本机观察到的那一种当前提；首次上 CI 就会暴露另一种。

## 校验和脱敏

- 对端数据里的数组用 `failFastArray`，不用 `z.array`；新 schema 要用"帧上限内塞满非法元素"测解码耗时。
- 给检测规则加豁免时，同时补"不该被豁免"的真凭据反例测试；兜底扫描不和被查对象共用全部判定。
- 脱敏先按已知的真实秘密精确替换（跨分片拼起来查），格式规则只作第二层。
- 确定是 JSON 的字符串只按 JSON 值处理，不再交给文本规则；新的文本规则拿 JSON 原文作反例测。

## 连接和并发

- 同一来源、彼此有先后依赖的消息走同一条队列；事件监听在对象创建时就注册。
- 往不受信任的对端发数据前查 `bufferedAmount`，超限就断开，不丢帧。
- 加"超过就断开"的上限前，列出所有往这里写数据的路径，并测"合法的最大突发一次写出"不会被误断。
- 把操作从同步改成异步前，先搜出所有调用方和对端，逐个确认它们依赖的前提仍然成立。
- Windows 内核一次收下整个 send，`bufferedAmount` 很快归零：断言积压变化的测试放进 `*.linux.test.ts`；宿主机上以 `client_flow`、`agent_congested` 作前提，慢读按块读。
- 对一批路径做 fs 调用时按固定并发做，不逐个 `await`；排查负载下的偶发超时先在被测代码里计时（写进文件）。
- 要测"数据卡在管道里"，先写满额度窗口再多写，并断言已发出的正好是一个窗口；额度够时数据已进发送队列。

## 设计和审查

- 审查意见要补设计时，先逐端写清"手里有什么数据、做什么检查、失败时怎样"，一次写全。
- 变异检查一次只去掉一处修复，确认守着它的测试各自失败；依赖输入形态的测试先断言这个形态。
- 每个功能提交后直接做下一个，全部完成后统一审查，不逐组审。
- 审查第 3 轮起的"可不改"意见只采纳不加分支的；确实要加逻辑的，每个分支都做变异检查。
- 设计里"claude 会怎样"的前提先在开发 VM 实测再写；想要的默认值显式传给 SDK，不靠省略。
- "cloud-init 会怎样"同样先读源码或实测，尤其是 seed 拿走、重启之后的第二次开机；审查说"待端到端确认"的尽早排一次去确认。
- 按 VLAN 数放大的组件（监听、规则、子接口）都在真实规模下各起一次，看 fd 等资源上限。
- 不把外部资源的名字当唯一键：Hyper-V 允许重名；建出之后对返回的对象操作，按名字找到多个就报错，删除前核对路径。
- 端到端时好时坏先在 VM 里分层查（直接发包、本机 resolver、服务的状态和日志），不归给"上游不稳"；systemd-resolved 会把服务器降级成 TCP 并一直停在那里，DNS 链上有只听 UDP 的一环就不能用它的 stub。
- 给 claude 命令行传提示词时前面加 `--` 或走 stdin：`--tools` 等可变参数会吞掉后面的提示词；照参考代码搬参数时连输入的送法一起对照。
- 实测 claude 的探测脚本先断言进入了要测的状态，没进入就判无效；让一轮保持运行用单独一条消息加 python 等待，claude 会拦下单独的 `sleep`。
- 改协议形状的那一组，同时排上"改断言了旧形状的测试"，先 grep 出它们。
- 改协议形状时 grep 要包括 `*.linux.test.ts` 和测试替身手写的回应，当组就跑 `pnpm test:vm`。
- 改结果或参数形状时 grep 范围也包括 `packages/protocol/test/`；按字段名在全仓库搜，逐行看是 `toEqual`（受影响）还是部分比较。
