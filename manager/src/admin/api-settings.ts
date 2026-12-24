// 设置和下载 CA 证书的 API（p2-manager design.md 决策 7；规格 admin-console「设置项」「下载 CA 证书」）。
//
//   GET settings          → 200 {settings: <全部设置>, restartRequired}
//   PUT settings {<键>: <值>, ...}
//                         → 200 {settings, restartRequired}；只改给出的键。
//                           不认识的键、值不合规：400 bad_setting，field 是第一个出问题的键（按请求里的顺序），一项都不改。
//                           admin.host 只能是 127.0.0.1。
//                           restartRequired：数据库里的监听和证书相关设置（settings.ts 的 RESTART_KEYS）和这次启动时用的
//                           不一样了，要重启才生效。
//                           其余的项立即生效：写库后调 onChange(改了的键)，由 app.ts 下发回收时长、重建令牌桶（第 8、10 组）。
//   GET ca.crt            → 200 text，CA 证书的 PEM（application/x-pem-file）。没有私钥。
import type { AuditSink } from '../audit/index.ts';
import { isSettingKey, isValidSetting, resolveSettings, RESTART_KEYS } from '../settings.ts';
import type { Settings, SettingKey } from '../settings.ts';
import type { Store } from '../store/index.ts';
import { apiError } from './http.ts';
import type { ApiResponse, Route } from './http.ts';

export interface SettingsDeps {
  store: Store;
  /** 这次启动时用的设置（判断 restartRequired）。 */
  running: Settings;
  caPem: string;
  /** 立即生效的项改了以后调用。 */
  onChange?: (changed: SettingKey[], settings: Settings) => void;
  /** 改了值时记一条管理操作 settings.update：改了的键和前后的值（设置里没有凭据）。 */
  audit?: AuditSink;
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

export function settingsRoutes(deps: SettingsDeps): Route[] {
  const { store, running, caPem, onChange } = deps;

  const view = (): ApiResponse => {
    const settings = resolveSettings(store.settings.all());
    const restartRequired = [...RESTART_KEYS].some((k) => !same(settings[k], running[k]));
    return { status: 200, body: { settings, restartRequired } };
  };

  const get: Route = { method: 'GET', pattern: '/admin/api/settings', handler: view };

  const put: Route = {
    method: 'PUT',
    pattern: '/admin/api/settings',
    handler(req) {
      const b = req.body;
      if (typeof b !== 'object' || b === null || Array.isArray(b)) return apiError(400, 'bad_request');
      const values: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(b)) {
        if (!isSettingKey(key) || !isValidSetting(key, value)) return apiError(400, 'bad_setting', { field: key });
        values[key] = value;
      }
      const before = resolveSettings(store.settings.all());
      // 有未销毁的 VM 时不能改 VM 根目录（p3b-vm-access 决策 13）：它们的磁盘在原来的目录里。整个请求不写
      if (Object.hasOwn(values, 'hyperv.vmRoot') && !same(values['hyperv.vmRoot'], before['hyperv.vmRoot'])) {
        if (store.vms.list().some((v) => v.state !== 'destroyed')) return apiError(409, 'vms_exist');
      }
      store.settings.setMany(values);
      const after = resolveSettings(store.settings.all());
      const changed = (Object.keys(values) as SettingKey[]).filter((k) => !RESTART_KEYS.has(k) && !same(before[k], after[k]));
      if (changed.length > 0) onChange?.(changed, after);
      const touched = (Object.keys(values) as SettingKey[]).filter((k) => !same(before[k], after[k]));
      if (touched.length > 0 && req.admin !== undefined) {
        deps.audit?.admin({
          actor: { id: req.admin.adminId, username: req.admin.username },
          action: 'settings.update',
          target: { type: 'settings', id: null, name: null },
          detail: { changes: Object.fromEntries(touched.map((k) => [k, { from: before[k], to: after[k] }])) },
        });
      }
      return view();
    },
  };

  const ca: Route = {
    method: 'GET',
    pattern: '/admin/api/ca.crt',
    handler: () => ({ status: 200, text: { contentType: 'application/x-pem-file', content: caPem } }),
  };

  return [get, put, ca];
}
