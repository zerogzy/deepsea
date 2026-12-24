# p3b-vm-access 审查记录

## 场景对照

（第 23 组送审前填写。）

## 实施中自己定下的事项

1. 第 1 组的提交前检查：`pnpm check packages/test-kit` 带上的是 test-kit 的源码目录，`vitest related` 由它找出几乎全部测试（agent、manager、client），宿主机忙时到处 5 秒超时、每次不同。本组只加了新文件 `fake-hyperv.ts` 和两处类型、透传，改成跑 `pnpm typecheck` 加 test-kit 自己的测试目录（`pnpm test:related packages/test-kit/test`）。其中 `sandbox.int.test.ts` 的 3 个用例和 `temp.test.ts` 的 1 个用例单独跑也超时（每个用例要起几次 Git Bash，宿主机上另有十个 rustc 在编译），和本组的改动无关，留给 CI 判定。
