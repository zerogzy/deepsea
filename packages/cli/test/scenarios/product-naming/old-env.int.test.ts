// 场景测试：product-naming / 旧名字的凭据和环境变量不再有效 / 只设了旧名字的环境变量
// 依据：openspec/changes/rename-to-deepsea/specs/product-naming/spec.md「旧名字的凭据和环境变量不再有效」，
// design.md 决策 10（命令行：DEEPSEA_TOKEN、DEEPSEA_URL、DEEPSEA_CA；报错文字里的变量名跟着改；不读旧变量）。
//
// 旧变量里的地址指向一个只记连接次数的监听：命令行一旦读了旧变量、尝试连接，计数就会增加。
// token 是手写的假值。
import { afterEach, expect, test } from 'vitest';
import { startTestGateway } from '../../../../test-kit/src/index.ts';
import { Cleanups, runCli, startConnectionCounter, writeCaFile } from '../cli-client/helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

const FAKE_TOKEN = 'deepsea_tk_' + 'Zq3Xw9-Lm_Pk7Rt2Vn8Bc4Hj6Fd1Gs5Ky0Ue_Oa-Tiu';

/** 继承测试进程的环境，去掉所有 DEEPSEA_ 开头的变量和三个旧变量，再加上 extra。 */
function envWith(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (k.toUpperCase().startsWith('DEEPSEA_')) delete env[k];
  for (const k of ['MOOR_TOKEN', 'MOOR_URL', 'MOOR_CA']) delete env[k];
  return { ...env, ...extra };
}

test('product-naming / 旧名字的凭据和环境变量不再有效 / 只设了旧名字的环境变量', async () => {
  const counter = await startConnectionCounter();
  cleanups.add(() => counter.close());
  // 只为拿一张合法的 CA 证书文件；命令行不连这个网关
  const gw = await startTestGateway();
  cleanups.add(() => gw.close());
  const caFile = writeCaFile(gw.ca);

  // 对照：什么都没设、也没给连接参数
  const none = runCli(['sessions'], envWith(), cleanups);
  const noneExit = await none.waitExit(10_000);
  expect(noneExit.code).not.toBe(0);

  const old = runCli(
    ['sessions'],
    envWith({ MOOR_TOKEN: FAKE_TOKEN, MOOR_URL: `wss://localhost:${counter.port}/client`, MOOR_CA: caFile }),
    cleanups,
  );
  // 读了旧变量的命令行会去连接、可能不退出：先记下有没有退出，再先断言没有连接
  const oldExit = await old.waitExit(10_000).catch(() => undefined);
  expect(counter.count(), '读了旧变量里的地址去连接').toBe(0);
  expect(oldExit, '10 秒内退出').toBeDefined();

  expect(oldExit!.code).toBe(noneExit.code);
  expect(old.stderr).toContain('DEEPSEA_TOKEN');
  expect(old.stderr).not.toContain('MOOR_TOKEN');
  expect(old.stderrLines()).toEqual(none.stderrLines());
  expect(old.stdout).toBe('');
  expect(old.stdout + old.stderr).not.toContain(FAKE_TOKEN);
}, 20_000);
