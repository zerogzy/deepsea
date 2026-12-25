// chat 的非法参数以退出码 2 结束，不发起连接（tasks 8.2，p1a design.md 决策 10）。token 是假的。
import { afterEach, expect, test } from 'vitest';
import { Cleanups, cliEnv, runCli, writeCaFile } from './scenarios/cli-client/helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

const PEM = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';

test.each([
  ['非法的权限模式', ['--permission-mode', 'deepsea-bogus-mode'], 'deepsea-bogus-mode', 'deepsea: --permission-mode must be one of'],
  ['非法的 effort', ['--effort', 'deepsea-bogus-level'], 'deepsea-bogus-level', 'deepsea: --effort must be one of'],
])('%s：退出码 2，错误信息不回显取值', async (_n, extra, value, hint) => {
  // 连接参数齐全，退出码 2 只能来自这个参数
  const env = cliEnv({ DEEPSEA_TOKEN: 'fake-cli-token-1234567890', DEEPSEA_URL: 'wss://127.0.0.1:1/client', DEEPSEA_CA: writeCaFile(PEM) });
  const cli = runCli(['chat', ...extra], env, cleanups);
  cli.endInput();
  const exit = await cli.waitExit(10_000);
  expect(exit.code).toBe(2);
  const err = cli.stderrLines().join('\n');
  expect(err).toContain(hint);
  expect(err).not.toContain(value);
  expect(cli.stdout).toBe('');
});
