// hyperv-provider 场景测试共用的小工具（不是测试文件）。只依赖测试脚手架、P3a 的假 Hyper-V 和独立写的 ISO 读取器，
// 不依赖 manager/src/vm/hyperv-provider.ts 的实现。
//
// 依据：openspec/changes/p3b-vm-access/specs/hyperv-provider/spec.md；design.md 决策 2（VM 名 deepsea-<vmId>、
// providerData {v:1, name, vlan}、VLAN 号现查 list-switch-vlans、建 VM 的参数、期限靠 runner）、决策 16（假的 Hyper-V）。
//
// 管理端在 startTestManager({hyperv: {runner}}) 下自己装 Hyper-V 的实现；基础设施用 infra 注入（就绪、agent 镜像是
// 临时目录里的假文件，配 imageVirtualSizeBytes 固定 10 GiB）。VM 根目录是管理端默认的 <数据目录>\vms。
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect } from 'vitest';
import { createFakeHyperV, makeTempDir, startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { AdminClient, AdminHttpResponse, FakeHyperV, FakeHyperVCall, TestManager } from '../../../../packages/test-kit/src/index.ts';
import type { Clock } from '../../../src/clock.ts';
import { readIso } from '../vm-provisioning/iso-reader.ts';

/** VM 名前缀、DeepSea 交换机（决策 2 的默认名字）。 */
export const VM_PREFIX = 'deepsea-';
export const SWITCH = 'deepsea-sw';
export const VM_ID_RE = /^vm-[0-9a-f]{12}$/;
export const AGENT_TOKEN_RE = /^deepsea_at_[A-Za-z0-9_-]{43}$/;

/** 假镜像的虚拟大小（validateCreateVmParams 要求磁盘不小于它）。 */
const IMAGE_VIRTUAL_BYTES = 10 * 1024 ** 3;

/**
 * 用例期限：每个用例起一个测试管理端、登录一次后台（scrypt，负载下几百毫秒），再经后台 API 建一到四台 VM。
 * 宿主机忙时集成层默认的 5 秒不够，这里统一给 15 秒；不是为了等慢操作，单步的等待另有自己的期限。
 */
export const HV_TEST_TIMEOUT_MS = 15_000;
/** 建 VM 在 201 之后异步进行（lifecycle 的队列）：等它存下 providerData 或标上 createFailed 的期限。 */
const CREATE_SETTLE_MS = 3_000;
const POLL_INTERVAL_MS = 10;

export interface HvEnv {
  m: TestManager;
  s: AdminClient;
  hv: FakeHyperV;
  /** 注入的 agent 镜像路径。 */
  image: string;
  /** 管理端默认的 VM 根目录：<数据目录>\vms。 */
  vmRoot: string;
  stop(): Promise<void>;
}

export interface HvEnvOptions {
  logicalCpus?: number;
  /** 注入的时钟（假时钟，第 11 组的自动开机、核对用），原样交给 startTestManager。 */
  clock?: Clock;
}

/** 起测试管理端（管理端自己装 Hyper-V 的实现，runner 是假的），建好 deepsea-sw，登录一次后台。 */
export async function startHvEnv(opts: HvEnvOptions = {}): Promise<HvEnv> {
  const imgDir = makeTempDir('hvimage');
  try {
    const image = path.join(imgDir, 'agent-0123456789abcdef.vhdx');
    writeFileSync(image, 'deepsea-test fake agent image, not a real vhdx\n');
    const hv = createFakeHyperV();
    hv.addSwitch(SWITCH, 'Private');
    const m = await startTestManager({
      hyperv: {
        runner: hv.runner,
        infra: { readiness: () => ({ ok: true }), agentImage: () => image },
        imageVirtualSizeBytes: () => IMAGE_VIRTUAL_BYTES,
        ...(opts.logicalCpus !== undefined ? { logicalCpus: opts.logicalCpus } : {}),
      },
      ...(opts.clock !== undefined ? { clock: opts.clock } : {}),
    });
    let s: AdminClient;
    try {
      s = await m.adminSession();
    } catch (err) {
      await m.stop();
      throw err;
    }
    return {
      m,
      s,
      hv,
      image,
      vmRoot: path.join(m.dir, 'vms'),
      async stop() {
        try {
          await m.stop();
        } finally {
          rmSync(imgDir, { recursive: true, force: true });
        }
      },
    };
  } catch (err) {
    rmSync(imgDir, { recursive: true, force: true });
    throw err;
  }
}

export interface Spec {
  cpuCount?: number;
  memoryMiB?: number;
  diskGiB?: number;
}

/** POST /admin/api/vms（默认 2 个 CPU、4096 MiB、64 GiB），不检查状态码。 */
export function postVm(s: AdminClient, name: string, spec: Spec = {}): Promise<AdminHttpResponse> {
  return s.post('/admin/api/vms', { name, cpuCount: 2, memoryMiB: 4096, diskGiB: 64, ...spec });
}

/** 经后台 API 新建一台 VM，断言 201，返回 vmId。 */
export async function createVmApi(s: AdminClient, name: string, spec: Spec = {}): Promise<string> {
  const res = await postVm(s, name, spec);
  expect(res.status, `新建 ${name}（error=${String(res.body?.error)}）`).toBe(201);
  const id = res.body?.id as string;
  expect(id).toMatch(VM_ID_RE);
  return id;
}

export const vmNameOf = (vmId: string): string => `${VM_PREFIX}${vmId}`;

/** 等建 VM 结束（存下 providerData 或标上 createFailed），返回数据库里的这一行。 */
async function settle(m: TestManager, vmId: string): Promise<{ providerData: unknown; createFailed: unknown }> {
  const deadline = Date.now() + CREATE_SETTLE_MS;
  for (;;) {
    const row = m.store.vms.get(vmId);
    if (row === undefined) throw new Error(`数据库里没有 ${vmId}`);
    if (row.providerData !== null || row.createFailed !== null) return row;
    if (Date.now() > deadline) throw new Error(`${vmId} 在 ${CREATE_SETTLE_MS} ms 内既没存下 providerData 也没标 createFailed`);
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
}

/** 等建 VM 成功，返回存下的 providerData。建失败时抛错（带上 createFailed）。 */
export async function waitCreated(m: TestManager, vmId: string): Promise<{ v: number; name: string; vlan: number }> {
  const row = await settle(m, vmId);
  expect(row.createFailed, `${vmId} 的 createFailed`).toBeNull();
  return row.providerData as { v: number; name: string; vlan: number };
}

/** 等建 VM 失败：createFailed 为 provider_error，没有 providerData。 */
export async function waitCreateFailed(m: TestManager, vmId: string): Promise<void> {
  const row = await settle(m, vmId);
  expect(row.createFailed, `${vmId} 的 createFailed`).toBe('provider_error');
  expect(row.providerData, `${vmId} 的 providerData`).toBeNull();
}

/** hv.calls 里这台 VM 的 createVm 调用（应当正好一次）。 */
export function createVmCall(hv: FakeHyperV, name: string): FakeHyperVCall {
  const hits = hv.calls.filter((c) => c.op === 'createVm' && c.params['name'] === name);
  expect(hits, `${name} 的 createVm 调用`).toHaveLength(1);
  return hits[0]!;
}

/** 等 hv.calls 里出现给定条件的调用（假 runner 收到调用是同步记下的，这里只等管理端那边走到）。 */
export async function waitCall(hv: FakeHyperV, pred: (c: FakeHyperVCall) => boolean, what: string): Promise<FakeHyperVCall> {
  const deadline = Date.now() + CREATE_SETTLE_MS;
  for (;;) {
    const hit = hv.calls.find(pred);
    if (hit !== undefined) return hit;
    if (Date.now() > deadline) throw new Error(`${CREATE_SETTLE_MS} ms 内 Hyper-V 没收到 ${what}`);
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
}

export interface SeedView {
  token: string;
  managerUrl: string;
  caPem: string;
  /** 三个文件的原文拼在一起（查管理员填的名字没进 seed）。 */
  allText: string;
}

/** 读 createVm 的 seedPath 指向的 seed.iso（独立的 ISO 读取器），取出 agent.token、agent.json 的 managerUrl、ca.crt。 */
export function readSeed(seedPath: unknown): SeedView {
  expect(typeof seedPath, 'createVm 的 seedPath').toBe('string');
  const iso = readIso(readFileSync(seedPath as string));
  const byName = new Map(iso.files.map((f) => [f.name, f.data.toString('utf8')]));
  const userData = byName.get('user-data');
  expect(userData, 'seed 里的 user-data').toBeDefined();
  const nl = userData!.indexOf('\n');
  expect(userData!.slice(0, nl)).toBe('#cloud-config');
  const ud = JSON.parse(userData!.slice(nl + 1)) as { write_files?: Array<{ path: string; content?: string; encoding?: string }> };
  const file = (p: string): string => {
    const hits = (ud.write_files ?? []).filter((f) => f.path === p);
    expect(hits, `write_files 里 ${p}`).toHaveLength(1);
    // seed.ts 写的是纯文本（不带 encoding）；带了别的编码时这里如实失败，不猜
    expect(hits[0]!.encoding ?? 'text/plain', `${p} 的 encoding`).toBe('text/plain');
    return hits[0]!.content ?? '';
  };
  const agentJson = JSON.parse(file('/etc/deepsea/agent.json')) as { managerUrl?: unknown };
  return {
    token: file('/etc/deepsea/agent.token').trim(),
    managerUrl: String(agentJson.managerUrl),
    caPem: file('/etc/deepsea/ca.crt'),
    allText: [...byName.values()].join('\n'),
  };
}

/** 凭据的每个 12 字符片段（"凭据的任何部分"按 12 个字符以上的片段查）。 */
export function tokenFragments(token: string, len = 12): string[] {
  const out: string[] = [];
  for (let i = 0; i + len <= token.length; i++) out.push(token.slice(i, i + len));
  return out;
}

/** 断言 text 里没有凭据的任何 12 字符片段。 */
export function expectNoTokenPart(text: string, token: string, what: string): void {
  const leaked = tokenFragments(token).filter((f) => text.includes(f));
  expect(leaked, `${what} 里不应有接入凭据的片段`).toEqual([]);
}

/** 日志条目里所有字符串值（含嵌套）。 */
export function stringValues(v: unknown): string[] {
  if (typeof v === 'string') return [v];
  if (Array.isArray(v)) return v.flatMap(stringValues);
  if (typeof v === 'object' && v !== null) return Object.values(v).flatMap(stringValues);
  return [];
}

export function destroyVm(s: AdminClient, vmId: string, confirmName: string): Promise<AdminHttpResponse> {
  return s.post(`/admin/api/vms/${vmId}/destroy`, { confirmName });
}

/** 断言是出错的响应 `{error, message, ...}`（admin/http.ts）。 */
export function expectError(res: AdminHttpResponse, status: number, error: string, label = ''): void {
  expect(res.status, `${label} 状态码（error=${String(res.body?.error)}）`).toBe(status);
  expect(res.body?.error, `${label} error`).toBe(error);
  expect(typeof res.body?.message, `${label} message`).toBe('string');
}

/** GET /admin/api/vms，断言 200，返回 VmView 列表。 */
export async function listVms(s: AdminClient): Promise<any[]> {
  const res = await s.get('/admin/api/vms');
  expect(res.status, 'GET vms').toBe(200);
  return res.body.vms as any[];
}

/** GET /admin/api/vms/<ID>，断言 200，返回 VmView。 */
export async function getVm(s: AdminClient, vmId: string): Promise<any> {
  const res = await s.get(`/admin/api/vms/${vmId}`);
  expect(res.status, `GET vms/${vmId}`).toBe(200);
  return res.body;
}
