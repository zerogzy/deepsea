// 端到端测试：P1b 文件和流（tasks 11.1，design.md 决策 15「端到端」），用命令行客户端：
//   - 上传、下载一个 50 MiB 的文件，比对 sha256；
//   - ls 家目录；
//   - exec --stream 跑 claude -p，确认输出是边产生边显示的。
// 依据：openspec/changes/p1b-files-and-streams/design.md 决策 7（相对路径相对家目录）、14（命令行用法和输出格式）、15；
// 接口：packages/cli/src/main.ts 文件头（upload、download、ls、exec --stream 的用法和输出约定）、
// packages/test-kit/src/vm.ts（开发 VM 拓扑）。
//
// 拓扑：和 p0-acceptance.e2e.test.ts 相同。宿主机上跑测试网关（startTestGateway，假凭据）和 CLI 子进程；开发 VM 里跑
// 真实中转端（startVmAgent，经 ssh 反向隧道连网关）。文件和流都经 CLI，不走原始协议连接。
//
// 临时文件：本地的放在 makeTempDir 建的 deepsea-test-<运行编号>-e2efiles-* 目录；远端的放在 VM 的
// /tmp/deepsea-test-<运行编号>-e2efiles-<随机> 目录（vmExec 建）。收尾都删掉，远端的 50 MiB 文件随目录一起删。
//
// 计时：上传、下载各自从启动 CLI 到它退出的毫秒数（含 CLI 启动和连网关），以 E2E-TIMING 开头的行打到 console.log。
//
// 额度：只在最后一项跑一次 claude -p（数到 200，不用工具、不保存会话），不开会话。
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, createReadStream, existsSync, openSync, readdirSync, rmSync, writeSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { getRunId, makeTempDir, startTestGateway, startVmAgent, syncToVm, vmExec } from '../../../test-kit/src/index.ts';
import type { TestGateway, VmAgent } from '../../../test-kit/src/index.ts';
import { Cleanups, CLIENT, cliEnv, runCli, writeCaFile } from '../scenarios/cli-client/helpers.ts';

const MIB = 1024 * 1024;
const FILE_SIZE = 50 * MIB;
/** 50 MiB 经 ssh 隧道传一趟的上限，给足时间。 */
const TRANSFER_TIMEOUT = 300_000;

/**
 * 远端临时目录（VM 上，绝对路径，deepsea-test- 前缀）。运行编号只含小写字母和数字（RUN_ID_PATTERN），
 * 整个路径只含 [a-z0-9/-]，可以直接放进 vmExec 的命令。
 */
const REMOTE_DIR = `/tmp/deepsea-test-${getRunId()}-e2efiles-${randomUUID().slice(0, 8)}`;
const REMOTE_FILE = `${REMOTE_DIR}/big.bin`;

/**
 * exec --stream 跑的命令。参数照 claude-remote 的 askBtw；CLI 把 -- 之后的参数用空格连接成一条命令交给远端的 shell，
 * 所以整条命令写成一个参数，空的 --tools 和提示词自己加引号。claude 的 --tools 是可变参数，会把跟在后面的
 * 提示词也当成工具名吞掉（claude 报 "was read as a value of --tools, not as a prompt"），所以提示词前加 --
 * 结束选项解析；askBtw 是从 stdin 送提示词，没有这个问题。claude 用 docs/dev-vm.md 装的路径
 * （e2e-vm-agent.ts 给中转端配的也是它），不依赖 exec 的 shell 有没有把 ~/.npm-global/bin 加进 PATH。
 */
const PROMPT_COUNT = '从 1 数到 200，每行一个阿拉伯数字，不要输出其他任何内容，不要使用任何工具。';
const CLAUDE_COMMAND =
  '"$HOME/.npm-global/bin/claude" -p --output-format stream-json --verbose --include-partial-messages ' +
  `--no-session-persistence --tools '' -- '${PROMPT_COUNT}'`;

/** ls 的一行（决策 14）：<类型> <大小> <修改时间（UTC 的 ISO 8601）> <名字>。 */
const LS_LINE = /^([dl?-]) (\d+) (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z) (.+)$/;

/**
 * 「边产生边显示」的判据（见 exec --stream 那个测试的注释）：
 * 相隔不到 BURST_GAP_MS 的到达算同一阵；带文字增量的阵数至少 MIN_BURSTS，第一条和最后一条文字增量到达相隔至少 MIN_SPAN_MS。
 */
const BURST_GAP_MS = 50;
const MIN_BURSTS = 5;
const MIN_SPAN_MS = 1000;

async function sha256File(file: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(file)) h.update(chunk as Buffer);
  return h.digest('hex');
}

/** 写 size 字节的随机内容（每次 1 MiB），返回 sha256。 */
function writeRandomFile(file: string, size: number): string {
  const h = createHash('sha256');
  const fd = openSync(file, 'wx');
  try {
    for (let left = size; left > 0; left -= MIB) {
      const buf = randomBytes(Math.min(MIB, left));
      h.update(buf);
      writeSync(fd, buf);
    }
  } finally {
    closeSync(fd);
  }
  return h.digest('hex');
}

/** 按码点比较（JS 的 < 比的是 UTF-16 码元，增补平面的字符会排错）。 */
function compareCodePoints(a: string, b: string): number {
  const x = [...a];
  const y = [...b];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!;
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

/** 检查 ls 的标准输出符合决策 14 的格式，返回解析出的条目。 */
function parseLs(stdout: string): Array<{ type: string; size: number; mtime: string; name: string }> {
  expect(stdout.endsWith('\n'), 'ls output ends with a newline').toBe(true);
  const lines = stdout.slice(0, -1).split('\n');
  const entries = lines.map((line) => {
    const m = LS_LINE.exec(line);
    expect(m, `ls line does not match "<type> <size> <mtime> <name>": ${JSON.stringify(line)}`).not.toBeNull();
    const [, type, size, mtime, name] = m!;
    // 修改时间是合法的 UTC 时间
    expect(Number.isNaN(Date.parse(mtime!)), `mtime ${mtime}`).toBe(false);
    // 转义之后名字里没有控制字符（C0、DEL、C1）
    expect(/[\u0000-\u001f\u007f-\u009f]/.test(name!), `unescaped control character in ${JSON.stringify(name)}`).toBe(false);
    return { type: type!, size: Number(size), mtime: mtime!, name: name! };
  });
  // 按名字的码点排序。名字里有转义（反斜杠）时，转义后的写法和原名的顺序可能不一致，只在没有转义时检查
  const names = entries.map((e) => e.name);
  if (!names.some((n) => n.includes('\\'))) {
    expect(names, 'ls entries sorted by code point').toEqual([...names].sort(compareCodePoints));
  }
  return entries;
}

describe('P1b 端到端：上传下载、ls、exec --stream', () => {
  const cleanups = new Cleanups();
  let gw: TestGateway;
  let agent: VmAgent;
  let connArgs: string[];
  let env: NodeJS.ProcessEnv;
  let localDir: string;

  beforeAll(async () => {
    await syncToVm();
    gw = await startTestGateway();
    cleanups.add(() => gw.close());
    agent = await startVmAgent(gw);
    cleanups.add(() => agent.stop());
    const caFile = writeCaFile(gw.ca);
    connArgs = ['--url', `${gw.url}/client`, '--ca', caFile];
    env = cliEnv({ DEEPSEA_TOKEN: gw.clientToken(CLIENT) });

    localDir = makeTempDir('e2efiles');
    cleanups.add(() => rmSync(localDir, { recursive: true, force: true, maxRetries: 3 }));
    // 先登记清理再建：建到一半失败也删
    cleanups.add(async () => void (await vmExec(`rm -rf -- ${REMOTE_DIR}`).catch(() => {})));
    const mk = await vmExec(`mkdir -m 700 -- ${REMOTE_DIR}`);
    expect(mk.code, mk.stderr).toBe(0);
  }, 900_000);

  afterAll(() => cleanups.run(), 120_000);

  test('cli-client / ls 家目录：退出码 0，至少一行，每行符合 "<类型> <大小> <修改时间> <名字>"，按码点排序', async () => {
    // 相对路径相对中转端用户的家目录解析（决策 7），"." 就是家目录
    const cli = runCli(['ls', ...connArgs, '.'], env, cleanups);
    const exit = await cli.waitExit(60_000);
    expect(exit, cli.describe()).toEqual({ code: 0, signal: null });
    const entries = parseLs(cli.stdout);
    expect(entries.length).toBeGreaterThanOrEqual(1);
    // 家目录里一定有端到端测试的同步目录 ~/deepsea-e2e（E2E_VM_WORK 的上一级），是目录
    expect(entries.find((e) => e.name === 'deepsea-e2e'), cli.describe()).toMatchObject({ type: 'd' });
    // 名字都是 UTF-8、条目远不到 10000 个，不应有截断和省略的提示
    expect(cli.stderr, cli.describe()).toBe('');
  }, 120_000);

  test('cli-client / 上传下载 50 MiB：远端和下载回来的文件 sha256 都和原文件一致', async () => {
    const src = path.join(localDir, 'src.bin');
    const back = path.join(localDir, 'back.bin');
    const hash = writeRandomFile(src, FILE_SIZE);

    // ---- 上传 ----
    const t0 = Date.now();
    const up = runCli(['upload', ...connArgs, src, REMOTE_FILE], env, cleanups);
    const upExit = await up.waitExit(TRANSFER_TIMEOUT);
    const uploadMs = Date.now() - t0;
    console.log(`E2E-TIMING upload 50MiB ${uploadMs} ms`);
    expect(upExit, up.describe()).toEqual({ code: 0, signal: null });
    // 成功时不输出
    expect(up.stdout).toBe('');
    expect(up.stderr).toBe('');

    // 远端文件的大小和哈希；目录里只有它（临时的 .part 已改名，没有残留）
    const remote = await vmExec(`stat -c %s -- ${REMOTE_FILE} && sha256sum -- ${REMOTE_FILE} && ls -A -- ${REMOTE_DIR}`, 120_000);
    expect(remote.code, remote.stderr).toBe(0);
    const [remoteSize, remoteSum, ...remoteNames] = remote.stdout.trim().split('\n');
    expect(Number(remoteSize)).toBe(FILE_SIZE);
    expect(remoteSum!.split(/\s+/)[0], 'sha256 of the uploaded file on the VM').toBe(hash);
    expect(remoteNames).toEqual(['big.bin']);

    // ls 一个已知内容的目录：格式和值都对得上
    const ls = runCli(['ls', ...connArgs, REMOTE_DIR], env, cleanups);
    expect(await ls.waitExit(60_000), ls.describe()).toEqual({ code: 0, signal: null });
    const lsEntries = parseLs(ls.stdout);
    expect(lsEntries.map(({ type, size, name }) => ({ type, size, name }))).toEqual([{ type: '-', size: FILE_SIZE, name: 'big.bin' }]);

    // ---- 下载 ----
    const t1 = Date.now();
    const down = runCli(['download', ...connArgs, REMOTE_FILE, back], env, cleanups);
    const downExit = await down.waitExit(TRANSFER_TIMEOUT);
    const downloadMs = Date.now() - t1;
    console.log(`E2E-TIMING download 50MiB ${downloadMs} ms`);
    expect(downExit, down.describe()).toEqual({ code: 0, signal: null });
    expect(down.stdout).toBe('');
    expect(down.stderr).toBe('');
    expect(existsSync(back)).toBe(true);
    expect(await sha256File(back), 'sha256 of the downloaded file').toBe(hash);
    // 本地临时的 .part 已改名，没有残留（目录里是 pid 文件、原文件和下载回来的文件）
    expect(readdirSync(localDir).filter((n) => n.endsWith('.part'))).toEqual([]);
  }, 900_000);

  // 「边产生边显示」的判据：
  // - 记下 CLI 标准输出每一块（'data' 事件）到达的时间，把 stream-json 的每一行归到补全它的那一块的到达时间；
  // - 相隔不到 50 ms 的到达算同一「阵」。带文字增量（stream_event 的 content_block_delta / text_delta）的阵至少 5 阵，
  //   并且第一条和最后一条文字增量到达相隔至少 1000 ms。
  // 理由：数到 200 的回复有几百个 token，claude 要生成好几秒，--include-partial-messages 让它每生成一点就输出一行增量。
  // 边产生边转发时，增量随生成速度分散在这几秒里，阵数远多于 5。如果中转端或客户端攒到命令结束才发，全部输出
  // （约 100 KB 以内）经本机网关和 ssh 隧道几十毫秒就到齐，只有一阵，最多被 64 KiB 的切块和管道切成几块紧挨着的到达，
  // 相隔远小于 1 秒。用「阵」而不是「块」计数，是因为一次性到达的输出也可能被切成多个 'data' 事件；
  // 用文字增量而不是任意输出，是因为 init 那一行在生成之前就出现，不能说明回复是边生成边显示的。
  test('cli-client / exec --stream 跑 claude -p：输出边产生边显示，退出码 0', async () => {
    const t0 = Date.now();
    const cli = runCli(['exec', '--stream', ...connArgs, '--', CLAUDE_COMMAND], env, cleanups);
    /** 每一块标准输出的到达时间（相对启动 CLI）。runCli 返回后同步注册，第一块之前就在听。 */
    const chunkTimes: number[] = [];
    /** 每一行 stream-json 和补全它的那一块的到达时间。 */
    const lines: Array<{ at: number; text: string }> = [];
    let pending = '';
    cli.child.stdout!.on('data', (d: string) => {
      const at = Date.now() - t0;
      chunkTimes.push(at);
      pending += d;
      let i: number;
      while ((i = pending.indexOf('\n')) >= 0) {
        lines.push({ at, text: pending.slice(0, i) });
        pending = pending.slice(i + 1);
      }
    });
    const exit = await cli.waitExit(300_000);
    const exitAt = Date.now() - t0;
    expect(exit, cli.describe()).toEqual({ code: 0, signal: null });
    expect(pending, 'stdout ends with a complete line').toBe('');

    const msgs = lines
      .filter((l) => l.text.trim() !== '')
      .map((l) => {
        let msg: any;
        try {
          msg = JSON.parse(l.text);
        } catch {
          throw new Error(`stdout line is not JSON: ${JSON.stringify(l.text.slice(0, 200))}\n--- stderr ---\n${cli.stderr}`);
        }
        return { at: l.at, msg };
      });
    // 这一轮正常结束
    const result = msgs.find((m) => m.msg?.type === 'result');
    expect(result, `result line in claude output\n--- stderr ---\n${cli.stderr}`).toBeDefined();
    expect(result!.msg.subtype, JSON.stringify(result!.msg).slice(0, 500)).toBe('success');

    const deltas = msgs.filter(
      (m) => m.msg?.type === 'stream_event' && m.msg?.event?.type === 'content_block_delta' && m.msg?.event?.delta?.type === 'text_delta',
    );
    const text = deltas.map((m) => m.msg.event.delta.text as string).join('');
    // 回复确实是数数（输入形态成立，下面的判据才有意义）
    expect((text.match(/\d+/g) ?? []).map(Number), `reply text: ${text.slice(0, 300)}`).toContain(200);

    const deltaTimes = [...new Set(deltas.map((m) => m.at))].sort((a, b) => a - b);
    let bursts = 0;
    for (let i = 0; i < deltaTimes.length; i++) if (i === 0 || deltaTimes[i]! - deltaTimes[i - 1]! >= BURST_GAP_MS) bursts++;
    const span = deltaTimes.length === 0 ? 0 : deltaTimes[deltaTimes.length - 1]! - deltaTimes[0]!;

    console.log(
      `E2E-TIMING stream first=${chunkTimes[0]} ms last=${chunkTimes[chunkTimes.length - 1]} ms chunks=${chunkTimes.length} ` +
        `exit=${exitAt} ms firstDelta=${deltaTimes[0]} ms lastDelta=${deltaTimes[deltaTimes.length - 1]} ms ` +
        `deltaLines=${deltas.length} deltaBursts=${bursts}`,
    );

    const streamed = bursts >= MIN_BURSTS && span >= MIN_SPAN_MS;
    expect(
      streamed,
      `输出没有边产生边显示：文字增量 ${deltas.length} 行，分 ${bursts} 阵到达（要求至少 ${MIN_BURSTS} 阵，相隔不到 ${BURST_GAP_MS} ms 算一阵），` +
        `第一条到最后一条相隔 ${span} ms（要求至少 ${MIN_SPAN_MS} ms）；标准输出共 ${chunkTimes.length} 块，` +
        `到达时间 ${JSON.stringify(chunkTimes.slice(0, 50))}${chunkTimes.length > 50 ? ' ...' : ''}，命令在 ${exitAt} ms 结束`,
    ).toBe(true);
  }, 360_000);
});
