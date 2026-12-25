// 场景测试：vm-provisioning / seed 的格式
// 依据：openspec/changes/p3a-vm-infra/specs/vm-provisioning/spec.md「seed 的格式」；design.md 决策 4。
// 用 ./iso-reader.ts（按 ECMA-119 和 Joliet 规范独立写的读取器）解析 buildIso 的产物。
// 「cloud-init 认得它」要真实 VM，不在这里。
import { describe, expect, test } from 'vitest';
import { buildIso } from '../../../src/hyperv/iso9660.ts';
import { readIso } from './iso-reader.ts';

// ---------------------------------------------------------------------------
// 读取器自检用的手工镜像：不依赖 buildIso，按规范逐字节拼出来。
// 布局：0–15 系统区，16 主卷描述符，17 Joliet 描述符，18 结束符，19 主树根目录，20 Joliet 根目录，21 起文件数据。
// 不写路径表（读取器不读）。

const BS = 2048;

function both32(n: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeUInt32LE(n, 0);
  b.writeUInt32BE(n, 4);
  return b;
}

function both16(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt16LE(n, 0);
  b.writeUInt16BE(n, 2);
  return b;
}

function dirRecord(lba: number, size: number, flags: number, ident: Buffer): Buffer {
  const len = 33 + ident.length + (ident.length % 2 === 0 ? 1 : 0); // 标识符长度为偶数时补一个填充字节
  const r = Buffer.alloc(len);
  r[0] = len;
  both32(lba).copy(r, 2);
  both32(size).copy(r, 10);
  r[25] = flags;
  both16(1).copy(r, 28);
  r[32] = ident.length;
  ident.copy(r, 33);
  return r;
}

function ucs2be(s: string): Buffer {
  const b = Buffer.from(s, 'utf16le');
  b.swap16();
  return b;
}

interface HandOptions {
  signature?: string;
  joliet?: boolean;
  terminator?: boolean;
  /** 把 Joliet 根目录里第一个文件记录推到第二个扇区开头（前一个扇区末尾补 0）。 */
  splitDir?: boolean;
  breakBothEndian?: boolean;
}

function handIso(files: { joliet: string; primary: string; data: Buffer }[], o: HandOptions = {}): Buffer {
  const dirSectors = o.splitDir ? 2 : 1;
  const pRootLba = 19;
  const jRootLba = 19 + dirSectors;
  let next = jRootLba + dirSectors;
  const placed = files.map((f) => {
    const lba = next;
    next += Math.max(1, Math.ceil(f.data.length / BS));
    return { ...f, lba };
  });
  const total = next;
  const img = Buffer.alloc(total * BS);

  const vd = (sector: number, type: number): number => {
    const off = sector * BS;
    img[off] = type;
    img.write(o.signature ?? 'CD001', off + 1, 'latin1');
    img[off + 6] = 1;
    return off;
  };
  const fillVd = (off: number, rootLba: number) => {
    img.fill(0x20, off + 40, off + 72);
    img.write('HANDMADE', off + 40, 'latin1');
    (o.breakBothEndian ? Buffer.from([1, 0, 0, 0, 0, 0, 0, 2]) : both32(total)).copy(img, off + 80);
    both16(1).copy(img, off + 120);
    both16(1).copy(img, off + 124);
    both16(BS).copy(img, off + 128);
    dirRecord(rootLba, dirSectors * BS, 0x02, Buffer.from([0])).copy(img, off + 156);
  };

  fillVd(vd(16, 1), pRootLba);
  if (o.joliet !== false) {
    const off = vd(17, 2);
    fillVd(off, jRootLba);
    img.write('%/E', off + 88, 'latin1');
  } else {
    vd(17, 2); // 补充卷描述符，但没有 Joliet 转义序列
  }
  if (o.terminator !== false) vd(18, 255);
  else vd(18, 2); // 没有结束符：后面的扇区签名不对，读取器应当报错

  const writeDir = (lba: number, entries: Buffer[], split: boolean) => {
    let off = lba * BS;
    dirRecord(lba, dirSectors * BS, 0x02, Buffer.from([0])).copy(img, off);
    off += img[off]!;
    const parent = dirRecord(lba, dirSectors * BS, 0x02, Buffer.from([1]));
    parent.copy(img, off);
    off += parent.length;
    if (split) off = (lba + 1) * BS;
    for (const e of entries) {
      e.copy(img, off);
      off += e.length;
    }
  };
  writeDir(pRootLba, placed.map((f) => dirRecord(f.lba, f.data.length, 0, Buffer.from(`${f.primary};1`, 'latin1'))), false);
  writeDir(jRootLba, placed.map((f) => dirRecord(f.lba, f.data.length, 0, ucs2be(`${f.joliet};1`))), !!o.splitDir);
  for (const f of placed) f.data.copy(img, f.lba * BS);
  return img;
}

const HAND_FILES = [
  { joliet: 'user-data', primary: 'USER_DAT.', data: Buffer.from('#cloud-config\nhostname: 测试\n', 'utf8') },
  { joliet: 'network-config', primary: 'NETWORK_.', data: Buffer.alloc(5000, 7) },
];

describe('iso-reader 自检（手工按规范拼的镜像）', () => {
  test('读出卷标、块大小、两棵树的名字和内容', () => {
    const img = handIso(HAND_FILES);
    const iso = readIso(img);
    expect(iso.volumeId).toBe('HANDMADE');
    expect(iso.blockSize).toBe(2048);
    expect(iso.volumeSpaceSize).toBe(img.length / 2048);
    expect(iso.jolietEscape).toBe('%/E');
    expect(iso.files.map((f) => f.name)).toEqual(['user-data', 'network-config']);
    expect(iso.primaryNames).toEqual(['USER_DAT.', 'NETWORK_.']);
    expect(iso.files[0]!.data.equals(HAND_FILES[0]!.data)).toBe(true);
    expect(iso.files[1]!.data.equals(HAND_FILES[1]!.data)).toBe(true);
  });

  test('目录记录在扇区末尾补 0 时跳到下一个扇区继续读', () => {
    const iso = readIso(handIso(HAND_FILES, { splitDir: true }));
    expect(iso.files.map((f) => f.name)).toEqual(['user-data', 'network-config']);
  });

  test('签名不是 CD001 抛错', () => {
    expect(() => readIso(handIso(HAND_FILES, { signature: 'CD002' }))).toThrow(/CD001/);
  });

  test('全 0 的 buffer 抛错', () => {
    expect(() => readIso(Buffer.alloc(40 * 2048))).toThrow(/CD001/);
  });

  test('太短的 buffer 抛错', () => {
    expect(() => readIso(Buffer.alloc(100))).toThrow(/越过镜像末尾/);
  });

  test('没有 Joliet 描述符抛错', () => {
    expect(() => readIso(handIso(HAND_FILES, { joliet: false }))).toThrow(/Joliet/);
  });

  test('没有卷描述符结束符抛错', () => {
    expect(() => readIso(handIso(HAND_FILES, { terminator: false }))).toThrow();
  });

  test('双字节序字段两半不一致抛错', () => {
    expect(() => readIso(handIso(HAND_FILES, { breakBothEndian: true }))).toThrow(/不一致/);
  });
});

// ---------------------------------------------------------------------------

/** 两棵树指向同一批区段：文件数相同，(区段位置, 长度) 一一对应。 */
function expectTreesAgree(iso: ReturnType<typeof readIso>): void {
  expect(iso.primary.length).toBe(iso.files.length);
  const key = (e: { lba: number; size: number }) => `${e.lba}:${e.size}`;
  expect(iso.primary.map(key).sort()).toEqual(iso.files.map(key).sort());
}

/** 主树的名字是 ISO9660 第 1 级的 8.3 d-字符名（版本号已由读取器去掉）。 */
const LEVEL1_NAME = /^[A-Z0-9_]{1,8}\.[A-Z0-9_]{0,3}$/;

describe('vm-provisioning / seed 的格式 / 读回文件名和内容', () => {
  const userData = Buffer.from(
    [
      '#cloud-config',
      'hostname: deepsea-vm-测试',
      'users:',
      '  - name: deepsea',
      '    sudo: "ALL=(ALL) NOPASSWD:ALL"',
      'write_files:',
      '  - path: /etc/deepsea/agent.json',
      '    content: |',
      '      {"managerUrl":"wss://deepsea-manager:8443/agent","备注":"中文 UTF-8"}',
      '',
    ].join('\n'),
    'utf8',
  );
  const metaData = Buffer.from('instance-id: deepsea-test-0001\nlocal-hostname: deepsea-vm-测试\n', 'utf8');
  // 长度不是 2048 的整数倍，且跨好几个扇区
  const networkConfig = Buffer.concat([
    Buffer.from('version: 2\nethernets:\n  eth0:\n    addresses: [10.100.0.10/24]\n', 'utf8'),
    Buffer.from('# 填充行\n'.repeat(700), 'utf8'),
  ]);

  test('卷标是 CIDATA，三个文件名原样读出，内容逐字节相同', () => {
    expect(networkConfig.length % 2048).not.toBe(0);
    expect(userData.length % 2048).not.toBe(0);

    const img = buildIso({
      volumeId: 'CIDATA',
      files: [
        { name: 'user-data', data: userData },
        { name: 'meta-data', data: metaData },
        { name: 'network-config', data: networkConfig },
      ],
    });
    const iso = readIso(img);

    expect(iso.volumeId).toBe('CIDATA');
    expect(iso.blockSize).toBe(2048);
    expect(iso.volumeSpaceSize * iso.blockSize).toBe(img.length);

    const byName = new Map(iso.files.map((f) => [f.name, f]));
    expect([...byName.keys()].sort()).toEqual(['meta-data', 'network-config', 'user-data']);
    expect(iso.files.length).toBe(3);
    expect(byName.get('user-data')!.data.equals(userData)).toBe(true);
    expect(byName.get('meta-data')!.data.equals(metaData)).toBe(true);
    expect(byName.get('network-config')!.data.equals(networkConfig)).toBe(true);

    expectTreesAgree(iso);
    for (const n of iso.primaryNames) expect(n).toMatch(LEVEL1_NAME);
    expect(new Set(iso.primaryNames).size).toBe(iso.primaryNames.length);
  });
});

describe('vm-provisioning / seed 的格式 / 几 MB 的文件', () => {
  test('30 MiB 的文件读出的内容逐字节相同', () => {
    const size = 30 * 1024 * 1024;
    const big = Buffer.alloc(size);
    // xorshift32 伪随机填充，不是全 0
    let x = 0x12345678;
    for (let i = 0; i < size; i += 4) {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      big.writeUInt32LE(x >>> 0, i);
    }

    const img = buildIso({ volumeId: 'CIDATA', files: [{ name: 'node-package.tar.xz', data: big }] });
    const iso = readIso(img);

    expect(iso.files.map((f) => f.name)).toEqual(['node-package.tar.xz']);
    const got = iso.files[0]!.data;
    expect(got.length).toBe(size);
    // 只比布尔值，失败时不打印 30 MiB
    expect(got.equals(big)).toBe(true);
    expectTreesAgree(iso);
  });
});
