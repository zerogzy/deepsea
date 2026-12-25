// 「MCP 凭据不经命令行、不回传 / 列出带 env 的 MCP 配置」在 VM（Linux）上实际跑的列表脚本（tasks 13.1，p1c design.md 决策 9、14，
// 13.0 的 S7）：caps.ts 的 CAPS_SCRIPT 读 claude 的配置，输出前把每个 MCP 服务器的 env、headers 换成只含键名的数组，值不离开 VM。
// 用 bash 直接跑 `python3 - <工作目录>`（脚本走 stdin，和主进程一样），HOME 指向测试自己的临时目录，不设 CLAUDE_CONFIG_DIR
// （真实 VM 上的布局：~/.claude.json、~/.claude/skills）。凭据都是假的。
//
// 脚本的输出约定（caps-api.ts）：stdout 一行 JSON { mcp: [{ name, scope, config }], skills, plugins }，以 0 退出；
// config 里的 env、headers 是键名数组，其余字段（type、command、args、url）照配置。
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeTempDir } from '../../../packages/test-kit/src/index.ts';
import { capsApi } from '../scenarios/desktop-client/caps-api.ts';
import type { GlobalCaps, McpEntry } from '../scenarios/desktop-client/caps-api.ts';
import { ENV_NAME, HEADER_NAME, HEADER_VALUE, MCP_HEADER_SECRET, MCP_NAME, MCP_SECRET, deepseaMcpConfig, secretsIn } from '../scenarios/desktop-client/caps-fixtures.ts';
import type { Json } from '../scenarios/desktop-client/chat-recording.ts';

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** 在 home 下按 claude 的布局写好配置，跑 CAPS_SCRIPT。 */
async function runCaps(home: string, wd: string): Promise<Run> {
  const { CAPS_SCRIPT } = await capsApi();
  expect(typeof CAPS_SCRIPT).toBe('string');
  const childEnv: NodeJS.ProcessEnv = { ...process.env, HOME: home };
  delete childEnv.CLAUDE_CONFIG_DIR;
  const r = spawnSync('bash', ['-c', 'exec python3 - "$1"', 'bash', wd], { input: CAPS_SCRIPT, encoding: 'utf8', env: childEnv, timeout: 15_000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function parse(r: Run): GlobalCaps {
  expect(r.status, r.stderr).toBe(0);
  const lines = r.stdout.split('\n').filter((l) => l.trim() !== '');
  expect(lines.length).toBe(1);
  return JSON.parse(lines[0]!) as GlobalCaps;
}

function entry(caps: GlobalCaps, name: string, scope: McpEntry['scope']): McpEntry {
  const m = caps.mcp.find((x) => x.name === name && x.scope === scope);
  expect(m, `${scope} 的 ${name}`).toBeDefined();
  return m!;
}

/** 新建 home 和工作目录，写好 ~/.claude.json（含 local 范围）和工作目录的 .mcp.json（project 范围）。 */
function layout(userServers: Json, localServers: Json = {}, projectServers: Json = {}): { home: string; wd: string } {
  const home = makeTempDir('capshome');
  const wd = path.join(home, 'deepsea-work');
  mkdirSync(wd, { recursive: true });
  writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: userServers, projects: { [wd]: { mcpServers: localServers } } }));
  writeFileSync(path.join(wd, '.mcp.json'), JSON.stringify({ mcpServers: projectServers }));
  return { home, wd };
}

describe('MCP 列表脚本', () => {
  it('MCP 凭据不经命令行、不回传 / 列出带 env 的 MCP 配置：输出里有 deepsea-mcp 和 env 名、header 名，没有值', async () => {
    const { home, wd } = layout({ [MCP_NAME]: deepseaMcpConfig() });
    const r = await runCaps(home, wd);
    const caps = parse(r);
    const m = entry(caps, MCP_NAME, 'user');
    expect(m.config.env).toEqual([ENV_NAME]);
    expect(m.config.headers).toEqual([HEADER_NAME]);
    expect(m.config.command).toBe('node');
    expect(m.config.args).toEqual(['server.js']);
    expect(secretsIn(r.stdout + r.stderr)).toEqual([]);
  });

  it('MCP 凭据不经命令行、不回传 / 列出带 env 的 MCP 配置：user、local、project 三个范围都去掉值，http 服务器的 headers 也去掉', async () => {
    const http = { type: 'http', url: 'https://deepsea-mcp.example.invalid/mcp', headers: { [HEADER_NAME]: HEADER_VALUE, 'X-DeepSea-Token': MCP_SECRET } };
    const { home, wd } = layout({ 'deepsea-user': deepseaMcpConfig(), 'deepsea-http': http }, { 'deepsea-local': deepseaMcpConfig() }, { 'deepsea-project': deepseaMcpConfig() });
    const r = await runCaps(home, wd);
    const caps = parse(r);
    for (const [name, scope] of [['deepsea-user', 'user'], ['deepsea-local', 'local'], ['deepsea-project', 'project']] as const) {
      const m = entry(caps, name, scope);
      expect(m.config.env).toEqual([ENV_NAME]);
      expect(m.config.headers).toEqual([HEADER_NAME]);
    }
    const h = entry(caps, 'deepsea-http', 'user');
    expect(h.config.url).toBe(http.url);
    expect([...(h.config.headers ?? [])].sort()).toEqual([HEADER_NAME, 'X-DeepSea-Token'].sort());
    expect(secretsIn(r.stdout + r.stderr)).toEqual([]);
  });

  it('MCP 凭据不经命令行、不回传 / 列出带 env 的 MCP 配置：env、headers 不是对象（字符串、数组、数字、null）时也不带出值', async () => {
    const odd = {
      'deepsea-str': { type: 'stdio', command: 'node', env: `${ENV_NAME}=${MCP_SECRET}`, headers: `${HEADER_NAME}: ${HEADER_VALUE}` },
      'deepsea-arr': { type: 'stdio', command: 'node', env: [`${ENV_NAME}=${MCP_SECRET}`], headers: [HEADER_VALUE] },
      'deepsea-num': { type: 'stdio', command: 'node', env: 42, headers: null },
      'deepsea-nested': { type: 'stdio', command: 'node', env: { [ENV_NAME]: { value: MCP_SECRET } }, headers: { [HEADER_NAME]: [MCP_HEADER_SECRET] } },
    };
    const { home, wd } = layout(odd);
    const r = await runCaps(home, wd);
    const caps = parse(r);
    // 不是对象的：没有键名可列，给空数组或者不给（不能把字符串拆成字符、把数组原样带出）
    for (const name of ['deepsea-str', 'deepsea-arr', 'deepsea-num']) {
      const m = entry(caps, name, 'user');
      for (const k of ['env', 'headers'] as const) expect(m.config[k] ?? [], `${name}.${k}`).toEqual([]);
    }
    // 值不是字符串的对象：照样只列键名
    expect(entry(caps, 'deepsea-nested', 'user').config.env).toEqual([ENV_NAME]);
    expect(entry(caps, 'deepsea-nested', 'user').config.headers).toEqual([HEADER_NAME]);
    expect(secretsIn(r.stdout + r.stderr)).toEqual([]);
  });

  it('MCP 凭据不经命令行、不回传 / 列出带 env 的 MCP 配置：没有配置文件时输出空列表，以 0 退出', async () => {
    const home = makeTempDir('capsempty');
    const wd = path.join(home, 'deepsea-work');
    mkdirSync(wd, { recursive: true });
    const caps = parse(await runCaps(home, wd));
    expect(caps.mcp).toEqual([]);
  });
});
