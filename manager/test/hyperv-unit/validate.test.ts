// 单元测试：参数规则（manager/src/hyperv/validate.ts，design.md 决策 2、3）。
// 场景测试在 manager/test/scenarios/vm-provisioning/params.test.ts；这里补边界值和规则 JSON 的一致性。
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, test } from 'vitest';
import { makeTempDir } from '../../../packages/test-kit/src/index.ts';
import { HyperVParamError } from '../../src/hyperv/errors.ts';
import { generateCa } from '../../src/tls.ts';
import type { CreateVmParams } from '../../src/hyperv/validate.ts';
import {
  ABS_PATH_DOT_SEGMENT,
  ABS_PATH_PATTERN,
  checkRule,
  OPS,
  RULES,
  rulesJson,
  validateCreateVmParams,
  validateManagerUrl,
  validateName,
  validateOpParams,
  validateVlan,
} from '../../src/hyperv/validate.ts';
import { RULES_JSON_PATH } from '../../src/hyperv/write-rules.ts';

const GiB = 1024 ** 3;
let caPem = '';
let root = '';
let image = '';

beforeAll(async () => {
  caPem = (await generateCa()).certPem;
  root = makeTempDir('validate');
  image = path.join(root, 'agent.vhdx');
  writeFileSync(image, 'x');
});

function params(over: Partial<CreateVmParams> = {}): CreateVmParams {
  return {
    name: 'vm-1',
    cpus: 2,
    memoryMiB: 2048,
    diskGiB: 40,
    vlan: 100,
    managerUrl: 'wss://deepsea-manager:8443/agent',
    caPem,
    token: 'deepsea_at_abc',
    switchName: 'deepsea-sw',
    baseImage: image,
    vmRoot: root,
    ...over,
  };
}

const size20 = { imageVirtualSizeBytes: () => 20 * GiB };

function paramError(fn: () => unknown): HyperVParamError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(HyperVParamError);
    return err as HyperVParamError;
  }
  throw new Error('expected HyperVParamError');
}

describe('validateCreateVmParams', () => {
  test('合法参数原样通过，拆出端口', () => {
    const v = validateCreateVmParams(params(), size20);
    expect(v.relayPort).toBe(8443);
    expect(v.vmRoot).toBe(path.win32.resolve(root));
  });

  test('名字 63 个字符可以，64 个不行', () => {
    expect(() => validateCreateVmParams(params({ name: `a${'b'.repeat(62)}` }), size20)).not.toThrow();
    expect(paramError(() => validateCreateVmParams(params({ name: `a${'b'.repeat(63)}` }), size20)).param).toBe('name');
  });

  test.each(['', '-a', 'A', 'a_b', 'a.b', 'a b', 'a\n', 'ä'])('名字 %j 不合格', (name) => {
    expect(paramError(() => validateCreateVmParams(params({ name }), size20)).param).toBe('name');
  });

  test('CPU 1 和 64 可以，0、65、1.5 不行', () => {
    for (const cpus of [1, 64]) expect(() => validateCreateVmParams(params({ cpus }), size20)).not.toThrow();
    for (const cpus of [0, 65, 1.5]) expect(paramError(() => validateCreateVmParams(params({ cpus }), size20)).param).toBe('cpus');
  });

  test('内存 1024 可以；1022、1025（奇数，Hyper-V 要 2 MiB 的整数倍）不行', () => {
    expect(() => validateCreateVmParams(params({ memoryMiB: 1024 }), size20)).not.toThrow();
    for (const memoryMiB of [1022, 1025]) {
      expect(paramError(() => validateCreateVmParams(params({ memoryMiB }), size20)).param).toBe('memoryMiB');
    }
  });

  test('VLAN 2 和 4094 可以，1 和 4095 不行', () => {
    for (const vlan of [2, 4094]) expect(() => validateCreateVmParams(params({ vlan }), size20)).not.toThrow();
    for (const vlan of [1, 4095]) expect(paramError(() => validateCreateVmParams(params({ vlan }), size20)).param).toBe('vlan');
  });

  test('磁盘小于镜像的虚拟大小时不行，等于可以', () => {
    expect(() => validateCreateVmParams(params({ diskGiB: 20 }), size20)).not.toThrow();
    expect(paramError(() => validateCreateVmParams(params({ diskGiB: 19 }), size20)).param).toBe('diskGiB');
  });

  test('镜像读不出大小时指出 baseImage', () => {
    const e = paramError(() =>
      validateCreateVmParams(params(), {
        imageVirtualSizeBytes: () => {
          throw new Error('bad');
        },
      }),
    );
    expect(e.param).toBe('baseImage');
  });

  test.each([
    'ws://deepsea-manager:8443/agent',
    'wss://deepsea-manager/agent',
    'wss://deepsea-manager:0/agent',
    'wss://deepsea-manager:65536/agent',
    'wss://deepsea-manager:8443/agent/',
    'wss://other:8443/agent',
    'wss://deepsea-manager:8443/client',
    'wss://deepsea-manager:08443/agent',
    'wss://deepsea-manager:8443/agent\n',
  ])('managerUrl %j 不合格', (managerUrl) => {
    expect(paramError(() => validateCreateVmParams(params({ managerUrl }), size20)).param).toBe('managerUrl');
  });

  test('managerUrl 的端口 1 和 65535', () => {
    expect(validateManagerUrl('wss://deepsea-manager:1/agent')).toBe(1);
    expect(validateManagerUrl('wss://deepsea-manager:65535/agent')).toBe(65535);
  });

  test('CA 不是 PEM 证书时不行', () => {
    for (const bad of ['', 'hello', '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n']) {
      expect(paramError(() => validateCreateVmParams(params({ caPem: bad }), size20)).param).toBe('caPem');
    }
  });

  test('CA 里夹着私钥或第二张证书时不行，错误不回显内容', () => {
    const cert = params({}).caPem.trim();
    const key = '-----BEGIN PRIVATE KEY-----\nS3cretKeyMaterialAAAA\n-----END PRIVATE KEY-----';
    const cases = [`${cert}\n${key}\n${cert}\n`, `${cert}\n${key}\n`, `${key}\n${cert}\n`, `${cert}\n${cert}\n`];
    for (const bad of cases) {
      const e = paramError(() => validateCreateVmParams(params({ caPem: bad }), size20));
      expect(e.param).toBe('caPem');
      expect(e.message).not.toContain('S3cretKeyMaterial');
    }
    // 对照：单独一张证书（结尾有无换行）照常通过
    expect(validateCreateVmParams(params({ caPem: `${cert}\n` }), size20).caPem).toBe(`${cert}\n`);
    expect(validateCreateVmParams(params({ caPem: cert }), size20).caPem).toBe(cert);
  });

  test('token 含空白时，错误信息里没有 token', () => {
    const token = 'deepsea_at_S3cretA S3cretB';
    const e = paramError(() => validateCreateVmParams(params({ token }), size20));
    expect(e.param).toBe('token');
    for (const part of token.split(' ')) expect(`${e.message}\n${e.stack}\n${JSON.stringify(e)}`).not.toContain(part);
  });

  test('空 token 不行', () => {
    expect(paramError(() => validateCreateVmParams(params({ token: '' }), size20)).param).toBe('token');
  });

  test('路径：相对路径、不存在、类型不对、含通配符都不行', () => {
    expect(paramError(() => validateCreateVmParams(params({ vmRoot: 'relative\\dir' }), size20)).param).toBe('vmRoot');
    expect(paramError(() => validateCreateVmParams(params({ vmRoot: path.join(root, 'none') }), size20)).param).toBe('vmRoot');
    expect(paramError(() => validateCreateVmParams(params({ vmRoot: image }), size20)).param).toBe('vmRoot');
    expect(paramError(() => validateCreateVmParams(params({ baseImage: root }), size20)).param).toBe('baseImage');
    expect(paramError(() => validateCreateVmParams(params({ baseImage: `${root}\\a[1].vhdx` }), size20)).param).toBe('baseImage');
  });

  test('交换机名按名字规则校验', () => {
    expect(paramError(() => validateCreateVmParams(params({ switchName: "x'y" }), size20)).param).toBe('switchName');
  });
});

describe('单项校验', () => {
  test('validateName 用给定的参数名', () => {
    expect(paramError(() => validateName('A', 'routerName')).param).toBe('routerName');
  });

  test('validateVlan 拒绝非数字', () => {
    expect(paramError(() => validateVlan('100')).param).toBe('vlan');
  });
});

describe('checkRule', () => {
  test('path：盘符加至少一段，不含通配符、`..` 段和反引号', () => {
    const ok = ['C:\\a', 'D:\\a b\\c.vhdx', 'C:\\Users\\RUNNER~1\\x'];
    const bad = ['C:\\', 'C:', '\\\\server\\share\\x', 'C:/a', 'C:\\a\\..\\b', 'C:\\a\\.', 'C:\\a*', 'C:\\a`b', 'C:\\a\\', 'C:\\a\nb', 'a'];
    for (const p of ok) expect(checkRule(RULES.path, p)).toBe(true);
    for (const p of bad) expect(checkRule(RULES.path, p)).toBe(false);
  });

  test('optPath 接受空字符串', () => {
    expect(checkRule(RULES.optPath, '')).toBe(true);
    expect(checkRule(RULES.optPath, 'x')).toBe(false);
  });

  test('pathList 限制个数，每项都是 path', () => {
    expect(checkRule(RULES.pathList, ['C:\\a', 'C:\\b'])).toBe(true);
    expect(checkRule(RULES.pathList, ['C:\\a', 'b'])).toBe(false);
    expect(checkRule(RULES.pathList, ['C:\\a', 'C:\\a', 'C:\\a', 'C:\\a', 'C:\\a'])).toBe(false);
    expect(checkRule(RULES.pathList, 'C:\\a')).toBe(false);
  });

  test('int 拒绝字符串和非整数', () => {
    expect(checkRule(RULES.cpus, '2')).toBe(false);
    expect(checkRule(RULES.cpus, Number.NaN)).toBe(false);
  });

  test('switchRef 接受 Default Switch，拒绝引号和分号', () => {
    expect(checkRule(RULES.switchRef, 'Default Switch')).toBe(true);
    expect(checkRule(RULES.switchRef, "a'b")).toBe(false);
    expect(checkRule(RULES.switchRef, 'a;b')).toBe(false);
  });

  test('keyboardText 只允许小写字母和回车', () => {
    expect(checkRule(RULES.keyboardText, 'yes\r')).toBe(true);
    expect(checkRule(RULES.keyboardText, 'yes; rm')).toBe(false);
  });
});

describe('validateOpParams', () => {
  test('合法参数通过', () => {
    expect(() => validateOpParams('startVm', { name: 'vm-1' })).not.toThrow();
  });

  test('缺参数、多参数、未知操作都不行', () => {
    expect(paramError(() => validateOpParams('startVm', {})).param).toBe('name');
    expect(paramError(() => validateOpParams('startVm', { name: 'vm-1', extra: 1 })).param).toBe('extra');
    expect(paramError(() => validateOpParams('nope' as 'startVm', { name: 'vm-1' })).param).toBe('op');
  });

  test('名字为 a;b 时指出 name', () => {
    expect(paramError(() => validateOpParams('removeVm', { name: 'a;b' })).param).toBe('name');
  });
});

describe('rules.json', () => {
  test('manager/hyperv/rules.json 和 TS 的规则一致（改了规则要跑 write-rules.ts）', () => {
    expect(readFileSync(RULES_JSON_PATH, 'utf8')).toBe(rulesJson());
  });

  test('rules.json 里有全部操作和规则', () => {
    const parsed = JSON.parse(rulesJson()) as { rules: unknown; ops: unknown; path: unknown };
    expect(parsed.rules).toEqual(RULES);
    expect(parsed.ops).toEqual(OPS);
    expect(parsed.path).toEqual({ pattern: ABS_PATH_PATTERN, dotSegment: ABS_PATH_DOT_SEGMENT });
  });

  test('每个操作的参数都引用存在的规则', () => {
    for (const spec of Object.values(OPS)) {
      for (const rule of Object.values(spec)) expect(Object.hasOwn(RULES, rule)).toBe(true);
    }
  });
});
