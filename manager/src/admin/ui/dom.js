// 后台网页放数据的唯一入口（p2-manager design.md 决策 7「网页」）：数据一律经 textContent 进页面，不用 innerHTML。
// 审计正文、VM 名、健康信息都可能来自子账号，当 HTML 解析会让子账号在管理员的页面里跑脚本。
import { isSignInLink } from './link-check.js';

/**
 * 建一个元素。attrs 里：
 * - testid → data-testid；id → data-id（列表行的对象 ID）；
 * - class、type、name、value、placeholder、for、title、min、max、step、required、disabled、hidden、selected、autocomplete；
 * - on → { 事件名: 处理函数 }。
 * 不认 href、src、style 和 on* 属性：链接只能经 linkTo 建（要先校验）。
 * children 是字符串（作为文本节点）、数字、元素、null/undefined/false（跳过）或它们的数组。
 */
export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'testid') node.dataset.testid = String(value);
    else if (key === 'id') node.dataset.id = String(value);
    else if (key === 'class') node.className = String(value);
    else if (key === 'on') for (const [ev, fn] of Object.entries(value)) node.addEventListener(ev, fn);
    else if (key === 'value') node.value = String(value);
    else if (ALLOWED_ATTRS.has(key)) node.setAttribute(key, value === true ? '' : String(value));
    else throw new Error(`el: 不支持的属性 ${key}`);
  }
  append(node, children);
  return node;
}

const ALLOWED_ATTRS = new Set([
  'type',
  'name',
  'placeholder',
  'for',
  'title',
  'min',
  'max',
  'step',
  'required',
  'disabled',
  'hidden',
  'selected',
  'autocomplete',
  'colspan',
  'rowspan',
  'maxlength',
  'download',
]);

/** 页面自己的固定链接（同源、不来自数据）。 */
const FIXED_LINKS = new Set(['/admin/api/ca.crt', '/admin/api/client-package/download']);

/**
 * 建一个 <a>：href 只能是固定链接，或通过 isSignInLink 校验的授权链接（design.md 决策 12 的规则）。
 * 授权链接在新窗口打开，带 rel="noopener noreferrer"。校验不过时抛错，由调用方改成只显示文字。
 */
export function linkTo(href, attrs = {}, ...children) {
  const fixed = FIXED_LINKS.has(href);
  if (!fixed && !isSignInLink(href)) throw new Error('linkTo: 链接没有通过校验');
  const a = el('a', attrs, ...children);
  a.setAttribute('href', href);
  if (!fixed) {
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noopener noreferrer');
  }
  return a;
}

/** 把 children 追加到 node：字符串和数字作为文本节点。 */
export function append(node, children) {
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false) continue;
    node.append(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
  }
  return node;
}

/** 清空 node 再放进 children。 */
export function replace(node, ...children) {
  node.replaceChildren();
  return append(node, children);
}

/** 设一个元素的文字（textContent）。 */
export function setText(node, text) {
  node.textContent = text === undefined || text === null ? '' : String(text);
  return node;
}
