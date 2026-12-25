// 场景测试（集成层）：admin-console / 后台的基础设施页 里页面只是照着接口显示的四个场景，断言接口返回的数据：
// 「打开基础设施页」「构建中显示进度」「VM 页显示版本」「子账号页显示最近登录」。页面上的显示各有一个简单检查在
// manager/test/ui/p3b-infra-page.ui.test.ts、manager/test/ui/p3b-vm-subs.ui.test.ts；另三个场景只在界面层。
// 依据：openspec/changes/p3b-vm-access/specs/admin-console/spec.md「后台的基础设施页」；design.md 决策 13（页面和 API）、
// 决策 3（GET infra 的镜像、网络状态）、决策 9（中转端版本、是否最新、vms.upgrade 的形状 {target, phase, startedAt,
// finishedAt, ok, reason, failures}；"基础设施"页写明升级功能关闭的原因）、决策 8（子账号的最近登录）；
// api-vms.ts 文件头的 VmView（agentVersion、upToDate、upgrade）；api-sub-accounts.ts 文件头（lastLoginAt、lastLoginIp）。
//
// - 镜像和网络：host-infra 的 startInfraEnv（假的 Hyper-V runner、假的构建输入、可控的 stageRunner），见
//   ../host-infra/helpers.ts。第二阶段是 agent 镜像（第 1 次 stageRunner 调用是 base，第 2 次是 agent）。
// - VM 的版本：测试管理端给假的中转端包（upgradePackage），关掉自动升级（upgrade.auto=false，免得调度插进来改升级记录），
//   中转端用测试连接扮演、自动回给定的 agent.health；假时钟推 60 秒触发第一次健康检查。
// - 最近一次升级失败：直接往 store.vms 写一条升级记录（形状是 upgrade/upgrader.ts 的 UpgradeRecord，时间是毫秒）。
//   升级调度本身的流程在 agent-upgrade 的场景测试里。
import { createHash, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, test } from 'vitest';
import { createFakeClock, startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { AdminClient, FakeClock, TestManager } from '../../../../packages/test-kit/src/index.ts';
import type { VmPatch } from '../../../src/store/index.ts';
import type { UpgradeRecord } from '../../../src/upgrade/upgrader.ts';
import { createVmAs, mustConnectAgent } from '../helpers.ts';
import {
  CLAUDE_VERSION,
  INFRA_TEST_TIMEOUT_MS,
  infraState,
  rebuild,
  startInfraEnv,
  waitImage,
  waitNetworkReady,
  waitReady,
} from '../host-infra/helpers.ts';
import type { BuildingImage, InfraEnv } from '../host-infra/helpers.ts';
import { getVm, healthWith, POLL_MS, waitVm } from '../vm-health/helpers.ts';

/** 用例期限：起管理端、后台登录（scrypt）、假构建或几次健康检查；宿主机忙时 5 秒的默认不够。 */
const TEST_TIMEOUT_MS = 30_000;
/** VM 上跑着的旧版本（16 个十六进制字符，和假包的版本不同）。 */
const OLD_VERSION = '0123456789abcdef';
const PASSWORD = 'deepsea-test-pass-1';

let env: InfraEnv | undefined;
let tm: TestManager | undefined;
afterEach(async () => {
  const e = env;
  const m = tm;
  env = undefined;
  tm = undefined;
  try {
    await e?.stop();
  } finally {
    await m?.stop();
  }
});

const isIso = (v: unknown): boolean => typeof v === 'string' && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString() === v;

describe('admin-console / 后台的基础设施页 / 打开基础设施页', () => {
  test(
    '镜像和网络都已就绪：GET /admin/api/infra 里镜像 ready、带 claude 版本和构建时间，网络 ready；另有中转端包的版本或原因',
    async () => {
      env = await startInfraEnv({ mode: 'succeed' });
      const { s } = env;
      await waitReady(s);
      await waitNetworkReady(s);

      const infra = await infraState(s);
      expect(infra.image.state).toBe('ready');
      if (infra.image.state !== 'ready') return;
      expect(infra.image.agent.claudeVersion).toBe(CLAUDE_VERSION);
      expect(isIso(infra.image.agent.builtAt), `builtAt=${infra.image.agent.builtAt}`).toBe(true);
      expect(infra.network.state).toBe('ready');

      // 中转端包（决策 9、13）：{version, reason}，算得出版本时 version 是 16 个十六进制字符、reason 为 null；
      // 算不出来（升级功能关闭）时 version 为 null、reason 是给管理员看的原因
      const body = (await s.get('/admin/api/infra')).body as Record<string, any>;
      expect(body.agentPackage, `GET infra 应带 agentPackage：${JSON.stringify(body)}`).toBeDefined();
      const pkg = body.agentPackage as { version: unknown; reason: unknown };
      expect(Object.keys(pkg).sort()).toEqual(['reason', 'version']);
      if (pkg.version === null) {
        expect(typeof pkg.reason === 'string' && pkg.reason.trim() !== '', `没有版本时要写明原因：${JSON.stringify(pkg)}`).toBe(true);
      } else {
        expect(pkg.version).toMatch(/^[0-9a-f]{16}$/);
        expect(pkg.reason).toBeNull();
      }
    },
    INFRA_TEST_TIMEOUT_MS,
  );
});

describe('admin-console / 后台的基础设施页 / 构建中显示进度', () => {
  test(
    '镜像正在构建第二阶段（agent）：GET infra 里镜像 building，带阶段和开始时间；这时重新构建回 409 busy（页面上按钮不可点）',
    async () => {
      env = await startInfraEnv();
      const { s, stages } = env;
      (await stages.stage(1)).succeed();
      await stages.stage(2);

      const st = (await waitImage(s, (x) => x.state === 'building' && x.kind === 'agent', 'building agent')) as BuildingImage;
      expect(st.kind).toBe('agent');
      expect(st.phase).toBe('provision');
      expect(isIso(st.startedAt), `startedAt=${st.startedAt}`).toBe(true);

      const r = await rebuild(s);
      expect(r.status).toBe(409);
      expect(r.body?.error).toBe('busy');
    },
    INFRA_TEST_TIMEOUT_MS,
  );
});

/** 管理端这份的假包：随机字节，版本按决策 9 取 SHA-256 前 16 位。 */
function fakePackage(): { version: string; tar: Buffer } {
  const tar = randomBytes(64 * 1024);
  return { version: createHash('sha256').update(tar).digest('hex').slice(0, 16), tar };
}

interface VmCtx {
  m: TestManager;
  s: AdminClient;
  clock: FakeClock;
  vmId: string;
}

/**
 * 起测试管理端（假时钟、给定的包、关掉自动升级），建一台 VM，测试连接扮演中转端、每次健康检查回 agentVersion=reported；
 * 推 60 秒等第一次健康检查存下。
 */
async function vmReporting(pkg: { version: string; tar: Buffer } | null, reported: string): Promise<VmCtx> {
  const clock = createFakeClock();
  const m = await startTestManager({ clock, upgradePackage: async () => pkg, settings: { 'upgrade.auto': false } });
  tm = m;
  const s = await m.adminSession();
  const { vmId, agentToken } = await createVmAs(m, s, 'vm-a');
  const online = m.waitForLog('agent_online', (e) => e.agentId === vmId);
  await mustConnectAgent(m, agentToken, { answerHealth: healthWith({ agentVersion: reported }) });
  await online;
  await clock.advanceAsync(POLL_MS);
  await waitVm(s, vmId, (vm) => vm.healthAt === new Date(clock.now()).toISOString(), 'first health stored');
  return { m, s, clock, vmId };
}

describe('admin-console / 后台的基础设施页 / VM 页显示版本', () => {
  test(
    'VM 报的中转端版本和管理端的不同、最近一次升级失败（no_connect）：GET vms/:id 和 GET vms 带 agentVersion、upToDate=false 和这次升级的结果',
    async () => {
      const pkg = fakePackage();
      const { m, s, clock, vmId } = await vmReporting(pkg, OLD_VERSION);

      // 最近一次升级：对管理端这份的版本失败了一次，原因 no_connect（升级脚本没等到新版本连上）
      const startedAt = clock.now() - 200_000;
      const finishedAt = clock.now() - 10_000;
      const rec: UpgradeRecord = { target: pkg.version, phase: 'done', startedAt, finishedAt, ok: false, reason: 'no_connect', failures: 1 };
      m.store.vms.update(vmId, { upgrade: rec } as unknown as VmPatch);

      const expected = {
        agentVersion: OLD_VERSION,
        upToDate: false,
        upgrade: {
          target: pkg.version,
          phase: 'done',
          startedAt: new Date(startedAt).toISOString(),
          finishedAt: new Date(finishedAt).toISOString(),
          ok: false,
          reason: 'no_connect',
          failures: 1,
        },
      };
      const vm = await getVm(s, vmId);
      expect({ agentVersion: vm.agentVersion, upToDate: vm.upToDate, upgrade: vm.upgrade }).toEqual(expected);

      const list = await s.get('/admin/api/vms');
      expect(list.status).toBe(200);
      const row = (list.body.vms as any[]).find((v) => v.id === vmId);
      expect({ agentVersion: row?.agentVersion, upToDate: row?.upToDate, upgrade: row?.upgrade }).toEqual(expected);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    '对照：VM 报的版本就是管理端这份的版本，没升级过：upToDate=true，upgrade 为 null',
    async () => {
      const pkg = fakePackage();
      const { s, vmId } = await vmReporting(pkg, pkg.version);
      const vm = await getVm(s, vmId);
      expect({ agentVersion: vm.agentVersion, upToDate: vm.upToDate, upgrade: vm.upgrade }).toEqual({ agentVersion: pkg.version, upToDate: true, upgrade: null });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    '对照：管理端算不出自己的版本（升级功能关闭）：照样显示 VM 报的版本，upToDate 为 null',
    async () => {
      const { s, vmId } = await vmReporting(null, OLD_VERSION);
      const vm = await getVm(s, vmId);
      expect({ agentVersion: vm.agentVersion, upToDate: vm.upToDate }).toEqual({ agentVersion: OLD_VERSION, upToDate: null });
    },
    TEST_TIMEOUT_MS,
  );
});

describe('admin-console / 后台的基础设施页 / 子账号页显示最近登录', () => {
  test(
    'alice 从 127.0.0.1 登录过：GET sub-accounts 里 alice 带最近登录的时间和 127.0.0.1；没登录过的 bob 两项都是 null',
    async () => {
      const m = await startTestManager();
      tm = m;
      const s = await m.adminSession();
      const aliceId = await m.createSubAccount('alice', PASSWORD);
      const bobId = await m.createSubAccount('bob', PASSWORD);

      const t0 = Date.now();
      await m.login('alice', PASSWORD);
      const t1 = Date.now();

      const res = await s.get('/admin/api/sub-accounts');
      expect(res.status).toBe(200);
      const alice = (res.body.subAccounts as any[]).find((a) => a.id === aliceId);
      const bob = (res.body.subAccounts as any[]).find((a) => a.id === bobId);
      expect(alice?.lastLoginIp).toBe('127.0.0.1');
      expect(isIso(alice?.lastLoginAt), `lastLoginAt=${String(alice?.lastLoginAt)}`).toBe(true);
      const at = Date.parse(alice.lastLoginAt as string);
      expect(at).toBeGreaterThanOrEqual(t0 - 1000);
      expect(at).toBeLessThanOrEqual(t1 + 1000);
      expect({ lastLoginAt: bob?.lastLoginAt, lastLoginIp: bob?.lastLoginIp }).toEqual({ lastLoginAt: null, lastLoginIp: null });
    },
    TEST_TIMEOUT_MS,
  );
});
