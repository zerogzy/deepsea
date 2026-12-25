// 场景测试：session-idle-reclaim / 回收时长可以配置 / 配置的值不合法
// 依据：openspec/changes/p1a-session-interaction/specs/session-idle-reclaim/spec.md；design.md 决策 9（配置文件的
// "reclaim": {"idleMs", "unattendedMs"}，0 到 2^31−1 的整数，不合法时中转端启动失败，错误信息只写字段路径）。
// 接口：agent/src/config.ts 的 parseAgentConfig(value, baseDir)、AgentConfigError。中转端启动时先读配置，
// 读配置抛错就不会去连接管理端，所以这里用配置读取测"启动失败、写明是哪个字段"。token 是假的。
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import { AgentConfigError, parseAgentConfig } from '../../../src/config.ts';

const FAKE_TOKEN = 'deepsea-fake-agent-token-reclaim-7d2c';
const PEM = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';

function configDir(): string {
  const dir = makeTempDir('reclaim-cfg');
  writeFileSync(path.join(dir, 'ca.crt'), PEM);
  writeFileSync(path.join(dir, 'agent.token'), `${FAKE_TOKEN}\n`);
  return dir;
}

const base = () => ({ managerUrl: 'wss://host.example:8443/agent', ca: 'ca.crt', tokenFile: 'agent.token' });

function rejection(value: unknown): AgentConfigError {
  try {
    parseAgentConfig(value, configDir());
  } catch (e) {
    expect(e).toBeInstanceOf(AgentConfigError);
    return e as AgentConfigError;
  }
  throw new Error('配置被接受了，没有抛错');
}

describe('session-idle-reclaim / 回收时长可以配置 / 配置的值不合法', () => {
  // 取值都选得醒目，确认错误信息不回显取值
  test.each([
    ['空闲时长是负数', 'idleMs', -987654, '987654'],
    ['空闲时长是小数', 'idleMs', 2500.5, '2500.5'],
    ['空闲时长超过 2147483647', 'idleMs', 2147483648, '2147483648'],
    ['等待上限是负数', 'unattendedMs', -987654, '987654'],
    ['等待上限是小数', 'unattendedMs', 2500.5, '2500.5'],
    ['等待上限超过 2147483647', 'unattendedMs', 2147483648, '2147483648'],
  ])('%s：读配置失败（中转端启动失败），错误信息写明字段 reclaim.<字段>，不回显取值和 token', (_label, field, value, shown) => {
    const e = rejection({ ...base(), reclaim: { [field]: value } });
    expect(e.message).toContain(`reclaim.${field}`);
    expect(e.message).not.toContain(shown);
    expect(e.message).not.toContain(FAKE_TOKEN);
  });

  test('另一项合法时，只报不合法的那一项', () => {
    const e = rejection({ ...base(), reclaim: { idleMs: 1000, unattendedMs: -1 } });
    expect(e.message).toContain('reclaim.unattendedMs');
    expect(e.message).not.toContain('reclaim.idleMs');
  });

  // 对照：边界上的合法值和省略都能读出来，上面的拒绝确实是因为取值
  test('对照：0 和 2147483647 都接受；省略时取默认值 1800000、86400000', () => {
    const dir = configDir();
    expect(parseAgentConfig({ ...base(), reclaim: { idleMs: 0, unattendedMs: 2147483647 } }, dir).reclaim).toEqual({
      idleMs: 0,
      unattendedMs: 2147483647,
    });
    expect(parseAgentConfig(base(), dir).reclaim).toEqual({ idleMs: 1_800_000, unattendedMs: 86_400_000 });
  });
});
