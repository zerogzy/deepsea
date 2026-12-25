// 测试替身（第 13 组场景测试，caps-fixtures.ts 的 useCapsFixtures 装进沙箱的 bin/claude）：
// 假 claude 只回放录下的输出，不改配置；这里补上真实 claude 的 `mcp add-json`、`mcp remove` 对配置文件的改动，
// 让"删除后列表里没有它"这类场景能在沙箱里成立。只在假 claude 以 0 退出之后才被调用。
//
//   node caps-claude-effects.mjs <配置文件...> -- <claude 的参数...>     add-json 的 JSON 从 stdin 读
//
// - add-json：参数形如 mcp add-json -s user -- <名字> -，把 stdin 的 JSON 写进每个配置文件的 mcpServers[<名字>]；
// - remove：参数形如 mcp remove -s user <名字>，从每个配置文件的 mcpServers 里删掉；
// - 其他参数、拿不准的输入：以非 0 退出，不改文件。
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

process.exitCode = 1;

function readStdin() {
  return new Promise((resolve, reject) => {
    let text = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => {
      text += c;
    });
    process.stdin.on('end', () => resolve(text));
    process.stdin.on('error', reject);
  });
}

function update(file, change) {
  const cfg = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  if (cfg === null || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error(`not a JSON object: ${file}`);
  const servers = cfg.mcpServers !== null && typeof cfg.mcpServers === 'object' && !Array.isArray(cfg.mcpServers) ? cfg.mcpServers : {};
  change(servers);
  cfg.mcpServers = servers;
  // 先写临时文件再改名：读的一方不会读到半截
  writeFileSync(`${file}.deepsea-tmp`, JSON.stringify(cfg, null, 2));
  renameSync(`${file}.deepsea-tmp`, file);
}

async function main() {
  const argv = process.argv.slice(2);
  const sep = argv.indexOf('--');
  if (sep <= 0) {
    process.stderr.write('caps-claude-effects: usage: <config files...> -- <claude args...>\n');
    return;
  }
  const files = argv.slice(0, sep);
  const args = argv.slice(sep + 1);
  if (args[0] === 'mcp' && args[1] === 'add-json' && args.length >= 4 && args[args.length - 1] === '-') {
    const name = args[args.length - 2];
    const config = JSON.parse(await readStdin());
    if (config === null || typeof config !== 'object' || Array.isArray(config)) throw new Error('add-json: stdin is not a JSON object');
    for (const f of files)
      update(f, (s) => {
        s[name] = config;
      });
    process.exitCode = 0;
    return;
  }
  if (args[0] === 'mcp' && args[1] === 'remove' && args.length >= 3) {
    const name = args[args.length - 1];
    for (const f of files)
      update(f, (s) => {
        delete s[name];
      });
    process.exitCode = 0;
    return;
  }
  process.stderr.write(`caps-claude-effects: unsupported args ${JSON.stringify(args)}\n`);
}

setImmediate(() => {
  main().catch((err) => {
    process.stderr.write(`caps-claude-effects: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
});
