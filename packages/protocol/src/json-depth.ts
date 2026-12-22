// JSON 值的嵌套深度检查（codec.ts 和 stream-frames.ts 共用）。

/**
 * 已解析的值嵌套（对象和数组）是否超过 limit 层：value 本身是对象或数组时算第 1 层。
 * 迭代实现，不会因深层嵌套栈溢出；查到超限立即返回，不遍历剩下的部分。
 * 中转端在编码 claude 的消息之前用它判断要不要换成占位事件（msg 放进帧后多 1 层，所以 limit 用 MAX_JSON_DEPTH - 1）。
 */
export function valueDepthExceeds(value: unknown, limit: number): boolean {
  const stack: Array<[unknown, number]> = [[value, 1]];
  while (stack.length > 0) {
    const [v, depth] = stack.pop()!;
    if (typeof v !== 'object' || v === null) continue;
    if (depth > limit) return true;
    for (const child of Array.isArray(v) ? v : Object.values(v)) {
      if (typeof child === 'object' && child !== null) stack.push([child, depth + 1]);
    }
  }
  return false;
}
