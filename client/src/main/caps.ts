// 能力管理：MCP 服务器、Skill、Claude 插件（p1c design.md 决策 9；规格「Skill、MCP 和插件管理」「MCP 凭据不经命令行、不回传」）。
// 原来都写在 main.js 的 ipcMain.handle 里，挪到这里方便集成层直接测；main.js 只做参数转发。
//
// - MCP 添加：配置拼成 JSON，经 exec 的 stdin 交给 `claude mcp add-json -s user -- <名字> -`，env、headers 的值不上命令行；
//   claude 失败时的输出可能回显配置，返回的错误里把这些值换掉；
// - MCP 列表：CAPS_SCRIPT 在 VM 上读配置，env、headers 在 VM 上就换成只含键名的数组，值不离开 VM；
// - 名字（MCP 名、插件名、Skill 名）一律先按正则检查再拼命令或路径；工作目录一律加引号（13.0 的 S4、S6）。
import fs from 'node:fs';
import path from 'node:path';
import { CLAUDE_PATH_PREFIX } from './agent-remote.ts';
import { FIND_PY, shQuote } from './exec-claude.ts';
import type { ExecRemote } from './exec-claude.ts';

const CLAUDE = `${CLAUDE_PATH_PREFIX}; claude`;
// MCP 名、插件名不能以 - 开头：它们跟在 claude mcp / plugin 的子命令后面，以 - 开头会被当成选项（p1c 审查意见 M9）
export const MCP_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/;
export const PLUGIN_ID_RE = /^[\w.@:/+][\w.@:/+-]{0,199}$/;
/** Skill 名：不能以 . 开头（排除 .、..、隐藏目录），不含路径分隔符。 */
export const SKILL_NAME_RE = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,79}$/;

const PY_FRONTMATTER = String.raw`
def fm(t):
    # 读 Markdown 开头的 --- 元数据：支持 description: >- / | 这种多行写法，以及缩进的续行
    m = re.match(r'^---\s*\n(.*?)\n---\s*\n?', t, re.S)
    if not m: return {}, t
    meta = {}; key = None; buf = []
    def done():
        if key is not None:
            v = ' '.join(x.strip() for x in buf if x.strip())
            meta[key] = v.strip().strip('"').strip("'")
    for line in m.group(1).splitlines():
        if line and not line[0].isspace() and ':' in line:
            done()
            k, v = line.split(':', 1); key = k.strip(); v = v.strip()
            buf = [] if re.match(r'^[|>][-+0-9]*$', v) else [v]
        elif key is not None:
            buf.append(line)
    done()
    return meta, t[m.end():]
`;

/**
 * VM 上读 MCP、Skill、插件列表（`python3 - <工作目录>`，脚本走 stdin），输出一行 JSON：{ mcp, skills, plugins }。
 * 每个 MCP 的 env、headers 换成键名数组（不是对象时为空数组），值不离开 VM。
 */
export const CAPS_SCRIPT = String.raw`
import json, os, glob, re, sys
${PY_FRONTMATTER}
home = os.path.expanduser('~'); wd = sys.argv[1]
out = {'mcp': [], 'skills': [], 'plugins': []}
def strip(c):
    c = dict(c) if isinstance(c, dict) else {}
    for k in ('env', 'headers'):
        if k in c:
            v = c[k]
            c[k] = [str(x) for x in v.keys()] if isinstance(v, dict) else []
    return c
def add(servers, scope):
    if not isinstance(servers, dict): return
    for n, c in servers.items(): out['mcp'].append({'name': n, 'scope': scope, 'config': strip(c)})
try: cj = json.load(open(os.path.join(home, '.claude.json')))
except Exception: cj = {}
if not isinstance(cj, dict): cj = {}
add(cj.get('mcpServers') or {}, 'user')
add((((cj.get('projects') or {}).get(wd) or {}).get('mcpServers') or {}), 'local')
try: add(json.load(open(os.path.join(wd, '.mcp.json'))).get('mcpServers') or {}, 'project')
except Exception: pass
for p in sorted(glob.glob(os.path.join(home, '.claude', 'skills', '*', 'SKILL.md'))):
    meta, _ = fm(open(p, encoding='utf-8', errors='replace').read(20000))
    d = os.path.basename(os.path.dirname(p))
    out['skills'].append({'name': meta.get('name') or d, 'dir': d, 'description': meta.get('description', '')[:300]})
try:
    ip = json.load(open(os.path.join(home, '.claude', 'plugins', 'installed_plugins.json')))
    out['plugins'] = sorted((ip.get('plugins') or {}).keys())
except Exception: pass
print(json.dumps(out, ensure_ascii=False))
`;

// 点开一个 Skill / 插件看详情：Skill 给完整的 SKILL.md 和带的文件；插件给它带来的命令、Skill、子助手、钩子、MCP（只读）
export const CAPS_DETAIL_SCRIPT = String.raw`
import json, os, glob, re, sys
${PY_FRONTMATTER}
home = os.path.expanduser('~'); kind = sys.argv[1]; name = sys.argv[2]
SKIP = {'.git', 'node_modules', '.in_use', '__pycache__', '.venv', 'venv'}
def files(root, limit=200):
    out = []
    for dp, dns, fns in os.walk(root):
        dns[:] = sorted(d for d in dns if d not in SKIP and not d.startswith('.') or d == '.claude-plugin')
        for f in sorted(fns):
            if f.startswith('.') and f != '.mcp.json': continue
            p = os.path.join(dp, f)
            try: out.append({'rel': os.path.relpath(p, root), 'size': os.path.getsize(p)})
            except Exception: pass
            if len(out) >= limit: return out
    return out
def read(p, n=200000):
    try: return open(p, encoding='utf-8', errors='replace').read(n)
    except Exception: return ''
def items(pattern, root, strip):
    out = []
    for p in sorted(glob.glob(os.path.join(root, pattern), recursive=True)):
        meta, _ = fm(read(p, 20000))
        out.append({'name': meta.get('name') or strip(os.path.relpath(p, root)), 'description': meta.get('description', '')[:400]})
    return out
res = {'kind': kind, 'name': name}
if kind == 'skill':
    d = os.path.join(home, '.claude', 'skills', name)
    meta, body = fm(read(os.path.join(d, 'SKILL.md')))
    res.update({'description': meta.get('description', ''), 'body': body, 'path': d, 'files': files(d)})
else:
    ip = json.load(open(os.path.join(home, '.claude', 'plugins', 'installed_plugins.json')))
    ent = (ip.get('plugins') or {}).get(name) or []
    ent = ent[0] if isinstance(ent, list) and ent else ent
    root = (ent or {}).get('installPath') or ''
    man = {}
    try: man = json.load(open(os.path.join(root, '.claude-plugin', 'plugin.json')))
    except Exception: pass
    # 有的插件把说明、语言服务等写在插件市场的总清单里（strict: false），补上插件自己没写的
    market = name.split('@', 1)[1] if '@' in name else ''
    try:
        mj = json.load(open(os.path.join(home, '.claude', 'plugins', 'marketplaces', market, '.claude-plugin', 'marketplace.json')))
        for e in mj.get('plugins') or []:
            if e.get('name') == name.split('@')[0]:
                for k, v in e.items():
                    if k not in man or not man[k]: man[k] = v
    except Exception: pass
    hooks = []
    try:
        hj = json.load(open(os.path.join(root, 'hooks', 'hooks.json')))
        hooks = sorted((hj.get('hooks') or {}).keys()) + ['代码模块 ' + os.path.basename(x) for x in (hj.get('modules') or [])]
    except Exception: pass
    if isinstance(man.get('hooks'), dict): hooks = sorted(set(hooks) | set(man['hooks'].keys()))
    mcp = []
    try: mcp = sorted((json.load(open(os.path.join(root, '.mcp.json'))).get('mcpServers') or {}).keys())
    except Exception: pass
    if isinstance(man.get('mcpServers'), dict): mcp = sorted(set(mcp) | set(man['mcpServers'].keys()))
    lsp = sorted(man['lspServers'].keys()) if isinstance(man.get('lspServers'), dict) else []
    author = man.get('author')
    res.update({
        'path': root, 'version': (ent or {}).get('version') or man.get('version') or '',
        'description': man.get('description') or '',
        'author': author.get('name') if isinstance(author, dict) else (author or ''),
        'homepage': man.get('homepage') or man.get('repository') or '',
        'commands': items('commands/**/*.md', root, lambda r: '/' + r[len('commands/'):-3].replace('/', ':')),
        'skills': items('skills/*/SKILL.md', root, lambda r: r.split('/')[1]),
        'agents': items('agents/*.md', root, lambda r: os.path.basename(r)[:-3]),
        'hooks': hooks, 'mcp': mcp, 'lsp': lsp,
        'options': [{'key': k, 'title': (v or {}).get('title') or k, 'description': (v or {}).get('description') or '', 'default': (v or {}).get('default')} for k, v in (man.get('userConfig') or {}).items() if isinstance(v, dict)][:40],
        'readme': read(os.path.join(root, 'README.md'), 30000),
        'files': files(root),
    })
print(json.dumps(res, ensure_ascii=False))
`;

export interface McpSpec {
  name: string;
  transport?: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

export interface McpEntry {
  name: string;
  scope: 'user' | 'local' | 'project';
  config: { env?: string[]; headers?: string[]; [k: string]: unknown };
}

export interface GlobalCaps {
  mcp: McpEntry[];
  skills: Array<{ name: string; dir: string; description: string }>;
  plugins: string[];
}

/** AgentRemote 里 Skill 添加、删除用到的方法。 */
export interface FsRemote {
  homeDir(): Promise<string>;
  mkdirp(p: string): Promise<void>;
  uploadFile(local: string, remotePath: string): Promise<void>;
  remove(p: string): Promise<void>;
}

const NO_PYTHON_RE = /python3: command not found|not found|xcode-select|developer tools/i;

/** 读 MCP、Skill、插件列表；wd 是工作目录（VM 上的路径），用来找 local 和 project 范围的 MCP。 */
export async function globalCaps(r: ExecRemote, wd: string): Promise<GlobalCaps> {
  const res = await r.exec(`${FIND_PY}; "$__p" - ${shQuote(r.toShell(wd))}`, CAPS_SCRIPT);
  if (res.code !== 0) throw new Error(NO_PYTHON_RE.test(res.err) ? '服务器上没有 python3，无法读取 MCP 和 Skill 列表' : (res.err || '读取失败').slice(-300));
  return JSON.parse(res.out) as GlobalCaps;
}

/** 点开一个 Skill 或插件看详情。 */
export async function capsDetail(r: ExecRemote, kind: string, name: string): Promise<unknown> {
  if (!['skill', 'plugin'].includes(kind) || !/^[\w.@:+-]{1,128}$/.test(name) || name.startsWith('.')) throw new Error('参数不对');
  const res = await r.exec(`${FIND_PY}; "$__p" - ${shQuote(kind)} ${shQuote(name)}`, CAPS_DETAIL_SCRIPT);
  if (res.code !== 0) throw new Error((res.err || '读取失败').slice(-300));
  return JSON.parse(res.out);
}

/** 把一段文字里出现的这些秘密值换掉（含 JSON 转义后的写法；header 值里长的一段单独也换）。 */
export function redactValues(text: string, values: string[]): string {
  const pieces = new Set<string>();
  for (const v of values) {
    if (typeof v !== 'string' || v === '') continue;
    pieces.add(v);
    pieces.add(JSON.stringify(v).slice(1, -1));
    for (const t of v.split(/\s+/)) if (t.length >= 8) pieces.add(t);
  }
  let out = text;
  for (const p of [...pieces].sort((a, b) => b.length - a.length)) out = out.split(p).join('***');
  return out;
}

function stringMap(m: unknown, what: string): Record<string, string> {
  if (m === undefined || m === null) return {};
  if (typeof m !== 'object' || Array.isArray(m)) throw new Error(`${what}格式不对`);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(m)) {
    if (typeof v !== 'string') throw new Error(`${what}的值要是文字`);
    out[k] = v;
  }
  return out;
}

/** 添加 MCP 服务器：配置只走 stdin。 */
export async function mcpAdd(r: ExecRemote, spec: McpSpec): Promise<void> {
  if (!spec || !MCP_NAME_RE.test(spec.name || '')) throw new Error('名称只能用字母、数字、下划线和短横线');
  let config: Record<string, unknown>;
  let secrets: string[];
  if (spec.transport === 'http' || spec.transport === 'sse') {
    if (!/^https?:\/\//.test(spec.url || '')) throw new Error('请填写 http(s) 地址');
    const headers = stringMap(spec.headers, '请求头');
    config = { type: spec.transport, url: spec.url, headers };
    secrets = Object.values(headers);
  } else {
    if (!spec.command) throw new Error('请填写启动命令');
    const env = stringMap(spec.env, '环境变量');
    const args = Array.isArray(spec.args) ? spec.args.map(String) : [];
    config = { type: 'stdio', command: String(spec.command), args, env };
    secrets = Object.values(env);
  }
  const res = await r.exec(`${CLAUDE} mcp add-json -s user -- ${shQuote(spec.name)} - 2>&1`, JSON.stringify(config));
  if (res.code !== 0) throw new Error(redactValues(`${res.out}\n${res.err}`.trim(), secrets).slice(-400) || '添加失败');
}

export async function mcpRemove(r: ExecRemote, name: string, scope: string, wd: string): Promise<void> {
  if (!MCP_NAME_RE.test(name || '')) throw new Error('名称不合法');
  const sc = scope === 'local' || scope === 'project' ? scope : 'user';
  const res = await r.exec(`cd ${shQuote(r.toShell(wd))} && ${CLAUDE} mcp remove -s ${sc} ${shQuote(name)} 2>&1`);
  if (res.code !== 0) throw new Error(res.out.trim().slice(-400) || '删除失败');
}

/** `claude mcp list` 的连接状态，按名字。 */
export async function mcpStatus(r: ExecRemote, wd: string): Promise<Record<string, { ok: boolean; text: string }>> {
  const res = await r.exec(`cd ${shQuote(r.toShell(wd))} && ${CLAUDE} mcp list 2>&1`);
  const status: Record<string, { ok: boolean; text: string }> = {};
  for (const line of res.out.split('\n')) {
    // 形如 "name: 命令或地址 - ✔ Connected" / "- ✘ Failed to connect — 原因"（不同版本勾叉字符不同）
    const m = /^([A-Za-z0-9_-]+):\s.*\s-\s([✓✔✗✘!⚠])\s*(.*)$/u.exec(line.trim());
    if (m) status[m[1]!] = { ok: /[✓✔]/.test(m[2]!), text: m[3]!.split(/\s+[—-]\s+/)[0]! };
  }
  return status;
}

export async function pluginList(r: ExecRemote, o: { available?: boolean } = {}): Promise<{ installed: Array<Record<string, unknown>>; available: Array<Record<string, unknown>> | null }> {
  const res = await r.exec(`${CLAUDE} plugin list --json${o.available ? ' --available' : ''} 2>&1`);
  const i = res.out.search(/[[{]/);
  let j: unknown = null;
  try { j = i >= 0 ? JSON.parse(res.out.slice(i)) : null; } catch { /* 老版本没有 --json */ }
  if (!j || typeof j !== 'object') throw new Error('读取插件列表失败（服务器上的 Claude Code 可能太旧）：' + res.out.slice(-200));
  if (Array.isArray(j)) return { installed: j as Array<Record<string, unknown>>, available: null };
  const o2 = j as { installed?: Array<Record<string, unknown>>; available?: Array<Record<string, unknown>> };
  return { installed: o2.installed || [], available: o2.available || [] };
}

const PLUGIN_ACTIONS = ['install', 'uninstall', 'enable', 'disable', 'update'];
export async function pluginAction(r: ExecRemote, o: { action: string; id: string; scope?: string; projectPath?: string }): Promise<{ out: string }> {
  if (!PLUGIN_ACTIONS.includes(o.action)) throw new Error('不支持的操作');
  if (!PLUGIN_ID_RE.test(o.id || '')) throw new Error('插件名称不合法');
  const sc = o.scope && ['user', 'project', 'local'].includes(o.scope) && o.action !== 'install' && o.action !== 'update' ? ` --scope ${o.scope}` : '';
  // 项目级插件要在那个项目目录里操作
  const cd = o.projectPath && o.scope !== 'user' ? `cd ${shQuote(r.toShell(o.projectPath))} && ` : '';
  const res = await r.exec(`${cd}${CLAUDE} plugin ${o.action}${sc} ${shQuote(o.id)} 2>&1`);
  if (res.code !== 0) throw new Error(res.out.trim().slice(-400) || '操作失败');
  return { out: res.out.trim().slice(-400) };
}

/**
 * 添加 Skill：src 是主进程自己的选择框选中的文件夹（里面有 SKILL.md）或单个 SKILL.md。
 * 名字取文件夹名（单个文件时取 SKILL.md 里的 name），不合法时在上传之前拒绝；跳过符号链接。
 */
export async function skillAdd(r: FsRemote, src: string): Promise<{ name: string }> {
  // 先看原样给的最后一段：<目录>/x/.. 解析后会变成上一级目录的名字
  const raw = path.basename(src);
  if (raw === '.' || raw === '..') throw new Error('Skill 名称不合法：' + raw);
  const abs = path.resolve(src);
  const st = fs.lstatSync(abs);
  if (st.isSymbolicLink()) throw new Error('不支持选快捷方式或链接');
  let name: string;
  if (st.isDirectory()) {
    if (!fs.existsSync(path.join(abs, 'SKILL.md'))) throw new Error('这个文件夹里没有 SKILL.md');
    name = path.basename(abs);
  } else {
    const t = fs.readFileSync(abs, 'utf8');
    const m = /^---\s*\n[\s\S]*?^name:\s*["']?([^"'\n]+)["']?\s*$/m.exec(t);
    name = m ? m[1]!.trim() : path.basename(abs, path.extname(abs));
  }
  if (!SKILL_NAME_RE.test(name)) throw new Error('Skill 名称只能用字母、数字、下划线、点和短横线，不能以点开头：' + name);
  const home = await r.homeDir();
  const dest = path.posix.join(home, '.claude', 'skills', name);
  const upload = async (local: string, remoteDir: string): Promise<void> => {
    await r.mkdirp(remoteDir);
    for (const ent of fs.readdirSync(local, { withFileTypes: true })) {
      if (ent.name === '.DS_Store' || ent.isSymbolicLink()) continue;
      const lp = path.join(local, ent.name);
      if (ent.isDirectory()) await upload(lp, path.posix.join(remoteDir, ent.name));
      else if (ent.isFile()) await r.uploadFile(lp, path.posix.join(remoteDir, ent.name));
    }
  };
  if (st.isDirectory()) await upload(abs, dest);
  else {
    await r.mkdirp(dest);
    await r.uploadFile(abs, path.posix.join(dest, 'SKILL.md'));
  }
  return { name };
}

export async function skillRemove(r: FsRemote, dir: string): Promise<void> {
  if (!SKILL_NAME_RE.test(dir || '')) throw new Error('名称不合法');
  const home = await r.homeDir();
  await r.remove(path.posix.join(home, '.claude', 'skills', dir));
}
