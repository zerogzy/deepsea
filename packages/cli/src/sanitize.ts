// 终端输出的过滤（design.md 决策 14「终端输出的过滤」）。服务端给的字符串可能来自被攻破的 VM 或被提示注入的
// claude，原样写到终端能伪造 `moor:` 提示行，或者用 ESC 序列改剪贴板（OSC 52）、清屏、改窗口标题。
// 控制字符指 C0（U+0000–U+001F）、DEL（U+007F）和 C1（U+0080–U+009F）。

// eslint-disable-next-line no-control-regex
const ALL_CONTROLS = /[\u0000-\u001f\u007f-\u009f]/g;
// eslint-disable-next-line no-control-regex
const CONTROLS_EXCEPT_NEWLINE_TAB = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/** 写进 `moor:` 提示行的服务端字符串：去掉所有控制字符（含换行），保证提示只占一行。 */
export function cleanLine(text: string): string {
  return text.replace(ALL_CONTROLS, '');
}

/** 回复文字：去掉 `\n`、`\t` 以外的控制字符（含 `\r`、ESC）。 */
export function cleanText(text: string): string {
  return text.replace(CONTROLS_EXCEPT_NEWLINE_TAB, '');
}
