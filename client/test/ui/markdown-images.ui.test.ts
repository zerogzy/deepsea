// 回复里的图片（p2-manager design.md 决策 17、tasks.md 18.7）：渲染层的 renderMarkdown 在页面里直接调用。
// 规格场景（主进程记下的网络请求）在 scenarios/desktop-client/isolation.ui.test.ts；这里测各种图片地址的处理：
// - Markdown 图片和 HTML <img>，http(s) 的：换成指向它的链接，文字是"[图片] <alt>"；
// - data: 图片：保留成图片；
// - 本机 file: 图片：不换成链接、不换成文字（DOMPurify 本来就去掉 file: 的 src，这里只断言没被当成远程图片）；
// - file://主机/…（UNC）、协议相对地址、别的协议：不给链接，也不留指向那里的图片（UNC 的 src 由 DOMPurify 去掉，
//   其余的只留文字）。
import { expect, test } from 'vitest';
import { launchDeepSea } from '../ui-kit/index.ts';
import type { DeepSeaApp } from '../ui-kit/index.ts';

interface Rendered {
  html: string;
  links: Array<{ href: string | null; text: string; target: string | null; rel: string | null; testid: string | null }>;
  imgs: Array<{ src: string | null; alt: string | null }>;
  text: string;
}

function render(deepsea: DeepSeaApp, md: string): Promise<Rendered> {
  // 测试的 tsconfig 没有 DOM 类型：页面里的元素按用到的几个成员写结构类型
  interface El {
    innerHTML: string;
    textContent: string | null;
    getAttribute(name: string): string | null;
    querySelectorAll(sel: string): Iterable<El>;
  }
  return deepsea.window.evaluate((text) => {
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
  const deepsea = await launchDeepSea();
  try {
    const md = await render(deepsea, '![示意图](https://example.invalid/a.png)');
    expect(md.imgs).toEqual([]);
    expect(md.links).toEqual([{ href: 'https://example.invalid/a.png', text: '[图片] 示意图', target: '_blank', rel: 'noopener noreferrer', testid: 'message-link' }]);

    const html = await render(deepsea, 'x <img src="http://example.invalid/b.png" alt="b"> <img src="https://example.invalid/c.png">');
    expect(html.imgs).toEqual([]);
    expect(html.links.map((l) => [l.href, l.text])).toEqual([
      ['http://example.invalid/b.png', '[图片] b'],
      ['https://example.invalid/c.png', '[图片]'],
    ]);

    const data = await render(deepsea, '![点](data:image/png;base64,iVBORw0KGgo=)');
    expect(data.links).toEqual([]);
    expect(data.imgs).toEqual([{ src: 'data:image/png;base64,iVBORw0KGgo=', alt: '点' }]);

    const local = await render(deepsea, '![本机](file:///C:/deepsea-test/a.png)');
    expect(local.links).toEqual([]);
    expect(local.imgs).toHaveLength(1);
    expect(local.text).not.toContain('[图片]');

    for (const src of ['file://deepsea-test-host/share/a.png', '//example.invalid/d.png', 'ftp://example.invalid/e.png']) {
      const other = await render(deepsea, `<img src="${src}" alt="o">`);
      expect(other.links, src).toEqual([]);
      expect(other.imgs.filter((i) => i.src !== null && i.src.includes('example.invalid')), src).toEqual([]);
      expect(other.html, src).not.toContain('deepsea-test-host');
    }
  } finally {
    await deepsea.close();
  }
});

// 第 1 轮审查 D2：img 的 src 之外，还有几种写法能让回复引用 file://主机/ 这类地址（CSP 的 img-src、media-src 都放行 file:）。
// 这些属性和标签都要去掉；渲染时（renderMarkdown 在真实文档里建元素，图片、媒体会立即开始加载）主进程也记不到发往那里的请求。
// 对照：页面里直接建的本机 file: 图片（应用自己的图标）会被记录器记下，说明 file: 的请求记得到。
const FORBIDDEN_ATTRS = ['style', 'srcset', 'background', 'poster'];
const FORBIDDEN_TAGS = ['video', 'audio', 'source', 'picture', 'input', 'svg', 'math'];
const UNC = 'file://deepsea-test-host/share';
/** 对照用的本机图片：应用自己的图标（renderer/img 下），地址后面加上 CONTROL_MARK 好在记录里认出来。 */
const CONTROL_IMG = 'deepsea-icon.png';
const CONTROL_MARK = 'deepsea-test-markdown-images';
/** 等对照请求出现在记录里的期限。 */
const REQUEST_WAIT_MS = 10_000;

test('回复里的图片（D2）：style、srcset、background、poster 属性和 video、audio、source、picture、input、svg、math 标签都去掉，不发出 file://主机/ 的请求', async () => {
  const deepsea = await launchDeepSea();
  try {
    await deepsea.app.evaluate(({ BrowserWindow }) => {
      const g = globalThis as { __deepseaTestRequests?: string[] };
      g.__deepseaTestRequests = [];
      BrowserWindow.getAllWindows()[0]!.webContents.session.webRequest.onBeforeRequest((details, callback) => {
        g.__deepseaTestRequests!.push(details.url);
        callback({});
      });
    });
    const samples = [
      `<span style="background-image:url(${UNC}/s.png)">s</span>`,
      `<p style="background:url('${UNC}/p.png')">p</p>`,
      `<img src="data:image/png;base64,iVBORw0KGgo=" srcset="${UNC}/set.png 2x" alt="set">`,
      `<table background="${UNC}/t.png"><tr><td background="${UNC}/td.png">t</td></tr></table>`,
      `<video poster="${UNC}/poster.png" src="${UNC}/v.mp4"></video>`,
      `<video><source src="${UNC}/v2.mp4" type="video/mp4"></video>`,
      `<audio src="${UNC}/a.mp3" autoplay></audio>`,
      `<picture><source srcset="${UNC}/pic.png"><img src="data:image/png;base64,iVBORw0KGgo=" alt="pic"></picture>`,
      `<input type="image" src="${UNC}/i.png" alt="i">`,
      // 相对地址 //主机/：DOMPurify 的地址检查放行（不带协议），页面是 file: 时解析成 file://主机/
      `<svg width="10" height="10"><image href="//deepsea-test-host/share/rel.png" width="10" height="10"/></svg>`,
      `<svg width="10" height="10"><image href="${UNC}/svg.png" width="10" height="10"/></svg>`,
      `<svg><use href="${UNC}/u.svg#a"/></svg>`,
      `<math><mi>m</mi></math>`,
    ];
    for (const sample of samples) {
      const r = await render(deepsea, `x ${sample} y`);
      expect(r.html, sample).not.toContain('deepsea-test-host');
      const found = await deepsea.window.evaluate(
        ({ html, attrs, tags }) => {
          interface Node { querySelectorAll(sel: string): ArrayLike<unknown>; innerHTML: string }
          const doc = (globalThis as unknown as { document: { createElement(t: string): Node } }).document;
          // 只用 template 解析（惰性文档，不加载资源），数出不该有的属性和标签
          const t = doc.createElement('template') as unknown as Node & { content: Node };
          t.innerHTML = html;
          return [...attrs.filter((a) => t.content.querySelectorAll(`[${a}]`).length > 0), ...tags.filter((g) => t.content.querySelectorAll(g).length > 0)];
        },
        { html: r.html, attrs: FORBIDDEN_ATTRS, tags: FORBIDDEN_TAGS },
      );
      expect(found, sample).toEqual([]);
    }
    // 对照：页面里直接建一个本机 file: 图片（不经 renderMarkdown，DOMPurify 会去掉 file: 的 src），它的请求记得到
    await deepsea.window.evaluate(({ name, mark }) => {
      const doc = (globalThis as unknown as { document: { baseURI: string; createElement(t: string): { src: string } } }).document;
      doc.createElement('img').src = new URL(`img/${name}?${mark}`, doc.baseURI).href;
    }, { name: CONTROL_IMG, mark: CONTROL_MARK });
    const requests = (): Promise<string[]> => deepsea.app.evaluate(() => (globalThis as { __deepseaTestRequests?: string[] }).__deepseaTestRequests ?? []);
    await expect.poll(async () => ((await requests()).some((u) => u.includes(CONTROL_MARK)) ? 'ok' : '记录里还没有对照请求'), { timeout: REQUEST_WAIT_MS }).toBe('ok');
    expect((await requests()).filter((u) => u.toLowerCase().includes('deepsea-test-host'))).toEqual([]);
  } finally {
    await deepsea.close();
  }
});
