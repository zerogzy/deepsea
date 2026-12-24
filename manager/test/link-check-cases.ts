// 授权链接 redirect_uri 的正反例（第 1 轮审查 B7 前半、C5），服务端 link-check.ts 和网页 link-check.js 的测试共用。

/** 都指向本机（或解析不了）的回调地址：带上它的授权链接不合格。 */
export const LOCAL_CALLBACKS = [
  'http://localhost./cb',
  'http://LocalHost../cb',
  'http://foo.localhost/cb',
  'http://a.b.LOCALHOST./cb',
  'http://127.0.0.2/cb',
  'http://127.255.255.254:9/cb',
  'http://127.1/cb',
  'http://0x7f.0.0.1/cb',
  'http://2130706433/cb',
  'http://127.0.0.1./cb',
  'http://0.0.0.0/cb',
  'http://0/cb',
  'http://[::]/cb',
  'http://[0:0:0:0:0:0:0:1]/cb',
  'http://[::ffff:127.0.0.1]/cb',
  'http://[::ffff:7f00:2]/cb',
  'http://[::ffff:0.0.0.0]/cb',
  'myapp://localhost/cb',
  'myapp://127.1/cb',
  'myapp://[::1]/cb',
  'file:///tmp/cb',
];

/** 不是本机的回调地址：带上它的授权链接照收。 */
export const REMOTE_CALLBACKS = [
  'https://platform.claude.com/oauth/code/callback',
  'http://localhost.example.invalid/cb',
  'http://notlocalhost/cb',
  'http://128.0.0.1/cb',
  'http://10.0.0.1/cb',
  'http://[::2]/cb',
  'http://[::ffff:8.8.8.8]/cb',
  'http://[2001:db8::1]/cb',
];

/** 带这个回调地址的授权链接。 */
export function withRedirect(cb: string): string {
  return `https://claude.com/cai/oauth/authorize?redirect_uri=${encodeURIComponent(cb)}`;
}
