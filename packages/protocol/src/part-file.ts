// 上传、下载的临时文件名（p1b design.md 决策 6、14）：`.<名字>.deepsea-<8 位十六进制>.part`，和目标在同一目录。
// 中转端的上传和命令行的下载共用，规则一致。

/** 常见文件系统（ext4、NTFS）单个名字的上限，按 UTF-8 字节算。 */
export const FILE_NAME_MAX_BYTES = 255;

const encoder = new TextEncoder();

/**
 * 临时文件名。按 UTF-8 不超过 FILE_NAME_MAX_BYTES：名字太长时只取开头一段（按字符截，不切断 UTF-8 编码），
 * 免得合法的目标名因为临时文件名超长而建不出来。random 是 8 位十六进制。
 */
export function partFileName(name: string, random: string): string {
  const suffix = `.deepsea-${random}.part`;
  const room = FILE_NAME_MAX_BYTES - 1 - encoder.encode(suffix).length;
  let head = '';
  let used = 0;
  for (const ch of name) {
    const n = encoder.encode(ch).length;
    if (used + n > room) break;
    head += ch;
    used += n;
  }
  return `.${head}${suffix}`;
}
