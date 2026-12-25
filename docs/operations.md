# 管理端的部署和运维

写给部署、运维管理端的管理员。设计依据是 `openspec/changes/p3b-vm-access/design.md`（下文"决策 N"指它的决策），Hyper-V 部分的细节见 `docs/hyperv.md`，总体设计见 `docs/architecture.md`。

下文的路径用这几个例子，换成自己的：

| 例子 | 是什么 |
|---|---|
| `D:\deepsea` | 管理端代码的 git 检出 |
| `D:\deepsea-data` | 数据目录（`init` 建的，里面有数据库、CA 私钥、审计） |
| `E:\deepsea-backups` | 备份目录（建议放在另一块盘上） |
| `frps.example.com` | 公网服务器（跑 frps 的那台）的地址 |

PowerShell 命令里写"（管理员）"的，要在"以管理员身份运行"的 PowerShell 里跑；其余的用平时跑管理端的那个用户。

## 1. 部署步骤

### 1.1 宿主机要准备的

- Windows 11 专业版或 Windows Server，开着 Hyper-V。没开时（管理员），开完重启：

  ```powershell
  Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V -All
  ```

- 跑管理端的用户在本机的 Hyper-V Administrators 组里（SID `S-1-5-32-578`）。查：

  ```powershell
  (whoami.exe /groups /fo csv | ConvertFrom-Csv | Where-Object SID -eq 'S-1-5-32-578').Count
  ```

  输出 `1` 就是在。不在时（管理员）加进去，然后注销再登录：

  ```powershell
  Add-LocalGroupMember -SID 'S-1-5-32-578' -Member "$env:USERDOMAIN\$env:USERNAME"
  ```

- Hyper-V 自带的 `Default Switch` 在：`Get-VMSwitch -Name 'Default Switch'` 能查到（`SwitchType` 是 `Internal`）。构建镜像的 VM 固定接它；路由 VM 的上行网卡默认也接它，设置 `hyperv.uplinkSwitch` 可以换成别的交换机（改了要重启管理端）。一般不要改：防火墙检查（第 2 节）只看 `vEthernet (Default Switch)` 的网络类型，后台的设置页允许的交换机名也比 Hyper-V 脚本认的宽（脚本只认字母、数字开头，由字母、数字、空格和 `._()-` 组成、最长 64 个字符的名字，不合规时装网络失败）。
- Node.js 24 或更新（根 `package.json` 的 `engines` 是 `>=24`，开发用的是 26.14）、pnpm 11（`packageManager` 是 `pnpm@11.5.2`）、git。`node --version`、`pnpm --version`、`git --version` 都能跑。
- 磁盘：镜像缓存约 20 GB（三个镜像各约 5 GB，加上 Ubuntu ISO），构建时另要约 6 GB 临时空间；每台 VM 的差分盘另算。默认都在数据目录下（`<数据目录>\images`、`<数据目录>\vms`），设置 `hyperv.imageCache`、`hyperv.vmRoot` 可以改到别的盘（绝对路径，改了要重启；已有 VM 时不能改 `vmRoot`）。

### 1.2 取代码、装依赖

管理端必须在 git 检出的仓库里运行：给 VM 的中转端包是按 `git ls-files` 列文件打的，不在 git 检出里时镜像构建和中转端升级都做不了：镜像的状态是 `failed`，错误是"管理端要在 git 检出的仓库里运行（列不出中转端包的文件）"，`GET /admin/api/infra` 里的 `agentPackage` 是 `{version: null, reason: 'no_package'}`（升级功能关闭）。不要用导出的源码压缩包部署。

1. 先给 `D:\deepsea\manager\vendor\frp` 加杀毒排除（见第 9 节），再装依赖，免得刚下载的 frpc 被隔离。
2. 取代码、装依赖：

   ```powershell
   git clone https://github.com/zerogzy/deepsea.git D:\deepsea
   cd D:\deepsea
   pnpm install --frozen-lockfile
   ```

   装依赖时 `manager` 这个包的 `postinstall`（在 `manager\package.json` 里，不在根 `package.json` 里：根 `package.json` 会打进给 VM 的中转端包）跑 `node ../scripts/fetch-frp.ts --best-effort`：下载 frp 0.72.1 的 Windows 包，压缩包和解出的 `frpc.exe`、`frps.exe`、`LICENSE` 各校验一次 SHA-256，放进 `manager\vendor\frp\`。已经装好、哈希都对时什么都不做。`--best-effort` 下下载失败只打印警告，不挡住装依赖；设环境变量 `DEEPSEA_SKIP_FRP=1` 时跳过下载。没下成时，联网后在代码目录里单独再跑一次（失败以非 0 退出，错误里写明是哪一步）：

   ```powershell
   node scripts/fetch-frp.ts
   ```

   已经装好时输出 `fetch-frp: 已经装好，不用下载`，以 0 退出。

3. 核对 frpc：

   ```powershell
   (Get-FileHash D:\deepsea\manager\vendor\frp\frpc.exe -Algorithm SHA256).Hash
   ```

   应该是 `2963409D1B4CDC60B00B36993FAE695B2DE2C5BEBEAFEC6FDAFC7B2C57094583`。不用公网入口时可以没有 frpc，管理端照常跑。

### 1.3 初始化数据目录（只做一次）

```powershell
node manager/src/main.ts init --data-dir D:\deepsea-data
```

- 提示输入第一个管理员的用户名和密码（密码不回显）。用户名 3 到 32 个字符，只能有字母、数字和 `_ . -`；密码 8 到 128 个字符。不合规以 2 退出，什么都不写。
- 它建数据库、自签 CA、中转端入口和使用端入口的证书，用 `icacls` 把目录权限收到当前用户（去掉继承）。数据目录里有 CA 私钥，不要放到别人读得到的地方，不要改松权限。
- 目录已经初始化过时什么都不改，以 2 退出。
- `init` 写入的 `agentEntry.allowFrom` 是 `vm-network`：中转端入口只接受从 VM 网络（`vEthernet (Default Switch)` 那个网段）来的连接，别处来的在 TLS 握手之前就断开（决策 6）。

### 1.4 防火墙

见第 2 节，放行那一条规则再往下走。

### 1.5 启动

```powershell
cd D:\deepsea
node manager/src/main.ts serve --data-dir D:\deepsea-data
```

- 在前台运行，日志写到 stderr，每行一条 JSON。起好后有一行 `"event":"listening"`，带三个入口实际的地址和端口。按 Ctrl+C 停止（管理端会先结束自己起的 frpc）。
- 三个入口的默认端口：

  | 入口 | 默认 | 设置项 |
  |---|---|---|
  | 后台 | `http://127.0.0.1:8440/`，只听本机 | `admin.port` |
  | 中转端入口（VM 连进来） | `0.0.0.0:8443` | `agentEntry.host`、`agentEntry.port` |
  | 使用端入口（使用端连进来） | `0.0.0.0:8444`；启用公网入口后只听 `127.0.0.1` | `clientEntry.host`、`clientEntry.port` |

  改端口和监听地址要重启管理端。
- 在宿主机上用浏览器打开 `http://127.0.0.1:8440/`，用 `init` 时的管理员登录。
- 第一次启动会在后台构建镜像，"基础设施"页的镜像一栏显示进度（构建到哪一种镜像、哪个阶段），首次约 20 到 60 分钟；构建完自动装隔离网络（交换机 `deepsea-sw` 和路由 VM `deepsea-router`）。两样都就绪之前，新建 VM 回 503，`error` 是 `image_building`、`image_failed`、`network_not_ready` 或 `hyperv_unavailable`，不建记录。以后启动时缓存命中，几秒就绪。镜像构建失败时有告警 `image_build_failed`，不自动重试，处理后在后台点"重新构建"。
- 装网络失败时有告警 `network_failed`。报没有权限建交换机时，"基础设施"页会给出要跑的命令。以管理员身份跑一次（只建 Private 交换机，别的不动），再在后台点"重新安装网络"或重启管理端：

  ```powershell
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File D:\deepsea\manager\hyperv\install-network-admin.ps1 -SwitchName deepsea-sw
  ```

  一定要带 `-SwitchName deepsea-sw`：脚本的默认名是端到端测试用的 `deepsea-test-shared-sw`。

### 1.6 更新管理端

1. 在终端里按 Ctrl+C 停掉 `serve`；
2. `git pull`，再 `pnpm install --frozen-lockfile`；
3. 照 1.5 再启动。

更新之后会自动发生的事：

- 中转端的代码变了时，agent 镜像的输入哈希跟着变，启动时会构建一个新的 agent 镜像（base 在缓存里时约 10 分钟）。构建期间不能新建 VM，已有的 VM 照常用。旧镜像不自动删，见第 7 节。
- 已有的 VM 会被自动升级到新的中转端版本：设置 `upgrade.auto` 为真（默认，改了立即生效）时，管理端等到这台 VM 上没有正在进行的对话才升，一次一台。只升报了版本的中转端；P3a 的旧镜像建的 VM 不报版本，不会自动升级。结果在 VM 页的列表里看，失败见第 8 节。
- 使用端的代码变了时，使用端不会自己更新，要重新生成安装包再发一次（见第 5 节）。

## 2. 防火墙要放行的那一条

VM 里的中转端经路由 VM 的 NAT 连宿主机的中转端口（默认 8443），这一跳进宿主机要经过 Windows 防火墙。管理端只读地检查有没有放行，不改防火墙（决策 3）；没放行时"基础设施"页显示"防火墙没有放行中转端口"和要跑的命令。

管理端认的是这样一条规则：启用、入站、允许、协议是 TCP 或任意、本地端口含中转端口（或任意）、远端地址任意、程序是跑管理端的那个 `node.exe` 的**真实路径**（不分大小写比较），而且配置文件覆盖 `vEthernet (Default Switch)` 的网络类型（读不到网络类型时按"公用"算，规则不指定配置文件就是全部都覆盖）。查询用的是 `manager\hyperv\preflight.ps1` 里的只读命令，和端到端测试的预检是同一个。

1. 先取 `node.exe` 的真实路径。用 nvm 这类工具时，`where node` 给的是目录联接里的路径（比如 `C:\nvm4w\nodejs\node.exe`），防火墙按解开联接后的路径匹配，要用这条命令的输出：

   ```powershell
   node -e "console.log(require('fs').realpathSync.native(process.execPath))"
   ```

2. （管理员）加规则。端口和路径换成自己的，和"基础设施"页给出的命令是同一条：

   ```powershell
   New-NetFirewallRule -DisplayName "DeepSea agent entry 8443" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8443 -Program "C:\Users\<用户>\AppData\Local\nvm\v26.14.0\node.exe"
   ```

   想再收窄，可以加 `-InterfaceAlias "vEthernet (Default Switch)"`，只对 VM 网络那张网卡生效；管理端的检查照样认这条规则。管理端自己还有一层来源检查（`agentEntry.allowFrom = vm-network`），不靠防火墙。
3. 核对（只读）：

   ```powershell
   Get-NetFirewallRule -DisplayName 'DeepSea agent entry*' | Select-Object DisplayName, Enabled, Direction, Action
   ```

   有这条规则就列出来；没有输出就是还没加。后台"基础设施"页的防火墙一栏（`GET /admin/api/infra` 的 `firewall.state`）一分钟左右变成 `allowed`：网络装好之后查一次，之后每 60 秒比对宿主机地址时再查一次。没放行时是 `blocked`，带上要跑的那条命令；查询本身失败时是 `error`。

注意：

- 换了 Node 版本（`node.exe` 的真实路径变了），旧规则就对不上了，要给新路径再加一条。
- 改了中转端口（`agentEntry.port`），规则的 `-LocalPort` 也要改。
- 使用端入口（8444）不用在宿主机防火墙上放行，只要启用了公网入口：那时它只听 `127.0.0.1`，外面经 frps 进来。不用公网入口、让使用端直连宿主机时，才要另外放行使用端入口的端口。
- 后台（8440）只听本机，不要放行。

## 3. frps 的推荐配置

公网入口靠 frp：管理端在宿主机上托管 frpc（固定版本 0.72.1，随管理端安装），连到一台有公网地址的服务器上的 frps，frps 把对外端口上的连接转回来。frps 由你自己部署，管理端不管它（决策 7）。

在公网服务器上：

1. 下载同一版本的 frp（Linux 服务器用 `frp_0.72.1_linux_amd64.tar.gz`），对一下发布页 `frp_sha256_checksums.txt` 里的 SHA-256，只用里面的 `frps`。
2. 生成一个 token。字符只能是 `A-Z a-z 0-9 _ . ~ + / = -`，1 到 256 个（管理端后台按这个范围校验）。以下两种输出都在范围内：

   ```
   openssl rand -base64 32
   ```

   ```powershell
   # PowerShell 7
   [Convert]::ToBase64String([System.Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
   ```

   token 是凭据：不写进 frps 的配置文件、不贴进聊天记录或工单，只放进下面的环境变量文件，再填进管理端后台。
3. `frps.toml`：

   ```toml
   bindAddr = "0.0.0.0"
   bindPort = 7000

   # 只认 token；token 从环境变量 FRP_TOKEN 取，不写在文件里
   auth.method = "token"
   auth.token = "{{ .Envs.FRP_TOKEN }}"

   # frpc 0.72.1 默认用 TLS 连 frps，这里拒绝不用 TLS 的客户端
   transport.tls.force = true

   # 只放对外端口（后台"公网入口"里填的那个），别的端口一律不许 frpc 申请
   allowPorts = [
     { single = 18444 },
   ]
   maxPortsPerClient = 1

   log.to = "/var/log/frps/frps.log"
   log.level = "info"
   log.maxDays = 7
   ```

   - 不开 frps 的 dashboard（`webServer.*` 不写）、不开 HTTP/HTTPS 虚拟主机（`vhostHTTPPort`、`vhostHTTPSPort` 不写）：用不到，开了就多一个对外的口子。
   - 写完先校验：`FRP_TOKEN=<token> ./frps verify -c frps.toml`，输出以 `syntax is ok` 结尾、退出码 0 才算对。拼错的键会报 `json: unknown field "<键>"`、以 1 退出。上面这份配置用 frps 0.72.1 的 `verify` 核对过。
4. 让 frps 一直运行，token 经环境变量给它。用 systemd 的话：`/etc/frps/env` 写一行 `FRP_TOKEN=<token>`（`chmod 600`，属 root），服务文件里 `EnvironmentFile=/etc/frps/env`、`ExecStart=/usr/local/bin/frps -c /etc/frps/frps.toml`、`Restart=always`。
5. 服务器的防火墙或云安全组只开两个 TCP 端口：`bindPort`（上例 7000，frpc 连它）和对外端口（上例 18444，使用端连它）。

## 4. 公网入口怎么填

后台"基础设施"页的"公网入口"一栏：

| 表单项 | 填什么 | 例子 |
|---|---|---|
| frps 的地址 | 公网服务器的主机名或 IPv4，只能是字母、数字、`.`、`-` | `frps.example.com` |
| frps 的端口 | frps 的 `bindPort` | `7000` |
| token | frps 那边 `FRP_TOKEN` 的值 | （第 3 节生成的） |
| 对外端口 | frps 的 `allowPorts` 里放的那个端口，使用端连它 | `18444` |
| 启用 | 勾上 | |

- 接口是 `GET/PUT /admin/api/public-entry`，字段 `enabled`、`serverAddr`、`serverPort`、`remotePort`、`token`。端口是 1 到 65535 的整数；token 的字符范围同第 3 节。不合规、启用时缺项（含从来没填过 token）回 400 `bad_setting`，`field` 是出问题的那一项，一项都不改，响应里不回显填的值。
- 保存后立即生效，不用重启管理端：管理端结束旧的 frpc，重写 `<数据目录>\frp\frpc.toml`、起 frpc（参数是 `frpc.exe -c <配置文件>`，不经 shell）；使用端入口改成只听 `127.0.0.1`（端口不变）、只收经 frp 进来的连接（每条连接先读 PROXY v2 头，3 秒内读不到合规的头就断开，日志 `proxy_header_rejected`）。frps 的地址改了时，把它加进使用端入口证书、换上新证书。这时连着的使用端会断开，自己重连。
- token 存在 `<数据目录>\frp\token`，只经环境变量 `FRP_TOKEN` 交给 frpc，配置文件里只有 `{{ .Envs.FRP_TOKEN }}` 这个模板，token 不进数据库、日志和审计（审计 `public_entry.update` 只记 `tokenChanged: true`）。页面上只显示有没有设置（`tokenSet`），不回显；以后改别的项时 token 留空就沿用原来的。其余四项存在数据库的 settings 表里。
- frpc 的状态接口只听 `127.0.0.1`，端口每次启动现要，密码每次启动现生成、也只经环境变量交给 frpc。管理端每 10 秒读一次。frpc 退出了按退避重启（1 秒起，每次翻倍，最长 60 秒，连上后清零）。
- 状态（`GET` 返回的 `status`）和对外地址 `publicUrl`（`wss://frps.example.com:18444/client`）：
  - `connected`：已连通；
  - `starting`：刚启动，还没读到状态；
  - `disconnected`：没连通，`reason` 是原因，取自 frpc 最近一条 `[W]` 或 `[E]` 日志（去掉时间戳，最多 200 个字符），按纯文本显示。还没有警告日志时是"还没连上 frps"，frpc 退出等着重启时是"frpc 已退出，正在重启"，token 文件被删了时是"没有 frp 的 token，请在后台重新填写"；
  - `invalid_binary`：`manager\vendor\frp\frpc.exe` 不在或 SHA-256 不对，没有启动，并有告警 `frpc_invalid`，多半是被杀毒软件删了，见第 9 节；
  - `disabled`：没启用。
- 常见的未连通原因：
  - token 不对：frpc 的日志里是 token 校验失败（frps 回 `token in login doesn't match token from configuration`），改成 frps 那边的值再保存；
  - 对外端口不在 frps 的 `allowPorts` 里（`port not allowed`），或者被别的 frpc 占了：两边的端口对上；
  - frps 没在跑、地址或端口填错、服务器的防火墙没开 `bindPort`：连不上。配置里是 `loginFailExit = false`，frps 恢复后 frpc 自己重连，不用在后台做什么。
- 停用：去掉"启用"保存。frpc 被结束，使用端入口回到设置里的 `clientEntry.host`、`clientEntry.port` 直接监听。
- 子账号登录记录里的来源地址（子账号页的"最近登录"），启用后是使用端连 frps 时的真实地址（frps 经 PROXY v2 头传过来），不是 frpc 的本机地址。
- 不启用公网入口、让使用端直连宿主机时：在设置页的 `clientEntry.hostnames` 里填使用端用来连宿主机的主机名或 IP（第一项会用作安装包里的地址，也会进使用端入口证书），改了要重启管理端，**重启之后**再生成安装包：证书要重启才换，安装包取的却是设置里现在的值。

### 4.1 登录尝试的限制

公网入口开了以后，子账号的登录接口对公网可见。管理端有这几层限制（决策 8）：

- 按来源地址：子账号登录（`POST /client/api/login`）和改密码（`POST /client/api/password`）各按来源地址记一个令牌桶，每个地址每分钟 `login.ipAttemptsPerMinute` 次（默认 10，1 到 600，改了立即生效）；IPv6 按 /64 合并。超了回 429 `too_many_attempts`（带 `retryAfterSec`），这时还没算密码、不计入账号的失败次数；同一地址每分钟最多记一条登录审计 `rate_limited`。最多记 10000 个地址，都在内存里，重启清零。来源地址就是上面说的真实地址。
- 按用户名：失败次数多了锁定这个账号（和 P2 一样），回 423 `locked`。
- 算密码的并发：子账号登录和后台登录各有一份名额（子账号同时 4 个、排队 64 个；后台同时 2 个、排队 16 个），满了回 503 `busy`。外网把子账号那份占满时，管理员照样能登录后台。

前提：公网入口启用时，使用端入口前面那一层只听本机（127.0.0.1），只认 frpc 发来的 PROXY v2 头。宿主机上的任何本机进程也能连这个端口、自己编一个头，冒充任意来源地址，绕过按地址的限制、把审计和"登录地址"写成假的（按用户名锁定照样有效）。所以宿主机上不能有不受信任的本机用户或程序。frps 的 token 用第 3 节那样的长随机串：frpc 不校验 frps 的证书，token 短了，路径上的中间人拿到握手后可以离线猜。

## 5. 使用端安装包怎么发

使用端的安装包由后台生成，里面带着连接地址和 CA 证书，子账号只填用户名和密码就能登录，看不到也改不了地址（决策 11）。

1. **生成**："基础设施"页的"使用端安装包"一栏点"生成"（`POST /admin/api/client-package/build`，回 202 后在后台打包）。约一两分钟，期间再点回 409 `busy`。
   - 用的地址：启用了公网入口时是 `wss://<frps 的地址>:<对外端口>/client`；没启用时是 `clientEntry.hostnames` 的第一项加使用端入口的端口；两样都没有时回 409 `no_address`（"没有可用的地址：先启用公网入口，或在设置里给使用端入口填主机名"），先去填一样。页面上会显示现在生成会用的地址（`wouldUse`）。
   - 回 409 `client_build_unavailable`（"使用端的依赖没装全（client/node_modules/electron/dist 不在），先在仓库根目录运行 pnpm install"）时，回到代码目录跑 `pnpm install --frozen-lockfile`。
   - 打包是管理端起的子进程 `node client/scripts/dist.mts --connection <连接文件> --out <临时目录>`；失败时状态是 `failed`，页面上有打包输出的最后 20 行，原来的包不动。
   - 生成好的包在 `<数据目录>\client-package\`，只留最新一个，文件名形如 `DeepSea-<使用端版本>-<YYYYMMDD>-<HHmmss>.zip`（时间是 UTC），旁边的 `current.json` 记着文件名、地址、CA 指纹、使用端版本和生成时间。生成记管理审计 `client_package.build`。
2. **下载**：点"下载"（`GET /admin/api/client-package/download`），得到那个 zip；还没有包时回 404。
3. **发给子账号**：包里只有连接文件 `resources\deepsea-connection.json`（地址和 CA 证书），没有任何凭据，可以经平常的渠道（内部网盘、邮件附件）发。子账号的用户名和初始密码另外单独告诉本人，不和安装包放在一起。
4. **子账号这边**：把 zip 解压到一个文件夹，运行里面的 `DeepSea.exe`，填用户名和密码登录。不用装、不用管理员权限。

**什么时候要重新生成、再发一次**（使用端没有自动更新，用户 2026-12-25 定的做法就是重新生成安装包再发一次）：

- 页面上显示"安装包已过期，请重新生成"（`GET /admin/api/client-package` 的 `current.outdated` 为真）：包里的地址和现在会用的地址不同（改了 frps 地址、对外端口、`clientEntry.hostnames`、启用或停用了公网入口），或者 CA 变了；
- 管理端更新后使用端的代码有变化（第 1.6 节），子账号要用新版本时；
- 子账号报"安装包里的连接信息损坏，请向管理员重新要一份安装包"时。

重新生成后，把新 zip 发给每个子账号，请对方解压到新文件夹、删掉旧的那个文件夹，用户名和密码照旧。旧的包不会被管理端作废：地址没变时旧包照样能连，地址变了旧包就连不上了。

## 6. 备份和恢复

### 6.1 自动备份

管理端每天备份一次自己的数据（决策 12）：

| 设置项 | 默认 | 说明 |
|---|---|---|
| `backup.hour` | `3` | 每天几点（本地时间，0 到 23） |
| `backup.keepDays` | `14` | 保留几天（1 到 365）：每次备份成功后，删掉名字里的日期早于"今天减这么多天"的备份；最新的一份成功的备份总是留着 |
| `backup.dir` | 空，即 `<数据目录>\backups` | 备份目录，空或绝对路径（`X:\` 或 `\\server\` 开头） |

改了立即生效（不用重启）。默认的备份目录和数据目录在同一块盘上，只防误删和数据库损坏，不防坏盘：建议把 `backup.dir` 改成另一块盘上的目录，比如 `E:\deepsea-backups`。备份目录不在数据目录下时，管理端建目录后用 `icacls` 把权限收到当前用户。

每份备份是备份目录下一个 `<YYYY-MM-DD_HHmm>` 目录（同一分钟有第二份时后面加 `-2`），里面：

| 文件 | 内容 |
|---|---|
| `deepsea.db` | 数据库的一致副本（从打开着的连接导出，没有 `-wal`、`-shm`） |
| `ca.crt`、`ca.key`、`agent-entry.crt`、`agent-entry.key`、`client-entry.crt`、`client-entry.key` | CA 和两个入口的证书、私钥 |
| `frp\token` | frp 的 token（配过公网入口才有） |
| `audit\*.jsonl` | 审计记录。今天和昨天（UTC）的文件复制；更早的不会再变，备份目录和数据目录在同一个卷上时是硬链接，否则复制 |
| `manifest.json` | 时间、名字、数据库的 `user_version`、除它自己以外每个文件的名字（相对路径，用 `/` 分隔，例如 `audit/2026-12-24.jsonl`）、大小和 SHA-256（小写），没有内容 |

`frp\frpc.toml` 不在备份里：每次起 frpc 前重写。

备份里有 CA 私钥和 frp 的 token，和数据目录同等对待：不要拷到别人读得到的地方。写到一半的备份是 `.tmp-` 开头的目录，失败时会删掉，下次启动也会清掉。

不在备份里的：VM 里的数据（用户决定不备份）、VM 的盘（`<数据目录>\vms`）、镜像缓存（`<数据目录>\images`）、使用端安装包（`<数据目录>\client-package`）。镜像和安装包可以重新生成。

后台"基础设施"页的"备份"一栏（`GET /admin/api/backup`）显示最近一次的时间、结果、大小、下一次的时间和备份目录，"立即备份"（`POST /admin/api/backup/run`）马上做一次，正在备份时回 409 `busy`。每次备份记一条管理审计 `backup.run`（到点自动跑的没有操作者）。备份失败时有告警 `backup_failed`，带错误类别和失败的那一步：类别是 `no_space`（盘满）、`permission`（没权限）、`acl`（收备份目录权限的 `icacls` 失败）、`io`（其他读写错误），步骤是 `mkdir`、`database`、`certs`、`frp_token`、`audit`、`manifest`、`rename` 之一。下一次到点照常再试。

### 6.2 恢复

用一份备份把管理端的数据换回去。恢复后 VM 的接入凭据、子账号、授权和分配都回到备份时的样子；Hyper-V 上的 VM 本身不受影响。

1. 停掉管理端（运行 `serve` 的终端里按 Ctrl+C）。
2. 选一份备份，先核对清单里的哈希，有不一致的就换一份：

   ```powershell
   $b = 'E:\deepsea-backups\2026-12-24_0300'
   $m = Get-Content (Join-Path $b 'manifest.json') -Raw | ConvertFrom-Json
   foreach ($f in $m.files) {
     $h = (Get-FileHash (Join-Path $b $f.name) -Algorithm SHA256).Hash.ToLower()
     if ($h -ne $f.sha256) { "不一致：$($f.name)" }
   }
   ```

   没有输出就是全部对上（清单里的名字用 `/` 分隔，`Join-Path` 照样认；文件缺了时 `Get-FileHash` 报错，也会输出"不一致"）。默认的备份目录在数据目录里，这时 `$b` 是 `D:\deepsea-data\backups\<名字>`。
3. 把备份放回去。分两种情况：

   **数据目录还在**（数据库坏了、误删了数据，盘没坏）：只把备份里有的那几样挪开，再把备份复制进去。数据目录里的 `vms`、`images`、`backups`、`client-package` 不动，VM 照常开着也不要紧（它们的盘在 `vms`、`images` 里，不在要挪的文件里）。挪开的文件放在数据目录下的一个新目录里，权限和数据目录一样（里面有私钥），确认恢复好了再删：

   ```powershell
   $d = 'D:\deepsea-data'
   $old = Join-Path $d 'before-restore'
   New-Item -ItemType Directory $old | Out-Null
   Move-Item -Path (Join-Path $d 'deepsea.db*'), (Join-Path $d 'ca.*'), (Join-Path $d 'agent-entry.*'), (Join-Path $d 'client-entry.*'), (Join-Path $d 'audit'), (Join-Path $d 'frp') -Destination $old
   Copy-Item -Path (Join-Path $b '*') -Destination $d -Recurse -Exclude manifest.json
   ```

   - `deepsea.db*` 把 `deepsea.db-wal`、`deepsea.db-shm` 一起挪走，这一步不能漏：留着旧的 `-wal`，打开数据库时可能会被套到恢复的数据库上；
   - 没配过公网入口时 `frp` 目录不在，`Move-Item` 报"找不到路径"，不要紧，其余的照样挪了；
   - 备份里没有 `frp\token`（备份时还没配公网入口）时，恢复后也没有 token，公网入口要重新填。

   **数据目录没了**（盘坏了）：建一个空的数据目录，权限收到当前用户（和 `init` 做的一样），再把备份复制进去：

   ```powershell
   $d = 'D:\deepsea-data'
   New-Item -ItemType Directory $d | Out-Null
   icacls $d /inheritance:r /grant:r "$env:USERDOMAIN\${env:USERNAME}:(OI)(CI)F"
   Copy-Item -Path (Join-Path $b '*') -Destination $d -Recurse -Exclude manifest.json
   ```

   这时默认放在数据目录里的 VM 的盘和镜像也没了（改过 `hyperv.vmRoot`、`hyperv.imageCache`、放在别的盘上的除外）：启动后镜像会重新构建；盘没了的 VM 只能在后台销毁记录、再新建（VM 里的数据不在备份里）。
4. 照 1.5 启动 `serve`。管理端会和 Hyper-V 核对：备份之后新建的 VM 会以 `vm_orphan` 告警（Hyper-V 上有、库里没有），备份之后销毁的、盘没了的会以 `vm_missing` 告警，都不自动处理，按告警自己决定删 VM 还是在后台销毁记录。路由 VM 的配置（镜像、中转端口、宿主机公网地址）和备份时记下的不一样时，启动时会重建一次路由 VM，所有 VM 断网约 30 秒。
5. 备份之后才生成或改过的东西要重做：子账号改过的密码回到备份时的；公网入口改过的重新填；使用端安装包重新生成（第 5 节）。

## 7. 旧镜像怎么清理

镜像缓存默认在 `<数据目录>\images`（设置 `hyperv.imageCache`）。管理端更新后中转端代码变了，或者在后台点了"重新构建"，都会出一个新文件名的 agent 镜像；之后新建的 VM 用新的，已有的 VM 的差分盘还指着旧的。旧镜像不自动删（决策 3），一个约 5 GB。

能删的条件：没有任何 VM（含关机的、含路由 VM）拿它作父盘，而且它不是"基础设施"页上显示的当前镜像。

1. 列出缓存里没有 VM 在用的 agent、router 镜像（只读）：

   ```powershell
   $images = 'D:\deepsea-data\images'
   $used = @(Get-VM | Get-VMHardDiskDrive | Get-VHD | Where-Object ParentPath | ForEach-Object ParentPath)
   Get-ChildItem (Join-Path $images 'agent-*.vhdx'), (Join-Path $images 'router-*.vhdx') |
     Where-Object { $used -notcontains $_.FullName } |
     Select-Object Name, LastWriteTime, @{n='GB';e={[math]::Round($_.Length/1GB,1)}}
   ```

   `-notcontains` 不分大小写比较路径。

2. 从列出来的里面去掉"基础设施"页上的当前 agent 镜像和当前 router 镜像（`GET /admin/api/infra` 的 `image` 里也有；刚建好、还没有 VM 用的新镜像也会被列出来）。镜像正在构建时不要清：构建期间缓存目录里有 `build.lock`（内容是管理端的 PID）和 `work\`。
3. 剩下的每一个，连同它的清单一起删。产物和清单都是只读的，先去掉只读属性：

   ```powershell
   $f = 'D:\deepsea-data\images\agent-<哈希>.vhdx'
   attrib -r $f
   attrib -r ($f -replace '\.vhdx$', '.manifest.json')
   Remove-Item $f, ($f -replace '\.vhdx$', '.manifest.json')
   ```

4. `base-<哈希>.vhdx` 不是 VM 的父盘，只在构建 agent、router 镜像时用。留修改时间最新的那一个；更早的可以照上面删。删多了也不坏事，只是下次要用时重新构建，要 30 到 60 分钟。
5. `downloads\` 里的 Ubuntu ISO 和 Node 包留着，删了下次构建要重新下载。`logs\` 里的串口日志（`<产物名>.serial.log`）可以随便删。没在构建时还留着的 `work\`（构建被强行结束留下的）可以删；同时留下的 `deepsea-build-` 开头的 VM 按 `docs/hyperv.md`「构建镜像」里的"清理"删。

文件名的规则：产物是 `<种类>-<哈希>.vhdx`，清单是 `<种类>-<哈希>.manifest.json`，种类是 `base`、`agent`、`router`，哈希是输入哈希。两个都在才算缓存命中，只删一个等于删了这个镜像。

已经没有 VM 用的旧镜像，往往是因为用它的 VM 都销毁了。要让老 VM 换到新镜像只能销毁重建（VM 里的数据会丢）；中转端本身不用靠换镜像来更新，升级会把新版本装进已有的 VM（第 8 节）。

## 8. 中转端升级失败怎么看

管理端的代码更新后，VM 里的中转端会被原地升级（决策 9）：管理端把新的中转端包分块传给中转端，中转端交给 VM 里的升级脚本 `/usr/local/sbin/deepsea-agent-upgrade`；脚本先把新版本装到 `/opt/deepsea/agent-<版本>/`，装好了才把 `/opt/deepsea/agent` 换过去、重启中转端，120 秒内新版本没连回管理端就换回旧版本。所以升级失败时旧版本照常在跑，对话不受影响。

**在后台看**

- VM 页的列表：中转端版本、是否最新、最近一次升级的结果（"升级中"、"成功"或"失败：<原因>"，鼠标停在上面看时间）。
- 同一个目标版本连续失败 3 次：告警 `upgrade_failed`（每个目标版本只告警一次），之后不再自动重试，直到管理端的版本又变了，或者你在 VM 页点"立即升级"。
- 审计里每次升级两条 `vm.upgrade`：开始一条、结果一条（`detail` 里有目标版本和原因），自动的没有操作者（`system`）。
- "立即升级"（`POST /admin/api/vms/:id/upgrade`）不等对话结束，会打断这台 VM 上正在进行的对话，页面上会先确认。回 409 的情况：`agent_offline`（中转端不在线）、`up_to_date`（已经是最新）、`upgrade_in_progress`（正在升级）、`unsupported`（中转端没有报版本，P3a 的旧镜像建的 VM 就是这样）。

**原因和处理**

| 原因 | 出在哪 | 怎么办 |
|---|---|---|
| `install_failed` | VM 里装新版本这一步失败，多半是 `pnpm install` 连不上 npm 的源 | 确认 VM 能上外网（宿主机的网络、`Default Switch` 正常），之后点"立即升级" |
| `no_connect` | 新版本装好、切过去了，120 秒内没连上管理端，已退回旧版本 | 新版本的中转端起不来或连不上：看管理端日志里这台 VM 的连接记录，以及 VM 里的日志（见下） |
| `switch_failed` | 切换符号链接失败，没有切 | 看 VM 里的日志 |
| `timeout` | commit 之后管理端等了 180 秒，这台 VM 还报旧版本，而且没有报这个版本的失败原因；或者传包时某一步没有按时回应 | VM 可能在升级中途重启或断网；升级脚本因为参数不对以 2 退出时也不写 `last.json`，结果也是这个。等它重新上线后看 VM 里的日志，再点"立即升级" |
| `agent_offline` | 传包时中转端断开了 | 等它重新上线后再点"立即升级" |
| `unsupported` | 中转端那边没有升级脚本（开发环境、Windows 上跑的中转端） | 正常部署的 VM 不会出现；P3a 的旧镜像建的 VM 不报版本，根本不会排进升级，只能用新镜像重建 |
| `busy`、`bad_package`、`bad_offset`、`too_large`、`not_started`、`script_failed`、`bad_result` | 传包或起脚本这一步出错（`script_failed` 是 `systemd-run` 没把升级脚本起来） | 一般重试一次就好；反复出现时看管理端日志（`upgrade_started`、`upgrade_finished` 两条事件）和 VM 里的日志 |

管理端起不了升级（后台显示升级功能关闭、"立即升级"回 503 `upgrade_unavailable`）：管理端算不出自己的中转端包版本，通常是不在 git 检出里运行（第 1.2 节）。

**看 VM 里的细节**

VM 不开 sshd，管理员没有直接进 VM 的入口。VM 里的命令要经使用端执行：请分到这台 VM 的子账号在使用端里执行下面几条，把输出发给你。

```bash
cat /var/lib/deepsea/upgrade/last.json          # 最近一次升级的结果：{"version","ok","reason","at"}
cat /opt/deepsea/agent/VERSION                  # 当前在跑的版本
ls -l /opt/deepsea/                             # agent 指向哪个目录；留着当前和上一个版本
sudo journalctl -u deepsea-agent-upgrade --no-pager | tail -n 100   # 升级脚本的输出（装依赖的报错在这里）
sudo journalctl -u deepsea-agent --no-pager | tail -n 100           # 中转端自己的日志（新版本起不来的原因在这里）
```

## 9. 给 `manager\vendor\frp` 加杀毒排除

frpc 是常见的内网穿透工具，经常被杀毒软件当成可疑程序删掉或拦住。管理端每次启动 frpc 前（含退出后自动重启前）校验它的 SHA-256，文件不在或被换过就不启动，公网入口状态变成 `invalid_binary`，并有告警 `frpc_invalid`。

在装依赖之前（第 1.2 节）就加排除。Windows Defender（管理员）：

```powershell
Add-MpPreference -ExclusionPath 'D:\deepsea\manager\vendor\frp'
```

核对（管理员）：

```powershell
(Get-MpPreference).ExclusionPath
```

输出里应该有这个目录。`Get-MpPreference` 报错（比如 `操作失败，出现以下错误: 0x800106ba`）通常是 Defender 没在运行、装的是别的杀毒软件。可以这样确认（不用管理员）：

```powershell
Get-MpComputerStatus | Select-Object AMRunningMode, RealTimeProtectionEnabled
```

`AMRunningMode` 是 `Not running` 就是 Defender 没在运行，这时到正在用的那个杀毒软件的设置里把同一个目录加进排除或信任列表。

只排除这一个目录，不要排除整个代码目录或数据目录。

frpc 已经被删掉或隔离时：

1. 加好排除；
2. 在代码目录里重新下载并校验：`node scripts/fetch-frp.ts`，退出码 0 才算好；
3. 用 1.2 第 3 步的命令核对哈希；
4. 管理端不会自己再试：在后台的公网入口一栏原样再保存一次（或者重启管理端），frpc 重新校验、启动，状态应该回到 `connected`。
