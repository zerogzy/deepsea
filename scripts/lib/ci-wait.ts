// pnpm ci:wait [分支]：等 GitHub Actions 跑完当前提交，只打印结果（fix/dev-scripts）。
//   1. 不带参数时取当前分支；要等的提交是这个分支在本地的最新提交（当前分支就是 HEAD）；
//   2. 在这个分支的 test.yml 运行里找 headSha 等于它的，有几次（手动重跑）取最新的；
//      还没出现就每 5 秒查一次，最多等 2 分钟；
//   3. 运行结束后每个 job 打印一行：名字、结论、用时；
//   4. 有失败的，`gh run view --log-failed` 的完整日志写进 .dev/tmp/，只打印失败用例的名字、断言信息和位置。
// 全部成功以 0 退出；有 job 不成功以 1 退出；找不到运行、gh 出错、等太久以 2 退出。不推送。
// gh、git、等待、时钟和写日志都经 CiDeps 注入，单元测试用假的。
import { formatFailures, parseTscErrors, parseVitestFailures, stripAnsi, tailLines } from './test-failures.ts';

export const REPO = 'zerogzy/deepsea';
export const WORKFLOW = 'test.yml';
export const FIND_TIMEOUT_MS = 120_000;
export const FIND_INTERVAL_MS = 5_000;
export const POLL_INTERVAL_MS = 15_000;
/** 运行开始后最多等多久。最慢的 job 设计上不超过 10 分钟（docs/ci.md），排队再留些余量。 */
export const RUN_TIMEOUT_MS = 60 * 60_000;
/** 算作通过的 job 结论。 */
const PASSING = new Set(['success', 'skipped', 'neutral']);
/** 每个失败的 job 最多列几个用例。 */
export const MAX_FAILURES_PER_JOB = 3;

export interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export interface CiDeps {
  gh: (args: string[]) => CommandResult;
  git: (args: string[]) => CommandResult;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** 把完整日志写进 .dev/tmp/<name>，返回相对仓库根的路径。 */
  writeLog: (name: string, text: string) => string;
  print: (line: string) => void;
}

export class CiWaitError extends Error {
  override name = 'CiWaitError';
}

interface RunListItem {
  databaseId: number;
  headSha: string;
  status: string;
}

export interface Job {
  name: string;
  status: string;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

interface RunView {
  status: string;
  conclusion: string | null;
  url: string;
  jobs: Job[];
}

function ok(r: CommandResult, what: string): string {
  if (r.status !== 0) throw new CiWaitError(`${what} 失败：${(r.stderr || r.stdout).trim().split('\n')[0] ?? ''}`);
  return r.stdout;
}

function parseJson<T>(text: string, what: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new CiWaitError(`${what} 的输出不是 JSON`);
  }
}

/** 用时：`1m05s`、`42s`；没开始或没结束的为 `-`。 */
export function formatDuration(job: Pick<Job, 'startedAt' | 'completedAt'>): string {
  if (!job.startedAt || !job.completedAt) return '-';
  const ms = Date.parse(job.completedAt) - Date.parse(job.startedAt);
  if (!Number.isFinite(ms) || ms < 0) return '-';
  const s = Math.round(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s` : `${s}s`;
}

export function formatJobs(jobs: readonly Job[]): string[] {
  const width = Math.max(0, ...jobs.map((j) => j.name.length));
  return jobs.map((j) => `${j.name.padEnd(width)}  ${(j.conclusion ?? j.status).padEnd(9)}  ${formatDuration(j)}`);
}

/**
 * 把 `gh run view --log-failed` 的输出按 job 分开。每行是 `<job>\t<步骤>\t<时间戳> <内容>`，
 * 去掉时间戳（续行没有时间戳）只留内容。
 */
export function splitFailedLog(log: string): Map<string, string> {
  const out = new Map<string, string[]>();
  for (const raw of log.replace(/\r\n/g, '\n').split('\n')) {
    const first = raw.indexOf('\t');
    const second = first === -1 ? -1 : raw.indexOf('\t', first + 1);
    if (second === -1) continue;
    const job = raw.slice(0, first);
    const content = raw.slice(second + 1).replace(/^﻿?\d{4}-\d{2}-\d{2}T[\d:.]+Z ?/, '');
    let lines = out.get(job);
    if (lines === undefined) out.set(job, (lines = []));
    lines.push(content);
  }
  return new Map([...out].map(([k, v]) => [k, v.join('\n')]));
}

/**
 * 一个失败 job 的日志里挑出要打印的条目，每条是要连着打印的几行：先找 vitest 的失败用例、tsc 的错误（每个两行），
 * 都没有就取 GitHub 标出的错误行或日志末尾（每行一条）。
 */
export function summarizeJobLog(text: string): string[][] {
  const failures = [...parseVitestFailures(text), ...parseTscErrors(text)];
  if (failures.length > 0) return failures.map((f) => formatFailures([f], 1, '  '));
  // "Process completed with exit code 1." 每个失败的 job 都有，不带信息，去掉。
  const useful = stripAnsi(text)
    .split('\n')
    .filter((l) => !l.includes('Process completed with exit code'));
  const errors = useful.filter((l) => l.startsWith('##[error]')).map((l) => l.slice('##[error]'.length).trim());
  const lines = errors.length > 0 ? errors.slice(0, 3) : tailLines(useful.join('\n').replace(/##\[\w+\]/g, ''), 3);
  return lines.map((l) => [`  ${l.length > 160 ? `${l.slice(0, 160)}…` : l}`]);
}

/**
 * 按行数上限排出各失败 job 的条目：每个 job 先打印 `<job>：`，再放它的条目，每个 job 最多 MAX_FAILURES_PER_JOB 条；
 * 放不下的只计数，最后一行写"另有 N 条没列出"。至少放下第一个 job 的第一条。
 */
export function layoutFailures(jobs: readonly { name: string; entries: string[][] }[], budget: number): string[] {
  const out: string[] = [];
  let omitted = 0;
  for (const job of jobs) {
    let headerShown = false;
    job.entries.forEach((entry, i) => {
      const need = entry.length + (headerShown ? 0 : 1);
      const reserve = 1; // 留给"另有 N 条"那一行
      if (i >= MAX_FAILURES_PER_JOB || (out.length > 0 && out.length + need + reserve > budget)) {
        omitted++;
        return;
      }
      if (!headerShown) out.push(`${job.name}：`);
      headerShown = true;
      out.push(...entry);
    });
  }
  if (omitted > 0) out.push(`…另有 ${omitted} 条没列出，见完整日志`);
  return out;
}

/** 正常时总输出不超过这么多行。 */
export const MAX_OUTPUT_LINES = 20;

async function findRun(deps: CiDeps, branch: string, sha: string): Promise<number> {
  const deadline = deps.now() + FIND_TIMEOUT_MS;
  for (;;) {
    const out = ok(
      deps.gh([
        'run', 'list', '-R', REPO, '--workflow', WORKFLOW, '--branch', branch,
        '--json', 'databaseId,headSha,status', '--limit', '20',
      ]),
      'gh run list',
    );
    const hits = parseJson<RunListItem[]>(out, 'gh run list').filter((r) => r.headSha === sha);
    if (hits.length > 0) return Math.max(...hits.map((r) => r.databaseId));
    if (deps.now() >= deadline) {
      throw new CiWaitError(`等了 ${FIND_TIMEOUT_MS / 1000} 秒，${branch} 上还没有 ${sha.slice(0, 7)} 的运行（推送了吗？）`);
    }
    await deps.sleep(FIND_INTERVAL_MS);
  }
}

async function waitRun(deps: CiDeps, id: number): Promise<RunView> {
  const deadline = deps.now() + RUN_TIMEOUT_MS;
  for (;;) {
    const out = ok(
      deps.gh(['run', 'view', String(id), '-R', REPO, '--json', 'status,conclusion,url,jobs']),
      'gh run view',
    );
    const view = parseJson<RunView>(out, 'gh run view');
    if (view.status === 'completed') return view;
    if (deps.now() >= deadline) throw new CiWaitError(`运行 ${id} 过了 ${RUN_TIMEOUT_MS / 60_000} 分钟还没结束：${view.url}`);
    await deps.sleep(POLL_INTERVAL_MS);
  }
}

async function failedLog(deps: CiDeps, id: number): Promise<string | null> {
  // 运行刚结束时日志可能还没就绪，隔几秒再取，最多三次。
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = deps.gh(['run', 'view', String(id), '-R', REPO, '--log-failed']);
    if (r.status === 0 && r.stdout.trim() !== '') return r.stdout;
    await deps.sleep(FIND_INTERVAL_MS);
  }
  return null;
}

export async function ciWait(argv: readonly string[], deps: CiDeps): Promise<number> {
  if (argv.length > 1 || argv.some((a) => a.startsWith('-'))) {
    deps.print('用法：pnpm ci:wait [分支]（不带参数等当前分支的 HEAD；给了分支名等那个分支的本地最新提交）');
    return 2;
  }
  try {
    const branch = argv[0] ?? ok(deps.git(['rev-parse', '--abbrev-ref', 'HEAD']), 'git rev-parse').trim();
    if (branch === 'HEAD') throw new CiWaitError('当前不在分支上（detached HEAD），请给出分支名');
    const sha = ok(deps.git(['rev-parse', '--verify', `refs/heads/${branch}^{commit}`]), `找本地分支 ${branch}`).trim();
    const id = await findRun(deps, branch, sha);
    deps.print(`${branch} @ ${sha.slice(0, 7)}：运行 ${id}，等它结束…`);
    const view = await waitRun(deps, id);
    for (const l of formatJobs(view.jobs)) deps.print(l);
    // 带 if: 被跳过的 job（skipped）和 neutral 不算失败。
    const failedJobs = view.jobs.filter((j) => !PASSING.has(j.conclusion ?? ''));
    if (view.conclusion === 'success' && failedJobs.length === 0) {
      const skipped = view.jobs.filter((j) => j.conclusion !== 'success').length;
      deps.print(`CI 通过：${view.jobs.length} 个 job 全部成功${skipped > 0 ? `（其中 ${skipped} 个是 skipped 或 neutral）` : ''}`);
      return 0;
    }
    deps.print(`CI 没通过（${view.conclusion ?? view.status}）：${view.url}`);
    const log = await failedLog(deps, id);
    if (log === null) {
      deps.print('取不到失败日志，用 gh run view --log-failed 手动看');
      return 1;
    }
    const path = deps.writeLog(`ci-${id}-failed.log`, log);
    const byJob = splitFailedLog(log);
    const jobs = failedJobs.flatMap((job) => {
      const text = byJob.get(job.name);
      return text === undefined ? [] : [{ name: job.name, entries: summarizeJobLog(text) }];
    });
    // 已经打印了：开头一行、每个 job 一行、"没通过"一行；最后还有"完整日志"一行。
    // job 超过 16 个时余量为负，layoutFailures 仍会放下第一条，总输出会超过 20 行；现在只有 8 个 job。
    const budget = MAX_OUTPUT_LINES - (view.jobs.length + 3);
    for (const l of layoutFailures(jobs, budget)) deps.print(l);
    deps.print(`完整日志 ${path}`);
    return 1;
  } catch (err) {
    if (!(err instanceof CiWaitError)) throw err;
    deps.print(`ci:wait: ${err.message}`);
    return 2;
  }
}
