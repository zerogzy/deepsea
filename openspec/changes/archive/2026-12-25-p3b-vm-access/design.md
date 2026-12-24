# p3b-vm-access 设计

## Context

P2（`p2-manager`）做完了管理端的账号、VM 生命周期、授权、审计和后台，建 VM 留了一个接口 `VmProvider`，`serve` 用的是 `UnavailableProvider`，新建 VM 回 503。P3a（`p3a-vm-infra`）做完了 Hyper-V 上的黄金镜像、建 VM 和网络隔离，对外是 `manager/src/hyperv/` 的函数和命令行，没有接进管理端。

本变更把两边接起来，并补上对外开放需要的东西。做完后：

- 管理员在后台点"新建 VM"，Hyper-V 上真的建出一台，自动起机，中转端连回，进入待授权；
- 子账号拿到管理员在后台生成的使用端安装包，只填用户名和密码，经 frp 的公网地址登录使用；
- 中转端能原地升级，管理端数据每天备份。

用户 2026-12-24 定下的 18 条决定是本设计的依据（见 proposal.md「依据」）。P3a 留下的四项待定（review.md 的 A14、B7 和第 41 条、R3-I-4 和第 51 条、R4-S-1）和 P2 留下的一项（scrypt 并发上限后台和子账号共用）也在这里做。

写设计前实测过的前提（2026-12-24）：

- frp 0.72.1，本机回环：
  - PROXY v2 头在 TLS ClientHello 之前到。Node 26 里先读掉头，把剩下的字节 `socket.unshift()` 回去，再 `httpsServer.emit('connection', socket)`，握手正常；
  - 不带头直连，按"要求 PROXY 头"的入口会拒绝；
  - `loginFailExit = false` 时 frps 不在 frpc 也不退出，frps 恢复后 3 到 4 秒重连；
  - `GET /api/status`：没连上返回 `{}`，连上后代理的 `status` 是 `running`；失败原因在日志的 `[W]` 行里；
  - token 用 `{{ .Envs.FRP_TOKEN }}` 传，日志里没有 token。
- frp 的发布包：`frp_0.72.1_windows_amd64.zip` 的 SHA-256 是 `a84999c49c57a6a984b294b569b4432529a526d3772e213da21eb8a2802f4e25`（和发布页的 `frp_sha256_checksums.txt` 核对过）。Windows 自带的 `tar.exe -xf` 能解它。解出的 `frpc.exe` 是 `2963409d1b4cdc60b00b36993fae695b2de2c5bebeafec6fdafc7b2c57094583`，`frps.exe` 是 `19b609cf22836180c6727e05df3134d358290fe3ca148b7fa1debb747b2038bc`，`LICENSE` 是 `c6596eb7be8581c18be736c846fb9173b69eccf6ef94c5135893ec56bd92ba08`（实施第 13 组时下载核对）。
- claude 的 stable 通道（开发 VM 的临时 HOME）：`curl -fsSL https://claude.ai/install.sh | bash -s stable` 装的是 2.1.352（当时最新是 2.1.358），并自己把 `~/.claude/settings.json` 写成 `{"autoUpdatesChannel":"stable"}`。之后 `claude update`（stdin 为空）输出"Checking for updates to stable version…"，退出码 0。
- `node:sqlite` 在 Node 26.14 上有 `backup()`。
- 宿主机 ICS 的 DNS 代理不管查询带不带 EDNS0，都经 UDP 返回大回答（TXT 记录 1316、4096 字节，没有截断标志）。
- 没实测的：镜像里的新版 claude 配 SDK 0.3.330 能不能对话；后台发起真实授权。用户 2026-12-24 决定真实授权不做，见 Risks。

## Goals / Non-Goals

**Goals**

- Hyper-V 的 `VmProvider`，以及管理端启动时自动准备镜像和隔离网络。
- 已分配的 VM 被关机时自动开机；数据库和 Hyper-V 对不上时告警。
- 托管 frpc：固定版本、随管理端安装、后台表单配置；使用端入口经 PROXY v2 拿到真实 IP。
- 中转端入口只接受 VM 网络来的连接。
- 真实 IP 进登录记录，按 IP 限制登录尝试。
- 中转端原地升级，失败自动退回。
- 镜像改动：claude 走 stable 通道、自动装安全补丁、`options edns0`。
- 后台生成带地址和 CA 的使用端安装包。
- 管理端数据每天备份。
- P3a 的四项和 P2 的一项。

**Non-Goals**

- frps 的部署：由用户自己做，文档给推荐配置。
- 宿主机的防火墙、VM 数量和规格的规划：管理员自己配。管理端只读地检查防火墙有没有放行，不改它。
- 使用端自动更新、手机端、终端视图（用户决定不做；更新使用端靠管理员重新生成安装包）。
- 授权链接的 `client_id`、`redirect_uri` 白名单和 scope 核对（P2 审查 B7 后半，用户 2026-12-25 定不做）：VM 里的凭据子账号本来就拿得到（architecture.md 8.1 已接受这个风险），核对挡不住主要风险；VM 里的 claude 走 stable 通道会自己更新，写死的名单会在它改了参数之后把正常的授权拦下。
- VM 里数据的备份。
- 真实的 Claude 授权测试。
- IPv6：VM 网络只有 IPv4（P3a），使用端入口经 frp 进来的 IPv6 来源地址照常记录，但不为 IPv6 做别的。

## Decisions

### 1. 代码目录

- `manager/src/`：
  - `vm/hyperv-provider.ts`：`VmProvider` 的 Hyper-V 实现；
  - `infra/`：`prepare.ts`（镜像和网络的准备）、`host-address.ts`（宿主机的公网地址）、`auto-start.ts`（自动开机）、`reconcile.ts`（和 Hyper-V 核对）、`firewall-check.ts`（只读检查）；
  - `frp/`：`binary.ts`（位置和校验）、`config.ts`（生成 frpc 配置）、`process.ts`（起停和重启）、`status.ts`（读状态）、`proxy-protocol.ts`（解析 PROXY v2）；
  - `upgrade/`：`package.ts`（中转端包和版本）、`upgrader.ts`（调度和执行）；
  - `client-package/`：生成和下载使用端安装包；
  - `backup/`：备份和清理；
  - `admin/api-infra.ts`、`api-public-entry.ts`、`api-client-package.ts`、`api-backup.ts`，`admin/ui/` 加"基础设施"页。
- `agent/src/`：`version.ts`（读自己的版本）、`upgrade.ts`（收包、校验、交给升级脚本）。
- `manager/hyperv/guest/agent/`：`moor-agent-upgrade`（升级脚本）、`install-agent.sh`（装中转端，构建镜像和升级共用）、unattended-upgrades 和 needrestart 的配置。
- `packages/protocol/`：`agent.upgrade.*` 四个方法、`agent.health` 结果的两个新字段、错误码 `UPGRADE_FAILED`。
- `client/`：`scripts/dist.mts` 加 `--connection`，`src/main/bundled-connection.ts`。
- `scripts/fetch-frp.ts`：下载并校验 frp。
- `packages/test-kit/`：`fake-hyperv.ts`（见决策 16）。

### 2. Hyper-V 适配层

`manager/src/vm/hyperv-provider.ts` 的 `createHyperVProvider(options)` 返回 `VmProvider`。

- **VM 名**：`moor-<vmId>`，vmId 是 `vm-` 加 12 个十六进制字符，所以名字形如 `moor-vm-3f9a0c1d2e4b`，19 个字符，符合 P3a 的名字规则。管理员填的名字（`vms.name`）只是显示用，不交给 Hyper-V。
- **providerData**：`{ v: 1, name: string, vlan: number }`。
- **VLAN 号**：
  - 建之前现查 Hyper-V：接在 Moor 交换机上的所有网卡用的 access VLAN，加上进程内"正在建"的那些号，取 2 到 4094 里最小的空号；
  - 取号和登记"正在建"在同一个同步段里做，两台同时建拿不到同一个号；建失败立即去掉登记；建成的号留到一次在建成之后才开始的 `listSwitchVlans` 回来再去掉（建成之前开始的查询看不到它的 VLAN，统一审查 F7）；
  - 不靠数据库：库和 Hyper-V 对不上时也不会重号；
  - 没有空号时 `create` 以 `HyperVOpError('hyperv')` 失败；
  - P3a 的 runner 加一个操作 `list-switch-vlans {switchName}`，返回 `[{vmName, vlan}]`（按对象取交换机，见决策 14 的 R4-S-1）。
- **`create(spec)`**：
  1. 等"基础设施就绪"（决策 3）；没就绪直接失败，错误类别 `not_ready`。正常情况下到不了这里：`readiness()` 在新建请求那一步就挡住了；
  2. 取 VLAN 号；
  3. 调 P3a 的 `createVm`：`name`、`cpus`、`memoryMiB`、`diskGiB`、`vlan`、`managerUrl = wss://moor-manager:<中转端入口的实际端口>/agent`、`caPem`（数据目录的 `ca.crt`）、`token`（P2 给的原文，用完不留）、`switchName`、`baseImage`（当前的 agent 镜像）、`vmRoot`；
  4. `createVm` 已经开机，返回 `{ providerData }`。失败时 P3a 的 `cleanupFailedCreate` 已经收拾过，这里只把错误类别往上抛。
- **`ejectSeed`、`restart`、`destroy`、`state`**：分别调 P3a 的 `ejectSeed(name, vmRoot)`、`restartVm(name)`、`removeVm(name, vmRoot)`、`getVmState(name)`。`providerData` 为空（`create` 没成功）时：`destroy` 按 `moor-<vmId>` 删（P3a 的删除是幂等的），其余三个以 `not_found` 失败。
- **`VmProvider` 加两个可省略的方法**（P2 的接口不变，只是多两个）：

  ```ts
  interface VmProvider {
    // …P2 的五个方法
    /** 规格在这个实现上建不出来时，返回是哪个字段；能建返回 null。新建 VM 在插入记录之前调。 */
    validateSpec?(spec: Omit<VmCreateSpec, 'vmId' | 'agentToken'>): { field: 'cpuCount' | 'memoryMiB' | 'diskGiB' } | null;
    /** 现在能不能建 VM。新建 VM 在插入记录之前调。 */
    readiness?(): { ok: true } | { ok: false; error: 'image_building' | 'image_failed' | 'network_not_ready' | 'hyperv_unavailable' };
  }
  ```

  - `validateSpec`（Hyper-V）：CPU 不超过 64 和宿主机的逻辑核数（`os.availableParallelism()`）；内存是偶数；磁盘不超过 65536。不合规时新建 VM 回 400 `bad_spec` 和 `field`，不建记录；
  - `readiness`：见决策 3。`ok: false` 时新建 VM 回 503，`error` 是给出的值，不建记录。
- **期限**（P2 审查意见 B12：provider 的调用要保证会返回）：适配层不另加超时，靠 P3a 的 runner。`runnerOf` 给每个操作定了期限（`OP_TIMEOUTS_MS`：建、删 5 分钟，没列出的 2 分钟，关机和重启再加正常关机的等待），到期结束 PowerShell 进程，以 `HyperVOpError('timeout')` 失败。适配层的每个方法只调有限个操作，所以都会在有限时间内返回；新加的 `list-switch-vlans` 用默认的 2 分钟。超时和别的错误一样往上抛：新建标 `provider_error`，重启回 `restart_failed`，销毁回 `destroy_failed`（P2 的销毁可以重试）。测试里用假 runner 按操作名注入 `timeout`。
- **日志**：只记操作名和 P3a 的错误码（`bad_param`、`exists`、`not_found`、`permission`、`hyperv`、`timeout`），不记参数的值。
- **路径和名字**：
  - VM 根目录默认 `<数据目录>\vms`，镜像缓存默认 `<数据目录>\images`，设置 `hyperv.vmRoot`、`hyperv.imageCache` 可以改成别的绝对路径（管理员可能想放别的盘），改了要重启；
  - 交换机名固定 `moor-sw`，路由 VM 名固定 `moor-router`；上行交换机默认 `Default Switch`，设置 `hyperv.uplinkSwitch`；
  - 这几个名字和 VM 名的前缀（`moor-`）都能经 `createHyperVProvider` 和 `startManager({hyperv})` 的选项换掉，端到端测试用 `moor-test-<运行编号>-` 前缀。`serve` 不暴露这些选项。
- **什么时候用它**：`serve` 在 Windows 上、设置 `hyperv.enabled` 为真（默认）时用 Hyper-V 的实现，否则仍是 `UnavailableProvider`。`startManager({provider})` 注入的优先，测试照旧用假的。

### 3. 启动时的准备：镜像和网络

`infra/prepare.ts` 在 `serve` 起好监听之后在后台跑，不挡住启动。状态放在内存里，后台的"基础设施"页显示。

- **镜像**的状态：`checking` → `building {kind, phase, startedAt}` → `ready {agent, router}` 或 `failed {error, at}`。
  1. 启动时调 P3a 的 `buildImages({ cacheDir, salt, onProgress })`。输入没变时它直接返回缓存里的产物，几秒钟；
  2. 缓存里没有当前输入对应的镜像时，它开始构建（首次约 20 到 60 分钟），期间状态是 `building`，`readiness()` 回 `image_building`；
  3. 成功后把两个镜像的路径、哈希、claude 版本和时间记进设置 `infra.image`；
  4. 失败：状态 `failed`，记一条告警 `image_build_failed`（带 P3a 的错误信息，里面有串口日志的位置），`readiness()` 回 `image_failed`。不自动重试，管理员在后台点"重新构建"。
- P3a 的 `buildImages` 加两个选项：
  - `onProgress(e: { kind: 'base' | 'agent' | 'router'; phase: 'download' | 'install' | 'provision' | 'convert' | 'done' })`；
  - `salt?: number`：参与 agent 镜像的输入哈希（默认 0，不改变现有的哈希值）。
- **"重新构建"**（`POST /admin/api/infra/image/rebuild`）：
  - 上一次失败时：原样再构建一次；
  - 上一次成功时：把设置 `infra.imageSalt` 加 1 再构建。输入哈希变了，出一个新文件名的 agent 镜像，里面是构建当时 stable 通道的 claude 和最新的安全补丁；base 镜像不受影响，所以只跑第二阶段，约 10 分钟；
  - 正在构建时回 409 `busy`；
  - 新镜像建好后，之后新建的 VM 用它；已有的 VM 不动（它们的差分盘指着旧镜像）。旧镜像不自动删，清理办法写在 `docs/operations.md`。
- **同一时间只构建一次**：进程内排队；缓存目录里另放一个锁文件 `build.lock`（内容是 PID），已有锁而且那个进程还在时不构建、状态 `failed`、错误写明锁被谁占着；进程不在了就接管。这是 P3a 的 B13（同一缓存目录不能并发构建）。
- **网络**的状态：`pending` → `installing` → `ready` 或 `failed {error}`。镜像就绪后：
  1. 算出期望的路由配置：`{ routerImage, relayPort, dropAddresses, uplinkSwitch, vmRoot }`（`dropAddresses` 见决策 5；上行交换机名不分大小写比较；旧记录里没有后两项时算不一样，重建一次；删旧路由 VM 按记录里的旧目录，统一审查 F5）；
  2. 和设置 `infra.router`（上次装成功时记下的）比较，并查路由 VM 的状态：
     - 路由 VM 在、配置一样：`stopped` 就开机，然后 `ready`；
     - 路由 VM 不在，或者配置不一样：`removeNetwork({ keepSwitch: true })` 再 `installNetwork(...)`，成功后更新 `infra.router`；
  3. 失败：状态 `failed`，告警 `network_failed`。错误码是 `permission` 时，页面上显示要以管理员身份跑的那条命令（P3a 的 `install-network-admin.ps1 -SwitchName moor-sw`）。
  - "重新安装网络"（`POST /admin/api/infra/network/reinstall`）：强制走一遍"拆了重装"，所有 VM 断网约 30 秒，页面上先确认。
- **`readiness()`**：镜像 `ready` 且网络 `ready` 才是 `{ok: true}`；否则按上面的状态给 `image_building`、`image_failed`、`network_not_ready`。PowerShell 或 Hyper-V 模块不可用（P3a 的 preflight 那几项查不过）时是 `hyperv_unavailable`。
- **防火墙**（只读）：`infra/firewall-check.ts` 用 P3a preflight 的同一个只读查询，看有没有放行中转端口的入站规则。没有时"基础设施"页显示"防火墙没有放行中转端口"和要跑的命令。管理端不改防火墙。
- **非 git 检出**：中转端包靠 `git ls-files` 列文件（P3a）。管理端不在 git 检出里跑时，镜像构建和中转端升级都做不了：镜像状态 `failed`，错误写明"管理端要在 git 检出的仓库里运行"。

### 4. 自动开机、和 Hyper-V 核对

- **自动开机**（`infra/auto-start.ts`）：每 60 秒看一遍 `assigned` 的 VM，中转端离线超过 2 分钟的，调 `provider.state`：
  - `stopped`：调 P3a 的 `startVm`，记一条管理审计（操作者 `system`，动作 `vm.auto_start`）；
  - 同一台 VM 1 小时内已经自动开过 3 次：不再开，记一条告警 `vm_stopped_repeatedly`（这台 VM 重新上线之前只告警一次）；
  - `running`、`missing`：不处理（`missing` 由核对来告警）。
  - 计数在内存里，管理端重启后清零。
  - 没分配的 VM 不自动开机：管理员可以用已有的"重启"把它开起来。
- **核对**（`infra/reconcile.ts`）：基础设施就绪后跑一次，之后每 10 分钟一次。
  - 库里未销毁、有 providerData 的 VM，`state` 是 `missing`：告警 `vm_missing`，每台只告警一次，直到它再出现或被销毁；
  - Hyper-V 上名字以 `moor-vm-` 开头、库里没有对应未销毁记录的 VM：告警 `vm_orphan`，带名字，每个名字只告警一次；
  - 都不自动处理（用户决定第 5 条）。

### 5. 宿主机的公网地址

宿主机直接有公网 IPv4 时，VM 不该能连到宿主机在这个地址上的端口。P3a 的路由 VM 丢弃"私有和保留地址"，公网地址不在里面。

- `infra/host-address.ts` 的 `hostPublicAddresses()`：`os.networkInterfaces()` 里 IPv4、非内部、不在路由 VM 丢弃集合（决策 14 补全后的那份）里的地址，排序去重。
- 装网络时把它们作为 `dropAddresses` 交给 P3a 的 `installNetwork`，写进路由 VM 的 seed，和丢弃集合一起生效。中转端口的转发不受影响（目的地址是 Default Switch 上的网关）。
- 每 60 秒比对一次。和 `infra.router.dropAddresses` 不一样、而且连续两次查到的结果相同（免得网卡重连时来回变）时，重建路由 VM（`removeNetwork({keepSwitch:true})` 再 `installNetwork`），所有 VM 断网约 30 秒。记一条管理审计（操作者 `system`，动作 `infra.router_rebuilt`，带新旧地址）。两次重建之间至少隔 5 分钟。
- P3a 的 `InstallNetworkParams` 加 `dropAddresses?: string[]`（每项是合法的 IPv4 地址，最多 64 个），进路由 seed 的 nft 集合。

### 6. 中转端入口只接受 VM 网络来的连接

- 设置 `agentEntry.allowFrom`：`vm-network` 或 `any`。`init` 写入 `vm-network`；配置文件模式和 test-kit 的 `startTestManager` 用 `any`。
- `vm-network` 时，中转端入口每来一条 TCP 连接，在 TLS 握手之前查来源地址：必须落在宿主机网卡 `vEthernet (<上行交换机名>)` 的 IPv4 网段里（地址和掩码从 `os.networkInterfaces()` 现读，结果缓存 5 秒）。路由 VM 的上行网卡接在这个交换机上，VM 的流量经它 NAT 出来，来源就是它在这个网段里的地址。
  - 不在网段里：直接 `socket.destroy()`，不握手，记一条日志 `agent_entry_rejected`，带来源地址，不带任何凭据；
  - 找不到这张网卡：全部拒绝，告警 `agent_entry_no_vm_network`（只告警一次，直到网卡出现）；
  - 回环地址也不在网段里，同样拒绝。
- 监听地址不变（默认 `0.0.0.0`）：Default Switch 的地址每次开机会变，没法绑在它上面。
- 这是管理端自己查的一层，不依赖防火墙。防火墙由管理员放行中转端口（决策 3 的只读检查）。

### 7. 公网入口：托管 frpc

**frpc 从哪来**
- 版本固定 0.72.1。`scripts/fetch-frp.ts`：
  - 下载 `https://github.com/fatedier/frp/releases/download/v0.72.1/frp_0.72.1_windows_amd64.zip` 到临时文件，SHA-256 对上写死的值才往下走；
  - 用系统自带的 `tar.exe -xf` 解到临时目录，取出 `frpc.exe`、`frps.exe`、`LICENSE`，各自的 SHA-256 再和写死的值比一遍，然后放进 `manager/vendor/frp/`（进 `.gitignore`）；
  - 已有且哈希正确时什么都不做；非 Windows 平台直接退出 0；
  - 失败以非 0 退出，错误写明是哪一步。
- `manager/package.json` 加 `"postinstall": "node ../scripts/fetch-frp.ts --best-effort"`（不放根 `package.json`：根 `package.json` 在中转端包里，pnpm 带 `--filter` 装依赖时也跑根项目的 `postinstall`，VM 里没有 `scripts/`，装包会失败；`manager` 不进中转端包）：`--best-effort` 时失败只打印警告、退出 0，离线装依赖不被它挡住。环境变量 `MOOR_SKIP_FRP=1` 时跳过。
- `frps.exe` 只给测试用。
- frp 是 Apache-2.0，登记进 `THIRD_PARTY_NOTICES`。
- 没有"frpc 路径"这个设置（用户决定第 8 条）。

**配置**（`GET/PUT /admin/api/public-entry`）
- 字段：`enabled`、`serverAddr`、`serverPort`、`remotePort`、`token`。
  - `serverAddr`：主机名或 IPv4，`^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$`；
  - `serverPort`、`remotePort`：1 到 65535 的整数；
  - `token`：`^[A-Za-z0-9_.~+/=-]{1,256}$`。这些值会进 frpc 的配置文件或它的模板，字符范围收紧到不可能出现引号、反斜杠和换行，免得被用来往配置里加东西；
  - 不合规回 400 `bad_setting` 和 `field`。
- `GET` 返回 `{enabled, serverAddr, serverPort, remotePort, tokenSet, status, publicUrl}`，不返回 token。`PUT` 不带 `token` 时沿用已有的；`enabled` 为真而从来没填过 token 时回 400，`field` 为 `token`。
- token 存成 `<数据目录>\frp\token`（写完 `chmodSync(0o600)`，目录权限继承数据目录）。其余四项存在 `settings` 表。
- 记管理审计 `public_entry.update`：记改了哪些字段和新值，token 只记 `tokenChanged: true`。
- 保存后立即生效，不用重启管理端（见下文"使用端入口"）。

**frpc 的配置文件**（`<数据目录>\frp\frpc.toml`，每次启动 frpc 前重写）

```toml
serverAddr = "<serverAddr>"
serverPort = <serverPort>
loginFailExit = false
auth.method = "token"
auth.token = "{{ .Envs.FRP_TOKEN }}"
log.to = "console"
log.level = "info"
log.disablePrintColor = true
webServer.addr = "127.0.0.1"
webServer.port = <管理端向系统要来的空闲端口>
webServer.user = "moor"
webServer.password = "{{ .Envs.FRP_ADMIN_PASSWORD }}"

[[proxies]]
name = "moor-client"
type = "tcp"
localIP = "127.0.0.1"
localPort = <使用端入口的实际端口>
remotePort = <remotePort>
transport.proxyProtocolVersion = "v2"
```

- token 和状态接口的密码都只经环境变量交给 frpc，不写进文件；状态接口的密码每次启动现生成。

**进程**（`frp/process.ts`）
- 启用时：校验 `manager/vendor/frp/frpc.exe` 的 SHA-256。文件不在或哈希不对：不启动，状态 `invalid_binary`，告警 `frpc_invalid`（杀毒软件把它删了也是这种情况）；
- 以参数数组启动（`frpc.exe -c <配置文件>`），不经 shell，`windowsHide`，记下 PID；
- 退出了按退避重启：1 秒起，每次翻倍，最长 60 秒；连上之后退避清零；
- 停用、改配置、管理端退出时按 PID 结束它；
- stdout、stderr 按行读，最近 200 行留在内存里（实测里面没有 token；经日志模块时仍过一遍已知秘密的精确替换）。

**状态**（`frp/status.ts`）
- 每 10 秒 `GET http://127.0.0.1:<webServer.port>/api/status`（带上面的用户名和密码）：
  - 结果里 `moor-client` 的 `status` 是 `running` → `connected`；
  - 否则 → `disconnected`，原因取最近一条 `[W]` 或 `[E]` 日志行（去掉时间戳，截到 200 个字符）；
- 状态一共五种：`disabled`、`invalid_binary`、`starting`、`connected`、`disconnected`。"基础设施"页显示"公网入口：已连通 / 未连通：原因"和 `publicUrl`（`wss://<serverAddr>:<remotePort>/client`）。

**使用端入口**
- 使用端入口前面加一层 `net.Server`（`frp/proxy-protocol.ts` 的 `createFrontServer`）：它收下 TCP 连接，按当前模式处理后，把 socket 用 `httpsServer.emit('connection', socket)` 交给原来的 HTTPS 服务器。
  - 模式 `direct`（没启用公网入口）：不读任何东西，直接交过去。监听地址是设置里的 `clientEntry.host`，行为和 P2 一样；
  - 模式 `proxy`（启用公网入口）：只监听 `127.0.0.1`，每条连接先读 PROXY v2 头，取出来源地址记在 socket 上，再把头后面的字节 `unshift` 回去、交过去。
- PROXY v2 的解析（纯函数 `parseProxyV2(buf)`）：
  - 前 12 字节是固定签名；第 13 字节必须是 `0x21`（版本 2、命令 PROXY）；第 14 字节是 `0x11`（TCP over IPv4）或 `0x21`（TCP over IPv6）；第 15、16 字节是地址段长度；
  - 地址段长度超过 536 字节、签名或版本命令不对、地址族不认识：拒绝；
  - 3 秒内读不满：拒绝；
  - 拒绝就是 `socket.destroy()`，记一条日志 `proxy_header_rejected`，带原因，不带内容。
- 启用和停用立即生效：关掉前置层的监听和它上面的全部连接，换监听地址和模式重新监听。连着的使用端会断开，按退避自己重连。
- 证书：保存公网入口设置时，把 `serverAddr` 并进使用端入口证书的 SAN（主机名进 DNS，IPv4 进 IP），用同一个 CA 重签，`server.setSecureContext()` 换上，不用重启。重签在写库之前做，失败时这次保存整个不生效（统一审查 F17）。
- `proxy` 模式下 PROXY 头只可能来自本机进程（监听在 127.0.0.1）。本机的其他进程能伪造来源地址，这一点接受：能在宿主机上跑进程的人本来就拿得到数据目录。

### 8. 真实 IP、按 IP 限速、scrypt 并发分开

- **来源地址**：`clientAddress(req | socket)`：有 PROXY 头记下的地址就用它，否则用 socket 的地址。子账号 API 的登录审计、WSS 握手的连接日志、限速都用它。
- **后台显示最近登录**：`sub_accounts` 加 `last_login_at`、`last_login_ip`（第 4 个迁移），登录成功时更新；子账号列表和详情里显示。
- **按 IP 限制登录尝试**：
  - 对 `login` 和 `password` 两个接口，按来源地址各记一个令牌桶：容量 10，每 6 秒补 1 个（约每分钟 10 次）；IPv6 按 /64 归并；
  - 没有令牌时回 429 `{error:'too_many_attempts', retryAfterSec}`，在算 scrypt、记用户名的失败次数之前就返回，所以不计入锁定，也不占 scrypt 的名额；
  - 最多记 10000 个地址，满了淘汰最久没用的；都在内存里，时钟可以注入；
  - 设置 `login.ipAttemptsPerMinute`（1 到 600，默认 10），改了立即生效；
  - 被限速的请求记一条登录审计（`kind: rate_limited`，带地址，不带用户名和密码），同一地址每分钟最多记一条；
  - 使用端：登录和改密码收到 429 时提示"尝试太频繁，请稍后再试"，停在原页面。
- 账号锁定仍只按用户名（P2 的 `LoginThrottle` 不变）。
- **scrypt 并发分开**（P2 留下的）：后台登录和子账号登录各用一个限流器。子账号：同时 4 个、排队 64 个（P2 原来的数）；后台：同时 2 个、排队 16 个。外网把子账号那一个占满时，管理员照样能登录后台。
- 登录页回 503 时提示"管理端忙，请稍后再试"，和改密码对话框一致（P2 审查 D4，用户 2026-12-25 定）。

### 9. 中转端升级

**版本**
- 中转端包是 P3a 的 `buildTar(await agentPackageEntries())`。版本是这个 tar 的 SHA-256 的前 16 个十六进制字符。
- 管理端启动时算一次自己这份代码对应的版本（`upgrade/package.ts`），连同 tar 的内容留在内存里。算不出来（不在 git 检出里）时升级功能关闭，"基础设施"页写明原因。
- 中转端的版本：包的根目录下的 `VERSION` 文件（一行，16 个字符）。镜像构建和升级脚本负责写它；中转端启动时读（`agent/src/version.ts`：相对自己的代码位置找 `../../VERSION`），读不到或格式不对为 `null`。
- `agent.health` 的结果加两个字段：
  - `agentVersion: string | null`；
  - `lastUpgrade: { version: string; ok: boolean; reason: string | null; at: string } | null`：读 `/var/lib/moor/upgrade/last.json`，没有为 `null`。
- 管理端把 `agentVersion` 存进 `vms.agent_version`（第 4 个迁移）。它只用来显示和决定要不要升级，不参与任何安全判断：VM 里的东西子账号都能改。

**VM 里的布局**（镜像改动，见决策 10）
- `/opt/moor/agent-<版本>/` 放一个版本，`/opt/moor/agent` 是指向当前版本的符号链接。服务的 `ExecStart` 不变（路径经过符号链接）。
- `/usr/local/lib/moor/install-agent.sh <tar> <版本>`：解到 `/opt/moor/agent-<版本>/`、写 `VERSION`、`pnpm install --prod --frozen-lockfile --filter "@moor/agent..."`、`chown -R root:root`、`chmod -R go-w`。构建镜像和升级都调它，两处不会走样。
- `/usr/local/sbin/moor-agent-upgrade <tar> <版本>`（root）：
  1. 校验版本的格式；`install-agent.sh` 装到新目录（目录已存在而且不是当前版本，先删）。这一步失败：不切换，写 `last.json {ok:false, reason:"install_failed"}`，退出 1；
  2. 记下当前链接指向的目录，原子地把链接换到新目录（先建 `agent.new` 再 `mv -T`）；
  3. 删掉 `/run/moor-agent/connected`，`systemctl restart moor-agent`；
  4. 最多等 120 秒：`/run/moor-agent/connected` 出现而且内容是新版本，就算成功，写 `last.json {ok:true}`，删掉当前和上一个以外的版本目录；
  5. 到时没等到：把链接换回原来的目录，再重启服务，写 `last.json {ok:false, reason:"no_connect"}`。
- 中转端连上管理端（握手成功）时，把自己的版本写进 `/run/moor-agent/connected`（服务加 `RuntimeDirectory=moor-agent`，moor 用户可写）。版本为 `null` 时不写。
- 升级脚本要跑在中转端的控制组之外：服务的 `KillMode=control-group`，重启服务会连脚本一起结束。中转端用 `sudo -n systemd-run --unit=moor-agent-upgrade --collect /usr/local/sbin/moor-agent-upgrade <tar> <版本>` 起它。

**协议**（`MANAGER_METHODS`，cid 必须是 `mgr`）

| 方法 | 参数 | 结果 | 管理端等多久 |
|---|---|---|---|
| `agent.upgrade.begin` | `{version, size, sha256}` | `{}` | 10 秒 |
| `agent.upgrade.chunk` | `{offset, data}`，`data` 是 base64，解出来不超过 1 MiB | `{received}` | 30 秒 |
| `agent.upgrade.commit` | `{}` | `{}` | 60 秒 |
| `agent.upgrade.abort` | `{}` | `{}` | 10 秒 |

- `version` 是 16 个十六进制字符；`size` 是 1 到 64 MiB 的整数；`sha256` 是 64 个十六进制字符。
- 新错误码 `UPGRADE_FAILED`，`data.reason`：
  - `unsupported`：这台中转端没有升级脚本（开发环境、Windows）；
  - `busy`：已经有一次升级在收包或在执行；
  - `bad_offset`：`chunk` 的 `offset` 不等于已经收到的字节数；
  - `too_large`：收到的字节超过 `begin` 报的 `size`；
  - `bad_package`：`commit` 时大小或 SHA-256 对不上；
  - `not_started`：没有 `begin` 就 `chunk`、`commit`；
  - `script_failed`：升级脚本没起来。
- 中转端这一侧（`agent/src/upgrade.ts`）：
  - `AgentOptions.upgrade?: { stagingDir: string; apply(tarPath: string, version: string): Promise<void> }`。`main.ts` 在 `/usr/local/sbin/moor-agent-upgrade` 存在时给出它（`stagingDir` 是 `/var/lib/moor/upgrade`，`apply` 就是上面的 `systemd-run`）；没给时四个方法都回 `unsupported`；
  - `begin`：清掉暂存目录里上次留下的 `.part`，开一个新的；
  - `chunk`：按顺序追加；
  - `commit`：核对大小和 SHA-256，改名成 `<版本>.tar`，调 `apply`，`apply` 返回（脚本已经起来）就回 `{}`。随后服务被脚本重启，连接断开；
  - `begin` 之后 10 分钟没有 `commit`，或者管理端连接断开，就丢掉收到一半的包。
- 包走分块 RPC，不走流：P2 的 `mgr` 通道不开流（P2 决策 9）。包只有源码，几百 KiB，不值得为它开流。

**管理端**（`upgrade/upgrader.ts`）
- 每次拿到一台 VM 的健康信息后判断要不要升级。条件全满足才排进队列：
  - 设置 `upgrade.auto` 为真（默认）；
  - `agentVersion` 不是 `null`，而且和管理端这份的版本不同；
  - 这台 VM 没有在升级；对这个目标版本连续失败不到 3 次；
  - 以 `mgr` 调 `session.list`，没有 `running` 的会话（不打断对话，用户决定第 14 条）。
- 队列一次只升级一台。一台的过程：
  1. `begin` → 逐块 `chunk`（每块 256 KiB）→ `commit`；
  2. 等最多 180 秒（等待中这台中转端一重连就立即取一次健康信息；报的 `lastUpgrade` 和开始时记下的不同、是这次的失败就立即结束，统一审查 F1）：这台中转端重新连上、下一次 `agent.health` 报的 `agentVersion` 是目标版本 → 成功；到时仍是旧版本 → 失败，原因取 `lastUpgrade.reason`，没有就是 `timeout`；
  3. 结果写进 `vms.upgrade`（JSON：`{target, phase, startedAt, finishedAt, ok, reason, failures}`），开始和结果各记一条管理审计 `vm.upgrade`（自动的操作者是 `system`）；管理端这一侧的失败原因还有 `agent_offline`（传包时断开）、`timeout`（某一步没按时回应）、`bad_result`；
  - `begin` 回 `busy`（中转端上一次装包还没放开）：记为没开始（`ok: null`、原因 `busy`，审计结果 `skipped`），不算失败、不告警，之后的健康检查再试（统一审查 F3）；自动任务轮到开始时重新判断自动升级开关和有没有对话在跑，不满足就丢掉（F4）；失败原因只认 `parseUpgradeFailedData` 列出的，别的记 `unknown`（F13）；管理端启动时把没走完的记录收尾：版本已是目标记成功，否则 `ok: false`、原因 `interrupted`，不加失败次数（F10）。
  4. 连续第 3 次失败：告警 `upgrade_failed`（每个目标版本只告警一次），不再自动重试，直到管理端的版本又变了或管理员点"立即升级"。
- "立即升级"（`POST /admin/api/vms/:id/upgrade`）：不看有没有对话在跑，直接排到队首，页面上先确认"会打断这台 VM 上正在进行的对话"。回 409 的情况：`agent_offline`、`up_to_date`、`upgrade_in_progress`、`unsupported`（`agentVersion` 为 `null`）；升级功能关闭时回 503 `upgrade_unavailable`。
- 后台 VM 列表和详情显示：中转端版本、是否最新、最近一次升级的时间和结果。
- 升级连带把中转端的依赖（包括 SDK）换成新版本，这就是 SDK 的升级办法。升级时 VM 要能访问 npm 的源（VM 本来就能上外网）。

### 10. 镜像的改动

这些都改了 `manager/hyperv/provision/agent/` 或 `guest/agent/` 下的文件，agent 镜像的输入哈希会变，要重建（base 镜像不变，只跑第二阶段）。

- **claude 走 stable 通道**：安装命令改成 `curl -fsSL https://claude.ai/install.sh | bash -s stable`。实测它会自己把 `~/.claude/settings.json` 写成 `{"autoUpdatesChannel":"stable"}`，每天的 `claude update` 就留在 stable 通道。provision 脚本装完后断言 settings.json 里有这一项，没有就构建失败（claude 以后改了行为能马上发现）。
- **自动装安全补丁**：
  - 装 `unattended-upgrades`，`/etc/apt/apt.conf.d/20auto-upgrades` 打开每天更新列表和自动升级；
  - `/etc/apt/apt.conf.d/52moor-unattended-upgrades`：`Unattended-Upgrade::Automatic-Reboot "false";`，来源保持默认（只有安全源）；
  - `/etc/needrestart/conf.d/moor.conf`：`$nrconf{override_rc}{qr(^moor-agent\.service$)} = 0;`。Ubuntu 24.04 的 needrestart 在自动升级后会重启用到旧库的服务，不加这一条，装补丁可能把中转端重启、打断对话。
- **中转端的目录布局和升级脚本**：见决策 9。provision 脚本改成调 `install-agent.sh`，再建符号链接；`moor-agent.service` 加 `RuntimeDirectory=moor-agent`；建 `/var/lib/moor/upgrade`（属 moor）。
- **`options edns0`**（P3a 的 R3-I-4 和第 51 条）：
  - agent 镜像的 `/etc/resolv.conf` 是指向 `/run/systemd/resolve/resolv.conf` 的符号链接，没法直接加选项；
  - 改由 seed 的 `runcmd` 写：`printf 'nameserver %s\noptions edns0\n' <本 VLAN 的网关> > /etc/resolv.conf.moor && mv -T /etc/resolv.conf.moor /etc/resolv.conf`，把符号链接换成普通文件。`runcmd` 只在第一次开机跑，写下的文件留在盘上，seed 弹出、重启之后还在（P3a 往 `/etc/hosts` 里写 `moor-manager` 用的是每次开机都跑的 `bootcmd`）；
  - 这改的是 `manager/src/hyperv/seed.ts`，不是镜像；
  - 效果：glibc 的查询带 EDNS0，回答不超过约 1200 字节（glibc 自己声明的上限）时不用改走 TCP。更大的回答仍会被路由 VM 的 dnsmasq 截断、改走 TCP 而失败（宿主机 ICS 只听 UDP 53），这是已知的剩余限制，见 Risks。

### 11. 使用端安装包

- **连接文件**：`{"v":1,"url":"wss://<主机>:<端口>/client","caPem":"-----BEGIN CERTIFICATE-----…"}`。
  - `url` 必须以 `wss://` 开头、路径是 `/client`；`caPem` 里只能有 `CERTIFICATE` 块，一个或多个。
- **`client/scripts/dist.mts --connection <文件>`**：先按上面的规则校验，不合规就报错退出；合规就作为 `extraResources` 打进包，位置是 `resources/moor-connection.json`。不带这个参数时包里没有这个文件，和现在一样。
- **使用端**（`client/src/main/bundled-connection.ts`）：
  - 主进程启动时读 `process.resourcesPath` 下的 `moor-connection.json`。测试用环境变量 `MOOR_CONNECTION_FILE` 指定别的位置（只在没打包时认它）；
  - 读到合规的文件：登录页只有用户名、密码和"会话内容会被记录"，没有地址和 CA 两项，也没有任何改地址的入口；登录、取票据、连接都用文件里的地址和 CA；`auth-store` 里以前存的地址和 CA 不用（换了新安装包、地址变了也能直接用）；
  - 文件在但不合规：显示"安装包里的连接信息损坏，请向管理员重新要一份安装包"，不显示登录表单，不退回手填；
  - 没有文件：照 P2 的登录页。这种包只给开发和测试用。
- **管理端**（`client-package/`）：
  - 地址怎么定：公网入口启用时是 `wss://<serverAddr>:<remotePort>/client`；没启用时取 `clientEntry.hostnames` 的第一个加使用端入口的端口；两个都没有时，生成回 409 `no_address`；
  - "生成"（`POST /admin/api/client-package/build`）是后台任务：把连接文件写到临时目录，起子进程 `node client/scripts/dist.mts --connection <文件> --out <临时目录>`（参数数组，不经 shell），约一两分钟。成功后把 zip 移到 `<数据目录>\client-package\Moor-<版本>-<时间>.zip`，写 `current.json`（文件名、地址、CA 的 SHA-256 指纹、使用端版本、生成时间），删掉更早的包，只留最新一个。同时只能有一个生成任务，重复点回 409 `busy`；
  - 生成不了的情况：`client/node_modules/electron/dist` 不在（依赖没装全）回 409 `client_build_unavailable`，`message` 写明要跑什么；子进程失败，状态 `failed`，带它输出的最后 20 行；
  - `GET /admin/api/client-package` 返回 `{state, current: {fileName, url, caFingerprint, clientVersion, builtAt, outdated} | null, wouldUse: {url} | null}`；
  - `outdated`：`current.url` 和现在会用的地址不同，或 CA 指纹不同。页面上显示"安装包已过期，请重新生成"；
  - `GET /admin/api/client-package/download`：把 zip 作为附件返回（要后台会话）；没有包回 404；
  - 生成记管理审计 `client_package.build`，带地址，不带 CA 内容。
- 安装包里没有任何凭据：地址和 CA 证书都不是秘密。
- **手选的 CA 文件只保存证书**（P2 审查意见 D8，P1c 就有的问题）：现在 `auth:pickCa` 把整个文件原样交给 `setCa`，用户选了同时含私钥的 PEM，私钥就明文进了数据目录的 auth.json。改成：读文件后用和连接文件同一个函数取出 `CERTIFICATE` 块，只把这些块交给 `setCa`；一个块也没有时照旧提示"这不是 PEM 格式的证书"。提示的文字不变，子账号看不出区别。已经存进 auth.json 的旧内容不去改：下次选文件或换成带连接文件的安装包时自然被替换。
- **重连时证书校验失败要说明原因**（P2 审查 D3，用户 2026-12-25 定）：现在已登录的应用换票据时证书校验失败，`fetchTicket` 把它当成网络错误（`TokenError('network')`），照常退避重试，界面只显示"连接断开，正在重连"，用户不知道是证书的问题。改成：重试的行为不变，不回登录页，不删保存的登录信息；换票据遇到证书校验失败时记下原因，连接状态的提示后面加上"（证书校验失败）"，连上或失败原因换成别的时清掉。原因只取自换票据这一步（每次连 WebSocket 之前都先换票据，同一个地址同一个 CA，证书有问题会先在这一步出现），不改 client-core 的状态事件。主规格「断线重连和补发」要求的"连接断开，正在重连"这几个字还在，那条需求不用改。

### 12. 备份

- 每天一次，时间是设置 `backup.hour`（0 到 23，本地时间，默认 3）；保留 `backup.keepDays` 天（1 到 365，默认 14）；目录是 `backup.dir`（默认 `<数据目录>\backups`，可以改成别的绝对路径）。时钟可以注入。
- 一次备份（`backup/run.ts`）：
  1. 在备份目录下建 `.tmp-<时间>`；
  2. `moor.db`：用 `node:sqlite` 的 `backup()` 导出一份一致的副本；
  3. 证书和私钥（`ca.*`、`agent-entry.*`、`client-entry.*`）、`frp\token`（有的话）：复制；
  4. `audit\*.jsonl`：UTC 的今天和昨天的文件复制（昨天的可能还有迟到的写入）；以前的文件不会再变，和备份目录在同一个卷上时用硬链接，不在同一个卷或建不了硬链接时复制；
  5. 写 `manifest.json`（时间、数据库的 `user_version`、每个文件的名字、大小和 SHA-256）；
  6. 把目录改名成 `<YYYY-MM-DD_HHmm>`；
  7. 删掉早于保留天数的备份目录；最新的一份成功的备份不删。
- 备份目录不在数据目录下时，建目录后像 `init` 那样用 `icacls` 把权限收到当前用户（测试用选项跳过）；每份备份的临时目录在写任何文件之前也单独收一次（去掉继承），不继承备份目录上别的主体的显式 ACE（统一审查 S2）。清理只删有 `manifest.json` 的正式备份和本程序临时目录形状的 `.tmp-*`（S4）。备份里有 CA 私钥和 frp 的 token，和数据目录同等对待。
- 失败（盘满、没权限）：删掉 `.tmp-` 目录，告警 `backup_failed`，记审计；下一次照常再试。
- `GET /admin/api/backup` 返回最近一次的时间、结果、大小和下一次的时间；`POST /admin/api/backup/run` 立即备份一次（正在备份时回 409 `busy`）。
- VM 里的数据不备份（用户决定第 18 条）。使用端安装包、镜像缓存、VM 的盘也不在备份里：安装包和镜像可以重新生成。
- 恢复步骤写进 `docs/operations.md`：停管理端，把一份备份的内容放进空的数据目录，`serve`。恢复后 VM 的接入凭据、子账号都在；VM 本身在 Hyper-V 上没动。

### 13. 后台页面和 API

- 新的"基础设施"页，五块：
  - 镜像：状态、当前镜像的 claude 版本和构建时间、构建进度、"重新构建"；
  - 网络：交换机和路由 VM 的状态、丢弃名单里的宿主机公网地址、防火墙检查的结果、"重新安装网络"；
  - 公网入口：表单（决策 7）和状态；
  - 使用端安装包：决策 11；
  - 备份：决策 12。
- VM 页加：中转端版本、是否最新、最近一次升级的结果、"立即升级"。
- 子账号页加：最近登录的时间和地址。
- 设置页加的键：

  | 键 | 说明 |
  |---|---|
  | `agentEntry.allowFrom` | `vm-network` 或 `any`，立即生效 |
  | `hyperv.enabled` | 布尔，改了要重启 |
  | `hyperv.vmRoot`、`hyperv.imageCache` | 绝对路径，改了要重启；已有 VM 时改 `vmRoot` 回 409 `vms_exist` |
  | `hyperv.uplinkSwitch` | 交换机名，改了要重启 |
  | `upgrade.auto` | 布尔，立即生效 |
  | `login.ipAttemptsPerMinute` | 1 到 600，立即生效 |
  | `backup.hour`、`backup.keepDays`、`backup.dir` | 立即生效 |

- 新 API（都在 `/admin/api` 下，都要后台会话，改数据的照 P2 的规则查 Origin 和 `X-Moor-Admin`）：

  | 路径 | 用途 |
  |---|---|
  | `GET infra` | 镜像、网络、宿主机地址、防火墙、中转端包版本的状态 |
  | `POST infra/image/rebuild`、`POST infra/network/reinstall` | 重新构建、重新安装 |
  | `GET/PUT public-entry` | 公网入口 |
  | `GET client-package`、`POST client-package/build`、`GET client-package/download` | 使用端安装包 |
  | `GET backup`、`POST backup/run` | 备份 |
  | `POST vms/:id/upgrade` | 立即升级 |

- 页面照 P2 的规矩：数据一律用 `textContent`；来自 frpc 日志的"未连通原因"、P3a 的错误信息都当纯文本显示。

### 14. P3a 带过来的四项

- **A14，token 的字符范围**：`TOKEN_PATTERN` 从 `^\S+$` 改成 `^[A-Za-z0-9_-]{1,512}$`（token 不交给 PowerShell，只在 TS 里查，`rules.json` 不用改）。P2 的 `moor_at_` 加 base64url 在范围内。原来只禁空白，U+0085 这类字符经 YAML 会变样。
- **B7 和第 41 条，丢弃集合**：`router-config.ts` 的 `PRIVATE_RANGES` 补上 `0.0.0.0/8`、`127.0.0.0/8`、`192.0.0.0/24`、`192.0.2.0/24`、`198.18.0.0/15`、`198.51.100.0/24`、`203.0.113.0/24`、`224.0.0.0/4`、`240.0.0.0/4`（含 `255.255.255.255`）。宿主机的公网地址见决策 5。
- **R3-I-4 和第 51 条，EDNS0**：见决策 10。
- **R4-S-1，按对象接交换机**：
  - `MoorHyperV.psm1` 里接网卡改成先 `Get-VMSwitch` 取到唯一的一个对象，确认 `SwitchType` 是 `Private`，再用 `Connect-VMNetworkAdapter -VMSwitch <对象>`；
  - `createVm` 接的交换机不是 Private 时以 `exists` 失败，不建 VM；
  - 路由 VM 的 trunk 网卡同样处理；上行网卡接的是 Default Switch（Internal），只按对象接，不查类型。

### 15. 跟变更一起改的文档

- `docs/architecture.md`：
  - 第 7 节：P3b 那行按本变更改；P4 那行写明手机端、终端视图、使用端自动更新都不做（用户 2026-12-24、2026-12-25），备份已在 P3b 做，所以 P3b 之后没有计划内的变更；
  - 第 5 节"v1 先不做"那行同步改；"品牌"那行的"不做自动更新（P4）"去掉"（P4）"；
  - 4.4：Hyper-V 编排和 frpc 两条按本设计写；
  - 第 1 节「已定决策」不改。
- `docs/operations.md`（新）：部署步骤（`init`、`serve`、要在 git 检出里跑、防火墙要放行的那一条）、frps 的推荐配置（`auth.method = "token"`、`allowPorts` 只放对外端口）、公网入口怎么填、安装包怎么发（使用端要更新时重新生成安装包再发一次）、备份和恢复、旧镜像怎么清理、中转端升级失败怎么看。
- `docs/hyperv.md`：补 `dropAddresses`、`list-switch-vlans`、`salt` 和进度回调、token 的新规则。
- `docs/ci.md`：frp 的下载（哪些 job 要、怎么跳过）。
- `THIRD_PARTY_NOTICES`：frp（Apache-2.0，fatedier/frp v0.72.1）。

### 16. 新的测试手段

- **假的 Hyper-V**（`packages/test-kit/src/fake-hyperv.ts`）：实现 P3a 的 `OpRunner`（`HyperVOptions.runner` 本来就能注入），在内存里记 VM、交换机、网卡的 VLAN 和状态，能按操作名注入失败和延迟。`hyperv-provider`、`infra/` 的单元测试和集成测试都用它，不碰真的 Hyper-V。它对每个操作的参数先过 P3a 的 `validateOpParams`，和真的 runner 收到的一样。
- **假的镜像构建**：`buildImages` 的 `stageRunner` 本来就能注入。`infra/prepare.ts` 的测试用一个可控的 `stageRunner`（由测试放行，照 lessons 用 hold，不用 delay），看 `building` 期间的状态、进度和 `readiness()`。
- **真的 frp**（集成层，只在 Windows 宿主机上跑）：`manager/test/frp/` 起 `frps.exe` 和被测的 frpc 托管，都在回环上，端口先向系统要。证明：来源地址传到、不带头直连被拒、frps 断开再恢复能重连、日志和配置文件里没有 token。`vitest.config.ts` 按平台排除，不在测试里加 skip。
- **PROXY v2**：`parseProxyV2` 的单元测试直接喂字节；前置层的集成测试用 `net.connect` 手写头。
- **升级**：
  - 中转端的收包和校验：集成测试，`AgentOptions.upgrade` 注入假的 `apply`；
  - 管理端的调度：集成测试，中转端用 test-kit 的进程内中转端，`apply` 里改它报告的版本后重连；时钟注入；
  - 升级脚本本身：`*.linux.test.ts`，用环境变量 `MOOR_UPGRADE_ROOT` 把 `/opt/moor`、`/run/moor-agent`、`/var/lib/moor` 换成临时目录，`systemctl` 和 `pnpm` 换成 PATH 里的替身，测"装失败不切换""120 秒没连上就退回""成功后清旧目录"。脚本里这些路径都从这个变量派生，正式环境不设它；
  - 真实的一次升级和一次退回：端到端（决策 17）。
- **备份**：集成测试，临时数据目录，时钟注入；硬链接和跨卷复制两条路都测（跨卷用注入的 `link` 函数报 `EXDEV`）。
- **使用端安装包**：
  - `dist.mts --connection` 的参数校验：单元测试；
  - 使用端读连接文件：界面测试，用 `MOOR_CONNECTION_FILE`；
  - 管理端的生成任务：集成测试，子进程换成注入的假构建（写一个假的 zip）；真的打一次包放在端到端。
- **来源网段检查**：`os.networkInterfaces` 注入；集成测试里从回环连中转端入口，`vm-network` 时被拒。
- test-kit 的 `startTestManager` 加选项：`hyperv`（假的 runner）、`publicEntry`、`upgradePackage`（假的中转端包和版本）。

### 17. 端到端

用户 2026-12-25 决定本变更不做端到端测试（任务 23.1、23.5 不做）；下面是原来的安排，留作记录。原定放端到端层的场景没有测试，在 review.md 的对照表里逐条列出。

都能无人跑，不需要用户在场。真实的 Claude 授权不做（用户 2026-12-24）。

- **全链路**（`manager/test/scenarios/p3b/full-chain.e2e.test.ts`，真实 Hyper-V）：
  1. 起真的 `serve`（临时数据目录，`hyperv.vmRoot`、`imageCache` 指到 `moor-test-` 的目录和 `.dev/vm-images`，交换机和路由 VM 用 `moor-test-<运行编号>-` 的名字，经测试专用的选项传入）；
  2. 等基础设施就绪；后台 API 新建 VM → Hyper-V 上起机 → 中转端连回 → `awaiting_auth`；
  3. 用测试专用的 `markReady` 置为就绪（这台 VM 没有 Claude 登录）→ 建子账号 → 分配；
  4. 起 `frps.exe`，后台 API 配公网入口 → 状态 `connected`；
  5. 用 client-core 经 frps 的端口登录、取票据、连接，`exec` 一条命令，回显对得上；登录审计里的来源地址是测试连 frps 用的本机地址，不是 frpc 的；
  6. 在 VM 里 `sudo poweroff` → 两分钟后自动开机、连回，审计里有 `vm.auto_start`；
  7. 升级：把一份改过的中转端包（多一个标记文件，版本不同）交给管理端 → VM 升到新版本，标记文件在；再给一份启动就退出的包 → 两分钟后退回，`lastUpgrade.reason` 是 `no_connect`，版本仍是上一个；
  8. 销毁 VM → Hyper-V 上没有了。
- **镜像**（并进 P3a 的 `vm-image` 端到端）：stable 通道、unattended-upgrades、needrestart 的覆盖、`options edns0`、目录布局。
- **隔离**（并进 P3a 的 `vm-network-isolation` 端到端）：补全的丢弃集合、写进丢弃名单的公网地址连不通（拿一个 VM 本来连得上的公网地址作 `dropAddresses`，写进去以后连不上，别的公网地址照常连得上）。
- **对话经公网入口**（`packages/cli/test/e2e/` 或 P2 的端到端旁边）：用开发 VM 原有登录的中转端，管理端开公网入口，使用端经 frps 走一轮对话。
- **真的打一次安装包**：后台生成 → 下载 → 解开 → 用 Playwright 启动 → 登录页只有用户名和密码 → 登录成功。
- 跑之前先看宿主机负载：别的工作区在编译时，Electron 的启动和退出会慢到分钟级（P2 收尾时踩到）。先单独跑一次 `shared.ui`，明显比 40 秒慢就等一等。
- 和别的变更共用开发 VM 的 `~/moor-e2e`、Hyper-V 的锁，规矩照 `docs/hyperv.md`。

### 18. 和其他变更的关系

- 在 P2、P3a 都合回 main 之后做，不和别的变更并行。
- 改到的已有规格：`vm-image`、`vm-network-isolation`、`vm-provisioning`（P3a 的）、`gateway-routing`、`sub-accounts`、`admin-console`、`desktop-client`、`wire-protocol`（P2 归档后的文本）。MODIFIED 的需求整条照主规格抄过来再改。
- P2 的 `vm-lifecycle`、`vm-health`、`audit-log` 不改文本：新建 VM 多出来的 503 和 `bad_spec`、健康信息的新字段、新的审计动作，都写在本变更新增的能力里。

## Risks / Trade-offs

- [镜像里的新版 claude 配 SDK 0.3.330 能不能对话，没有测过] → 用户决定真实授权不做，这台没有登录的 VM 测不了对话。第一次真跑是用户给第一台正式 VM 授权的时候。后台能看到 claude 版本；不兼容时的办法是改仓库里的 SDK 版本，中转端升级会把它带到每台 VM。
- [后台发起真实授权这条路只有录制回放测过] → 同上，用户已知道。
- [frpc 可能被杀毒软件删掉或拦截] → 启动前校验文件和哈希，不对就告警、状态写明；`docs/operations.md` 写明要给 `manager\vendor\frp` 加排除。
- [`proxy` 模式下本机进程可以伪造来源地址] → 接受：监听只在 127.0.0.1，能在宿主机上跑进程的人已经拿得到数据目录。
- [按 IP 限速，NAT 后面的多个子账号共用一个地址] → 每分钟 10 次对正常登录足够（登录一次管 30 天）；设置里能调。
- [升级时 VM 要访问 npm 的源] → 装依赖失败不切换，旧版本照常跑，3 次后告警。
- [升级脚本、中转端都在 VM 里，子账号有 root，可以改掉或拦住升级] → 升级不是安全边界。管理端不拿中转端报的版本做安全判断；一直升不上去会告警。
- [回答超过约 1200 字节的 DNS 查询仍然失败] → `options edns0` 只把上限从 512 提到 glibc 声明的大小。常见的 A、AAAA 查询远小于这个数；TXT 这类大回答受影响。要彻底解决得让路由 VM 能经 TCP 向上游查，上游是宿主机的 ICS，只听 UDP，本变更不做。
- [自动装安全补丁但不自动重启，内核补丁要重启才生效] → 用户决定第 16 条。管理员重启 VM 时生效。
- [重建路由 VM 时所有 VM 断网约 30 秒] → 只在宿主机公网地址变化或管理员手动重装时发生，记审计。中转端断线后自己重连，会话不丢。
- [自动开机的计数在内存里，管理端重启后清零] → 子账号反复关机最多多开几次，不造成别的后果。
- [管理端要在 git 检出里运行] → 中转端包靠 `git ls-files`（P3a）。写进部署文档；不满足时镜像和升级两块状态里写明原因。
- [备份和数据目录默认在同一个盘] → 防的是误删和数据库损坏，不防坏盘。设置里可以把备份目录指到别的盘，文档里建议这样做。
- [使用端安装包生成要一两分钟，占宿主机 CPU] → 后台任务，同时只跑一个。

## Migration Plan

- 数据库第 4 个迁移：`sub_accounts.last_login_at`、`last_login_ip`，`vms.agent_version`、`vms.upgrade`。
- 新设置都有默认值；已有的数据目录升级后 `agentEntry.allowFrom` 没有值时按 `any` 处理（开发环境不受影响；迁移 4 对已初始化（有管理员）的库写入 `any`），`init` 新建的数据目录写 `vm-network`。
- 还没有正式的 VM，镜像的目录布局不需要兼容旧镜像：P3a 的镜像建出的 VM 没有升级脚本，`agent.upgrade.*` 回 `unsupported`，后台显示"这台 VM 不支持升级"。
- 使用端：没有连接文件的包行为不变。
- 要撤掉整个变更时，回退合回 main 的那个合并提交。

## Open Questions

无。真实授权和"新版 claude 配 SDK"两件事没有验证，原因和后果见 Risks，不在本变更里解决。
