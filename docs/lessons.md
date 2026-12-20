# 踩坑记录

开发中真实犯过的错误。每条写清现象、原因和正确做法。新的记在最后。

## 2026-12-20 读了项目外的参考代码

- 现象：看 orca 怎么连 Claude Code 时，直接读了 `C:\Users\12953\Desktop\orca`。
- 原因：那是用户的另一个工作区，不属于本项目，里面可能有正在进行的改动。
- 做法：参考代码只从项目内的 `reference/` 读，不要读 `C:\Users\12953\Desktop\orca` 或其他工作区的代码。需要新的参考项目，就 clone 到 `reference/` 下，并在 `docs/architecture.md` 记下 commit 和许可证。

## 2026-12-20 在整个 reference/orca 上跑 du 和 grep 超时

- 现象：`du` 跑满 600 秒超时；不限路径的 Grep 也超时，只返回了部分结果。
- 原因：`reference/orca` 有 537M，文件很多。
- 做法：先用 Glob 或 `ls` 定位到具体子目录（如 `src/main/claude-accounts/`），再在子目录里搜。不要对整个 `reference/` 跑 `du` 或不带路径的搜索。

## 2026-12-20 用 sed 改中文文档没生效

- 现象：用 sed 改 `docs/architecture.md` 的几处中文段落，没有匹配上，sed 也不报错，改动悄悄丢了。
- 原因：匹配模式和原文对不上（当时没有查清是标点、空格还是转义的差异），而 sed 匹配不上时照常退出，不报错。
- 做法：改中文或多行文本用 Edit 工具，匹配不上它会报错。用 sed 时，改完要 grep 一下确认改动确实生效。
