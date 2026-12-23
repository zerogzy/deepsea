// 镜像的输入哈希（p3a-vm-infra design.md 决策 7「输入和缓存」）。
//
// 每项输入是（名字、SHA-256）。按名字排序后，每项写成 `<名字>\0<sha256>\n` 拼起来再求 SHA-256，取前 16 位十六进制。
// 名字重复或为空、sha256 不是 64 位小写十六进制时抛错。
import { createHash } from 'node:crypto';

export interface HashInput {
  name: string;
  sha256: string;
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export function inputHash(inputs: readonly HashInput[]): string {
  const seen = new Set<string>();
  for (const { name, sha256 } of inputs) {
    if (name === '' || name.includes('\0') || name.includes('\n')) throw new Error(`bad input name: ${JSON.stringify(name)}`);
    if (seen.has(name)) throw new Error(`duplicate input name: ${name}`);
    if (!SHA256_PATTERN.test(sha256)) throw new Error(`bad sha256 for input ${name}`);
    seen.add(name);
  }
  const sorted = [...inputs].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return sha256Hex(sorted.map((i) => `${i.name}\0${i.sha256}\n`).join('')).slice(0, 16);
}
