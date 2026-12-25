// 公网入口保存时的失败路径（frp/public-entry.ts）：切换使用端入口模式失败、重签证书失败之后，下一次保存还能把事情做完。
// 用假的 setClientEntryMode、reissueClientCert，不启动 frpc（binaryDir 指向空目录，启用后的 frpc 走 invalid_binary）。
import { afterEach, describe, expect, test } from 'vitest';
import { makeTempDir } from '../../packages/test-kit/src/index.ts';
import { systemClock } from '../src/clock.ts';
import { createPublicEntry } from '../src/frp/public-entry.ts';
import type { PublicEntry } from '../src/frp/public-entry.ts';
import type { FrontMode } from '../src/frp/proxy-protocol.ts';
import { createLogger } from '../src/log.ts';
import { openStore } from '../src/store/index.ts';
import type { Store } from '../src/store/index.ts';

const actor = { id: 1, username: 'admin' };
const ENABLE = { enabled: true, serverAddr: 'frps.example.com', serverPort: 7000, remotePort: 18444, token: 'deepsea-test-frp-token' };

const stores: Store[] = [];
const entries: PublicEntry[] = [];
afterEach(async () => {
  for (const e of entries.splice(0)) await e.close();
  for (const s of stores.splice(0)) s.close();
});

function setup(overrides: { setClientEntryMode?: (mode: FrontMode) => Promise<{ host: string; port: number }>; reissueClientCert?: (addr: string | null) => Promise<void> }) {
  const dataDir = makeTempDir('public-entry');
  const store = openStore(`${dataDir}/deepsea.db`);
  stores.push(store);
  const modeCalls: FrontMode[] = [];
  const entry = createPublicEntry({
    dataDir,
    store,
    clock: systemClock,
    logger: createLogger(() => {}),
    binaryDir: makeTempDir('no-frpc'),
    setClientEntryMode: async (mode) => {
      modeCalls.push(mode);
      return overrides.setClientEntryMode ? overrides.setClientEntryMode(mode) : { host: '127.0.0.1', port: 1 };
    },
    clientEntry: () => ({ host: '127.0.0.1', port: 1 }),
    reissueClientCert: overrides.reissueClientCert ?? (async () => {}),
    initialMode: 'direct',
  });
  entries.push(entry);
  return { entry, modeCalls };
}

describe('公网入口保存的失败路径', () => {
  // 统一审查 F8：切到 proxy 时前置层先关了旧监听、新监听失败，使用端入口这时没有监听；
  // 之后停用公网入口必须再切一次 direct，不能因为缓存的模式还是 direct 就跳过
  test('切到 proxy 失败后停用：再调一次切到 direct', async () => {
    let fail = true;
    const { entry, modeCalls } = setup({
      setClientEntryMode: async () => {
        if (fail) {
          fail = false;
          throw new Error('listen EADDRINUSE');
        }
        return { host: '0.0.0.0', port: 1 };
      },
    });
    await expect(entry.update(ENABLE, actor)).rejects.toThrow('EADDRINUSE');
    expect(modeCalls).toEqual(['proxy']);
    const r = await entry.update({ enabled: false }, actor);
    expect(r.ok).toBe(true);
    expect(modeCalls).toEqual(['proxy', 'direct']);
  });

  // 统一审查 F17：地址变了要重签使用端入口的证书，重签失败时这次保存整个不生效（配置、token 都不写），
  // 不能留下"配置已写、frpc 和模式没切"的状态；再保存一次能做完
  test('重签证书失败：配置和 token 都没写、模式没切；再保存一次时重签并生效', async () => {
    let fail = true;
    const reissued: Array<string | null> = [];
    const { entry, modeCalls } = setup({
      reissueClientCert: async (addr) => {
        if (fail) {
          fail = false;
          throw new Error('reissue failed');
        }
        reissued.push(addr);
      },
    });
    await expect(entry.update(ENABLE, actor)).rejects.toThrow('reissue failed');
    expect(entry.view()).toMatchObject({ enabled: false, serverAddr: null, tokenSet: false });
    expect(modeCalls).toEqual([]);
    const r = await entry.update(ENABLE, actor);
    expect(r.ok).toBe(true);
    expect(reissued).toEqual(['frps.example.com']);
    expect(modeCalls).toEqual(['proxy']);
    expect(entry.view()).toMatchObject({ enabled: true, serverAddr: 'frps.example.com', tokenSet: true, status: 'invalid_binary' });
  });
});
