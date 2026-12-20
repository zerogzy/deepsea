// 把参数原样转给工作区里的 vitest，供 package.json 的脚本使用。
import { runVitest } from './run-vitest.ts';

process.exit(runVitest(process.argv.slice(2)));
