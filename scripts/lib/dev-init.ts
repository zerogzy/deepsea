// 开发环境初始化（design.md 决策 11、12）：在 .dev/ 下生成开发 CA、管理端证书、各端 token 和只存哈希的 manager.json。
// 这些文件都是凭据或含凭据，.dev/ 在 .gitignore 里；明文 token 只写进各自的 token 文件，不打印。
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { generateCa, issueServerCert } from '../../manager/src/tls.ts';
import { generateToken, hashToken } from '../../manager/src/tokens.ts';

/** dev-init 写出的文件（相对输出目录）。 */
export const DEV_INIT_FILES = [
  'ca.crt',
  'ca.key',
  'server.crt',
  'server.key',
  'agent.token',
  'client.token',
  'manager.json',
] as const;

export const DEFAULT_HOSTS = ['localhost', '127.0.0.1'] as const;

export interface DevInitOptions {
  /** 输出目录。 */
  dir: string;
  /** 证书里除 localhost、127.0.0.1 之外的主机名（如开发 VM 访问宿主机用的 `<主机名>.mshome.net`）。 */
  extraHosts?: readonly string[];
  port?: number;
  agentId?: string;
  clientName?: string;
  /** 已有文件时是否覆盖，默认不覆盖、报错。 */
  force?: boolean;
}

export class DevInitError extends Error {
  override name = 'DevInitError';
}

/** 生成全部文件，返回写出的绝对路径。私钥和 token 文件权限设为只有自己可读写（Windows 上忽略）。 */
export async function devInit(options: DevInitOptions): Promise<string[]> {
  const dir = path.resolve(options.dir);
  const targets = DEV_INIT_FILES.map((f) => path.join(dir, f));
  if (options.force !== true) {
    const existing = targets.filter((t) => existsSync(t)).map((t) => path.basename(t));
    if (existing.length > 0) throw new DevInitError(`已存在，不覆盖（要重新生成加 --force）：${existing.join(', ')}`);
  }
  const hosts = [...new Set([...DEFAULT_HOSTS, ...(options.extraHosts ?? [])])];
  const ca = await generateCa();
  const server = await issueServerCert(ca, hosts);
  const agentToken = generateToken();
  const clientToken = generateToken();
  const agentId = options.agentId ?? 'dev-vm';
  const config = {
    listen: { host: '0.0.0.0', port: options.port ?? 8443 },
    tls: { cert: 'server.crt', key: 'server.key' },
    agents: [{ id: agentId, tokenSha256: hashToken(agentToken) }],
    clients: [{ name: options.clientName ?? 'cli', tokenSha256: hashToken(clientToken), agentId }],
  };
  mkdirSync(dir, { recursive: true });
  const secret = { mode: 0o600 };
  const contents: Record<(typeof DEV_INIT_FILES)[number], [string, { mode?: number }]> = {
    'ca.crt': [ca.certPem, {}],
    'ca.key': [ca.keyPem, secret],
    'server.crt': [server.certPem, {}],
    'server.key': [server.keyPem, secret],
    'agent.token': [`${agentToken}\n`, secret],
    'client.token': [`${clientToken}\n`, secret],
    'manager.json': [`${JSON.stringify(config, null, 2)}\n`, {}],
  };
  for (const f of DEV_INIT_FILES) {
    const [text, opts] = contents[f];
    const target = path.join(dir, f);
    // --force 时先删掉旧文件再独占新建（wx）：mode 只在新建时生效，覆盖权限宽松的旧文件会有一段时间
    // 新秘密可被别人读到；旧文件是链接时也不会写到链接指向的地方
    rmSync(target, { force: true });
    writeFileSync(target, text, { ...opts, flag: 'wx' });
    // 新建时的 mode 受 umask 影响，再明确设一次
    if (opts.mode !== undefined) chmodSync(target, opts.mode);
  }
  return targets;
}
