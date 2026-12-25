// 场景测试：vm-provisioning / 建 VM 的参数先校验（token 的字符范围）
// 依据：openspec/changes/p3b-vm-access/specs/vm-provisioning/spec.md「建 VM 的参数先校验」（MODIFIED）的两个场景
//       「token 里有范围之外的字符」「管理端签发的接入凭据合规」；design.md 决策 14 的 A14
//       （TOKEN_PATTERN 改成 `^[A-Za-z0-9_-]{1,512}$`，原来只禁空白，U+0085 这类字符经 YAML 会变样）。
//
// 准备方式同 params.test.ts：临时 vmRoot、一个假的黄金镜像文件、imageVirtualSizeBytes 返回 10 GiB。
// "没有写出 seed"：参数错误时 runner 一次也没被调用，vmRoot 下没有多出任何条目（VM 目录和 seed.iso 都在 `<vmRoot>\<name>\` 下）。
// 合规的 token 经假 Hyper-V（test-kit fake-hyperv）建成。
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { inspect } from 'node:util';
import { beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createFakeHyperV, makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import type { FakeHyperV } from '../../../../packages/test-kit/src/index.ts';
import { HyperVParamError } from '../../../src/hyperv/errors.ts';
import { TOKEN_PATTERN, validateCreateVmParams, validateToken } from '../../../src/hyperv/validate.ts';
import type { CreateVmParams, OpName } from '../../../src/hyperv/validate.ts';
import { createVm } from '../../../src/hyperv/vms.ts';
import type { OpRunner } from '../../../src/hyperv/vms.ts';
import { generateCa } from '../../../src/tls.ts';
import { generateToken } from '../../../src/tokens.ts';

const GiB = 1024 * 1024 * 1024;
const IMAGE_SIZE_BYTES = 10 * GiB;
const SWITCH = 'deepsea-test-sw';

let caPem = '';
beforeAll(async () => {
  caPem = (await generateCa()).certPem;
});

let calls: OpName[] = [];
/** 只记录调用的 runner：参数校验失败时它不该被调用。 */
const recordingRunner: OpRunner = async (op) => {
  calls.push(op);
  return {};
};

let vmRoot = '';
let baseImage = '';
let initialEntries: string[] = [];

beforeEach(() => {
  calls = [];
  const root = makeTempDir('tokenrange');
  vmRoot = path.join(root, 'vms');
  mkdirSync(vmRoot);
  const imageDir = path.join(root, 'images');
  mkdirSync(imageDir);
  baseImage = path.join(imageDir, 'agent-test.vhdx');
  writeFileSync(baseImage, 'not a real vhdx');
  initialEntries = readdirSync(vmRoot).sort();
});

function validParams(overrides: Partial<CreateVmParams> = {}): CreateVmParams {
  return {
    name: 'deepsea-test-vm',
    cpus: 2,
    memoryMiB: 2048,
    diskGiB: 40,
    vlan: 100,
    managerUrl: 'wss://deepsea-manager:8443/agent',
    caPem,
    token: 'deepsea_at_validtoken0123456789',
    switchName: SWITCH,
    baseImage,
    vmRoot,
    ...overrides,
  };
}

const imageVirtualSizeBytes = (_imagePath: string): number => IMAGE_SIZE_BYTES;

async function rejection(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => undefined,
    (e: unknown) => e,
  );
}

/** 错误对外可见的所有文本。 */
function visibleTexts(err: HyperVParamError): string[] {
  return [err.message, String(err), err.stack ?? '', err.rule, JSON.stringify(err), inspect(err, { depth: 5 })];
}

/**
 * 范围之外的字符各一种。token 用带独特标记的几段拼成，parts 是要逐段查的片段（不含单个 ASCII 标点：
 * `:` 这类字符本来就可能出现在错误信息的正常文字里，查它没有意义；拼起来的整串和标记段才是 token 的内容）。
 */
const OUT_OF_RANGE: Array<{ label: string; token: string; parts: string[] }> = [
  {
    label: 'U+0085（NEL）',
    token: 'deepsea_at_TKMARKNELONE\u0085TKMARKNELTWO',
    parts: ['deepsea_at_TKMARKNELONE', 'TKMARKNELTWO', '\u0085'],
  },
  {
    label: '冒号',
    token: 'deepsea_at_TKMARKCOLONONE:TKMARKCOLONTWO',
    parts: ['deepsea_at_TKMARKCOLONONE', 'TKMARKCOLONTWO'],
  },
  {
    label: '井号',
    token: 'deepsea_at_TKMARKHASHONE#TKMARKHASHTWO',
    parts: ['deepsea_at_TKMARKHASHONE', 'TKMARKHASHTWO'],
  },
  {
    label: '中文',
    token: 'deepsea_at_TKMARKCJKONE凭据片段TKMARKCJKTWO',
    parts: ['deepsea_at_TKMARKCJKONE', '凭据片段', 'TKMARKCJKTWO'],
  },
];

describe('vm-provisioning / 建 VM 的参数先校验 / token 里有范围之外的字符', () => {
  test.each(OUT_OF_RANGE)('含 $label 的 token 以参数错误失败，指出是 token，错误里没有 token 的任何部分，没有写出 seed', async ({ token, parts }) => {
    // 先确认要查的片段都真在 token 里，免得断言形同虚设
    for (const part of parts) expect(token).toContain(part);

    const err = await rejection(createVm(validParams({ token }), { runner: recordingRunner, imageVirtualSizeBytes }));
    expect(err).toBeInstanceOf(HyperVParamError);
    const e = err as HyperVParamError;
    expect(e.code).toBe('bad_param');
    expect(e.param).toBe('token');
    expect(e.message).toContain('token');
    for (const text of visibleTexts(e)) {
      expect(text).not.toContain(token);
      for (const part of parts) expect(text).not.toContain(part);
    }
    // 没有调用 runner、没有建 VM 目录、没有写出 seed
    expect(calls).toEqual([]);
    expect(readdirSync(vmRoot).sort()).toEqual(initialEntries);
  });

  test.each(OUT_OF_RANGE)('validateToken 拒绝含 $label 的 token', ({ token }) => {
    let caught: unknown;
    try {
      validateToken(token);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(HyperVParamError);
    expect((caught as HyperVParamError).param).toBe('token');
  });
});

/** `deepsea_at_` 加 43 个 base64url 字符，含 `-` 和 `_`。 */
const ISSUED_STYLE_TOKEN = `deepsea_at_${'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_abcde'}`;

describe('vm-provisioning / 建 VM 的参数先校验 / 管理端签发的接入凭据合规', () => {
  test('deepsea_at_ 加 43 个 base64url 字符（含 - 和 _）的 token 参数校验通过', () => {
    const suffix = ISSUED_STYLE_TOKEN.slice('deepsea_at_'.length);
    expect(suffix).toHaveLength(43);
    expect(suffix).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(suffix).toContain('-');
    expect(suffix).toContain('_');
    expect(() => validateCreateVmParams(validParams({ token: ISSUED_STYLE_TOKEN }), { imageVirtualSizeBytes })).not.toThrow();
  });

  test('管理端 generateToken 签发的接入凭据参数校验通过', () => {
    for (let i = 0; i < 50; i++) {
      const token = `deepsea_at_${generateToken()}`;
      expect(token.length - 'deepsea_at_'.length).toBe(43);
      expect(() => validateCreateVmParams(validParams({ token }), { imageVirtualSizeBytes })).not.toThrow();
    }
  });

  test('用这个 token 经假 Hyper-V 建成 VM', async () => {
    const hv: FakeHyperV = createFakeHyperV();
    hv.addSwitch(SWITCH, 'Private');
    await createVm(validParams({ token: ISSUED_STYLE_TOKEN }), { runner: hv.runner, imageVirtualSizeBytes });
    expect(hv.vm('deepsea-test-vm')).toBeDefined();
  });
});

describe('vm-provisioning / 建 VM 的参数先校验 / token 的规则', () => {
  test('TOKEN_PATTERN 正好是规格里的 ^[A-Za-z0-9_-]{1,512}$', () => {
    expect(TOKEN_PATTERN).toBe('^[A-Za-z0-9_-]{1,512}$');
  });

  test('长度 512 通过，513 失败', () => {
    const t512 = 'a'.repeat(512);
    const t513 = 'a'.repeat(513);
    expect(() => validateToken(t512)).not.toThrow();
    expect(() => validateToken(t513)).toThrow(HyperVParamError);
    expect(() => validateCreateVmParams(validParams({ token: t512 }), { imageVirtualSizeBytes })).not.toThrow();
    let caught: unknown;
    try {
      validateCreateVmParams(validParams({ token: t513 }), { imageVirtualSizeBytes });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(HyperVParamError);
    expect((caught as HyperVParamError).param).toBe('token');
  });
});
