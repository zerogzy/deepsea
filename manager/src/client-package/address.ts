// 安装包里的网关地址怎么定（p3b-vm-access design.md 决策 11；规格 client-package「在后台生成安装包」）：
// - 公网入口启用：wss://<serverAddr>:<remotePort>/client（frp/config.ts 的 publicUrl，数据库里现在的配置：保存立即生效）；
// - 没启用：clientEntry.hostnames 的第一个加使用端入口实际监听的端口；IPv6 地址加方括号。主机名取这次启动时生效的值
//   （startManager 里的 settings，同 api-settings.ts 的 running）：clientEntry.hostnames 在 RESTART_KEYS 里，改了要重启
//   才进使用端入口的证书，没重启就用新值，地址会不在证书里；
// - 都没有：null（生成时回 409 no_address）。
import net from 'node:net';
import { publicUrl, readPublicEntry } from '../frp/config.ts';
import type { Store } from '../store/index.ts';

export interface AddressDeps {
  store: Store;
  /** 这次启动时生效的 clientEntry.hostnames。 */
  clientEntryHostnames: () => readonly string[];
  /** 使用端入口实际监听的端口（app 的 clientEntry.port）。 */
  clientEntryPort: () => number;
}

export function clientPackageUrl(deps: AddressDeps): string | null {
  const entry = readPublicEntry(deps.store);
  if (entry.enabled) return publicUrl(entry);
  const host = deps.clientEntryHostnames()[0];
  if (host === undefined) return null;
  return `wss://${net.isIPv6(host) ? `[${host}]` : host}:${deps.clientEntryPort()}/client`;
}
