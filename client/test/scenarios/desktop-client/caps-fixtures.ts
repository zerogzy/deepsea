// 第 13 组场景测试（caps-*.int.test.ts、caps.ui.test.ts）共用：假的 MCP 凭据、沙箱里 claude 的配置和 Skill、
// 假 claude 的录制目录。不依赖 Playwright 和 Electron。
//
// - 凭据一律是假的：env 的值 deepsea-mcp-secret，header 的值 Bearer deepsea-mcp-header；
// - VM 上 claude 的 MCP 配置：真实 VM 上不设 CLAUDE_CONFIG_DIR，在 ~/.claude.json；沙箱设了 CLAUDE_CONFIG_DIR=<沙箱>/.claude，
//   真实 claude 会用 <沙箱>/.claude/.claude.json。两处都写同样的内容，读哪一处的实现都能看到（mcpConfigFiles）；
// - useCapsFixtures 把全部录制复制到测试自己的临时目录（deepsea-test- 前缀），并且：
//   - plugin-list.jsonl 的输出由录下的 [] 换成一个插件（录制时临时配置里没装插件；字段照 claude-remote 渲染层读的 id、
//     version、scope、enabled），见 PLUGINS；
//   - 另加两份手写的录制（基于 mcp-add.jsonl 改，meta 里写了 basis）：http 服务器的 add-json（MCP_HTTP_NAME），
//     和失败时把配置原样回显到 stderr 的 add-json（MCP_FAIL_NAME，真实 claude 配置不合法时的报错难以稳定触发）；
//   - 沙箱的 bin/claude 改成：先交给假 claude（照录制回放、记调用），假 claude 以 0 退出的 `mcp add-json`、`mcp remove`
//     再交给 caps-claude-effects.mjs 改配置文件（真实 claude 会改，假 claude 不改），删除后列表里才没有它。
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import { makeTempDir, toPosixPath } from '../../../../packages/test-kit/src/index.ts';
import { CLAUDE_CLI_FIXTURES, FAKE_CLAUDE, shQuote } from '../../ui-kit/sandbox.ts';
import type { UiSandbox } from '../../ui-kit/sandbox.ts';
import type { Json } from './chat-recording.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EFFECTS = path.join(HERE, 'caps-claude-effects.mjs');

/** 规格里 MCP 服务器的名字、env 和 header。名字和 mcp-add、mcp-list、mcp-remove 录制里的相同，保持录制时的旧名字（rename-to-deepsea 决策 7）。 */
export const MCP_NAME = 'moor-mcp';
export const ENV_NAME = 'API_KEY';
export const MCP_SECRET = 'deepsea-mcp-secret';
export const HEADER_NAME = 'Authorization';
export const MCP_HEADER_SECRET = 'deepsea-mcp-header';
export const HEADER_VALUE = `Bearer ${MCP_HEADER_SECRET}`;
/** 手写录制里的两个名字。 */
export const MCP_HTTP_NAME = 'deepsea-mcp-http';
export const MCP_HTTP_URL = 'https://deepsea-mcp.example.invalid/mcp';
export const MCP_FAIL_NAME = 'deepsea-mcp-fail';

/** 换进 plugin-list.jsonl 的插件列表。 */
export const PLUGINS: Json[] = [{ id: 'deepsea-plugin@deepsea-market', version: '1.0.0', scope: 'user', enabled: true }];

/** 规格「列出带 env 的 MCP 配置」：deepsea-mcp 带 env API_KEY 和 header Authorization。 */
export function deepseaMcpConfig(): Json {
  return { type: 'stdio', command: 'node', args: ['server.js'], env: { [ENV_NAME]: MCP_SECRET }, headers: { [HEADER_NAME]: HEADER_VALUE } };
}

/** 一段文字里出现的假凭据（应为空）。 */
export function secretsIn(text: string): string[] {
  return [MCP_SECRET, MCP_HEADER_SECRET].filter((s) => text.includes(s));
}

// ---------- 录制 ----------

function readFixtureLines(name: string): Json[] {
  return readFileSync(path.join(CLAUDE_CLI_FIXTURES, name), 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as Json);
}

/** plugin-list.jsonl 的输出换成 PLUGINS。 */
function pluginListFixture(): string {
  const lines = readFixtureLines('plugin-list.jsonl');
  const meta = lines[0]!;
  // 录制的形态：plugin list --json，输出一行 []
  expect(meta.args).toEqual(['plugin', 'list', '--json']);
  const outs = lines.filter((l) => l.dir === 'out');
  expect(outs.map((l) => l.line)).toEqual(['[]']);
  return lines
    .map((l, i) => {
      if (i === 0) return JSON.stringify({ ...l, basis: 'deepsea-test：plugin-list.jsonl 的输出 [] 换成一个插件（录制时临时配置里没有装插件）' });
      return JSON.stringify(l.dir === 'out' ? { ...l, line: JSON.stringify(PLUGINS) } : l);
    })
    .join('\n');
}

/** 基于 mcp-add.jsonl 改出的一份 add-json：换名字、stdin、输出和退出码。 */
function addJsonFixture(name: string, stdin: Json, outLines: Array<{ dir: 'out' | 'err'; line: string }>, code: number, basis: string): string {
  const lines = readFixtureLines('mcp-add.jsonl');
  const meta = lines[0]!;
  // 录制的形态：mcp add-json -s user -- moor-mcp -，一行 stdin，一行输出，以 0 退出
  expect(meta.args).toEqual(['mcp', 'add-json', '-s', 'user', '--', MCP_NAME, '-']);
  expect(lines.filter((l) => l.dir === 'in').length).toBe(1);
  const args = ['mcp', 'add-json', '-s', 'user', '--', name, '-'];
  return [
    JSON.stringify({ ...meta, args, command: `claude ${args.join(' ')}`, basis }),
    JSON.stringify({ t: 0, dir: 'in', line: JSON.stringify(stdin) }),
    ...outLines.map((o, i) => JSON.stringify({ t: 100 + i, dir: o.dir, line: o.line })),
    JSON.stringify({ t: 300, kind: 'exit', code, signal: null }),
  ].join('\n');
}

/** 失败的 add-json 的 stdin（MCP_FAIL_NAME 用）：带 env 的值。 */
export function failConfig(): Json {
  return { type: 'stdio', command: 'node', args: ['server.js'], env: { [ENV_NAME]: MCP_SECRET } };
}

/** 失败的 add-json 回显到 stderr 的那一行：把收到的配置原样带出来，含 env 的值。 */
export function failEcho(): string {
  return `Error: Invalid MCP server config for ${MCP_FAIL_NAME}: ${JSON.stringify(failConfig())}`;
}

/** 沙箱里 claude 的 MCP 配置文件：~/.claude.json 和 <CLAUDE_CONFIG_DIR>/.claude.json（见文件头）。 */
export function mcpConfigFiles(sb: UiSandbox): string[] {
  return [path.join(sb.home, '.claude.json'), path.join(sb.claudeConfigDir, '.claude.json')];
}

/**
 * 复制全部录制到临时目录（plugin-list 换成 PLUGINS，另加两份手写的 add-json），沙箱的 bin/claude 改成
 * "假 claude + 配置改动"（见文件头）。返回录制目录。
 */
export function useCapsFixtures(sb: UiSandbox): string {
  const dir = makeTempDir('capsfixtures');
  for (const name of readdirSync(CLAUDE_CLI_FIXTURES)) {
    if (!name.endsWith('.jsonl')) continue;
    writeFileSync(path.join(dir, name), name === 'plugin-list.jsonl' ? pluginListFixture() : readFileSync(path.join(CLAUDE_CLI_FIXTURES, name), 'utf8'));
  }
  writeFileSync(
    path.join(dir, 'deepsea-test-mcp-add-http.jsonl'),
    addJsonFixture(
      MCP_HTTP_NAME,
      { type: 'http', url: MCP_HTTP_URL, headers: { [HEADER_NAME]: HEADER_VALUE } },
      [{ dir: 'out', line: `Added http MCP server ${MCP_HTTP_NAME} to user config` }],
      0,
      'deepsea-test：mcp-add.jsonl 换成 http 服务器（名字、stdin、输出）',
    ),
  );
  writeFileSync(
    path.join(dir, 'deepsea-test-mcp-add-fail.jsonl'),
    addJsonFixture(
      MCP_FAIL_NAME,
      failConfig(),
      [{ dir: 'err', line: failEcho() }],
      1,
      'deepsea-test：mcp-add.jsonl 改成失败、把配置原样回显到 stderr（13.0 的 S7：错误信息里的值要换掉）',
    ),
  );
  const exe = (p: string): string => (process.platform === 'win32' ? toPosixPath(p) : p);
  // 配置文件交给 Windows 的 node：用正斜杠的盘符路径，不让 Git Bash 改写
  const cfgs = mcpConfigFiles(sb)
    .map((f) => shQuote(f.replace(/\\/g, '/')))
    .join(' ');
  const script = path.join(sb.bin, 'claude');
  writeFileSync(
    script,
    `#!/bin/sh\n${[
      `export DEEPSEA_FAKE_CLAUDE_FIXTURES=${shQuote(dir)} DEEPSEA_FAKE_CLAUDE_LOG=${shQuote(sb.claudeCallsFile)}`,
      `export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*'`,
      `node=${shQuote(exe(process.execPath))}`,
      `fake=${shQuote(FAKE_CLAUDE)}`,
      `effects=${shQuote(EFFECTS)}`,
      `case "$1 $2" in`,
      `  "mcp add-json")`,
      `    in=$(cat)`,
      `    printf '%s\\n' "$in" | "$node" "$fake" "$@"; code=$?`,
      `    if [ "$code" -eq 0 ]; then printf '%s\\n' "$in" | "$node" "$effects" ${cfgs} -- "$@" || exit 70; fi`,
      `    exit "$code";;`,
      `  "mcp remove")`,
      `    "$node" "$fake" "$@" </dev/null; code=$?`,
      `    if [ "$code" -eq 0 ]; then "$node" "$effects" ${cfgs} -- "$@" </dev/null || exit 70; fi`,
      `    exit "$code";;`,
      `  *)`,
      `    exec "$node" "$fake" "$@";;`,
      `esac`,
    ].join('\n')}\n`,
  );
  chmodSync(script, 0o755);
  return dir;
}

// ---------- 沙箱里的配置和 Skill ----------

/** 把这些 MCP 服务器合进沙箱里 claude 的配置（两处都写）。 */
export function placeMcpServers(sb: UiSandbox, servers: Record<string, Json>): void {
  for (const f of mcpConfigFiles(sb)) {
    mkdirSync(path.dirname(f), { recursive: true });
    const cfg = existsSync(f) ? (JSON.parse(readFileSync(f, 'utf8')) as Json) : {};
    cfg.mcpServers = { ...(cfg.mcpServers ?? {}), ...servers };
    writeFileSync(f, JSON.stringify(cfg, null, 2));
  }
}

/** 沙箱里 claude 配置的 mcpServers（~/.claude.json 那一份）。 */
export function readMcpServers(sb: UiSandbox): Json {
  const f = mcpConfigFiles(sb)[0]!;
  return existsSync(f) ? (((JSON.parse(readFileSync(f, 'utf8')) as Json).mcpServers ?? {}) as Json) : {};
}

/** SKILL.md 的内容。 */
export function skillMd(name: string, description = `deepsea test skill ${name}`): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\ndeepsea-skill-body ${name}\n`;
}

/** 在沙箱的 ~/.claude/skills/<dir>/ 放一个 Skill。 */
export function placeSkill(sb: UiSandbox, dir: string, body = skillMd(dir)): string {
  const d = path.join(sb.claudeConfigDir, 'skills', dir);
  mkdirSync(d, { recursive: true });
  writeFileSync(path.join(d, 'SKILL.md'), body);
  return d;
}

/** 本地临时目录里建一个 Skill 文件夹（文件夹名 dir，SKILL.md 内容 body），返回文件夹路径。 */
export function localSkillDir(dir: string, body = skillMd(dir)): string {
  const parent = makeTempDir('skillsrc');
  const d = path.join(parent, dir);
  mkdirSync(d, { recursive: true });
  writeFileSync(path.join(d, 'SKILL.md'), body);
  return d;
}

// ---------- 目录快照 ----------

/** 目录下全部条目（递归，不跟随符号链接）：相对路径 → 类型、大小、修改时间。目录不存在时为空。 */
export function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(dir)) return out;
  const walk = (d: string): void => {
    for (const name of readdirSync(d)) {
      const p = path.join(d, name);
      const st = lstatSync(p);
      const rel = path.relative(dir, p);
      if (st.isSymbolicLink()) out[rel] = 'link';
      else if (st.isDirectory()) {
        out[rel] = 'dir';
        walk(p);
      } else out[rel] = `file ${st.size} ${statSync(p).mtimeMs}`;
    }
  };
  walk(dir);
  return out;
}
