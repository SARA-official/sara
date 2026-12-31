import { createHash } from 'node:crypto'

import type { WikiLanguage, WikiSectionKey } from '@sara/contracts'

import {
  OBJECT_WIKI_INPUT_FINGERPRINT_SCHEMA,
  OBJECT_WIKI_PROJECTION_TYPE,
} from './ObjectWikiProjectionKeys'

/**
 * Everything the object wiki hashes, in one module.
 *
 * Split out of `ObjectWikiProjectionContracts` when the 0851 generation-identity hash pushed that
 * file past the 600-line module bound the semantic-memory fence enforces. It is a real seam, not a
 * relief valve: these are the functions that decide whether two renderings are the SAME rendering,
 * and the read path's whole cost model now turns on which of them it has to call.
 *
 * The two halves matter. `computeObjectWikiFingerprint` covers the units and therefore costs a full
 * context read; `computeObjectWikiGenerationIdentity` covers everything else and is answerable from
 * a stored row. A served read may only use the second.
 */

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new Error('Canonical JSON cannot contain non-finite numbers.')
    }
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  return `{${entries
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
    .join(',')}}`
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/**
 * Staleness fingerprint (design section C): `unit_set_hash` alone misses a Confirm (new
 * assessment, same unit), so the sorted assessment ids and the head versions are part of it.
 * The model output budget is part of it too — output truncation changes what a generation
 * contains (the #746 rule), so a budget change re-renders every stored page on its next read
 * instead of leaving pages generated under a starved cap authoritative.
 */
export function computeObjectWikiFingerprint(input: {
  readonly unit_set_hash: string
  readonly assessment_ids: readonly string[]
  readonly heads: ReadonlyArray<readonly [string, number]>
  readonly language: WikiLanguage
  readonly prompt_version: string
  readonly renderer_version: string
  readonly family_schema: string
  readonly model_output_budget: number
  /** Optional for fingerprint-compat: absent means the pre-0842 unbounded writer input. */
  readonly generation_unit_budget?: number
}): string {
  return sha256Hex(
    canonicalJson({
      schema: OBJECT_WIKI_INPUT_FINGERPRINT_SCHEMA,
      unit_set_hash: input.unit_set_hash,
      assessment_ids: [...input.assessment_ids].sort(),
      heads: [...input.heads]
        .map(([hash, version]) => [hash, version] as const)
        .sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0)),
      language: input.language,
      prompt_version: input.prompt_version,
      renderer_version: input.renderer_version,
      family_schema: input.family_schema,
      model_output_budget: input.model_output_budget,
      // `undefined` drops out of canonicalJson, so older fingerprints stay reproducible.
      generation_unit_budget: input.generation_unit_budget,
    })
  )
}

/**
 * The generation-identity hash the read path compares.
 *
 * A strict subset of `computeObjectWikiFingerprint`: everything in that fingerprint that does NOT
 * depend on the unit set. That split is the point -- this half is answerable from the stored row
 * alone, and the other half costs a full context read, so only the worker pays for it.
 */
export function computeObjectWikiGenerationIdentity(input: {
  readonly language: WikiLanguage
  readonly prompt_version: string
  readonly renderer_version: string
  readonly family_schema: string
  readonly model_output_budget: number
  readonly generation_unit_budget: number
}): string {
  return sha256Hex(
    canonicalJson({
      schema: 'sara.object-wiki-generation-identity.v1',
      language: input.language,
      prompt_version: input.prompt_version,
      renderer_version: input.renderer_version,
      family_schema: input.family_schema,
      model_output_budget: input.model_output_budget,
      generation_unit_budget: input.generation_unit_budget,
    })
  )
}

export function computeObjectWikiUnitSetHash(input: {
  readonly unit_ids: readonly string[]
  readonly contradiction_groups: readonly string[]
}): string {
  return sha256Hex(
    canonicalJson({
      schema: 'sara.object-wiki-unit-set.v1',
      units: [...new Set(input.unit_ids)].sort(),
      contradiction_groups: [...new Set(input.contradiction_groups)].sort(),
    })
  )
}

/** Item identity: `'wi_' + sha256(section + sorted unit_ids)[0..24]` (design section C). */
export function computeWikiItemKey(section: WikiSectionKey, unitIds: readonly string[]): string {
  return `wi_${sha256Hex(`${section} ${[...new Set(unitIds)].sort().join(',')}`).slice(0, 24)}`
}

export function computeObjectWikiHeadKeyHash(input: {
  readonly tenantId: string
  readonly workspaceKey: string
  readonly objectRefId: string
  readonly language: WikiLanguage
}): string {
  return sha256Hex(
    canonicalJson({
      schema: 'sara.object-wiki-head-key.v1',
      tenant_id: input.tenantId,
      workspace_key: input.workspaceKey,
      object_ref_id: input.objectRefId,
      projection_type: OBJECT_WIKI_PROJECTION_TYPE,
      language: input.language,
    })
  )
}
