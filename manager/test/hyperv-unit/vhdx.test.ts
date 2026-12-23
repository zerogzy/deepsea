// 单元测试：读 VHDX 虚拟大小（manager/src/hyperv/vhdx.ts）。用按 MS-VHDX 布局手工拼的最小文件。
// 真实镜像在端到端测试里读（2026-12-24 对开发 VM 的 40 GiB 盘手工核对过一次：读出 40 GiB）。
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { makeTempDir } from '../../../packages/test-kit/src/index.ts';
import { guidAt, readVhdxVirtualSize } from '../../src/hyperv/vhdx.ts';

const KiB = 1024;
const MiB = 1024 * KiB;

/** GUID 字符串按 MS-VHDX 的字节序（前三段小端）写成 16 字节。 */
function guidBytes(guid: string): Buffer {
  const [a, b, c, d, e] = guid.split('-') as [string, string, string, string, string];
  return Buffer.concat([
    Buffer.from(a, 'hex').reverse(),
    Buffer.from(b, 'hex').reverse(),
    Buffer.from(c, 'hex').reverse(),
    Buffer.from(d, 'hex'),
    Buffer.from(e, 'hex'),
  ]);
}

interface FakeVhdx {
  size: bigint;
  /** 主区域表签名写坏，只有备份表是好的。 */
  breakPrimary?: boolean;
  /** 元数据表里不放虚拟大小那一项。 */
  noSize?: boolean;
}

function fakeVhdx({ size, breakPrimary = false, noSize = false }: FakeVhdx): Buffer {
  const buf = Buffer.alloc(2 * MiB);
  buf.write('vhdxfile', 0, 'latin1');
  const metaOffset = 1 * MiB;
  for (const off of [192 * KiB, 256 * KiB]) {
    buf.write(off === 192 * KiB && breakPrimary ? 'xxxx' : 'regi', off, 'latin1');
    buf.writeUInt32LE(2, off + 8);
    // 第一项：BAT 区域（随便一个 GUID），第二项：元数据区域
    guidBytes('2DC27766-F623-4200-9D64-115E9BFD4A08').copy(buf, off + 16);
    guidBytes('8B7CA206-4790-4B9A-B8FE-575F050F886E').copy(buf, off + 48);
    buf.writeBigUInt64LE(BigInt(metaOffset), off + 48 + 16);
    buf.writeUInt32LE(MiB, off + 48 + 24);
  }
  buf.write('metadata', metaOffset, 'latin1');
  buf.writeUInt16LE(noSize ? 1 : 2, metaOffset + 10);
  // 第一项：File Parameters；第二项：Virtual Disk Size，值放在元数据区域偏移 64 KiB 处
  guidBytes('CAA16737-FA36-4D43-B3B6-33F0AA44E76B').copy(buf, metaOffset + 32);
  if (!noSize) {
    guidBytes('2FA54224-CD1B-4876-B211-5DBED83BF4B8').copy(buf, metaOffset + 64);
    buf.writeUInt32LE(64 * KiB, metaOffset + 64 + 16);
    buf.writeUInt32LE(8, metaOffset + 64 + 20);
    buf.writeBigUInt64LE(size, metaOffset + 64 * KiB);
  }
  return buf;
}

function writeTemp(buf: Buffer): string {
  const file = path.join(makeTempDir('vhdx'), 'x.vhdx');
  writeFileSync(file, buf);
  return file;
}

describe('readVhdxVirtualSize', () => {
  test('读出元数据里的虚拟大小', () => {
    expect(readVhdxVirtualSize(writeTemp(fakeVhdx({ size: 20n * 1024n ** 3n })))).toBe(20 * 1024 ** 3);
  });

  test('主区域表坏了用备份表', () => {
    expect(readVhdxVirtualSize(writeTemp(fakeVhdx({ size: 4096n, breakPrimary: true })))).toBe(4096);
  });

  test('不是 VHDX 时抛错', () => {
    const buf = fakeVhdx({ size: 1n });
    buf.write('notvhdx!', 0, 'latin1');
    expect(() => readVhdxVirtualSize(writeTemp(buf))).toThrow(/not a vhdx/);
  });

  test('没有虚拟大小那一项时抛错', () => {
    expect(() => readVhdxVirtualSize(writeTemp(fakeVhdx({ size: 1n, noSize: true })))).toThrow(/no virtual disk size/);
  });

  test('文件被截断时抛错', () => {
    expect(() => readVhdxVirtualSize(writeTemp(fakeVhdx({ size: 1n }).subarray(0, 100 * KiB)))).toThrow(/truncated/);
  });

  test('GUID 的字节序', () => {
    expect(guidAt(guidBytes('2FA54224-CD1B-4876-B211-5DBED83BF4B8'), 0)).toBe('2FA54224-CD1B-4876-B211-5DBED83BF4B8');
  });
});
