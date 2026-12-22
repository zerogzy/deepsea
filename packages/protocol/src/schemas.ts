// 各方法参数、结果和帧字段的运行时 schema（zod）。

import * as z from 'zod';
import { ERROR_CODES } from './errors.ts';
import { EFFORT_LEVELS, EXEC_MAX_TIMEOUT_MS, ID_PATTERN, MAX_ID_LENGTH, MAX_TASK_ID_LENGTH, PERMISSION_MODES } from './methods.ts';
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
function failFastArray<T extends z.ZodType>(item: T) {
  return z
    .custom<unknown[]>((v) => {
      if (!Array.isArray(v)) return false;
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

type ParamSchemas = { [M in Method]: z.ZodType<ParamsOf<M>> };
type ResultSchemas = { [M in Method]: z.ZodType<ResultOf<M>> };

export const paramSchemas: ParamSchemas = {
  'session.open': z.object({
    cwd: safeText.optional(),
    model: safeText.optional(),
    permissionMode: permissionModeSchema.optional(),
    effort: effortSchema.optional(),
    resume: uuidSchema.optional(),
  }),
  'session.send': z.object({ sid: idSchema, message: userMessageSchema }) as z.ZodType<ParamsOf<'session.send'>>,
  'session.interrupt': z.object({ sid: idSchema }),
  'session.close': z.object({ sid: idSchema }),
  'session.list': empty as z.ZodType<ParamsOf<'session.list'>>,
  'session.subscribe': z.object({ sid: idSchema, afterSeq: seqSchema }),
  exec: z.object({
    command: safeText,
    stdin: z.string().optional(),
    cwd: safeText.optional(),
    timeoutMs: z.number().int().min(1).max(EXEC_MAX_TIMEOUT_MS).optional(),
  }),
  'session.answer': z.object({ sid: idSchema, requestId: idSchema, response: permissionAnswerSchema }) as z.ZodType<
    ParamsOf<'session.answer'>
  >,
  'session.setModel': z.object({ sid: idSchema, model: safeText.optional() }),
  'session.setEffort': z.object({ sid: idSchema, effort: effortSchema.nullable() }),
  'session.setPermissionMode': z.object({ sid: idSchema, mode: permissionModeSchema }),
  'session.stopTask': z.object({ sid: idSchema, taskId: safeText.max(MAX_TASK_ID_LENGTH) }),
};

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
