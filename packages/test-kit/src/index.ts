// 测试脚手架、模拟 claude、录制回放。
export { getRunId, getRunPid, initRun, newRunId, RUN_ID_ENV, RUN_PID_ENV } from './run.ts';
export {
  canonicalTmpdir,
  cleanupStaleTempDirs,
  isProcessAlive,
  makeTempDir,
  PID_FILE,
  removeRunTempDirs,
  TEMP_PREFIX,
} from './temp.ts';
export type { CleanupOptions, CleanupResult, MakeTempDirOptions } from './temp.ts';
export { killTrackedChildren, killTrackedChildrenSync, spawnTracked, trackChild, trackedChildren } from './processes.ts';
export type { TrackOptions } from './processes.ts';
export { createRecordingSpawn, LineSplitter } from './recording.ts';
export type { ClaudeSpawnOptions, RecordDirection, RecordingSpawnOptions } from './recording.ts';
export { findSecrets, redactRecording, redactTranscript, Redactor } from './redact.ts';
export { EMPTY_HEALTH, openTestConnection, startTestGateway, TestConnection } from './gateway.ts';
export type { CloseInfo, ConnectOptions, ConnectResult, ReceivedFrame, ReceivedStreamFrame, RecordedRpc, TestGateway, TestGatewayOptions } from './gateway.ts';
export { startBadTlsServer, startTcpProxy } from './net.ts';
export { startFakeClientEntry } from './fake-client-entry.ts';
export type { FakeClientEntry, FakeClientEntryOptions } from './fake-client-entry.ts';
export type { BadTlsServer, TcpProxy } from './net.ts';
export { testShell } from './shell.ts';
export type { TestShell } from './shell.ts';
export { PLACEHOLDER_CLAUDE, sandboxShell, toPosixPath } from './sandbox.ts';
export type { SandboxShell } from './sandbox.ts';
export {
  argValue,
  MANAGER_CLI_FIXTURES_DIR,
  createCliReplay,
  createReplaySpawn,
  createReplaySpawnSequence,
  sessionIdArg,
  loadCliRecording,
  loadFaultScript,
  loadRecording,
  parseRecording,
  RECORDINGS_DIR,
  ReplayProcess,
  withFaults,
} from './replay.ts';
export type { CliReplay, RecordLine, ReplayFault, ReplayOptions, ReplayScript, ReplaySpawnRecord, ReplaySpawnSequence } from './replay.ts';
export { createFakeClock, FAKE_CLOCK_START } from './fake-clock.ts';
export type { FakeClock } from './fake-clock.ts';
export { createFakeProvider, FakeProviderError } from './fake-provider.ts';
export type { FakeProvider, FakeProviderCall, FakeProviderHold, FakeProviderMethod } from './fake-provider.ts';
export { createFakeHyperV } from './fake-hyperv.ts';
export type { FakeAdapter, FakeHyperV, FakeHyperVCall, FakeHyperVHold, FakeSwitch, FakeVm } from './fake-hyperv.ts';
export { startTestManager, TEST_ADMIN_PASSWORD, TEST_ADMIN_USERNAME } from './manager.ts';
export type { AdminClient, AdminHttpResponse, AdminRequestOptions, TestManager, TestManagerOptions } from './manager.ts';
export { startTestAgent } from './agent.ts';
export type { LogEntry, TestAgent, TestAgentOptions } from './agent.ts';
export { E2E_VM_WORK, isLoopbackOnlyListen, startVmAgent, syncToVm, vmAgentCommand, vmExec } from './vm.ts';
export type { VmAgent, VmAgentOptions, VmExecResult } from './vm.ts';
export { createDevVmProvider, isOwnAgentDir } from './dev-vm-provider.ts';
export type { DevVmClaudeConfig, DevVmCreateOptions, DevVmInstance, DevVmProvider, DevVmProviderDeps, DevVmProviderMethod, DevVmTarget } from './dev-vm-provider.ts';
export { readSlowly, underlyingSocket } from './slow.ts';
export type { ReadSlowlyOptions } from './slow.ts';
