import { createHash } from 'node:crypto'
import { z } from 'zod'

import { renderTypedValue } from './AtomicUnitProjectionRenderer'
import {
  atomicRetrievalRepresentationOwnerSchema,
  type AtomicRetrievalRepresentationOwner,
} from './AtomicUnitRetrievalRepresentationTypes'
import { TypedValueSchema, UnitTypeSchema } from './AtomicUnitTypes'

/**
 * Canonical retrieval representation of one Atomic Unit owner (stored or virtual).
 *
 * The renderer is deterministic: the same unit content in the same language always produces the
 * same `rendered_text` and therefore the same `rendered_text_hash`. It renders one unit only; the
 * compatibility projection renderer stays responsible for record projections.
 */
export const ATOMIC_UNIT_REPRESENTATION_CONTRACT = 'sara.atomic-unit-representation.canonical.v1'
export const ATOMIC_UNIT_REPRESENTATION_RENDERER = 'atomic-unit-representation-renderer.v1'

const requiredText = z.string().trim().min(1).max(200)

export const atomicUnitRepresentationUnitContentSchema = z
  .object({
    label_key: requiredText,
    unit_type: UnitTypeSchema,
    sensitivity: z.enum(['public', 'internal', 'confidential', 'sensitive', 'restricted']),
    value_json: TypedValueSchema,
  })
  .strict()
export type AtomicUnitRepresentationUnitContent = z.infer<
  typeof atomicUnitRepresentationUnitContentSchema
>

export const atomicUnitRepresentationRenderInputSchema = z
  .object({
    owner: atomicRetrievalRepresentationOwnerSchema,
    language: requiredText,
    unit: atomicUnitRepresentationUnitContentSchema,
  })
  .strict()
export type AtomicUnitRepresentationRenderInput = z.infer<
  typeof atomicUnitRepresentationRenderInputSchema
>

export interface AtomicUnitRepresentationRendering {
  representation_kind: 'canonical'
  language: string
  rendered_text: string
  rendered_text_hash: string
  representation_contract: string
  renderer: string
}

export class AtomicUnitRepresentationRenderError extends Error {
  readonly code = 'ATOMIC_UNIT_REPRESENTATION_RENDER_REJECTED' as const

  constructor(message: string) {
    super(message)
    this.name = 'AtomicUnitRepresentationRenderError'
  }
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

/**
 * Owner generation fence. Every field of the frozen owner contract participates, so a new head
 * version, provider version, or source generation yields a new hash and therefore a stale binding.
 */
export function atomicUnitRepresentationOwnerGenerationHash(
  owner: AtomicRetrievalRepresentationOwner
): string {
  return sha256(stableStringify(atomicRetrievalRepresentationOwnerSchema.parse(owner)))
}

/** Stable identity of an owner across generations: one binding per owner identity and language. */
export function atomicUnitRepresentationOwnerKey(
  owner: AtomicRetrievalRepresentationOwner
): string {
  const parsed = atomicRetrievalRepresentationOwnerSchema.parse(owner)
  const identity =
    parsed.kind === 'stored_unit'
      ? ['stored_unit', parsed.tenant_id, parsed.workspace_key, parsed.atomic_unit_id]
      : [
          'virtual_unit',
          parsed.tenant_id,
          parsed.workspace_key,
          parsed.virtual_provider_id,
          parsed.subject_object_ref_id,
          parsed.semantic_fingerprint,
        ]
  return sha256(identity.join(' '))
}

export class AtomicUnitRepresentationRenderer {
  render(input: unknown): AtomicUnitRepresentationRendering {
    const parsed = atomicUnitRepresentationRenderInputSchema.parse(input)
    if (parsed.unit.sensitivity === 'sensitive' || parsed.unit.sensitivity === 'restricted') {
      throw new AtomicUnitRepresentationRenderError(
        'Sensitive Atomic Units require an encrypted representation renderer.'
      )
    }
    const rendered = `${parsed.unit.label_key} (${parsed.unit.unit_type}): ${renderTypedValue(
      parsed.unit.value_json
    )}`
    return {
      representation_kind: 'canonical',
      language: parsed.language,
      rendered_text: rendered,
      rendered_text_hash: sha256(
        `${ATOMIC_UNIT_REPRESENTATION_CONTRACT} ${parsed.language} ${rendered}`
      ),
      representation_contract: ATOMIC_UNIT_REPRESENTATION_CONTRACT,
      renderer: ATOMIC_UNIT_REPRESENTATION_RENDERER,
    }
  }
}
