import { z } from 'zod'

export const DELEGATION_MAX_JSON_BYTES = 64 * 1024
export const DELEGATION_MAX_JSON_DEPTH = 12

interface CanonicalJsonResult {
  value: unknown
  depth: number
}

function canonicalJsonValue(
  value: unknown,
  active: WeakSet<object>,
  depth: number
): CanonicalJsonResult {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return { value, depth }
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('numbers must be finite')
    return { value, depth }
  }
  if (typeof value !== 'object') throw new Error(`${typeof value} values are not JSON`)
  if (active.has(value)) throw new Error('cyclic values are not JSON')

  active.add(value)
  try {
    if (Array.isArray(value)) {
      let maximumDepth = depth + 1
      const items = value.map((item) => {
        const nested = canonicalJsonValue(item, active, depth + 1)
        maximumDepth = Math.max(maximumDepth, nested.depth)
        return nested.value
      })
      return { value: items, depth: maximumDepth }
    }

    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error('objects must be plain records')
    }
    const ownKeys = Reflect.ownKeys(value)
    if (ownKeys.some((key) => typeof key === 'symbol')) {
      throw new Error('symbol keys are not JSON')
    }
    let maximumDepth = depth + 1
    const record: Record<string, unknown> = {}
    for (const key of (ownKeys as string[]).sort()) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor?.enumerable || !('value' in descriptor)) {
        throw new Error('object properties must be enumerable data values')
      }
      const nested = canonicalJsonValue(descriptor.value, active, depth + 1)
      maximumDepth = Math.max(maximumDepth, nested.depth)
      record[key] = nested.value
    }
    return { value: record, depth: maximumDepth }
  } finally {
    active.delete(value)
  }
}

/** Strict, locale-independent JSON encoding used for hashes and persistence boundaries. */
export function strictCanonicalDelegationJson(value: unknown): string {
  return JSON.stringify(canonicalJsonValue(value, new WeakSet(), 0).value)
}

function boundedJsonObject(label: string) {
  return z
    .custom<Record<string, unknown>>(
      (value) => value !== null && typeof value === 'object' && !Array.isArray(value),
      { message: `${label} must be a JSON object.` }
    )
    .superRefine((value, context) => {
      try {
        const canonical = canonicalJsonValue(value, new WeakSet(), 0)
        const encoded = JSON.stringify(canonical.value)
        if (Buffer.byteLength(encoded, 'utf8') > DELEGATION_MAX_JSON_BYTES) {
          context.addIssue({
            code: 'custom',
            message: `${label} exceeds the ${DELEGATION_MAX_JSON_BYTES}-byte limit.`,
          })
        }
        if (canonical.depth > DELEGATION_MAX_JSON_DEPTH) {
          context.addIssue({
            code: 'custom',
            message: `${label} exceeds the maximum JSON depth of ${DELEGATION_MAX_JSON_DEPTH}.`,
          })
        }
      } catch (error) {
        context.addIssue({
          code: 'custom',
          message: `${label} must be strict JSON: ${error instanceof Error ? error.message : 'invalid value'}.`,
        })
      }
    })
}

const uuid = z.string().uuid()
const boundedName = z.string().trim().min(1).max(256)
const explicitRefSchema = z
  .object({
    ref_type: boundedName,
    ref_id: z.string().trim().min(1).max(512),
    version_ref: z.string().trim().min(1).max(512).nullable().default(null),
  })
  .strict()

const budgetSchema = z
  .object({
    input_tokens: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    output_tokens: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    tool_calls: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    cost_micros: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict()

/** Model-visible business input. Runtime identity, routing, lineage, and policy are absent. */
export const delegateWorkRequestSchema = z
  .object({
    target_employee_id: uuid,
    work_kind: z.enum(['accountable_task', 'background_chore']).default('accountable_task'),
    title: z.string().trim().min(1).max(240),
    objective: z.string().trim().min(1).max(8_000),
    handover: z.object({
      work_state: z.string().optional(),
      decisions_and_corrections: z.string().optional(),
      rules_and_lessons: z.string().optional(),
      open_questions: z.string().optional(),
    }).strict().optional(),
    definition_of_done: z.array(z.string().trim().min(1).max(2_000)).min(1).max(32),
    expected_output_schema_json: boundedJsonObject('expected_output_schema_json'),
    context_refs: z.array(explicitRefSchema).max(128).default([]),
    evidence_refs: z.array(explicitRefSchema).max(128).default([]),
    mandate_scopes: z.array(boundedName).max(128),
    // Omission means the server-derived requester/target policy intersection. Keeping this
    // optional through parsing preserves the distinction from an explicit narrower list.
    allowed_tools: z.array(boundedName).max(128).optional(),
    denied_tools: z.array(boundedName).max(128).default([]),
    data_scopes: z.array(boundedName).max(128),
    write_scopes: z.array(boundedName).max(128),
    budget_requested: budgetSchema,
    deadline_at: z.string().datetime({ offset: true }),
  })
  .strict()
  .superRefine((value, context) => {
    for (const field of [
      'definition_of_done',
      'mandate_scopes',
      'allowed_tools',
      'denied_tools',
      'data_scopes',
      'write_scopes',
    ] as const) {
      const values = value[field]
      if (values === undefined) continue
      if (new Set(values).size !== values.length) {
        context.addIssue({
          code: 'custom',
          path: [field],
          message: `${field} must contain unique values.`,
        })
      }
    }
  })

export type DelegateWorkRequest = z.infer<typeof delegateWorkRequestSchema>
