import { z } from 'zod';
import { objectIdSchema } from '../common.js';

// Node catalogue: for every node type, its configuration schema, its output contract and how it
// may be connected. The editor, the API and the execution engine all read this one table.

export const NODE_TYPES = [
  'trigger.manual',
  'trigger.schedule',
  'trigger.webhook',
  'action.http',
  'ai.agent',
  'logic.condition',
  'logic.delay',
  'human.approval',
  'output',
] as const;
export const nodeTypeSchema = z.enum(NODE_TYPES);
export type NodeType = z.infer<typeof nodeTypeSchema>;

export const TRIGGER_TYPES = ['trigger.manual', 'trigger.schedule', 'trigger.webhook'] as const;
export type TriggerType = (typeof TRIGGER_TYPES)[number];

export const SOURCE_HANDLES = ['true', 'false', 'approved', 'rejected'] as const;
export const sourceHandleSchema = z.enum(SOURCE_HANDLES);
export type SourceHandle = z.infer<typeof sourceHandleSchema>;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

// ---------- Trigger configuration ----------

const CRON_VALUE = '(?:\\d{1,2}|[A-Za-z]{3})';
const CRON_ITEM = `(?:\\*|${CRON_VALUE}(?:-${CRON_VALUE})?)(?:/\\d{1,2})?`;
const CRON_FIELD = `${CRON_ITEM}(?:,${CRON_ITEM})*`;

/**
 * Shape check only: five fields (minute granularity), no seconds and no `@daily`/`L`/`#`
 * extensions. The API additionally parses the expression and rejects ones that never fire.
 */
const cronSchema = z
  .string()
  .max(100)
  .regex(
    new RegExp(`^${CRON_FIELD}(?: ${CRON_FIELD}){4}$`),
    'must be a 5-field cron expression, e.g. "0 9 * * MON-FRI"',
  );

function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const timezoneSchema = z
  .string()
  .max(64)
  // Excludes raw offsets such as "+05:30", which some runtimes accept as a time zone.
  .refine(
    (value) => /^[A-Za-z]/.test(value) && isTimeZone(value),
    'must be an IANA time zone, e.g. "Asia/Kolkata"',
  );

// ---------- HTTP configuration ----------

/** Headers owned by the engine or the transport, or that would store a credential in plain text. */
const FORBIDDEN_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'idempotency-key',
  'authorization',
  'proxy-authorization',
  'cookie',
  'x-api-key',
]);

/** Loopback, private, link-local, CGNAT, benchmarking, multicast and reserved addresses. */
function isNonPublicIPv4([a = 0, b = 0]: number[]): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

/**
 * Returns why `url` is not an acceptable request target, or null. The scheme and host must be
 * literal: a templated host would let a trigger payload choose where the request (and, later, the
 * integration's credential) is sent. This is an early check, not the SSRF guard: the engine must
 * still resolve DNS and block non-public addresses on every request and redirect.
 */
export function httpUrlProblem(url: string): string | null {
  const host = /^https?:\/\/([A-Za-z0-9.-]+)(?::\d{1,5})?(?:[/?#][^\r\n]*)?$/.exec(url)?.[1];
  if (!host) {
    return 'must be an http(s) URL with a literal host (no credentials, no template in the host)';
  }
  const labels = host.toLowerCase().replace(/\.$/, '').split('.');
  const last = labels.at(-1) ?? '';
  if (labels.includes('')) return 'has an invalid host';
  if (['localhost', 'local', 'internal'].includes(last)) return 'must target a public host';
  // URL parsers read a host whose last label is numeric as IPv4, in many spellings (2130706433,
  // 0x7f.1, 0177.0.0.1). Accept only the canonical dotted form.
  if (/^(\d+|0x[0-9a-f]*)$/.test(last)) {
    const canonical =
      labels.length === 4 && labels.every((l) => /^(0|[1-9]\d{0,2})$/.test(l) && Number(l) <= 255);
    if (!canonical || isNonPublicIPv4(labels.map(Number))) return 'must target a public host';
  }
  return null;
}

const urlSchema = z
  .string()
  .max(2048)
  .superRefine((url, ctx) => {
    const problem = httpUrlProblem(url);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  });

const headerSchema = z.strictObject({
  name: z
    .string()
    .max(100)
    .regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/, 'is not a valid header name')
    .refine(
      (name) => !FORBIDDEN_HEADERS.has(name.toLowerCase()),
      'is managed by FlowForge or carries a credential; use an integration for authentication',
    ),
  value: z
    .string()
    .max(4000)
    .refine((value) => !/[\r\n\0]/.test(value), 'must not contain line breaks'),
});

const httpBodySchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('none') }),
  z.strictObject({ type: z.literal('json'), value: z.json() }),
  z.strictObject({
    type: z.literal('text'),
    contentType: z
      .string()
      .max(100)
      .regex(/^[\w.+-]+\/[\w.+-]+$/, 'must be a media type such as text/plain')
      .default('text/plain'),
    value: z.string().max(50_000),
  }),
]);

const httpConfigSchema = z
  .strictObject({
    method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']),
    url: urlSchema,
    headers: z.array(headerSchema).max(30).default([]),
    query: z
      .array(z.strictObject({ name: z.string().min(1).max(200), value: z.string().max(4000) }))
      .max(50)
      .default([]),
    body: httpBodySchema.default({ type: 'none' }),
    /** Custom-API integration that supplies authentication; the secret never enters the config. */
    integrationId: objectIdSchema.optional(),
    /** When false, a 4xx/5xx response completes the node so a condition can branch on `status`. */
    failOnErrorStatus: z.boolean().default(true),
    /**
     * Declares that the target ignores repeats of the same `Idempotency-Key`, so a POST or PATCH
     * whose outcome is unknown (timeout, lost connection, worker crash) may be sent again.
     */
    idempotent: z.boolean().default(false),
  })
  .refine((c) => c.body.type === 'none' || (c.method !== 'GET' && c.method !== 'HEAD'), {
    path: ['body'],
    message: 'GET and HEAD requests cannot have a body',
  });

// ---------- Logic, AI and approval configuration ----------

export const BINARY_OPERATORS = [
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'contains',
  'not_contains',
  'starts_with',
  'ends_with',
] as const;
export const UNARY_OPERATORS = ['exists', 'not_exists'] as const;

const scalarSchema = z.union([z.string().max(4000), z.number(), z.boolean(), z.null()]);

const conditionRuleSchema = z.discriminatedUnion('op', [
  z.strictObject({ left: scalarSchema, op: z.enum(BINARY_OPERATORS), right: scalarSchema }),
  z.strictObject({ left: scalarSchema, op: z.enum(UNARY_OPERATORS) }),
]);

export const nodeConfigSchemas = {
  'trigger.manual': z.strictObject({}),
  'trigger.schedule': z.strictObject({ cron: cronSchema, timezone: timezoneSchema.default('UTC') }),
  /** The URL and signing secret live in `webhook_triggers`, never in the definition. */
  'trigger.webhook': z.strictObject({}),
  'action.http': httpConfigSchema,
  'ai.agent': z.strictObject({ agentId: objectIdSchema, prompt: z.string().min(1).max(20_000) }),
  'logic.condition': z.strictObject({
    match: z.enum(['all', 'any']).default('all'),
    rules: z.array(conditionRuleSchema).min(1).max(20),
  }),
  'logic.delay': z.strictObject({
    durationMs: z
      .int()
      .min(1000)
      .max(30 * DAY),
  }),
  'human.approval': z.strictObject({
    title: z.string().trim().min(1).max(200),
    instructions: z.string().max(4000).default(''),
    /** After this the approval expires and the `rejected` branch is taken. */
    expiresInMs: z
      .int()
      .min(MINUTE)
      .max(30 * DAY)
      .default(7 * DAY),
  }),
  output: z.strictObject({ value: z.json() }),
} satisfies Record<NodeType, z.ZodType>;

// ---------- Contracts ----------

const isoDate = z.iso.datetime();
const stringMap = z.record(z.string(), z.string());

/**
 * What each node produces. Persisted on the node run and addressable from downstream nodes as
 * `{{ nodes.<id>.output.<path> }}` (the trigger's also as `{{ trigger.<path> }}`).
 */
export const nodeOutputSchemas = {
  'trigger.manual': z.object({ firedAt: isoDate, input: z.record(z.string(), z.json()) }),
  'trigger.schedule': z.object({ firedAt: isoDate, scheduledFor: isoDate, timezone: z.string() }),
  'trigger.webhook': z.object({
    firedAt: isoDate,
    deliveryId: z.string(),
    headers: stringMap,
    query: stringMap,
    body: z.json(),
  }),
  'action.http': z.object({ status: z.int(), headers: stringMap, body: z.json() }),
  'ai.agent': z.object({
    text: z.string(),
    /** Validated structured output when the agent declares an output schema, otherwise null. */
    structured: z.json(),
    usage: z.object({ inputTokens: z.int(), outputTokens: z.int(), totalTokens: z.int() }),
  }),
  'logic.condition': z.object({ result: z.boolean() }),
  'logic.delay': z.object({ resumedAt: isoDate }),
  'human.approval': z.object({
    decision: z.enum(['approved', 'rejected', 'expired']),
    decidedBy: z.string().nullable(),
    decidedAt: isoDate,
    comment: z.string().nullable(),
  }),
  output: z.object({ value: z.json() }),
} satisfies Record<NodeType, z.ZodObject>;

export interface NodeContract {
  kind: 'trigger' | 'step';
  /** null: one unnamed output. []: terminal. Otherwise every edge must name one of these handles. */
  handles: readonly SourceHandle[] | null;
  /** Config fields whose strings may contain `{{ }}`. Once resolved, they are the node's input. */
  templateFields: readonly string[];
}

export const NODE_CONTRACTS: Record<NodeType, NodeContract> = {
  'trigger.manual': { kind: 'trigger', handles: null, templateFields: [] },
  'trigger.schedule': { kind: 'trigger', handles: null, templateFields: [] },
  'trigger.webhook': { kind: 'trigger', handles: null, templateFields: [] },
  'action.http': {
    kind: 'step',
    handles: null,
    templateFields: ['url', 'headers', 'query', 'body'],
  },
  'ai.agent': { kind: 'step', handles: null, templateFields: ['prompt'] },
  'logic.condition': { kind: 'step', handles: ['true', 'false'], templateFields: ['rules'] },
  'logic.delay': { kind: 'step', handles: null, templateFields: [] },
  'human.approval': {
    kind: 'step',
    handles: ['approved', 'rejected'],
    templateFields: ['title', 'instructions'],
  },
  output: { kind: 'step', handles: [], templateFields: ['value'] },
};

export function isTriggerType(type: NodeType): type is TriggerType {
  return NODE_CONTRACTS[type].kind === 'trigger';
}
