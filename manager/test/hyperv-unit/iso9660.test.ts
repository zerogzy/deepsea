// 单元测试：ISO9660 加 Joliet 写入器（manager/src/hyperv/iso9660.ts，design.md 决策 4）。
// 场景测试在 manager/test/scenarios/vm-provisioning/seed-format.test.ts，读取器是那里独立写的 iso-reader.ts。
// 2026-12-24 另在开发 VM 上用 Linux 内核挂载核对过一次：blkid 报 LABEL="CIDATA"，长文件名和内容都对。
import { describe, expect, test } from 'vitest';
import { buildIso } from '../../src/hyperv/iso9660.ts';
import { readIso } from '../scenarios/vm-provisioning/iso-reader.ts';

const SECTOR = 2048;

function one(name: string, data: Uint8Array) {
  const img = buildIso({ volumeId: 'CIDATA', files: [{ name, data }] });
  return { img, iso: readIso(img) };
}

describe('buildIso 的参数检查', () => {
  test('文件名 64 个字符可以，65 个报错', () => {
    expect(one('a'.repeat(64), Buffer.from('x')).iso.files[0]!.name).toBe('a'.repeat(64));
    expect(() => one('a'.repeat(65), Buffer.from('x'))).toThrow(/longer than 64/);
  });

  test('名字重复（不分大小写）报错', () => {
    const files = [
      { name: 'user-data', data: Buffer.from('a') },
      { name: 'USER-DATA', data: Buffer.from('b') },
    ];
    expect(() => buildIso({ volumeId: 'CIDATA', files })).toThrow(/duplicate/);
  });

  test.each(['', 'a/b', 'a\\b', 'a;1', 'a\nb', '.', '..', 'a\u{1F600}'])('名字 %j 报错', (name) => {
    expect(() => one(name, Buffer.from('x'))).toThrow(/iso file #0/);
  });

  test.each(['', 'cidata', 'A-B', 'X'.repeat(33)])('卷标 %j 报错', (volumeId) => {
    expect(() => buildIso({ volumeId, files: [] })).toThrow(/volumeId/);
  });
});

describe('buildIso 的布局', () => {
  test('空文件', () => {
    const { iso } = one('empty', Buffer.alloc(0));
    expect(iso.files).toHaveLength(1);
    expect(iso.files[0]!.data.length).toBe(0);
  });

  test.each([2048, 2049, 1, 4095, 4096])('文件 %i 字节读回相同，镜像补满整个扇区', (n) => {
    const data = Buffer.alloc(n);
    for (let i = 0; i < n; i++) data[i] = (i * 7 + 3) & 0xff;
    const { img, iso } = one('f', data);
    expect(iso.files[0]!.data.equals(data)).toBe(true);
    expect(img.length % SECTOR).toBe(0);
  });

  test('卷空间大小字段等于实际扇区数', () => {
    const files = [
      { name: 'a', data: Buffer.alloc(5000, 1) },
      { name: 'b', data: Buffer.alloc(0) },
      { name: 'c', data: Buffer.alloc(2048, 2) },
    ];
    const img = buildIso({ volumeId: 'CIDATA', files });
    const iso = readIso(img);
    expect(iso.volumeSpaceSize).toBe(img.length / SECTOR);
    // 主卷描述符里的卷空间大小（偏移 80，小端）
    expect(img.readUInt32LE(16 * SECTOR + 80)).toBe(img.length / SECTOR);
    expect(img.readUInt32BE(16 * SECTOR + 84)).toBe(img.length / SECTOR);
  });

  test('文件多到根目录要占好几个扇区时仍能全部读回', () => {
    const files = Array.from({ length: 80 }, (_, i) => ({ name: `file-number-${String(i).padStart(3, '0')}-with-a-long-name`, data: Buffer.from(String(i)) }));
    const iso = readIso(buildIso({ volumeId: 'CIDATA', files }));
    expect(iso.files.map((f) => f.name).sort()).toEqual(files.map((f) => f.name).sort());
    for (const f of iso.files) expect(f.data.toString()).toBe(String(Number(f.name.slice(12, 15))));
  });

  test('主树的 8.3 名字在重名时改成 ~N，且互不相同', () => {
    const files = ['network-config-a', 'network-config-b', 'network-config-c'].map((name) => ({ name, data: Buffer.from(name) }));
    const iso = readIso(buildIso({ volumeId: 'CIDATA', files }));
    expect(new Set(iso.primaryNames).size).toBe(3);
  });

  test('同样的输入和时间得到同样的字节', () => {
    const date = new Date('2026-12-24T00:00:00Z');
    const files = [{ name: 'x', data: Buffer.from('1') }];
    expect(buildIso({ volumeId: 'CIDATA', files, date }).equals(buildIso({ volumeId: 'CIDATA', files, date }))).toBe(true);
  });
});
