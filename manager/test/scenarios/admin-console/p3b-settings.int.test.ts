// 场景测试：admin-console / P3b 新增的设置项 里目录、Hyper-V 和备份钟点的四个场景（来源限制的两个在
// p3b-agent-source-setting.int.test.ts）。
// 依据：openspec/changes/p3b-vm-access/specs/admin-console/spec.md「P3b 新增的设置项」；design.md 决策 13 的设置表
// （hyperv.enabled、hyperv.vmRoot、hyperv.imageCache、hyperv.uplinkSwitch 改了要重启；两个目录是绝对路径；已有 VM 时
// 改 vmRoot 回 409 vms_exist；backup.hour 0 到 23）；决策 2（目录的空字符串是默认的 <数据目录>\vms、<数据目录>\images，
// 上行交换机默认 Default Switch）；api-settings.ts 文件头（不合规时一项都不改；restartRequired 是数据库里要重启的项和这次
// 启动时用的不一样）。
//
// VM 用测试管理端默认的假 provider 建（tm.createVm），收回走后台接口 POST vms/:id/destroy（中转端不在线，跳过 logout）。
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { ERROR_MESSAGES } from '../../../src/admin/http.ts';
import { makeTempDir, startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { AdminClient, AdminHttpResponse, TestManager } from '../../../../packages/test-kit/src/index.ts';

/** 用例期限：起管理端、后台登录（scrypt），有的还要重启一次管理端；宿主机忙时 5 秒的默认不够。 */
const TEST_TIMEOUT_MS = 30_000;

let tm: TestManager | undefined;
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
});

async function setup(): Promise<{ m: TestManager; s: AdminClient }> {
  const m = await startTestManager();
  tm = m;
  return { m, s: await m.adminSession() };
}

function expectBadSetting(res: AdminHttpResponse, field: string, what: string): void {
  expect(res.status, what).toBe(400);
  expect(res.body?.error, what).toBe('bad_setting');
  expect(res.body?.field, what).toBe(field);
  expect(res.body?.message, what).toBe(ERROR_MESSAGES.bad_setting);
}

async function settingsOf(s: AdminClient): Promise<{ settings: Record<string, unknown>; restartRequired: boolean }> {
  const res = await s.get('/admin/api/settings');
  expect(res.status).toBe(200);
  return res.body;
}

/** 一个绝对路径（测试自己的临时目录下，不一定存在）。 */
function absDir(name: string): string {
  const p = path.join(makeTempDir('p3b-settings'), name);
  expect(path.isAbsolute(p), `前提：${p} 是绝对路径`).toBe(true);
  return p;
}

describe('admin-console / P3b 新增的设置项 / 目录不是绝对路径', () => {
  test(
    '把镜像缓存目录设为 images：400 bad_setting，field 为 hyperv.imageCache，原来的值不变；默认值是空字符串',
    async () => {
      const { s } = await setup();
      const before = await settingsOf(s);
      // 默认值：两个目录是空字符串（默认目录），上行交换机是 Default Switch
      expect(before.settings['hyperv.vmRoot']).toBe('');
      expect(before.settings['hyperv.imageCache']).toBe('');
      expect(before.settings['hyperv.uplinkSwitch']).toBe('Default Switch');

      expectBadSetting(await s.put('/admin/api/settings', { 'hyperv.imageCache': 'images' }), 'hyperv.imageCache', 'images');
      expect((await settingsOf(s)).settings).toEqual(before.settings);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    '两个目录的其他相对路径和非字符串也是 400，field 是那一项；一项都不改',
    async () => {
      const { s } = await setup();
      const before = await settingsOf(s);
      for (const key of ['hyperv.imageCache', 'hyperv.vmRoot']) {
        for (const value of ['images', '.\\images', '..\\images', './images', 'C:images', 7, null, true]) {
          expectBadSetting(await s.put('/admin/api/settings', { [key]: value }), key, `${key} = ${JSON.stringify(value)}`);
        }
      }
      // 合规的项和不合规的目录放在同一个请求里：整个请求不写
      expectBadSetting(await s.put('/admin/api/settings', { 'backup.hour': 5, 'hyperv.imageCache': 'images' }), 'hyperv.imageCache', '和 backup.hour 一起');
      expect((await settingsOf(s)).settings).toEqual(before.settings);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    '对照：绝对路径能存下，改回空字符串（默认目录）也能存下',
    async () => {
      const { s } = await setup();
      const dir = absDir('images');
      const put = await s.put('/admin/api/settings', { 'hyperv.imageCache': dir });
      expect(put.status, String(put.body?.error)).toBe(200);
      expect(put.body.settings['hyperv.imageCache']).toBe(dir);
      expect((await settingsOf(s)).settings['hyperv.imageCache']).toBe(dir);

      const back = await s.put('/admin/api/settings', { 'hyperv.imageCache': '' });
      expect(back.status, String(back.body?.error)).toBe(200);
      expect(back.body.settings['hyperv.imageCache']).toBe('');
    },
    TEST_TIMEOUT_MS,
  );
});

describe('admin-console / P3b 新增的设置项 / 有 VM 时改 VM 根目录', () => {
  test(
    '已有一台未销毁的 VM，修改 VM 根目录：409 vms_exist，原来的值不变；同一请求里的别的键也不生效',
    async () => {
      const { m, s } = await setup();
      await m.createVm('vm-a');
      const before = await settingsOf(s);
      expect(before.settings['hyperv.vmRoot']).toBe('');
      const dir = absDir('vms');

      const res = await s.put('/admin/api/settings', { 'hyperv.vmRoot': dir });
      expect(res.status).toBe(409);
      expect(res.body?.error).toBe('vms_exist');
      expect(ERROR_MESSAGES.vms_exist, 'vms_exist 要有对应的中文提示').toEqual(expect.any(String));
      expect(res.body?.message).toBe(ERROR_MESSAGES.vms_exist);
      expect((await settingsOf(s)).settings).toEqual(before.settings);

      // 和一个合规的立即生效项放在同一个请求里（两种顺序）：整个请求不写
      for (const body of [
        { 'backup.hour': 5, 'hyperv.vmRoot': dir },
        { 'hyperv.vmRoot': dir, 'backup.hour': 5 },
      ]) {
        const r = await s.put('/admin/api/settings', body);
        expect(r.status, JSON.stringify(Object.keys(body))).toBe(409);
        expect(r.body?.error).toBe('vms_exist');
      }
      const after = await settingsOf(s);
      expect(after.settings).toEqual(before.settings);
      expect(after.settings['backup.hour']).toBe(3);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    '有 VM 时改镜像缓存目录不受限制（只有 VM 根目录回 409）',
    async () => {
      const { m, s } = await setup();
      await m.createVm('vm-a');
      const dir = absDir('images');
      const res = await s.put('/admin/api/settings', { 'hyperv.imageCache': dir });
      expect(res.status, String(res.body?.error)).toBe(200);
      expect(res.body.settings['hyperv.imageCache']).toBe(dir);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    '已销毁的 VM 不算：唯一的一台收回之后，能改 VM 根目录（200，要重启）',
    async () => {
      const { m, s } = await setup();
      const { vmId } = await m.createVm('vm-a');
      const dir = absDir('vms');
      expect((await s.put('/admin/api/settings', { 'hyperv.vmRoot': dir })).status, '收回之前').toBe(409);

      const destroyed = await s.post(`/admin/api/vms/${vmId}/destroy`, { confirmName: 'vm-a' });
      expect(destroyed.status, String(destroyed.body?.error)).toBe(200);
      expect(destroyed.body.state).toBe('destroyed');

      const res = await s.put('/admin/api/settings', { 'hyperv.vmRoot': dir });
      expect(res.status, String(res.body?.error)).toBe(200);
      expect(res.body.settings['hyperv.vmRoot']).toBe(dir);
      expect(res.body.restartRequired).toBe(true);
      expect((await settingsOf(s)).settings['hyperv.vmRoot']).toBe(dir);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    '没有 VM 时能改 VM 根目录（200，要重启）',
    async () => {
      const { s } = await setup();
      const dir = absDir('vms');
      const res = await s.put('/admin/api/settings', { 'hyperv.vmRoot': dir });
      expect(res.status, String(res.body?.error)).toBe(200);
      expect(res.body.settings['hyperv.vmRoot']).toBe(dir);
      expect(res.body.restartRequired).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );
});

describe('admin-console / P3b 新增的设置项 / 改了 Hyper-V 的设置', () => {
  test(
    '修改上行交换机名：200，响应里 restartRequired 为 true；重启之后值还在，restartRequired 为 false',
    async () => {
      const { m, s } = await setup();
      expect((await settingsOf(s)).restartRequired).toBe(false);

      const res = await s.put('/admin/api/settings', { 'hyperv.uplinkSwitch': 'deepsea-test-uplink' });
      expect(res.status, String(res.body?.error)).toBe(200);
      expect(res.body.restartRequired).toBe(true);
      expect(res.body.settings['hyperv.uplinkSwitch']).toBe('deepsea-test-uplink');
      expect((await settingsOf(s)).restartRequired).toBe(true);

      await m.restart();
      const s2 = await m.adminSession();
      const after = await settingsOf(s2);
      expect(after.settings['hyperv.uplinkSwitch']).toBe('deepsea-test-uplink');
      expect(after.restartRequired).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'hyperv.enabled、hyperv.vmRoot、hyperv.imageCache、hyperv.uplinkSwitch 各自改了都要重启，改回原值就不要了',
    async () => {
      const { s } = await setup();
      const before = (await settingsOf(s)).settings;
      const changes: Array<[string, unknown]> = [
        ['hyperv.enabled', !before['hyperv.enabled']],
        ['hyperv.vmRoot', absDir('vms')],
        ['hyperv.imageCache', absDir('images')],
        ['hyperv.uplinkSwitch', 'deepsea-test-uplink'],
      ];
      for (const [key, value] of changes) {
        const put = await s.put('/admin/api/settings', { [key]: value });
        expect(put.status, `${key}：${String(put.body?.error)}`).toBe(200);
        expect(put.body.settings[key], key).toEqual(value);
        expect(put.body.restartRequired, `${key} 改了要重启`).toBe(true);

        const back = await s.put('/admin/api/settings', { [key]: before[key] });
        expect(back.status, `${key} 改回：${String(back.body?.error)}`).toBe(200);
        expect(back.body.restartRequired, `${key} 改回原值就不用重启`).toBe(false);
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    '上行交换机名不是字符串：400 bad_setting，field 为 hyperv.uplinkSwitch',
    async () => {
      const { s } = await setup();
      const before = await settingsOf(s);
      for (const value of [7, null, true, ['Default Switch']]) {
        expectBadSetting(await s.put('/admin/api/settings', { 'hyperv.uplinkSwitch': value }), 'hyperv.uplinkSwitch', JSON.stringify(value));
      }
      expect((await settingsOf(s)).settings).toEqual(before.settings);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    '上行交换机名 Hyper-V 编排不认的（空、首尾空白、控制字符、引号、超过 64 个字符）：400 bad_setting，能存下的名字装网络时也能用',
    async () => {
      const { s } = await setup();
      const before = await settingsOf(s);
      for (const value of ['', ' Default Switch', 'Default\nSwitch', "a'b", 'a"b', 'a;b', 'x'.repeat(65)]) {
        expectBadSetting(await s.put('/admin/api/settings', { 'hyperv.uplinkSwitch': value }), 'hyperv.uplinkSwitch', JSON.stringify(value));
      }
      expect((await settingsOf(s)).settings).toEqual(before.settings);
      const ok = await s.put('/admin/api/settings', { 'hyperv.uplinkSwitch': 'External (LAN) 1' });
      expect(ok.status).toBe(200);
    },
    TEST_TIMEOUT_MS,
  );
});

describe('admin-console / P3b 新增的设置项 / 备份钟点不合规', () => {
  test(
    '把备份的钟点设为 24：400 bad_setting，field 为 backup.hour，原来的值不变',
    async () => {
      const { s } = await setup();
      const before = await settingsOf(s);
      expectBadSetting(await s.put('/admin/api/settings', { 'backup.hour': 24 }), 'backup.hour', '24');
      expect((await settingsOf(s)).settings).toEqual(before.settings);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    '其他不合规的钟点（-1、3.5、"3"、null）也是 400；边界 0 和 23 能存下，不用重启',
    async () => {
      const { s } = await setup();
      const before = await settingsOf(s);
      for (const value of [-1, 3.5, '3', null]) {
        expectBadSetting(await s.put('/admin/api/settings', { 'backup.hour': value }), 'backup.hour', JSON.stringify(value));
      }
      expect((await settingsOf(s)).settings).toEqual(before.settings);
      for (const value of [0, 23]) {
        const put = await s.put('/admin/api/settings', { 'backup.hour': value });
        expect(put.status, String(value)).toBe(200);
        expect(put.body.settings['backup.hour']).toBe(value);
        expect(put.body.restartRequired).toBe(false);
      }
    },
    TEST_TIMEOUT_MS,
  );
});
