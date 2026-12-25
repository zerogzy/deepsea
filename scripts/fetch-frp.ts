// 下载并校验 frp（p3b-vm-access design.md 决策 7）：node scripts/fetch-frp.ts [--best-effort]
// manager/package.json 的 postinstall 带 --best-effort 跑它（不放根 package.json：根 package.json 在中转端包里，VM 里装依赖时会跑它）。DEEPSEA_SKIP_FRP=1 时跳过。主体在 scripts/lib/fetch-frp.ts。
import { FRP_FILES, FRP_VENDOR_DIR, FRP_ZIP_SHA256, FRP_ZIP_URL } from '../manager/src/frp/binary.ts';
import { httpDownload } from '../manager/src/hyperv/image/download.ts';
import { fetchFrp, parseFetchFrpArgs } from './lib/fetch-frp.ts';

async function main(): Promise<void> {
  process.exitCode = 1;
  const args = parseFetchFrpArgs(process.argv.slice(2));
  if (args === undefined) {
    process.stderr.write('usage: node scripts/fetch-frp.ts [--best-effort]\n');
    process.exitCode = 2;
    return;
  }
  process.exitCode = await fetchFrp({
    dest: FRP_VENDOR_DIR,
    url: FRP_ZIP_URL,
    expected: { zip: FRP_ZIP_SHA256, files: FRP_FILES },
    download: httpDownload,
    bestEffort: args.bestEffort,
    log: (line) => process.stderr.write(`${line}\n`),
  });
}

setImmediate(() => {
  main().catch((err: unknown) => {
    process.stderr.write(`fetch-frp: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
});
