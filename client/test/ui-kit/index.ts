// 界面测试脚手架（p1c design.md 决策 14），各部分的用法见各文件开头。
export { buildOnce, CLIENT_ROOT, TEST_PRODUCT_NAME } from './build.ts';
export { startUiBackend } from './backend.ts';
export type { UiBackend, UiBackendOptions } from './backend.ts';
export { launchMoor } from './launch.ts';
export { loginMoor, startSharedUi } from './shared.ts';
export type { SharedUi, SharedUiOptions } from './shared.ts';
export type { LaunchOptions, MoorApp, MoorStubs, StubCall } from './launch.ts';
export { assertSandboxPython, CLAUDE_CLI_FIXTURES, claudeCalls, FAKE_CLAUDE, findHostPython, prepareSandbox, runInSandbox, shQuote } from './sandbox.ts';
export type { FakeClaudeCall, UiSandbox } from './sandbox.ts';
