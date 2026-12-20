// 各方法参数、结果和帧字段的运行时 schema（zod）。

import * as z from 'zod';
import { ERROR_CODES } from './errors.ts';
import { EXEC_MAX_TIMEOUT_MS, ID_PATTERN, MAX_ID_LENGTH } from './methods.ts';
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

/** 非空、不含 NUL 的字符串：命令、路径、模型名。Node 的 spawn 和 fs 遇到 NUL 会同步抛异常。 */
const safeText = z.string().min(1).refine((v) => !v.includes('\0'));

type ParamSchemas = { [M in Method]: z.ZodType<ParamsOf<M>> };
type ResultSchemas = { [M in Method]: z.ZodType<ResultOf<M>> };

export const paramSchemas: ParamSchemas = {
  'session.open': z.object({ cwd: safeText.optional(), model: safeText.optional() }),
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
};

const emptyResult = empty as z.ZodType<Record<string, never>>;

export const resultSchemas: ResultSchemas = {
  'session.open': z.object({ sid: idSchema }),
  'session.send': emptyResult,
  'session.interrupt': emptyResult,
  'session.close': emptyResult,
  'session.list': z.object({
    sessions: failFastArray(
      z.object({ sid: idSchema, state: z.enum(['idle', 'running', 'ended']), lastSeq: seqSchema }),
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
