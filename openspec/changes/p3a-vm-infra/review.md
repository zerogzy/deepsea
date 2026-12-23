# p3a-vm-infra 审查记录

## 场景对照表

（第 10.2 项送审前填写。）

## 实施中自定的事项

按 design 和规则自己定的，收尾报告里列出。

1. **token 不交给 PowerShell**（第 2 组）。design 决策 2 写"token 只经 stdin 进入 runner"，但同一条又写 runner 不写 seed、只负责挂载。runner 用不到 token，所以 `createVm` 交给 runner 的参数里根本没有 token、CA 和 managerUrl，只有 seed ISO 的路径。token 只出现在 TS 进程的内存和 seed ISO 文件里，比 design 写的范围更小，规格「凭据不进命令行和日志」照样满足。
2. **内存要是偶数 MiB**（第 2 组）。规格写"1024 以上的整数"。Hyper-V 要求内存是 2 MiB 的整数倍，奇数在 `Set-VMMemory` 时才报错，所以在校验里提前拒绝，错误指出 `memoryMiB`。记入报告。
3. **黄金镜像的虚拟大小在 TS 里读 VHDX 头**（第 2 组，`manager/src/hyperv/vhdx.ts`）。规格要求"在调用任何 Hyper-V 命令之前校验"，磁盘不小于镜像的虚拟大小要先知道镜像多大，不能调 `Get-VHD`。按 MS-VHDX 读区域表和元数据表里的 Virtual Disk Size；对开发 VM 的 40 GiB 盘手工核对过。
4. **路径规则**（第 2 组）。规格写"已存在的绝对路径"。另外拒绝 `[`、`]`、`*`、`?`、反引号（`New-VM -Path` 这类参数会当通配符解释）和 `.`、`..` 段；TS 先 `path.win32.resolve` 再校验，runner 侧要求已规范化。
5. **校验顺序**（第 2 组）。按 `CreateVmParams` 的字段顺序查，遇到第一个不合格的就报；`diskGiB` 先查是不是合法整数，等 `baseImage` 查过存在后再和镜像大小比较。
6. **整串匹配**（第 2 组）。.NET 正则的 `$` 在末尾换行前也算匹配，PowerShell 的 `-match` 不分大小写。TS 和 runner 都按"匹配从 0 开始、长度等于整个字符串"判定，runner 用 `[regex]::Match`（区分大小写），不用 `-match`。
7. **新增的操作和参数**（第 2 组，`validate.ts` 的 `OPS`）。design 决策 1 只列了对外 API；runner 的操作另外有 `inspectVm`（读回设置，端到端和 P3b 用）、`listVms`/`listSwitches`（残留清理用，按前缀）、`getSwitch`/`createSwitch`/`removeSwitch`（网络安装拆成先确认交换机再建路由 VM，交换机已存在且是 Private 时直接用，这样用户建的 `moor-test-shared-sw` 也能用）、`createRouterVm`、`createBuildVm`、`typeText`、`convertVhd`、`getVhd`（镜像构建用）。上行交换机名用单独的规则 `switchRef`（允许 `Default Switch` 里的空格和大写）。
8. **createVm 的流程提前到第 5 组实现**（第 5 组）。任务 5.2 的"失败时的错误和日志""建 VM 时的命令行"要跑真的 createVm，所以 createVm（校验 → 建目录 → 写 seed → runner → 失败时删目录）在第 5 组写完，并补了 `manager/test/hyperv-unit/vms.test.ts`；其余 API 仍在第 8 组。
9. **runOp 结束进程只结束 powershell.exe 本身**（第 5 组）。design 决策 2 写"到期按 PID 结束进程树"。runner.ps1 和模块里只调 cmdlet、不启动子进程，结束 powershell.exe 就是整棵树；不用 `taskkill /T`（test-kit 的注释写了它会按父 PID 误杀不相干的进程）。
10. **5.4 的第二个变异改成"token 进 runner 参数"**（第 5 组）。按第 1 条，token 根本不在交给 runner 的参数里，只把参数挪到命令行，token 也不会出现在命令行上，"建 VM 时的命令行"不会失败。所以做的变异是在 createVm 交给 runner 的参数里加上 token：测试因为 stdin 里出现 token 而失败（`expected '{"op":"createVm",…' not to contain 'TOKEN-MARKER'`），恢复后通过。"不用 -Command 拼接"另由同一个测试断言命令行里有 runner 路径、没有 `-Command`、`-EncodedCommand` 守着。第一个变异（runner.ps1 去掉二次校验）让"脚本侧再校验一次"失败，恢复后通过。
