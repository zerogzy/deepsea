// pnpm scan:secrets：用固定版本的 gitleaks 扫所有分支的全部历史，有发现就非 0 退出。逻辑见 lib/scan-secrets.ts。
import { REPO_ROOT } from './lib/run-vitest.ts';
import { realDeps, scanSecrets } from './lib/scan-secrets.ts';

process.exitCode = 1;
setImmediate(() => {
  scanSecrets(realDeps(REPO_ROOT)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      console.error(`scan:secrets: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 2;
    },
  );
});
