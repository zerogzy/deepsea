// 各方法参数、结果和帧字段的运行时 schema（zod）。

import * as z from 'zod';
import { ERROR_CODES } from './errors.ts';
import {
  EFFORT_LEVELS,
  EXEC_MAX_TIMEOUT_MS,
  FS_FAIL_REASONS,
  FS_LIST_MAX_ENTRIES,
  FS_PATH_MAX_BYTES,
  ID_PATTERN,
  MAX_ID_LENGTH,
  MAX_APPEND_SYSTEM_PROMPT_BYTES,
  MAX_DISABLED_ENTRIES,
  MAX_DISABLED_NAME_LENGTH,
  MAX_TASK_ID_LENGTH,
  PERMISSION_MODES,
  SKILL_NAME_PATTERN,
} from './methods.ts';
import { normalizeMcpServerName } from './mcp-name.ts';
import type { Method, ParamsOf, ResultOf } from './methods.ts';

export const idSchema = z.string().min(1).max(MAX_ID_LENGTH).regex(ID_PATTERN);
const seqSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const positiveSeqSchema = seqSchema.min(1);

/** JSON 对象（不是 null，不是数组），内容原样保留。 */
export const plainObjectSchema = z.custom<Record<string, unknown>>(
  (v) => typeof v === 'object' && v !== null && !Array.isArray(v),
);

/**
 * 遇到第一个不合格的元素就停的数组校验。zod 的 z.array 会给每个不合格的元素各记一条 issue，
 * 帧上限内塞几百万个非法元素就能让解码卡十几秒、占几 GB 内存。先逐个预检、遇错即停，
 * 全部合格后再交给 z.array 生成输出（照常去掉 __proto__ 这类键）。
 */
export function failFastArray<T extends z.ZodType>(item: T, maxLength = Infinity) {
  return z
    .custom<unknown[]>((v) => {
      if (!Array.isArray(v) || v.length > maxLength) return false;
      for (const e of v) if (!item.safeParse(e).success) return false;
      return true;
    })
    .pipe(z.array(item));
}

const userMessageSchema = z.looseObject({
  type: z.literal('user'),
  message: z.looseObject({
    role: z.literal('user'),
    content: z.union([z.string(), failFastArray(z.looseObject({ type: z.string() }))]),
  }),
});

const empty = z.object({});

/** Claude 对话 ID：UUID 形式（8-4-4-4-12 个十六进制字符），大小写都认。 */
const uuidSchema = z.string().regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/);

const permissionModeSchema = z.enum(PERMISSION_MODES);
const effortSchema = z.enum(EFFORT_LEVELS);

/**
 * 审批和提问的回答（design.md 决策 6）：behavior 只能是 allow 或 deny；allow 的 updatedInput 是对象、
 * updatedPermissions 每项是带字符串 type 的对象（遇错即停，内容原样保留）；deny 必须带字符串 message，interrupt 是布尔值。
 * 多余的字段去掉。
 */
const permissionAnswerSchema = z.discriminatedUnion('behavior', [
  z.object({
    behavior: z.literal('allow'),
    updatedInput: plainObjectSchema.optional(),
    updatedPermissions: failFastArray(z.looseObject({ type: z.string() })).optional(),
  }),
  z.object({ behavior: z.literal('deny'), message: z.string(), interrupt: z.boolean().optional() }),
]);

/** 非空、不含 NUL 的字符串：命令、路径、模型名。Node 的 spawn 和 fs 遇到 NUL 会同步抛异常。 */
const safeText = z.string().min(1).refine((v) => !v.includes('\0'));

const utf8Encoder = new TextEncoder();

/**
 * 文件操作的路径（design.md 决策 7、12）：非空、不含 NUL、不含落单的代理项、按 UTF-8 不超过 FS_PATH_MAX_BYTES 字节。
 * 落单的代理项会被 Node 的 fs 换成 U+FFFD，"a\ud800" 实际操作的是 "a\ufffd"，所以拒绝。
 */
const fsPathSchema = safeText.refine(
  // 字符数已经超过字节上限的，字节数一定超过，不用编码
  (v) => v.isWellFormed() && v.length <= FS_PATH_MAX_BYTES && utf8Encoder.encode(v).byteLength <= FS_PATH_MAX_BYTES,
);

/** 流 ID：1 到 2³²−1（和 stream-frames.ts 的 MAX_STREAM_ID 相同；这里不 import 它，免得两个模块循环依赖）。 */
const streamIdSchema = z.number().int().min(1).max(0xffffffff);

const timeoutMsSchema = z.number().int().min(1).max(EXEC_MAX_TIMEOUT_MS);

/** 字节数、条目数：不小于 0 的整数。 */
const countSchema = z.number().int().min(0);
/** 取整的毫秒时间戳，可以是负数（1970 年以前）。 */
const timeMsSchema = z.number().int();

const fsStatSchema = z.object({
  type: z.enum(['file', 'dir', 'symlink', 'other']),
  size: countSchema,
  mtimeMs: timeMsSchema,
  atimeMs: timeMsSchema,
});

/**
 * 附加系统提示（p1c design.md 决策 6）：不含 NUL、按 UTF-8 不超过 MAX_APPEND_SYSTEM_PROMPT_BYTES 字节，空字符串可以。
 * 不含落单的代理项：编码成 UTF-8 时会被换成 U+FFFD，交给 claude 的就不是收到的那份。
 */
const appendSystemPromptSchema = z
  .string()
  .refine(
    (v) =>
      !v.includes('\0') &&
      v.isWellFormed() &&
      v.length <= MAX_APPEND_SYSTEM_PROMPT_BYTES &&
      utf8Encoder.encode(v).byteLength <= MAX_APPEND_SYSTEM_PROMPT_BYTES,
  );

const skillNameSchema = z.string().max(MAX_DISABLED_NAME_LENGTH).regex(SKILL_NAME_PATTERN);

/** MCP 服务器名：非空、不含控制字符、最长 MAX_DISABLED_NAME_LENGTH，并且能规范化（normalizeMcpServerName 不为 null）。 */
const mcpServerNameSchema = z
  .string()
  .min(1)
  .max(MAX_DISABLED_NAME_LENGTH)
  .refine((v) => !/[\u0000-\u001f\u007f]/.test(v) && normalizeMcpServerName(v) !== null);

type ParamSchemas = { [M in Method]: z.ZodType<ParamsOf<M>> };
type ResultSchemas = { [M in Method]: z.ZodType<ResultOf<M>> };

export const paramSchemas: ParamSchemas = {
  'session.open': z
    .object({
      cwd: safeText.optional(),
      model: safeText.optional(),
      permissionMode: permissionModeSchema.optional(),
      effort: effortSchema.optional(),
      resume: uuidSchema.optional(),
      appendSystemPrompt: appendSystemPromptSchema.optional(),
      disabledSkills: failFastArray(skillNameSchema, MAX_DISABLED_ENTRIES).optional(),
      disabledMcpServers: failFastArray(mcpServerNameSchema, MAX_DISABLED_ENTRIES).optional(),
      forkAt: uuidSchema.optional(),
    })
    // 分叉点只能和 resume 一起出现（p1c design.md 决策 6）
    .refine((p) => p.forkAt === undefined || p.resume !== undefined, { path: ['forkAt'] }),
  'session.send': z.object({ sid: idSchema, message: userMessageSchema }) as z.ZodType<ParamsOf<'session.send'>>,
  'session.interrupt': z.object({ sid: idSchema, stopTasks: z.boolean().optional() }),
  'session.close': z.object({ sid: idSchema }),
  'session.list': empty as z.ZodType<ParamsOf<'session.list'>>,
  'session.subscribe': z.object({ sid: idSchema, afterSeq: seqSchema }),
  exec: z.object({
    command: safeText,
    stdin: z.string().optional(),
    cwd: safeText.optional(),
    timeoutMs: timeoutMsSchema.optional(),
  }),
  'session.answer': z.object({ sid: idSchema, requestId: idSchema, response: permissionAnswerSchema }) as z.ZodType<
    ParamsOf<'session.answer'>
  >,
  'session.setModel': z.object({ sid: idSchema, model: safeText.optional() }),
  'session.setEffort': z.object({ sid: idSchema, effort: effortSchema.nullable() }),
  'session.setPermissionMode': z.object({ sid: idSchema, mode: permissionModeSchema }),
  'session.stopTask': z.object({ sid: idSchema, taskId: safeText.max(MAX_TASK_ID_LENGTH) }),
  'exec.stream': z.object({
    streamId: streamIdSchema,
    command: safeText,
    stdin: z.string().optional(),
    cwd: safeText.optional(),
    timeoutMs: timeoutMsSchema.optional(),
  }),
  'fs.download': z.object({ streamId: streamIdSchema, path: fsPathSchema }),
  'fs.upload': z.object({ streamId: streamIdSchema, path: fsPathSchema, overwrite: z.boolean().optional() }),
  'fs.list': z.object({ path: fsPathSchema }),
  'fs.stat': z.object({ path: fsPathSchema }),
  'fs.mkdir': z.object({ path: fsPathSchema, recursive: z.boolean().optional() }),
  'fs.rename': z.object({ from: fsPathSchema, to: fsPathSchema, overwrite: z.boolean().optional() }),
  'fs.remove': z.object({ path: fsPathSchema, recursive: z.boolean().optional() }),
  'fs.realpath': z.object({ path: fsPathSchema }),
  'session.pendingRequests': z.object({ sid: idSchema }),
};

/**
 * 中转端合成的审批请求事件（ControlRequestEvent）：session.pendingRequests 的每一项。input 原样保留；
 * permission_suggestions 每项内容不限，遇错即停只管它是数组。多余的字段去掉。
 */
const controlRequestEventSchema = z.object({
  type: z.literal('control_request'),
  request_id: idSchema,
  request: z.object({
    subtype: z.literal('can_use_tool'),
    tool_name: z.string(),
    input: plainObjectSchema,
    tool_use_id: z.string(),
    permission_suggestions: failFastArray(z.unknown()).optional(),
    decision_reason: z.string().optional(),
    blocked_path: z.string().optional(),
  }),
});

const emptyResult = empty as z.ZodType<Record<string, never>>;

export const resultSchemas: ResultSchemas = {
  'session.open': z.object({ sid: idSchema, claudeSessionId: uuidSchema, attached: z.boolean() }),
  'session.send': emptyResult,
  'session.interrupt': emptyResult,
  'session.close': emptyResult,
  'session.list': z.object({
    sessions: failFastArray(
      z.object({
        sid: idSchema,
        state: z.enum(['idle', 'running', 'dormant', 'ended']),
        lastSeq: seqSchema,
        claudeSessionId: uuidSchema,
        pending: seqSchema,
        // P1c（p1c design.md 决策 7）
        cwd: z.string().min(1),
        model: z.string().nullable(),
        effort: effortSchema.nullable(),
        permissionMode: permissionModeSchema,
        backgroundTasks: countSchema,
      }),
    ),
  }),
  'session.subscribe': emptyResult,
  exec: z.object({
    exitCode: z.number().int().nullable(),
    signal: z.string().nullable(),
    stdout: z.string(),
    stderr: z.string(),
    timedOut: z.boolean(),
    truncated: z.boolean(),
  }),
  'session.answer': emptyResult,
  'session.setModel': emptyResult,
  'session.setEffort': emptyResult,
  'session.setPermissionMode': emptyResult,
  'session.stopTask': emptyResult,
  'exec.stream': emptyResult,
  'fs.download': z.object({ size: countSchema, mtimeMs: timeMsSchema }),
  'fs.upload': emptyResult,
  'fs.list': z.object({
    entries: failFastArray(fsStatSchema.extend({ name: z.string().min(1) }), FS_LIST_MAX_ENTRIES),
    truncated: z.boolean(),
    omitted: countSchema,
  }),
  'fs.stat': fsStatSchema,
  'fs.mkdir': emptyResult,
  'fs.rename': emptyResult,
  'fs.remove': emptyResult,
  'fs.realpath': z.object({ path: z.string().min(1) }),
  'session.pendingRequests': z.object({ requests: failFastArray(controlRequestEventSchema) }),
};

export const rpcErrorSchema = z.object({
  code: z.enum(ERROR_CODES),
  message: z.string(),
  data: z.unknown().optional(),
});

export const streamGapDataSchema = z.object({ oldestSeq: positiveSeqSchema });

export const sessionEventSchema = z.object({
  ch: z.literal('session'),
  sid: idSchema,
  seq: positiveSeqSchema,
  msg: plainObjectSchema,
});

export const agentSessionEventSchema = sessionEventSchema.extend({ cid: idSchema });

export const agentStatusSchema = z.object({ ch: z.literal('ctl'), type: z.literal('agent_status'), online: z.boolean() });

export const clientGoneSchema = z.object({ ch: z.literal('ctl'), type: z.literal('client_gone'), cid: idSchema });

// P1b 的 ctl（design.md 决策 13）
export const clientFlowSchema = z.object({ ch: z.literal('ctl'), type: z.literal('client_flow'), cid: idSchema, paused: z.boolean() });

export const subscriptionLostSchema = z.object({
  ch: z.literal('ctl'),
  type: z.literal('subscription_lost'),
  sid: idSchema,
  oldestSeq: positiveSeqSchema,
});

export const agentSubscriptionLostSchema = subscriptionLostSchema.extend({ cid: idSchema });

export const fsFailedDataSchema = z.object({ reason: z.enum(FS_FAIL_REASONS) });

export const streamEndSchemas = {
  'exec.stream': z.object({ exitCode: z.number().int().nullable(), signal: z.string().nullable(), timedOut: z.boolean() }),
  'fs.download': z.object({ bytes: countSchema }),
  'fs.upload': z.object({ bytes: countSchema }),
};
