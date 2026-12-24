// 后台的 VM API（p2-manager design.md 决策 7、8；规格 vm-lifecycle）。都在 /admin/api 下，要登录：
//   GET  vms                    → 200 {vms: [VmView]}（含已销毁的，按 createdAt 排）
//   POST vms {name, cpuCount, memoryMiB, diskGiB}
//                               → 201 VmView；400 bad_spec（带 field）；409 name_taken；503 no_provider
//   GET  vms/:id                → 200 VmView；404 not_found
//   POST vms/:id/assign {subAccountId}
//                               → 200 VmView；404 not_found / no_such_sub_account；400 bad_request（subAccountId 不是正整数）；
//                                 409 destroyed / create_failed / destroying / already_assigned / not_ready /
//                                 sub_account_disabled / already_has_vm
//   POST vms/:id/restart        → 200 VmView；404；409 destroyed / create_failed；502 restart_failed
//   POST vms/:id/destroy {confirmName}
//                               → 200 VmView（destroyed）；404；400 confirm_mismatch（confirmName 不是这台 VM 的名字，什么都不做）；
//                                 409 destroyed；502 destroy_failed（保持 destroying，可以重试）。收回和删除都走它（决策 8）
//   POST vms/:id/sign-in/start  → 200 {url, expiresAt, warning?}（Claude 授权，agent-ops/sign-in.ts，决策 12）
//   POST vms/:id/sign-in/submit {code} → 200 {}；400 bad_code / incomplete_code；409 / 502 / 504 见 sign-in.ts
//   POST vms/:id/sign-in/cancel → 200 {}
//   probe 在后面的组。
// ID 不是 `vm-` 加 12 个小写十六进制字符的，按没有这台 VM 回 404。
//
// VmView（时间都是 ISO 字符串或 null）：
//   {id, name, cpuCount, memoryMiB, diskGiB, state, createFailed, destroying, online, lastSeenAt,
//    subAccountId, subAccountName, createdAt, assignedAt, destroyedAt, seedEjected,
//    health, healthAt, loginInvalid, duplicateAccount, connectors}
// 不含 providerData 和接入凭据的哈希。
import type { Logger } from '../log.ts';
import type { VmRow } from '../store/index.ts';
import type { VmLifecycle } from '../vm/lifecycle.ts';
import type { SignInOps, SignInOutcome } from '../agent-ops/sign-in.ts';
import { apiError } from './http.ts';
import type { ApiRequest, ApiResponse, Route } from './http.ts';

export interface VmView {
  id: string;
  name: string;
  cpuCount: number;
  memoryMiB: number;
  diskGiB: number;
  state: VmRow['state'];
  createFailed: VmRow['createFailed'];
  destroying: boolean;
  online: boolean;
  lastSeenAt: string | null;
  subAccountId: number | null;
  subAccountName: string | null;
  createdAt: string;
  assignedAt: string | null;
  destroyedAt: string | null;
  seedEjected: boolean;
  health: unknown;
  healthAt: string | null;
  loginInvalid: boolean;
  duplicateAccount: boolean;
  connectors: string[] | null;
}

export interface VmRoutesDeps {
  vms: VmLifecycle;
  /** 读 VM 的记录（store.vms）。 */
  get(vmId: string): VmRow | undefined;
  list(): VmRow[];
  logger: Logger;
  /** 中转端此刻是否连着（第 8 组接到网关），默认都不在线。 */
  isOnline?: (vmId: string) => boolean;
  /** Claude 授权；不给时没有 sign-in 的路由。 */
  signIn?: Pick<SignInOps, 'start' | 'submit' | 'cancel'>;
}

const iso = (t: number | null): string | null => (t === null ? null : new Date(t).toISOString());

export function toVmView(vm: VmRow, online: boolean): VmView {
  return {
    id: vm.id,
    name: vm.name,
    cpuCount: vm.cpuCount,
    memoryMiB: vm.memoryMib,
    diskGiB: vm.diskGib,
    state: vm.state,
    createFailed: vm.createFailed,
    destroying: vm.destroying,
    online: vm.state !== 'destroyed' && online,
    lastSeenAt: iso(vm.lastSeenAt),
    subAccountId: vm.assignedTo,
    subAccountName: vm.assignedUsername,
    createdAt: new Date(vm.createdAt).toISOString(),
    assignedAt: iso(vm.assignedAt),
    destroyedAt: iso(vm.destroyedAt),
    seedEjected: vm.seedEjected,
    health: vm.health,
    healthAt: iso(vm.healthAt),
    loginInvalid: vm.loginInvalid,
    duplicateAccount: vm.duplicateAccount,
    connectors: vm.connectors,
  };
}

const VM_ID = /^vm-[0-9a-f]{12}$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const STATUS: Record<string, number> = {
  not_found: 404,
  no_such_sub_account: 404,
  bad_spec: 400,
  no_provider: 503,
  restart_failed: 502,
  confirm_mismatch: 400,
  destroy_failed: 502,
};

function failed(error: string, extra: Record<string, unknown> = {}): ApiResponse {
  return apiError(STATUS[error] ?? 409, error, extra);
}

export function vmRoutes(deps: VmRoutesDeps): Route[] {
  const { vms, logger } = deps;
  const online = (id: string): boolean => deps.isOnline?.(id) ?? false;
  const view = (vm: VmRow): VmView => toVmView(vm, online(vm.id));
  const withVm =
    (fn: (vmId: string, req: ApiRequest) => ApiResponse | Promise<ApiResponse>) =>
    (req: ApiRequest): ApiResponse | Promise<ApiResponse> => {
      const id = req.params.id!;
      if (!VM_ID.test(id) || deps.get(id) === undefined) return apiError(404, 'not_found');
      return fn(id, req);
    };

  return [
    {
      method: 'GET',
      pattern: '/admin/api/vms',
      handler: () => ({ status: 200, body: { vms: [...deps.list()].sort((a, b) => a.createdAt - b.createdAt).map(view) } }),
    },
    {
      method: 'POST',
      pattern: '/admin/api/vms',
      handler(req) {
        const b = req.body;
        if (!isRecord(b)) return apiError(400, 'bad_request');
        const r = vms.create({ name: b.name, cpuCount: b.cpuCount, memoryMiB: b.memoryMiB, diskGiB: b.diskGiB });
        if (!r.ok) return r.error === 'bad_spec' ? failed('bad_spec', { field: r.field }) : failed(r.error);
        logger.info('admin_vm_created', { vmId: r.vm.id, by: req.admin!.adminId });
        return { status: 201, body: view(r.vm) };
      },
    },
    {
      method: 'GET',
      pattern: '/admin/api/vms/:id',
      handler: withVm((id) => ({ status: 200, body: view(deps.get(id)!) })),
    },
    {
      method: 'POST',
      pattern: '/admin/api/vms/:id/assign',
      handler: withVm(async (id, req) => {
        const b = req.body;
        const sub = isRecord(b) ? b.subAccountId : undefined;
        if (typeof sub !== 'number' || !Number.isSafeInteger(sub) || sub < 1) return apiError(400, 'bad_request');
        const r = await vms.assign(id, sub);
        return r.ok ? { status: 200, body: view(r.vm) } : failed(r.error);
      }),
    },
    {
      method: 'POST',
      pattern: '/admin/api/vms/:id/restart',
      handler: withVm(async (id) => {
        const r = await vms.restart(id);
        return r.ok ? { status: 200, body: view(r.vm) } : failed(r.error);
      }),
    },
    {
      method: 'POST',
      pattern: '/admin/api/vms/:id/destroy',
      handler: withVm(async (id, req) => {
        const b = req.body;
        const r = await vms.destroy(id, isRecord(b) ? b.confirmName : undefined);
        if (r.ok) logger.info('admin_vm_destroyed', { vmId: id, by: req.admin!.adminId });
        return r.ok ? { status: 200, body: view(r.vm) } : failed(r.error);
      }),
    },
    ...signInRoutes(deps.signIn, withVm),
  ];
}

const outcome = <T>(r: SignInOutcome<T>): ApiResponse => (r.ok ? { status: 200, body: r.body } : apiError(r.status, r.error));

function signInRoutes(
  signIn: VmRoutesDeps['signIn'],
  withVm: (fn: (vmId: string, req: ApiRequest) => ApiResponse | Promise<ApiResponse>) => Route['handler'],
): Route[] {
  if (signIn === undefined) return [];
  return [
    {
      method: 'POST',
      pattern: '/admin/api/vms/:id/sign-in/start',
      handler: withVm(async (id, req) => outcome(await signIn.start(id, req.admin!.adminId))),
    },
    {
      method: 'POST',
      pattern: '/admin/api/vms/:id/sign-in/submit',
      handler: withVm(async (id, req) => outcome(await signIn.submit(id, isRecord(req.body) ? req.body.code : undefined, req.admin!.adminId))),
    },
    {
      method: 'POST',
      pattern: '/admin/api/vms/:id/sign-in/cancel',
      handler: withVm(async (id, req) => outcome(await signIn.cancel(id, req.admin!.adminId))),
    },
  ];
}
