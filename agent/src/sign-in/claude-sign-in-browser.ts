// 摘自 orca src/main/claude-accounts/sign-in/claude-sign-in-browser.ts @ cb8c17e9（MIT）
// 改动：脚本不放进 claude 的配置目录，放在 mkdtemp 新建的 0700 临时目录里，脚本本身 0700，授权结束后整个目录删掉；
// 脚本把 $1 追加进同目录的 links 文件（一行一条），不用 orca 的覆盖写，claude 调几次都留得下；
// 读到的链接交给调用方按同样的规则筛（parseSignInLink），本机回调的不合格。去掉 WSL 路径换算和 orca 的提示文字。
// 0700：只有中转端的用户能读脚本和链接文件（链接里有 PKCE 参数）。
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/** 临时目录名的前缀。 */
export const BROWSER_DIR_PREFIX = 'deepsea-sign-in-';
const SCRIPT_NAME = 'browser';
const LINKS_NAME = 'links';
/** claude 把要打开的地址作为第一个参数交给 BROWSER；脚本只记下来，不打开浏览器。 */
const SCRIPT = `#!/bin/sh\nprintf '%s\\n' "$1" >> "$(dirname "$0")/${LINKS_NAME}"\n`;

export interface SignInBrowser {
  /** 临时目录。 */
  readonly dir: string;
  /** 交给 claude 的 BROWSER（脚本的绝对路径）。 */
  readonly path: string;
  /** 读脚本到目前为止记下的全部行（没有时为空数组）。 */
  readLines(): Promise<string[]>;
  /** 删掉整个临时目录。可以多次调用。 */
  dispose(): Promise<void>;
}

/** 在 parentDir（默认系统临时目录）下建 0700 的临时目录，写好 BROWSER 脚本。 */
export async function prepareSignInBrowser(parentDir: string = os.tmpdir()): Promise<SignInBrowser> {
  const dir = await mkdtemp(path.join(parentDir, BROWSER_DIR_PREFIX));
  const dispose = (): Promise<void> => rm(dir, { recursive: true, force: true });
  try {
    await chmod(dir, 0o700);
    const script = path.join(dir, SCRIPT_NAME);
    await writeFile(script, SCRIPT, { mode: 0o700 });
    await chmod(script, 0o700);
    return {
      dir,
      path: script,
      async readLines() {
        const text = await readFile(path.join(dir, LINKS_NAME), 'utf8').catch(() => '');
        return text.split('\n').filter((l) => l.length > 0);
      },
      dispose,
    };
  } catch (err) {
    await dispose().catch(() => {});
    throw err;
  }
}
