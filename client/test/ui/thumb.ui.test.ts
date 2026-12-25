// 附件缩略图只给上传白名单里的文件做（p1c 审查意见 M4）：渲染层不能借 api.thumb 读任意本地图片。
// 用文件选择框的替身让一个文件进白名单，另一个同样的图片不选，比较两者的结果。
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { makeTempDir } from '../../../packages/test-kit/src/index.ts';
import { launchDeepSea } from '../ui-kit/index.ts';

/** 1×1 的 PNG。 */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64');

test('缩略图：选过的图片才做，没选过的返回空', async () => {
  const dir = makeTempDir('thumb');
  const picked = path.join(dir, 'picked.png');
  const other = path.join(dir, 'other.png');
  writeFileSync(picked, PNG);
  writeFileSync(other, PNG);
  const deepsea = await launchDeepSea({ stubs: { openDialog: [picked] } });
  try {
    type Api = { thumb(p: string): Promise<string>; pickFiles(kind: string): Promise<string[]> };
    const thumb = (p: string): Promise<string> => deepsea.window.evaluate((f) => (globalThis as unknown as { api: Api }).api.thumb(f), p);
    // 没选过：不读
    expect(await thumb(other)).toBe('');
    // 选过：照常出缩略图（同时证明这张图本身能做缩略图）
    expect(await deepsea.window.evaluate(() => (globalThis as unknown as { api: Api }).api.pickFiles('file'))).toEqual([picked]);
    expect(await thumb(picked)).toMatch(/^data:image\/jpeg;base64,/);
    // 选过之后，没选过的仍然不读
    expect(await thumb(other)).toBe('');
    expect(deepsea.errors).toEqual([]);
  } finally {
    await deepsea.close();
  }
});
