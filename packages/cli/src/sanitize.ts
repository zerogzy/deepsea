// 终端输出的过滤（design.md 决策 14「终端输出的过滤」）。服务端给的字符串可能来自被攻破的 VM 或被提示注入的
// claude，原样写到终端能伪造 `deepsea:` 提示行，或者用 ESC 序列改剪贴板（OSC 52）、清屏、改窗口标题。
// 控制字符指 C0（U+0000–U+001F）、DEL（U+007F）和 C1（U+0080–U+009F）。
// 另外（p1a design.md 决策 10「显示内容的过滤」）：双向控制字符能把显示的内容倒过来排，提示行和正文都去掉；
// 其他不可见的字符（格式字符、行段分隔符、默认可忽略的字符、显示成空白的韩文填充符）能让提示行看起来不止一行
// 或藏起内容，提示行去掉，正文保留（零宽连接符、变体选择符是组合 emoji 的一部分）。

// eslint-disable-next-line no-control-regex
const ALL_CONTROLS = /[\u0000-\u001f\u007f-\u009f]/g;
// eslint-disable-next-line no-control-regex
const CONTROLS_EXCEPT_NEWLINE_TAB = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
/** 双向控制字符：U+061C、U+200E、U+200F、U+202A–U+202E、U+2066–U+2069。 */
const BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
/**
 * 不可见的字符：格式字符（Cf，含双向控制、零宽、U+2060–U+2064、软连字符、标签字符）、行段分隔符（Zl、Zp）、
 * 默认可忽略的字符（如 U+034F、U+180E、变体选择符）和显示成空白的韩文填充符。
 */
export const INVISIBLE = /[\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u115f\u1160\u3164\uffa0]/gu;

/** 写进 `deepsea:` 提示行的服务端字符串：去掉所有控制字符（含换行）和不可见的字符，保证提示只占一行。 */
export function cleanLine(text: string): string {
  return text.replace(ALL_CONTROLS, '').replace(INVISIBLE, '');
}

/** 多行正文（回复文字、计划）：去掉 `\n`、`\t` 以外的控制字符（含 `\r`、ESC）和双向控制字符。 */
export function cleanText(text: string): string {
  return text.replace(CONTROLS_EXCEPT_NEWLINE_TAB, '').replace(BIDI, '');
}

const INVISIBLE_ONE = new RegExp(INVISIBLE.source, 'u');

/**
 * ls 输出的名字（p1b design.md 决策 14）：控制字符写成 `\xhh`，双向控制字符和其他不可见的字符写成 `\u{hhhh}`，
 * 反斜杠写成 `\\`，其余原样。转义后只占一行，也看得出名字里有什么。
 */
export function escapeName(name: string): string {
  let out = '';
  for (const ch of name) {
    const cp = ch.codePointAt(0)!;
    if (ch === '\\') out += '\\\\';
    else if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) out += `\\x${cp.toString(16).padStart(2, '0')}`;
    else if (INVISIBLE_ONE.test(ch)) out += `\\u{${cp.toString(16).padStart(4, '0')}}`;
    else out += ch;
  }
  return out;
}
