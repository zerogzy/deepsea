// 回复里的图片（p2-manager design.md 决策 17、tasks.md 18.7）：渲染层的 renderMarkdown 在页面里直接调用。
// 规格场景（主进程记下的网络请求）在 scenarios/desktop-client/isolation.ui.test.ts；这里测各种图片地址的处理：
// - Markdown 图片和 HTML <img>，http(s) 的：换成指向它的链接，文字是"[图片] <alt>"；
// - data: 图片：保留成图片；
// - 本机 file: 图片：不换成链接、不换成文字（DOMPurify 本来就去掉 file: 的 src，这里只断言没被当成远程图片）；
// - file://主机/…（UNC）、协议相对地址、别的协议：不给链接，也不留指向那里的图片（UNC 的 src 由 DOMPurify 去掉，
//   其余的只留文字）。
import { expect, test } from 'vitest';
import { launchMoor } from '../ui-kit/index.ts';
import type { MoorApp } from '../ui-kit/index.ts';

interface Rendered {
  html: string;
  links: Array<{ href: string | null; text: string; target: string | null; rel: string | null; testid: string | null }>;
  imgs: Array<{ src: string | null; alt: string | null }>;
  text: string;
}

function render(moor: MoorApp, md: string): Promise<Rendered> {
  // 测试的 tsconfig 没有 DOM 类型：页面里的元素按用到的几个成员写结构类型
  interface El {
    innerHTML: string;
    textContent: string | null;
    getAttribute(name: string): string | null;
    querySelectorAll(sel: string): Iterable<El>;
  }
  return moor.window.evaluate((text) => {
    const fn = (globalThis as unknown as { renderMarkdown: (t: string) => El }).renderMarkdown;
    const div = fn(text);
    return {
      html: div.innerHTML,
      links: [...div.querySelectorAll('a')].map((a) => ({
        href: a.getAttribute('href'),
        text: a.textContent ?? '',
        target: a.getAttribute('target'),
        rel: a.getAttribute('rel'),
        testid: a.getAttribute('data-testid'),
      })),
      imgs: [...div.querySelectorAll('img')].map((i) => ({ src: i.getAttribute('src'), alt: i.getAttribute('alt') })),
      text: div.textContent ?? '',
    };
  }, md);
}

test('回复里的图片：http(s) 换成链接，data: 保留，本机 file: 不当远程图片，其他地址只留文字', async () => {
  const moor = await launchMoor();
  try {
    const md = await render(moor, '![示意图](https://example.invalid/a.png)');
    expect(md.imgs).toEqual([]);
    expect(md.links).toEqual([{ href: 'https://example.invalid/a.png', text: '[图片] 示意图', target: '_blank', rel: 'noopener noreferrer', testid: 'message-link' }]);

    const html = await render(moor, 'x <img src="http://example.invalid/b.png" alt="b"> <img src="https://example.invalid/c.png">');
    expect(html.imgs).toEqual([]);
    expect(html.links.map((l) => [l.href, l.text])).toEqual([
      ['http://example.invalid/b.png', '[图片] b'],
      ['https://example.invalid/c.png', '[图片]'],
    ]);

    const data = await render(moor, '![点](data:image/png;base64,iVBORw0KGgo=)');
    expect(data.links).toEqual([]);
    expect(data.imgs).toEqual([{ src: 'data:image/png;base64,iVBORw0KGgo=', alt: '点' }]);

    const local = await render(moor, '![本机](file:///C:/moor-test/a.png)');
    expect(local.links).toEqual([]);
    expect(local.imgs).toHaveLength(1);
    expect(local.text).not.toContain('[图片]');

    for (const src of ['file://moor-test-host/share/a.png', '//example.invalid/d.png', 'ftp://example.invalid/e.png']) {
      const other = await render(moor, `<img src="${src}" alt="o">`);
      expect(other.links, src).toEqual([]);
      expect(other.imgs.filter((i) => i.src !== null && i.src.includes('example.invalid')), src).toEqual([]);
      expect(other.html, src).not.toContain('moor-test-host');
    }
  } finally {
    await moor.close();
  }
});
