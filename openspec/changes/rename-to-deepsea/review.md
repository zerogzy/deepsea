# rename-to-deepsea 审查记录

## 实施中自己定下的事项

- 第 1 组：录制目录（`packages/test-kit/recordings/` 等三处）照 design 决策 2 整个放行；其中 `README.md`（录制目录和 `faults/` 下的说明）是手写的，不算"录制里出现过的写法"的来源，`faults/*.json` 是在真实录制上改出来的故障录制，算来源。
- 第 1 组：例外表里 `docs/architecture.md` 不按"只放行 `Moor` 这个写法"做，而是只放行落在"由 Moor 改名为 DeepSea"这句话里的那一处：按写法放行会让 `apply` 把这份文档里所有的显示名都留成旧名字。
- 第 1 组：写法（扫描报出的"这一处的写法"）取旧名字向两边扩到字母、数字、`_`、`-` 为止；判断"录制里出现过"时用宽写法（再算上 `.`、`/`、`~`），看它是不是录制数据里的子串，免得 `@moor/protocol` 这类写法因为录制里有 `/home/moor` 的 `moor` 而被放行。
- 第 1 组：`verify` 里按规则改的文件名只报出来、不算手工改动（第 3 组的提交全是改名）；新增、删除的文件和不按规则的改名算手工改动。

## 第 2 组里被替换的需求名和场景名（第 4 组核对测试名）

- Scenario：中转端按 moor-manager 校验证书 → 中转端按 deepsea-manager 校验证书
- Requirement：moor 用户和登录方式 → deepsea 用户和登录方式
- Scenario：以 moor 运行 → 以 deepsea 运行

## 本机因为宿主机负载没通过、交给 CI 判定的测试

- 第 3 组（2026-12-25 16:16–16:40）：`client/test/ui/markdown-images.ui.test.ts`、`smoke.ui.test.ts` 本机超时（Electron 起来了，窗口 10 秒内没出现）。宿主机上别的工作区在编译 Rust（15 个 rustc、12 个 cargo，CPU 七成以上）。对照：把图标临时恢复成旧名字（`main.js` 那一行和 `moor-icon.png`），smoke 3 次里过 1 次、挂 2 次；改名后挂 3 次。两边都会挂，不是改名引起的。界面测试由 CI 判定。
