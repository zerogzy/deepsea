// 远端给的文件名能不能用作本地文件名（p1b-files-and-streams design.md 决策 11、12）。
// 威胁：被攻破的 VM 给出 con、a:b、x. 这样的名字，在 Windows 上打开设备、写进隐藏的数据流，或者留下资源管理器删不掉的文件。
//
// 摘自 orca src/main/filesystem/windows-entry-name.ts @ cb8c17e9（MIT）的 isWindowsUnusableEntryName 和
// WINDOWS_RESERVED_DEVICE_NAME。
// 改动：
// - 不看当前平台（原来只在路径分隔符是 '\' 时判断），一律按 Windows 规则：使用端以 Windows 为主，在 Linux 上开发和
//   测试时规则也要一样；去掉 WSL UNC 路径的例外；参数是单个文件名，不取 basename；
// - 另外拒绝空名字、'.'、'..'、含 '/' 或 '\' 的、含 U+0000 到 U+001F 的、按 UTF-8 超过 255 字节的。

/** 设备名带扩展名、尾随空格和点、冒号（数据流）时仍是设备；com、lpt 后面的上标数字也算。 */
const WINDOWS_RESERVED_DEVICE_NAME = /^(?:con|prn|aux|nul|conin\$|conout\$|clock\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:[.:]|$)/i;

/** 本地文件名按 UTF-8 的字节数上限（常见文件系统的单个名字上限）。 */
const MAX_NAME_BYTES = 255;

/** name 是单个文件名（不是路径）。能安全地用作本地文件名时返回 true。 */
export function isUsableLocalName(name: string): boolean {
  if (name === '' || name === '.' || name === '..') return false;
  // 路径分隔符和控制字符
  if (/[/\\\u0000-\u001f]/.test(name)) return false;
  if (Buffer.byteLength(name, 'utf8') > MAX_NAME_BYTES) return false;
  // 一次锚定匹配：用正则去掉结尾的点和空格在长串上是平方复杂度（orca 原注释）
  if (WINDOWS_RESERVED_DEVICE_NAME.test(name)) return false;
  // 结尾的点和空格会被 Windows 去掉，':' 会写进隐藏的数据流
  return !/[. ]$|[<>:"|?*]/.test(name);
}
