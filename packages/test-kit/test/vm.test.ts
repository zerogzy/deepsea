// vm.ts 里不连 VM 的纯函数（10.4 安全审查 S3）。
import { expect, test } from 'vitest';
import { isLoopbackOnlyListen } from '../src/vm.ts';

test('只监听在 127.0.0.1 / ::1 上：通过', () => {
  expect(isLoopbackOnlyListen('LISTEN 0 128 127.0.0.1:41234 0.0.0.0:*\n', 41234)).toBe(true);
  expect(isLoopbackOnlyListen('LISTEN 0 128 127.0.0.1:41234 0.0.0.0:*\nLISTEN 0 128 [::1]:41234 [::]:*\n', 41234)).toBe(true);
});

test.each([
  ['没有任何监听', ''],
  ['IPv4 通配', 'LISTEN 0 128 0.0.0.0:41234 0.0.0.0:*\n'],
  ['IPv6 通配', 'LISTEN 0 128 [::]:41234 [::]:*\n'],
  ['ss 的星号通配', 'LISTEN 0 128 *:41234 *:*\n'],
  ['回环加通配', 'LISTEN 0 128 127.0.0.1:41234 0.0.0.0:*\nLISTEN 0 128 0.0.0.0:41234 0.0.0.0:*\n'],
  ['网卡地址', 'LISTEN 0 128 172.20.1.5:41234 0.0.0.0:*\n'],
  ['端口对不上', 'LISTEN 0 128 127.0.0.1:41235 0.0.0.0:*\n'],
  ['只是前缀像回环', 'LISTEN 0 128 127.0.0.1.evil:41234 0.0.0.0:*\n'],
])('%s：不通过', (_name, out) => {
  expect(isLoopbackOnlyListen(out, 41234)).toBe(false);
});
