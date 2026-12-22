// 远端给的文件名能不能用作本地文件名（p1b-files-and-streams design.md 决策 11、12）。
// 威胁：被攻破的 VM 给出 con、a:b、x. 这样的名字，在 Windows 上打开设备、写进隐藏的数据流，或者留下资源管理器删不掉的文件。
// 规则（任务 9.4 按 orca src/main/filesystem/windows-entry-name.ts 的 isWindowsUnusableEntryName 摘用）：
// - 不看当前平台，一律按 Windows 规则：保留设备名（带扩展名、尾随空格和点、上标数字的也算）、以点或空格结尾、
//   含 <>:"|?* 的不能用；
// - 另外拒绝空名字、'.'、'..'、含 '/' 或 '\' 的、含 U+0000 到 U+001F 的、按 UTF-8 超过 255 字节的。

/** name 是单个文件名（不是路径）。能安全地用作本地文件名时返回 true。 */
export function isUsableLocalName(name: string): boolean {
  void name;
  throw new Error('not implemented');
}
