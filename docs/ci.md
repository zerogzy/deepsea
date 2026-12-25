# CI（GitHub Actions）

全量测试在公开仓库 github.com/zerogzy/deepsea（`origin`）的 GitHub Actions 上跑。合回 main 的条件见 `docs/review-and-testing.md`「什么时候跑什么」；推送的规矩见 `CLAUDE.md`「远端仓库」。

## workflow

`.github/workflows/test.yml`，只在 `push`（所有分支）和 `workflow_dispatch` 时触发。不用 `pull_request`、`pull_request_target`，外人 fork 的 PR 不会触发它。

约束：

- 顶层 `permissions: contents: read`，不用 secret，不上传 artifact。
- 只用 GitHub 官方的 action（checkout、setup-node、cache），按完整 commit SHA 固定，后面注释写版本号。升级时换 SHA 和注释，不要改成 tag。
- runner 固定 `windows-2025`、`ubuntu-24.04`，不用 latest。
- Node：Windows 上 26.14.0（和宿主机一致），Ubuntu 上 24.24.0（和开发 VM 一致）。pnpm 用 `npm install -g pnpm@11.5.2`。
- 依赖 `pnpm install --frozen-lockfile`，pnpm store 用 actions/cache 缓存，key 是操作系统加 `pnpm-lock.yaml` 的哈希。不需要 Electron 的 job 设 `ELECTRON_SKIP_BINARY_DOWNLOAD=1`。
- frp（p3b-vm-access 决策 7）：`manager/package.json` 的 `postinstall` 带 `--best-effort` 跑 `scripts/fetch-frp.ts`（不放根 `package.json`：它在中转端包里，VM 里装依赖时会跑它），下载失败只警告。要跑 frp 集成测试的 host job 在装依赖之后再跑一次不带 `--best-effort` 的 `node scripts/fetch-frp.ts`，下载或校验失败在这一步就报出来；typecheck、linux、ui 这几个 job 用不到 frp，设 `DEEPSEA_SKIP_FRP=1` 跳过下载（Linux 上脚本本来也什么都不做）。
- 每个 job 设 `DEEPSEA_CI=1`，不设 `DEEPSEA_E2E`。
- 同一分支有新推送时取消旧的运行，main 除外；每个 job 都有 `timeout-minutes`。

job（一次运行共 8 个）：

| job | runner | 跑什么 | 分片 | 试跑耗时 |
|---|---|---|---|---|
| `secrets` | ubuntu | `pnpm scan:secrets`，`fetch-depth: 0` 扫全部历史 | 无 | 约 20 秒 |
| `typecheck` | ubuntu | `pnpm typecheck` | 无 | 约 20 秒 |
| `host` | windows | `pnpm test:host --shard=<i>/3`（`DEEPSEA_MAX_WORKERS=2`） | 3 片 | 约 4 到 5 分钟（待新配置下实测） |
| `ui` | windows | `pnpm test:ui --shard=<i>/2` | 2 片 | 约 4.5 分钟 |
| `linux` | ubuntu | `pnpm test:linux` | 无 | 约 1 分钟 |

host job 同时只跑 2 个测试文件（环境变量 `DEEPSEA_MAX_WORKERS=2`，`vitest.config.ts` 取它和 CPU 数 - 1 中小的；只压 CI 的 host job，本机、开发 VM、ui 和 linux job 不变）。原因：p3b-vm-access 加了测试后，host (1) 这一片的文件耗时合计从 main 的约 300 秒涨到约 490 秒；4 核 runner 默认 3 个文件并发，运行 51666557154 和 51670128641 在这一片挂了 4 个不同的计时敏感用例（各自和不同的文件重叠，没有共同的肇事文件），同一片里只起很少东西的单元测试也慢了两三倍。为什么并发一高就出现 5 秒级的停顿没有查明，和上面 `maxWorkers` 注释里记的是同一类，按已有的做法压并发。

分片用 vitest 的 `--shard`，按文件数平均分。调分片数的原则：最慢的 job 不超过 10 分钟，一次运行的 job 总数不超过 8 个（几个变更同时推送时免得排队太久）；改分片数要同时改 `matrix.shard` 和命令里的分母。

## 怎么看 CI 结果

推送之后用 `pnpm ci:wait [分支]` 等结果（不带参数时取当前分支）：

- 在这个分支的 `test.yml` 运行里找 headSha 等于本地最新提交的那次（同一提交有几次运行取最新的），还没出现就每 5 秒再查，最多等 2 分钟；
- 运行结束后每个 job 打印一行（名字、结论、用时）；有失败的，完整的 `--log-failed` 日志写到 `.dev/tmp/ci-<运行编号>-failed-*.log`，输出里只有失败用例的名字、断言信息和位置；
- 全部成功退出 0，有失败退出 1，找不到运行或 gh 出错退出 2。它不推送，推送仍按 `CLAUDE.md`「远端仓库」由调用的人做。

其他时候直接用 gh：

```bash
gh run list -R zerogzy/deepsea --branch <分支> --limit 3     # 最近几次运行
gh run view <运行编号> -R zerogzy/deepsea --log-failed        # 失败 job 的完整日志
gh workflow run test.yml -R zerogzy/deepsea --ref <分支>      # 手动再跑一次同一个分支
```

"通过"指这次推送的提交上 workflow 的所有 job 都成功。重跑的限制见 `docs/review-and-testing.md`。日志里不应出现秘密：scan 用 `--redact`，测试用的都是假凭据。

## 仓库设置

2026-12-23 用 `gh api` 改过（用户同意），再改要先经用户同意：

- Actions：只允许 GitHub 官方的 action（`allowed_actions: selected`，`github_owned_allowed: true`，不允许 verified creator 和自定义模式）。
- `GITHUB_TOKEN` 默认只读（`default_workflow_permissions: read`），不允许 Actions 创建或批准 PR。
- 所有外部贡献者的 fork PR 都要批准才能跑（`approval_policy: all_external_contributors`）。
- main 上一条 ruleset `main-protect`：禁止强推（`non_fast_forward`）和删除（`deletion`）。不要求状态检查，因为合回 main 是在本地 merge 后直接推送。
- 打开 secret scanning 和推送保护。
- 关闭 wiki。没有 LICENSE、README，不推标签、不开 release。

## .gitleaksignore 怎么维护

`pnpm scan:secrets` 用固定版本的 gitleaks（版本和两个平台包的 SHA-256 写在 `scripts/lib/scan-secrets.ts`；包下载到 `.dev/tools/gitleaks-<版本>/`，下载后核对不上就不解压、不运行；目录里已经有可执行文件时直接用，不再核对，所以 `.dev/tools/` 只能自己可写）扫所有分支的全部历史，输出里不带秘密原文。有发现就非 0 退出，CI 的 `secrets` job 也会失败。

- 每次推送前本地跑一遍。有发现时逐条看（输出里有文件、行号、提交和指纹，没有秘密原文）：
  - 是测试里手写的假值、录制脱敏后的占位、第三方库的压缩产物：把输出里的 `Fingerprint` 整行加进 `.gitleaksignore`，上面用注释写明为什么不是真凭据。不按路径或规则整片放行。单独提交。
  - 是真凭据，或者拿不准：不推送，停下报告用户（报告里不贴秘密原文）。真凭据已经进了历史，要先由用户决定怎么处理（吊销凭据、是否改写历史），不要自己 rebase 或强推。
- 指纹是 `提交:文件:规则:行号`，同一处代码以后被别的提交改动位置，会产生新的指纹，要另外加。
- 升级 gitleaks：改 `GITLEAKS_VERSION` 和两个 SHA-256（取自官方 release 的 `gitleaks_<版本>_checksums.txt`），重跑单元测试和 `pnpm scan:secrets`。

## 只在本地跑的测试

目前没有：CI 上跑全部单元、集成、界面和 Linux 专有测试，没有因为 CI 环境缺条件而排除的测试文件。以后如果有，在 `scripts/lib/test-layers.ts` 里按 `DEEPSEA_CI=1` 排除，在这里列出文件和原因，并加 `pnpm test:local-only` 只跑这些文件；合回之前在本地跑它。

## CI 和本机不同的地方（已经踩过的）

- Windows runner 上 `os.tmpdir()` 是 8.3 短名（`C:\Users\RUNNER~1\...`），而中转端、Electron 报出来的路径是长名。测试里的临时目录一律用 `makeTempDir` 或 `canonicalTmpdir()`，不直接拿 `os.tmpdir()` 做字符串比较。
- Windows Server 上管理端到暂停读取的使用端的发送积压会减少一次，本机上不会。依赖内核缓冲行为的断言按规格分情况写，不把本机现象当前提（见 flow-control.int.test.ts）。
