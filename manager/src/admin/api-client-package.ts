// 后台的使用端安装包接口（p3b-vm-access design.md 决策 11；规格 client-package）。都要管理员会话，只在后台入口上。
//
// GET  /admin/api/client-package           → 200 ClientPackageResponse
// POST /admin/api/client-package/build     → 202 {}，在后台生成；正在生成 409 busy；Electron 没装 409 client_build_unavailable
//                                            （message 写明要先装依赖）；取不到地址 409 no_address
// GET  /admin/api/client-package/download  → 200 application/zip 附件（Content-Disposition: attachment; filename="DeepSea-….zip"）；
//                                            没有包 404 not_found
import { readFile } from 'node:fs/promises';
import type { ClientPackageBuilder, ClientPackageStatus } from '../client-package/builder.ts';
import type { Logger } from '../log.ts';
import { apiError } from './http.ts';
import type { Route } from './http.ts';

export type ClientPackageResponse = ClientPackageStatus;

/** 409 的提示。 */
export const CLIENT_PACKAGE_MESSAGES = {
  no_address: '没有可用的地址：先启用公网入口，或在设置里给使用端入口填主机名',
  client_build_unavailable: '使用端的依赖没装全（client/node_modules/electron/dist 不在），先在仓库根目录运行 pnpm install',
} as const;

export interface ClientPackageRoutesDeps {
  builder: ClientPackageBuilder;
  logger: Logger;
}

export function clientPackageRoutes(deps: ClientPackageRoutesDeps): Route[] {
  const { builder, logger } = deps;
  return [
    {
      method: 'GET',
      pattern: '/admin/api/client-package',
      handler: () => {
        const body: ClientPackageResponse = builder.status();
        return { status: 200, body };
      },
    },
    {
      method: 'POST',
      pattern: '/admin/api/client-package/build',
      handler: (req) => {
        const r = builder.build({ id: req.admin!.adminId, username: req.admin!.username });
        if (r.ok) return { status: 202, body: {} };
        if (r.error === 'busy') return apiError(409, 'busy');
        return { status: 409, body: { error: r.error, message: CLIENT_PACKAGE_MESSAGES[r.error] } };
      },
    },
    {
      method: 'GET',
      pattern: '/admin/api/client-package/download',
      handler: async () => {
        const cur = builder.currentFile();
        if (cur === null) return apiError(404, 'not_found');
        let content: Buffer;
        try {
          content = await readFile(cur.path);
        } catch (err) {
          // 刚好被新的一次生成删掉了
          logger.warn('client_package_download_failed', { error: (err as { code?: unknown } | null)?.code ?? 'unknown' });
          return apiError(404, 'not_found');
        }
        return {
          status: 200,
          bytes: { contentType: 'application/zip', content },
          headers: { 'content-disposition': `attachment; filename="${cur.fileName}"` },
        };
      },
    },
  ];
}
