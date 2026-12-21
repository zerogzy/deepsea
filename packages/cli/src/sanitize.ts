// 终端输出的过滤（design.md 决策 14「终端输出的过滤」）。服务端给的字符串可能来自被攻破的 VM 或被提示注入的
// claude，原样写到终端能伪造 `moor:` 提示行，或者用 ESC 序列改剪贴板（OSC 52）、清屏、改窗口标题。
// 控制字符指 C0（U+0000–U+001F）、DEL（U+007F）和 C1（U+0080–U+009F）。
// 另外（p1a design.md 决策 10「显示内容的过滤」）：双向控制字符能把显示的内容倒过来排，提示行和正文都去掉；
// 零宽字符和行、段分隔符能让提示行看起来不止一行或藏起内容，提示行去掉，正文保留零宽连接符（组合 emoji 要用）。

// eslint-disable-next-line no-control-regex
const ALL_CONTROLS = /[\u0000-\u001f\u007f-\u009f]/g;
// eslint-disable-next-line no-control-regex
const CONTROLS_EXCEPT_NEWLINE_TAB = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
/** 双向控制字符：U+061C、U+200E、U+200F、U+202A–U+202E、U+2066–U+2069。 */
const BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
/** 零宽字符（U+200B–U+200D、U+FEFF）和行、段分隔符（U+2028、U+2029）。 */
const INVISIBLE_IN_LINE = /[\u200b-\u200d\ufeff\u2028\u2029]/g;

/** 写进 `moor:` 提示行的服务端字符串：去掉所有控制字符（含换行）、双向控制、零宽和分隔符字符，保证提示只占一行。 */
export function cleanLine(text: string): string {
  return text.replace(ALL_CONTROLS, '').replace(BIDI, '').replace(INVISIBLE_IN_LINE, '');
}

/** 多行正文（回复文字、计划、参数）：去掉 `\n`、`\t` 以外的控制字符（含 `\r`、ESC）和双向控制字符。 */
export function cleanText(text: string): string {
  return text.replace(CONTROLS_EXCEPT_NEWLINE_TAB, '').replace(BIDI, '');
}
