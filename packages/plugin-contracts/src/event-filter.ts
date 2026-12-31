import { z } from 'zod'
import { canonicalizeJson, sha256CanonicalJson } from './canonical-json'
import type { JsonValue } from './common'
import { PluginEventEnvelopeSchema } from './events'

export const MAX_EVENT_FILTER_CLAUSES = 16
export const MAX_EVENT_FILTER_IN_VALUES = 16
export const MAX_EVENT_FILTER_PATH_SEGMENTS = 8
export const MAX_EVENT_FILTER_STRING_BYTES = 256

const EventFilterScalarSchema = z.union([
  z.null(),
  z.boolean(),
  z.number().finite(),
  z
    .string()
    .max(MAX_EVENT_FILTER_STRING_BYTES)
    .refine(
      (value) => Buffer.byteLength(value, 'utf8') <= MAX_EVENT_FILTER_STRING_BYTES,
      'PLUGIN_PAYLOAD_LIMIT_EXCEEDED'
    ),
])
export type EventFilterScalar = z.infer<typeof EventFilterScalarSchema>

const FILTER_PATH_PATTERN = new RegExp(
  `^(?:type|source|subject|data(?:\\.[A-Za-z0-9_-]{1,64}){0,${MAX_EVENT_FILTER_PATH_SEGMENTS}}|meta(?:\\.[A-Za-z0-9_-]{1,64}){0,${MAX_EVENT_FILTER_PATH_SEGMENTS}})$`
)

export const PluginEventFilterPathSchema = z
  .string()
  .min(1)
  .max(600)
  .regex(FILTER_PATH_PATTERN)
  .refine(
    (path) =>
      path
        .split('.')
        .every((segment) => !['__proto__', 'prototype', 'constructor'].includes(segment)),
    'PLUGIN_VALIDATION_FAILED'
  )

const EventFilterEqualityClauseSchema = z
  .object({
    op: z.enum(['eq', 'neq']),
    path: PluginEventFilterPathSchema,
    value: EventFilterScalarSchema,
  })
  .strict()
  .readonly()

const EventFilterExistenceClauseSchema = z
  .object({
    op: z.literal('exists'),
    path: PluginEventFilterPathSchema,
  })
  .strict()
  .readonly()

const EventFilterMembershipClauseSchema = z
  .object({
    op: z.literal('in'),
    path: PluginEventFilterPathSchema,
    values: z.array(EventFilterScalarSchema).min(1).max(MAX_EVENT_FILTER_IN_VALUES).readonly(),
  })
  .strict()
  .readonly()

const EventFilterPrefixClauseSchema = z
  .object({
    op: z.literal('prefix'),
    path: PluginEventFilterPathSchema,
    value: z
      .string()
      .min(1)
      .max(MAX_EVENT_FILTER_STRING_BYTES)
      .refine(
        (value) => Buffer.byteLength(value, 'utf8') <= MAX_EVENT_FILTER_STRING_BYTES,
        'PLUGIN_PAYLOAD_LIMIT_EXCEEDED'
      ),
  })
  .strict()
  .readonly()

export const PluginEventFilterClauseV1Schema = z.discriminatedUnion('op', [
  EventFilterEqualityClauseSchema,
  EventFilterExistenceClauseSchema,
  EventFilterMembershipClauseSchema,
  EventFilterPrefixClauseSchema,
])
export type PluginEventFilterClauseV1 = z.infer<typeof PluginEventFilterClauseV1Schema>

export const PluginEventFilterV1Schema = z
  .object({
    filter_version: z.literal(1),
    match: z.literal('all'),
    clauses: z
      .array(PluginEventFilterClauseV1Schema)
      .min(1)
      .max(MAX_EVENT_FILTER_CLAUSES)
      .readonly(),
  })
  .strict()
  .superRefine((filter, ctx) => {
    const serialized = filter.clauses.map((clause) => canonicalizeJson(clause as JsonValue))
    if (new Set(serialized).size !== serialized.length) {
      ctx.addIssue({ code: 'custom', message: 'PLUGIN_VALIDATION_FAILED', path: ['clauses'] })
    }
  })
  .readonly()
export type PluginEventFilterV1 = z.infer<typeof PluginEventFilterV1Schema>

export const validatePluginEventFilterV1 = (value: unknown): boolean =>
  PluginEventFilterV1Schema.safeParse(value).success

const canonicalFilter = (filter: PluginEventFilterV1): PluginEventFilterV1 => ({
  filter_version: 1,
  match: 'all',
  clauses: [...filter.clauses].sort((left, right) =>
    canonicalizeJson(left as JsonValue).localeCompare(canonicalizeJson(right as JsonValue), 'en')
  ),
})

export const canonicalizePluginEventFilterV1 = (value: unknown): string => {
  const parsed = PluginEventFilterV1Schema.parse(value)
  return canonicalizeJson(canonicalFilter(parsed) as unknown as JsonValue)
}

export const sha256PluginEventFilterV1 = (value: unknown): string => {
  const parsed = PluginEventFilterV1Schema.parse(value)
  return sha256CanonicalJson(canonicalFilter(parsed) as unknown as JsonValue)
}

const resolvePath = (
  value: Readonly<Record<string, unknown>>,
  path: string
): { readonly exists: boolean; readonly value?: unknown } => {
  let current: unknown = value
  for (const segment of path.split('.')) {
    if (
      current === null ||
      typeof current !== 'object' ||
      !Object.prototype.hasOwnProperty.call(current, segment)
    ) {
      return { exists: false }
    }
    current = (current as Readonly<Record<string, unknown>>)[segment]
  }
  return { exists: true, value: current }
}

const scalarEquals = (left: unknown, right: EventFilterScalar): boolean => {
  if (!EventFilterScalarSchema.safeParse(left).success) return false
  return left === right || (typeof left === 'number' && typeof right === 'number' && left === right)
}

const matchesClause = (
  event: Readonly<Record<string, unknown>>,
  clause: PluginEventFilterClauseV1
): boolean => {
  const resolved = resolvePath(event, clause.path)
  if (clause.op === 'exists') return resolved.exists
  if (!resolved.exists) return false
  if (clause.op === 'eq') return scalarEquals(resolved.value, clause.value)
  if (clause.op === 'neq') return !scalarEquals(resolved.value, clause.value)
  if (clause.op === 'in')
    return clause.values.some((candidate) => scalarEquals(resolved.value, candidate))
  if (clause.op === 'prefix')
    return typeof resolved.value === 'string' && resolved.value.startsWith(clause.value)
  return false
}

/** Invalid filters or events never match. The grammar is a bounded, nonrecursive conjunction. */
export const matchesPluginEventFilterV1 = (filterValue: unknown, eventValue: unknown): boolean => {
  const filter = PluginEventFilterV1Schema.safeParse(filterValue)
  const event = PluginEventEnvelopeSchema.safeParse(eventValue)
  if (!filter.success || !event.success) return false
  return filter.data.clauses.every((clause) =>
    matchesClause(event.data as Readonly<Record<string, unknown>>, clause)
  )
}
