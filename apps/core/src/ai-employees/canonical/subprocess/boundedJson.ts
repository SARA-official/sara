import { z } from 'zod'

/** Dispatch schemas are contracts, not payload storage. Keep them small enough to review/replay. */
export const SUBPROCESS_EXPECTED_OUTPUT_SCHEMA_MAX_JSON_BYTES = 32 * 1024
/** Results are structured synthesis; large evidence and artifacts remain external ref-only data. */
export const SUBPROCESS_RESULT_MAX_JSON_BYTES = 128 * 1024
export const SUBPROCESS_MAX_JSON_DEPTH = 16

export type SubprocessJsonValue =
  | null
  | boolean
  | number
  | string
  | SubprocessJsonValue[]
  | { [key: string]: SubprocessJsonValue }

export interface SubprocessJsonBudget {
  label: string
  maxBytes: number
  maxDepth?: number
}

/**
 * Returns deterministic canonical JSON after rejecting cycles, non-JSON values, excess depth, and
 * excess UTF-8 bytes. Key sorting makes the measured persistence identity independent of insertion
 * order; the result is suitable for hashing or a jsonb parameter.
 */
export function assertBoundedCanonicalSubprocessJson(
  value: unknown,
  budget: Readonly<SubprocessJsonBudget>
): string {
  if (!Number.isInteger(budget.maxBytes) || budget.maxBytes < 1) {
    throw new Error('SUBPROCESS_CONTRACT_INVALID: JSON byte budget')
  }
  const maxDepth = budget.maxDepth ?? SUBPROCESS_MAX_JSON_DEPTH
  if (!Number.isInteger(maxDepth) || maxDepth < 0) {
    throw new Error('SUBPROCESS_CONTRACT_INVALID: JSON depth budget')
  }

  const canonical = canonicalize(value, 0, maxDepth, new WeakSet<object>(), budget.label)
  const serialized = JSON.stringify(canonical)
  if (Buffer.byteLength(serialized, 'utf8') > budget.maxBytes) {
    throw new Error(`${budget.label} exceeds ${budget.maxBytes} canonical JSON bytes`)
  }
  return serialized
}

export const subprocessExpectedOutputSchemaJsonSchema = z
  .record(z.string(), z.unknown())
  .superRefine((value, context) => {
    try {
      assertBoundedCanonicalSubprocessJson(value, {
        label: 'expected_output_schema_json',
        maxBytes: SUBPROCESS_EXPECTED_OUTPUT_SCHEMA_MAX_JSON_BYTES,
      })
    } catch (error) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: error instanceof Error ? error.message : 'expected output schema is invalid',
      })
    }
  })

export const subprocessResultJsonSchema = z.unknown().superRefine((value, context) => {
  try {
    assertBoundedCanonicalSubprocessJson(value, {
      label: 'result_json',
      maxBytes: SUBPROCESS_RESULT_MAX_JSON_BYTES,
    })
  } catch (error) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: error instanceof Error ? error.message : 'subprocess result is invalid',
    })
  }
})

function canonicalize(
  value: unknown,
  depth: number,
  maxDepth: number,
  ancestors: WeakSet<object>,
  label: string
): SubprocessJsonValue {
  if (depth > maxDepth) throw new Error(`${label} exceeds maximum JSON depth ${maxDepth}`)
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`${label} contains a non-finite number`)
    return value
  }
  if (!value || typeof value !== 'object') {
    throw new Error(`${label} contains a non-JSON value`)
  }
  if (ancestors.has(value)) throw new Error(`${label} contains a JSON cycle`)
  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      return value.map((entry) => canonicalize(entry, depth + 1, maxDepth, ancestors, label))
    }
    if (Object.getPrototypeOf(value) !== Object.prototype) {
      throw new Error(`${label} contains a non-plain JSON object`)
    }
    const object = value as Record<string, unknown>
    return Object.fromEntries(
      Object.keys(object)
        .sort()
        .map((key) => [key, canonicalize(object[key], depth + 1, maxDepth, ancestors, label)])
    )
  } finally {
    ancestors.delete(value)
  }
}
