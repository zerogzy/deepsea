# 踩坑记录

开发中真实犯过的错误。每条写清现象、原因和正确做法。新的记在最后。

## 2026-12-20 读了项目外的参考代码

- 现象：看 orca 怎么连 Claude Code 时，直接读了 `C:\Users\12953\Desktop\orca`。
- 原因：那是用户的另一个工作区，不属于本项目，里面可能有正在进行的改动。
- 做法：参考代码只从项目内的 `reference/` 读，不要读 `C:\Users\12953\Desktop\orca` 或其他工作区的代码。

## 2026-12-20 在整个 reference/orca 上跑 du 和 grep 超时

- 现象：`du` 跑满 600 秒超时；不限路径的 Grep 也超时，只返回了部分结果。
- 原因：`reference/orca` 有 537M，文件很多。
- 做法：先用 Glob 或 `ls` 定位到具体子目录（如 `src/main/claude-accounts/`），再在子目录里搜。不要对整个 `reference/` 跑 `du` 或不带路径的搜索。

## 2026-12-20 用 sed 改中文文档没生效

- 现象：用 sed 改 `docs/architecture.md` 的几处中文段落，没有匹配上，sed 也不报错，改动悄悄丢了。
- 原因：匹配模式和原文对不上（当时没有查清是标点、空格还是转义的差异），而 sed 匹配不上时照常退出，不报错。
- 做法：改中文或多行文本用 Edit 工具，匹配不上它会报错。用 sed 时，改完要 grep 一下确认改动确实生效。

## 2026-12-20 测试工具对错误输入"悄悄通过"

- 现象：`pnpm test:related` 第一版里，`--reporter verbose` 会把第一个文件路径吞成 reporter 的取值；拼错的场景测试目录被当作"已删除的文件"。两种情况都是什么测试都没跑、退出码 0，单项测试看起来通过了。审查时复现。
- 原因：写命令行工具时只想着正常输入，没有考虑"输入错了时应该失败"。对测试工具来说，静默地少跑测试比报错危险得多。
- 做法：测试相关的脚本对拿不准的输入一律报错退出（非 0），不要猜测或放行：路径不存在要确认确实是被删掉的文件，目录展开为空要报错，选项和路径要能无歧义地分开（vitest 选项放在 `--` 之后）。写完用几种错误输入实际跑一遍，确认退出码不是 0。

## 2026-12-20 Windows 上 readdir 的 recursive 会进入 pnpm 的 junction

- 现象：`readdirSync(dir, { recursive: true })` 展开 `packages/test-kit` 时进入了 `node_modules/vitest`，把 vitest 的 `.d.ts` 当成改动文件。
- 原因：pnpm 在 Windows 上用 junction 链接依赖，Node 的 recursive 遍历会跟进去。
- 做法：要控制范围的遍历自己写递归，用 `withFileTypes` 判断 `isSymbolicLink()` 后跳过，并显式跳过 `node_modules`、`.git`、`.dev` 和仓库根下的 `reference/`。删除操作同理，先用 `lstat` 判断，不跟随链接。
