// 场景测试：cli-client / 连接参数和凭据来源
// 依据：specs/cli-client/spec.md；design.md 决策 14；接口 packages/cli/src/main.ts 文件头
// （缺少 token 退出码 2、鉴权失败退出码 1，以及标准错误的提示文字）。
import { afterEach, describe, expect, test } from 'vitest';
import { loadRecording, startBadTlsServer, startTestAgent, startTestGateway } from '../../../../test-kit/src/index.ts';
import {
  Cleanups,
  CLIENT,
  cliEnv,
  FAKE_WRONG_TOKEN,
  runCli,
  sleep,
  startConnectionCounter,
  writeCaFile,
  writeTokenFile,
} from './helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

const SUBCOMMANDS: Array<{ name: string; args: string[] }> = [
  { name: 'chat', args: ['chat'] },
  { name: 'exec', args: ['exec'] },
  { name: 'sessions', args: ['sessions'] },
];

/** exec 的命令放在连接选项之后。 */
function withConn(sub: string[], conn: string[]): string[] {
  return sub[0] === 'exec' ? ['exec', ...conn, '--', 'echo', 'hi'] : [...sub, ...conn];
}

describe('cli-client / 连接参数和凭据来源 / 没有提供 token', () => {
  test.each(SUBCOMMANDS)('$name：没设 DEEPSEA_TOKEN 也没给 --token-file：提示缺少 token，非 0 退出，不发起连接', async ({ args }) => {
    // 地址指向一个只记连接次数的监听：CLI 一旦尝试连接，计数就会增加
    const counter = await startConnectionCounter();
    cleanups.add(() => counter.close());
    // 只为拿一张合法的 CA 证书文件；CLI 不连这个网关
    const gw = await startTestGateway();
    cleanups.add(() => gw.close());
    const caFile = writeCaFile(gw.ca);
    const conn = ['--url', `wss://localhost:${counter.port}/client`, '--ca', caFile];

    const cli = runCli(withConn(args, conn), cliEnv(), cleanups);
    if (args[0] === 'chat') cli.endInput();
    const exit = await cli.waitExit(10_000);

    expect(exit.code).not.toBe(0);
    expect(exit.code).toBe(2);
    expect(cli.stderrLines()).toContain('deepsea: missing token (set DEEPSEA_TOKEN or use --token-file)');
    expect(cli.stdout).toBe('');
    expect(counter.count()).toBe(0);
  }, 20_000);

  test('地址和 CA 由环境变量 DEEPSEA_URL、DEEPSEA_CA 给出时同样：提示缺少 token，不发起连接', async () => {
    const counter = await startConnectionCounter();
    cleanups.add(() => counter.close());
    const gw = await startTestGateway();
    cleanups.add(() => gw.close());
    const caFile = writeCaFile(gw.ca);

    const cli = runCli(['sessions'], cliEnv({ DEEPSEA_URL: `wss://localhost:${counter.port}/client`, DEEPSEA_CA: caFile }), cleanups);
    const exit = await cli.waitExit(10_000);

    expect(exit.code).toBe(2);
    expect(cli.stderrLines()).toContain('deepsea: missing token (set DEEPSEA_TOKEN or use --token-file)');
    expect(counter.count()).toBe(0);
  }, 20_000);
});

describe('cli-client / 连接参数和凭据来源（需求：不接受命令行参数传入 token）', () => {
  test('命令行出现 --token：按参数错误退出（退出码 2），不发起连接，输出里不出现这个 token', async () => {
    const counter = await startConnectionCounter();
    cleanups.add(() => counter.close());
    const gw = await startTestGateway();
    cleanups.add(() => gw.close());
    const caFile = writeCaFile(gw.ca);

    const cli = runCli(['sessions', '--url', `wss://localhost:${counter.port}/client`, '--ca', caFile, '--token', FAKE_WRONG_TOKEN], cliEnv(), cleanups);
    const exit = await cli.waitExit(10_000);

    expect(exit.code).toBe(2);
    expect(counter.count()).toBe(0);
    expect(cli.stdout + cli.stderr).not.toContain(FAKE_WRONG_TOKEN);
  }, 20_000);
});

describe('cli-client / 连接参数和凭据来源 / 鉴权失败', () => {
  const sources: Array<{ name: string; prepare: (token: string) => { args: string[]; env: NodeJS.ProcessEnv } }> = [
    { name: 'DEEPSEA_TOKEN', prepare: (token) => ({ args: [], env: cliEnv({ DEEPSEA_TOKEN: token }) }) },
    { name: '--token-file', prepare: (token) => ({ args: ['--token-file', writeTokenFile(token)], env: cliEnv() }) },
  ];

  for (const sub of ['sessions', 'chat'] as const) {
    test.each(sources)(`${sub}：token 来自 $name，管理端以鉴权失败拒绝：提示鉴权失败，非 0 退出，不自动重试，输出里不出现 token`, async ({ prepare }) => {
      const gw = await startTestGateway();
      cleanups.add(() => gw.close());
      const caFile = writeCaFile(gw.ca);
      const { args, env } = prepare(FAKE_WRONG_TOKEN);

      const cli = runCli([sub, '--url', `${gw.url}/client`, '--ca', caFile, ...args], env, cleanups);
      const exit = await cli.waitExit(10_000);

      expect(exit.code).not.toBe(0);
      expect(exit.code).toBe(1);
      expect(cli.stderrLines()).toContain('deepsea: authentication failed');
      expect(cli.stdout + cli.stderr).not.toContain(FAKE_WRONG_TOKEN);
      // 管理端只看到一次失败的连接：没有自动重试（进程已经退出，之后也不会再有）
      const fails = gw.logs().filter((e) => e.event === 'auth_failed' && e.path === '/client');
      expect(fails).toHaveLength(1);
    }, 20_000);
  }

  test('拿真 token 连同一个网关能成功（对照：上面的失败确实来自 token 错误，而不是参数或证书）', async () => {
    const gw = await startTestGateway();
    cleanups.add(() => gw.close());
    const agent = await startTestAgent(gw, { claude: loadRecording('single') });
    cleanups.add(() => agent.close());
    const caFile = writeCaFile(gw.ca);
    const cli = runCli(['sessions', '--url', `${gw.url}/client`, '--ca', caFile], cliEnv({ DEEPSEA_TOKEN: gw.clientToken(CLIENT) }), cleanups);
    const exit = await cli.waitExit(10_000);
    expect(cli.stderrLines()).not.toContain('deepsea: authentication failed');
    expect(exit.code).toBe(0);
    expect(gw.logs().filter((e) => e.event === 'auth_failed')).toHaveLength(0);
  }, 20_000);
});

describe('cli-client / 连接参数和凭据来源（需求：用指定的 CA 校验管理端证书）', () => {
  for (const kind of ['untrusted', 'wrong-host'] as const) {
    test(`服务器证书${kind === 'untrusted' ? '不是指定的 CA 签发的' : '主机名不对'}：TLS 握手后不发出任何字节（不发 token）`, async () => {
      const bad = await startBadTlsServer(kind);
      cleanups.add(() => bad.close());
      const caFile = writeCaFile(bad.trustedCa);

      const cli = runCli(['sessions', '--url', `wss://localhost:${bad.port}/client`, '--ca', caFile], cliEnv({ DEEPSEA_TOKEN: FAKE_WRONG_TOKEN }), cleanups);
      // 连接失败之后 CLI 是退出还是按退避重试，接口没有规定；这里只看它在 3 秒内有没有把任何数据发给对方
      await Promise.race([cli.waitExit(3000).catch(() => {}), sleep(3000)]);

      expect(bad.received()).toBe('');
      expect(cli.stdout + cli.stderr).not.toContain(FAKE_WRONG_TOKEN);
      if (!cli.running) expect(cli.exit!.code).not.toBe(0);
    }, 20_000);
  }
});
