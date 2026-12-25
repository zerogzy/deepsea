// 备份的访问权限（backup/run.ts；规格 manager-backup「备份里的秘密不进日志」：备份目录不在数据目录下时把权限收到
// 运行管理端的用户）。只在 Windows 上跑（scripts/lib/test-layers.ts 的 WINDOWS_ONLY_INTEGRATION），用真的 icacls。
//
// 统一审查 S2：备份根目录上原有的、别的主体的显式可继承 ACE，`icacls <根目录> /inheritance:r /grant:r` 去不掉，
// 新建的备份会继承它，而备份里有 CA 私钥和 frp 的 token。这里在测试自己的临时目录上给 Authenticated Users（AU）
// 加一条显式可继承 ACE，备份完成后用 `icacls <备份> /save` 读出 SDDL，断言里面没有它。
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTempDir } from '../../packages/test-kit/src/index.ts';
import { runBackup } from '../src/backup/run.ts';
import {
  AGENT_ENTRY_CERT_FILE,
  AGENT_ENTRY_KEY_FILE,
  CA_CERT_FILE,
  CA_KEY_FILE,
  CLIENT_ENTRY_CERT_FILE,
  CLIENT_ENTRY_KEY_FILE,
  DB_FILE,
} from '../src/data-dir.ts';
import { openStore } from '../src/store/index.ts';
import type { Store } from '../src/store/index.ts';

const stores: Store[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
});

function icacls(args: string[]): void {
  const r = spawnSync('icacls', args, { stdio: 'pipe', windowsHide: true });
  if (r.status !== 0) throw new Error(`icacls ${args.join(' ')} 以 ${r.status} 退出：${r.stdout?.toString() ?? ''}`);
}

/** 一个目录自己的 DACL（SDDL）：icacls /save 写出 UTF-16 的文件，第二行是 SDDL。 */
function sddl(dir: string): string {
  const out = path.join(makeTempDir('acl-save'), 'acl.txt');
  icacls([dir, '/save', out]);
  return readFileSync(out).toString('utf16le');
}

/** SDDL 里给 Authenticated Users 的 ACE（继承来的或显式的）。 */
const AU_ACE = /\([^)]*;;;AU\)/;

describe('备份的访问权限', () => {
  test('备份根目录上有别的主体的显式可继承 ACE：新建的备份里没有它', async () => {
    const dataDir = makeTempDir('backup-acl-data');
    for (const f of [CA_CERT_FILE, CA_KEY_FILE, AGENT_ENTRY_CERT_FILE, AGENT_ENTRY_KEY_FILE, CLIENT_ENTRY_CERT_FILE, CLIENT_ENTRY_KEY_FILE]) {
      writeFileSync(path.join(dataDir, f), `deepsea-test-${f}`);
    }
    mkdirSync(path.join(dataDir, 'audit'));
    const store = openStore(path.join(dataDir, DB_FILE));
    stores.push(store);
    const backupDir = path.join(makeTempDir('backup-acl-root'), 'backups');
    mkdirSync(backupDir);
    icacls([backupDir, '/grant', '*S-1-5-11:(OI)(CI)R']);
    // 前提：根目录上确实有这条 ACE
    expect(sddl(backupDir)).toMatch(AU_ACE);

    const r = await runBackup({ dataDir, backupDir, db: store.db, now: Date.now(), platform: 'win32' });
    expect(r).toMatchObject({ ok: true });
    if (!r.ok) return;
    const own = sddl(r.path);
    expect(own, own).not.toMatch(AU_ACE);
    // 备份里的私钥文件同样没有
    expect(sddl(path.join(r.path, CA_KEY_FILE))).not.toMatch(AU_ACE);
  });
});
