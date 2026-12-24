// 后台的基础设施接口（p3b-vm-access design.md 决策 3；规格 host-infra）。都要管理员会话，只在后台入口上。
//
// GET  /admin/api/infra                    → 200 { image, network, hostAddresses, firewall }（中转端包版本由第 17 组加）
// POST /admin/api/infra/image/rebuild      → 202 {}；正在构建（或正在检查缓存）回 409 busy。记管理审计 infra.image_rebuild。
// POST /admin/api/infra/network/reinstall  → 202 {}；镜像没就绪或网络正在装回 409 busy。装完记管理审计 infra.network_reinstall。
import type { AuditSink } from '../audit/index.ts';
import type { InfraPreparer, InfraResponse } from '../infra/prepare.ts';
import type { Logger } from '../log.ts';
import { apiError } from './http.ts';
import type { Route } from './http.ts';

export interface InfraRoutesDeps {
  infra: InfraPreparer;
  logger: Logger;
  audit?: AuditSink;
}

export function infraRoutes(deps: InfraRoutesDeps): Route[] {
  const { infra, logger } = deps;
  return [
    {
      method: 'GET',
      pattern: '/admin/api/infra',
      handler: () => {
        const body: InfraResponse = { image: infra.image(), network: infra.network(), hostAddresses: infra.hostAddresses(), firewall: infra.firewall() };
        return { status: 200, body };
      },
    },
    {
      method: 'POST',
      pattern: '/admin/api/infra/image/rebuild',
      handler: (req) => {
        const r = infra.rebuildImage();
        deps.audit?.admin({
          actor: { id: req.admin!.adminId, username: req.admin!.username },
          action: 'infra.image_rebuild',
          target: { type: 'infra', id: 'image', name: null },
          outcome: r === 'busy' ? 'busy' : 'ok',
        });
        if (r === 'busy') return apiError(409, 'busy');
        logger.info('image_rebuild_requested', { by: req.admin!.adminId });
        return { status: 202, body: {} };
      },
    },
    {
      method: 'POST',
      pattern: '/admin/api/infra/network/reinstall',
      handler: (req) => {
        const actor = { id: req.admin!.adminId, username: req.admin!.username };
        if (infra.reinstallNetwork(actor) === 'busy') return apiError(409, 'busy');
        logger.info('network_reinstall_requested', { by: req.admin!.adminId });
        return { status: 202, body: {} };
      },
    },
  ];
}
