// 场景测试（集成层，只在 Windows 上收集）：public-entry 的配置、token 和 frpc 的校验。
// 依据：openspec/changes/p3b-vm-access/specs/public-entry/spec.md「frpc 是固定版本并经过校验」（启用时 frpc 不在或被换过）、
//       「在后台配置公网入口」（5 个场景）、「frp 的 token 不落到别处」（3 个场景）；design.md 决策 7「配置」「frpc 的配置文件」
//       「进程」；tasks.md 15.3。
//
// 用真的 frps.exe、frpc.exe（第 13 组装进 manager/vendor/frp/），都在 127.0.0.1 上，端口先向系统要。
// 管理端是进程内的测试管理端（startTestManager），读状态间隔注入成 FAST_STATUS_MS。
// 收尾：先关管理端（它该结束自己起的 frpc），再按 PID 结束测试起的 frps；管理端关掉后还剩的 frpc 按 PID 结束并让用例失败。
import { copyFileSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { DB_FILE } from '../../../src/data-dir.ts';
import { FRP_VENDOR_DIR } from '../../../src/frp/binary.ts';
import { FRP_TOKEN_ENV, frpcConfigPath, tokenPath } from '../../../src/frp/config.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { auditRecords, auditText } from '../audit-log/helpers.ts';
import type { Rec } from '../audit-log/helpers.ts';
import { sleep } from '../helpers.ts';
import {
  assertVendorBinaries,
  CONNECT_DEADLINE_MS,
  emptyBinaryDir,
  enableBody,
  FRP_TOKEN,
  freePort,
  frpcChildrenOf,
  frpcPid,
  getView,
  FINAL_SWEEP_MS,
  frpcPidsOf,
  killLeftoverFrpc,
  killLeftoverKnownFrpc,
  mustPut,
  processById,
  putEntry,
  startFrps,
  startPeManager,
  stopAllFrps,
  waitFrpcProcess,
  waitGone,
  waitView,
} from './frp-helpers.ts';

/** 只读写配置、不起 frpc 的用例。 */
const QUICK_TIMEOUT_MS = 30_000;
/** 要起 frps、frpc 并等连上的用例。 */
const FRP_TIMEOUT_MS = 120_000;
/** 校验不过时，确认管理端过一会儿也没有起 frpc 的观察时间（比 1 秒的首次退避长）。 */
const NO_START_OBSERVE_MS = 2_000;

let tm: TestManager | undefined;
afterEach(async () => {
  const frpcPids = frpcPidsOf(tm);
  try {
    await tm?.stop();
  } finally {
    tm = undefined;
    await stopAllFrps();
  }
  const leftover = await killLeftoverKnownFrpc(frpcPids);
  expect(leftover, '管理端关闭后不应还有它起的 frpc（已按 PID 结束）').toBe(0);
});

afterAll(async () => {
  const leftover = await killLeftoverFrpc();
  expect(leftover, '整个文件跑完后不应还有本进程起的 frpc（已按 PID 结束）').toBe(0);
}, FINAL_SWEEP_MS);

beforeAll(async () => {
  await assertVendorBinaries();
});

/** 数据目录里的数据库文件（deepsea.db 和它的 -wal、-shm）。 */
function dbFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((n) => n === DB_FILE || n.startsWith(`${DB_FILE}-`))
    .map((n) => path.join(dir, n));
}

/** 按字节搜：UTF-8 和 UTF-16LE 两种写法都不能有。 */
function bytesContain(file: string, needle: string): boolean {
  const buf = readFileSync(file);
  return buf.includes(Buffer.from(needle, 'utf8')) || buf.includes(Buffer.from(needle, 'utf16le'));
}

const isPeUpdate = (r: Rec): boolean => r.cat === 'admin' && r.action === 'public_entry.update';

describe('public-entry / frpc 是固定版本并经过校验 / 启用时 frpc 不在或被换过', () => {
  async function expectInvalidBinary(binaryDir: string): Promise<void> {
    const frpsPort = await freePort();
    const remotePort = await freePort();
    const testStart = Date.now();
    const { m, s } = await startPeManager({ binaryDir });
    tm = m;
    const res = await putEntry(s, enableBody(frpsPort, remotePort));
    // 配置本身是合规的：保存成功，只是 frpc 起不来
    expect(res.status, res.text).toBe(200);
    const view = await waitView(s, (v) => v.status === 'invalid_binary', 'status invalid_binary', 5_000);
    expect(view.enabled).toBe(true);
    await sleep(NO_START_OBSERVE_MS);
    expect((await getView(s)).status).toBe('invalid_binary');
    expect(frpcPid(m), '没有启动任何 frpc 进程').toBeUndefined();
    expect(await frpcChildrenOf(process.pid, testStart), '本进程下不应有新起的 frpc.exe').toEqual([]);
    const alerts = await s.get('/admin/api/alerts');
    expect(alerts.status).toBe(200);
    const kinds = (alerts.body.alerts as Array<{ kind: string }>).map((a) => a.kind);
    expect(kinds.filter((k) => k === 'frpc_invalid')).toHaveLength(1);
  }

  test('安装位置里没有 frpc.exe，管理员启用公网入口：没有启动任何 frpc 进程，状态为 invalid_binary，告警列表里有一条 frpc_invalid', async () => {
    await expectInvalidBinary(emptyBinaryDir());
  }, QUICK_TIMEOUT_MS);

  test('安装位置里的 frpc.exe 的 SHA-256 和写死的不同，管理员启用公网入口：没有启动任何 frpc 进程，状态为 invalid_binary，告警列表里有一条 frpc_invalid', async () => {
    const dir = emptyBinaryDir();
    // 换成一个真能运行的 exe（frps.exe），没校验就启动的话会真的出现一个进程
    copyFileSync(path.join(FRP_VENDOR_DIR, 'frps.exe'), path.join(dir, 'frpc.exe'));
    await expectInvalidBinary(dir);
  }, QUICK_TIMEOUT_MS);
});

describe('public-entry / 在后台配置公网入口 / 保存配置', () => {
  test('管理员填地址 frps.example.com、端口 7000、token deepsea-test-frp-token、对外端口 18444 保存：返回 200，GET 里有这三个值、tokenSet 为 true、publicUrl 为 wss://frps.example.com:18444/client，响应里没有 token', async () => {
    const { m, s } = await startPeManager();
    tm = m;
    const before = await getView(s);
    expect(before.tokenSet, '前提：还没填过 token').toBe(false);
    const res = await putEntry(s, { serverAddr: 'frps.example.com', serverPort: 7000, token: FRP_TOKEN, remotePort: 18444 });
    expect(res.status, res.text).toBe(200);
    expect(res.text).not.toContain(FRP_TOKEN);
    const got = await s.get('/admin/api/public-entry');
    expect(got.status).toBe(200);
    expect(got.text).not.toContain(FRP_TOKEN);
    expect(got.body).toMatchObject({
      serverAddr: 'frps.example.com',
      serverPort: 7000,
      remotePort: 18444,
      tokenSet: true,
      publicUrl: 'wss://frps.example.com:18444/client',
    });
    expect(got.body).not.toHaveProperty('token');
  }, QUICK_TIMEOUT_MS);
});

describe('public-entry / 在后台配置公网入口 / 不重填 token', () => {
  test('已保存过 token，管理员只改对外端口、不带 token 保存：返回 200，frpc 用的仍是原来的 token（照样连上 frps）', async () => {
    const frps = await startFrps({ token: FRP_TOKEN });
    const remote1 = await freePort();
    const { m, s } = await startPeManager();
    tm = m;
    await mustPut(s, enableBody(frps.bindPort, remote1));
    await waitView(s, (v) => v.status === 'connected', '第一次连上 frps', CONNECT_DEADLINE_MS);
    const first = await waitFrpcProcess(m, CONNECT_DEADLINE_MS);

    const remote2 = await freePort();
    const res = await putEntry(s, { remotePort: remote2 });
    expect(res.status, res.text).toBe(200);
    expect(res.body).toMatchObject({ remotePort: remote2, tokenSet: true });
    // 改配置后按新配置重启 frpc：等到新的进程连上。frps 只认 FRP_TOKEN，连得上就说明用的仍是原来的 token
    await waitFrpcProcess(m, CONNECT_DEADLINE_MS, first.pid);
    const v = await waitView(s, (x) => x.status === 'connected' && x.remotePort === remote2, '不带 token 保存后再次连上 frps', CONNECT_DEADLINE_MS);
    expect(v.tokenSet).toBe(true);
    expect(await waitGone(first), '改配置时旧的 frpc 应当被结束').toBe(true);
  }, FRP_TIMEOUT_MS);
});

describe('public-entry / 在后台配置公网入口 / 没填过 token 就启用', () => {
  test('从没保存过 token，管理员启用公网入口：返回 400，error 为 bad_setting，field 为 token', async () => {
    const { m, s } = await startPeManager();
    tm = m;
    const res = await putEntry(s, { enabled: true, serverAddr: '127.0.0.1', serverPort: 7000, remotePort: 18444 });
    expect(res.status, res.text).toBe(400);
    expect(res.body).toMatchObject({ error: 'bad_setting', field: 'token' });
    const v = await getView(s);
    expect(v.enabled).toBe(false);
    expect(v.tokenSet).toBe(false);
    expect(frpcPid(m)).toBeUndefined();
  }, QUICK_TIMEOUT_MS);
});

describe('public-entry / 在后台配置公网入口 / 地址里有引号', () => {
  test('管理员把地址填成 a"\\nx = "b：返回 400，error 为 bad_setting，field 为 serverAddr，原来的配置不变', async () => {
    const { m, s } = await startPeManager();
    tm = m;
    await mustPut(s, { serverAddr: 'frps.example.com', serverPort: 7000, remotePort: 18444, token: FRP_TOKEN });
    const before = await getView(s);
    const res = await putEntry(s, { serverAddr: 'a"\nx = "b' });
    expect(res.status, res.text).toBe(400);
    expect(res.body).toMatchObject({ error: 'bad_setting', field: 'serverAddr' });
    expect(await getView(s)).toEqual(before);
  }, QUICK_TIMEOUT_MS);
});

describe('public-entry / 在后台配置公网入口 / token 里有引号或空白', () => {
  async function expectBadToken(bad: string): Promise<void> {
    const { m, s } = await startPeManager();
    tm = m;
    await mustPut(s, { serverAddr: 'frps.example.com', serverPort: 7000, remotePort: 18444 });
    const before = await getView(s);
    const res = await putEntry(s, { token: bad });
    expect(res.status, res.text).toBe(400);
    expect(res.body).toMatchObject({ error: 'bad_setting', field: 'token' });
    expect(res.text).not.toContain(bad);
    // JSON 里引号会被转义成 \"，转义后的写法也不能出现
    expect(res.text).not.toContain(JSON.stringify(bad).slice(1, -1));
    // 一项都不改：仍然没有 token
    expect(await getView(s)).toEqual(before);
    expect(existsSync(tokenPath(m.dir)), '不合规的 token 不应写进 token 文件').toBe(false);
  }

  test('管理员把 token 填成 ab"cd：返回 400，error 为 bad_setting，field 为 token，响应里没有填的 token', async () => {
    await expectBadToken('ab"cd');
  }, QUICK_TIMEOUT_MS);

  test('管理员把 token 填成 ab cd：返回 400，error 为 bad_setting，field 为 token，响应里没有填的 token', async () => {
    await expectBadToken('ab cd');
  }, QUICK_TIMEOUT_MS);
});

describe('public-entry / frp 的 token 不落到别处 / 配置文件和命令行', () => {
  test('用 token deepsea-test-frp-token 启用公网入口：frpc 配置文件、frpc 的命令行、数据库文件里都没有它', async () => {
    const frps = await startFrps({ token: FRP_TOKEN });
    const remotePort = await freePort();
    const { m, s } = await startPeManager();
    tm = m;
    await mustPut(s, enableBody(frps.bindPort, remotePort));
    await waitView(s, (v) => v.status === 'connected', 'connected', CONNECT_DEADLINE_MS);
    const p = await waitFrpcProcess(m, CONNECT_DEADLINE_MS);

    const conf = frpcConfigPath(m.dir);
    expect(existsSync(conf), `管理端应当写出 frpc 的配置文件 ${conf}`).toBe(true);
    const confText = readFileSync(conf, 'utf8');
    expect(confText).not.toContain(FRP_TOKEN);
    // token 走环境变量：配置里是模板
    expect(confText).toContain(`{{ .Envs.${FRP_TOKEN_ENV} }}`);

    const info = await processById(p.pid);
    expect(info, 'frpc 进程应当还在').toBeDefined();
    expect(info!.cmd.length, '前提：读到了 frpc 的命令行').toBeGreaterThan(0);
    expect(info!.cmd).not.toContain(FRP_TOKEN);

    const files = dbFiles(m.dir);
    expect(files.length, '前提：数据目录里有数据库文件').toBeGreaterThan(0);
    for (const f of files) expect(bytesContain(f, FRP_TOKEN), `${path.basename(f)} 里有 token`).toBe(false);
  }, FRP_TIMEOUT_MS);
});

describe('public-entry / frp 的 token 不落到别处 / 日志和审计', () => {
  test('用 token deepsea-test-frp-token 保存、启用、等 frpc 连上、再停用：日志和审计文件里搜不到它，审计里有一条 public_entry.update 写着 token 改过', async () => {
    const frps = await startFrps({ token: FRP_TOKEN });
    const remotePort = await freePort();
    const { m, s } = await startPeManager();
    tm = m;
    await mustPut(s, { serverAddr: '127.0.0.1', serverPort: frps.bindPort, remotePort, token: FRP_TOKEN });
    await mustPut(s, { enabled: true });
    await waitView(s, (v) => v.status === 'connected', 'connected', CONNECT_DEADLINE_MS);
    await mustPut(s, { enabled: false });
    await waitView(s, (v) => v.status === 'disabled', 'disabled', 10_000);

    expect(m.logLines.length, '前提：收到了管理端的日志').toBeGreaterThan(0);
    expect(m.logLines.join('\n')).not.toContain(FRP_TOKEN);
    expect(await auditText(m)).not.toContain(FRP_TOKEN);

    const updates = (await auditRecords(m)).filter(isPeUpdate);
    const withToken = updates.filter((r) => r.detail?.tokenChanged === true);
    expect(withToken, `public_entry.update 记录：${JSON.stringify(updates)}`).toHaveLength(1);
    expect(withToken[0]!.actor).toMatchObject({ username: m.admin.username });
    expect(JSON.stringify(withToken[0])).not.toContain(FRP_TOKEN);
    // 启用、停用两次保存没有带 token，也记了 public_entry.update，但不写 token 改过
    expect(updates.length).toBeGreaterThanOrEqual(3);
    for (const r of updates.filter((x) => x !== withToken[0])) expect(r.detail?.tokenChanged).not.toBe(true);
  }, FRP_TIMEOUT_MS);
});

describe('public-entry / frp 的 token 不落到别处 / token 文件的权限', () => {
  // 规格：在支持权限位的平台上只有所有者可读写。本文件只在 Windows 上收集，Windows 不支持权限位，只断言文件在数据目录下
  test('保存 token：token 文件在数据目录下', async () => {
    const { m, s } = await startPeManager();
    tm = m;
    await mustPut(s, { serverAddr: 'frps.example.com', serverPort: 7000, remotePort: 18444, token: FRP_TOKEN });
    const file = tokenPath(m.dir);
    const rel = path.relative(m.dir, file);
    expect(rel.startsWith('..') || path.isAbsolute(rel), `${file} 应当在数据目录 ${m.dir} 下`).toBe(false);
    expect(statSync(file).isFile()).toBe(true);
    expect(readFileSync(file, 'utf8').trim()).toBe(FRP_TOKEN);
  }, QUICK_TIMEOUT_MS);
});
