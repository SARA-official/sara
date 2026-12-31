import {hasEmailContactEnrichmentSources} from './EmailAtomicUnitSemanticPromptBasis'
import { createHash } from 'node:crypto'

import {
  EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY,
  EmailSourceContinuationSchema,
  type EmailExtractionContinuation,
  type EmailSourceContinuation,
} from '../atomic-units/EmailAtomicUnitMaterializationContract'
import type {
  PreparedAtomicUnitEmailMaterializationClaim,
  PreparedEmailMaterializationSource,
} from './PreparedAtomicUnitEmailMaterializationPipelineService'

export interface EmailExtractionFocus {
  readonly basis_index: number
  readonly start: number
  readonly end: number
  readonly context_start: number
  readonly context_end: number
  readonly context_partial: boolean
}

/** Includes original prepared content and participant identity, not just the parent object's hash. */
export function emailExtractionInputHash(
  claim: PreparedAtomicUnitEmailMaterializationClaim,
  source: PreparedEmailMaterializationSource,
  paidResultKey = false
): string {
  const generation = claim.sourceGeneration
  // The new server-only re-read manifest is not prepared content. Keep every pre-existing
  // source/context field in the hash, and retain the exact legacy hash for identical input.
  const sourceForHash = { ...source, context: { ...source.context,
    metadata: { ...source.context.metadata } } }
  delete sourceForHash.context.threadContextSnapshot
  delete sourceForHash.context.metadata.thread_context_snapshot
  return createHash('sha256')
    .update(
      JSON.stringify({
        tenant: claim.tenantId,
        generation: paidResultKey ? Object.fromEntries(Object.entries(generation).filter(([key]) =>
          !['observedAt','recordedAt','admissionPolicyHash','admissionPolicyRevision'].includes(key))) : generation,
        prompt:
          generation.sourceFamily === 'email_attachment'
            ? undefined // Its visual producer identity is already bound by processingRevision.
            : EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY[generation.sourceFamily],
        source: sourceForHash,
      })
    )
    .digest('hex')
}

/** Source positions, never fact totals; all text remains in the canonical prepared source. */
export function prepareEmailExtractionContinuation(
  claim: PreparedAtomicUnitEmailMaterializationClaim,
  source: PreparedEmailMaterializationSource,
  continuation: EmailSourceContinuation | null
) {
  const generation = claim.sourceGeneration
  if (generation.sourceFamily === 'email_attachment')
    throw new Error('EMAIL_EXTRACTION_MODEL_FAMILY_UNSUPPORTED')
  const texts = source.evidenceBases.map((basis) => basis.promptText ?? '')
  const inputHash = emailExtractionInputHash(claim, source)
  const total = texts.reduce((sum, text) => sum + text.length, 0)
  const contactOnly=texts.length===0&&(Boolean(source.context.assessmentInput)||hasEmailContactEnrichmentSources(source.context.contactEnrichmentSources))
  const parsed = continuation ? EmailSourceContinuationSchema.parse(continuation) : null
  if (
    parsed &&
    (parsed.tenantId !== claim.tenantId ||
      parsed.sourceFamily !== generation.sourceFamily ||
      parsed.cursor.sourceObjectId !== generation.sourceObjectId ||
      parsed.processingRevision !== generation.processingRevision ||
      parsed.admissionPolicyHash !== generation.admissionPolicyHash ||
      parsed.admissionPolicyRevision !== generation.admissionPolicyRevision)
  ) {
    throw new Error('EMAIL_EXTRACTION_CONTINUATION_STALE')
  }
  const state: EmailExtractionContinuation = parsed?.extraction ?? {
    sourceObjectRefId: generation.objectRefId,
    sourceVersion: generation.sourceVersion,
    sourceHash: generation.sourceHash,
    inputHash,
    pending: contactOnly?[]:[{ start: 0, end: total }],
    completedSourceSpanCount: 0,
    processedUnitCount: 0,
    boundedContext: false,
  }
  if (
    (!total&&!contactOnly) || (contactOnly&&parsed!==null) ||
    state.sourceObjectRefId !== generation.objectRefId ||
    state.sourceVersion !== generation.sourceVersion ||
    state.sourceHash !== generation.sourceHash ||
    state.inputHash !== inputHash ||
    state.pending.some(
      (range, index) =>
        range.end > total || (index > 0 && range.start !== state.pending[index - 1]!.end)
    )
  ) {
    throw new Error('EMAIL_EXTRACTION_CONTINUATION_STALE')
  }
  const current = state.pending[0]!
  const focus: EmailExtractionFocus[] = []
  let position = 0
  const promptBases: PreparedEmailMaterializationSource['evidenceBases'][number][] = []
  const evidenceBases = source.evidenceBases.flatMap((basis) => {
    const text = basis.promptText ?? ''
    const basisStart = position
    position += text.length
    const primary = position > current.start && basisStart < current.end
    const adjacentBefore = position === current.start
    const adjacentAfter = basisStart === current.end
    if (
      !primary &&
      (state.focusOnlyContext || (state.boundedContext && !adjacentBefore && !adjacentAfter))
    )
      return []
    const start = primary ? Math.max(0, current.start - basisStart) : 0
    const end = primary ? Math.min(text.length, current.end - basisStart) : 0
    const boundaries = sentenceBoundaries(text)
    const before = boundaries.filter((boundary) => boundary < start)
    const after = boundaries.filter((boundary) => boundary > end)
    const contextStart = state.focusOnlyContext
      ? start
      : !state.boundedContext
        ? 0
        : !primary && adjacentBefore
          ? (boundaries.at(-2) ?? 0)
          : (before.at(-1) ?? 0)
    const contextEnd = state.focusOnlyContext
      ? end
      : !state.boundedContext
        ? text.length
        : !primary && adjacentAfter
          ? (boundaries[1] ?? text.length)
          : !primary && adjacentBefore
            ? text.length
            : (after[0] ?? text.length)
    focus.push({
      basis_index: focus.length,
      start,
      end,
      context_start: contextStart,
      context_end: contextEnd,
      context_partial: state.boundedContext || contextStart !== 0 || contextEnd !== text.length,
    })
    promptBases.push({ ...basis, promptText: text.slice(contextStart, contextEnd) })
    return [basis]
  })
  return {
    state,
    focus,
    promptBases,
    source: { ...source, evidenceBases },
    texts,
    partitioned: Boolean(parsed?.extraction),
    token(next: EmailExtractionContinuation): EmailSourceContinuation {
      return {
        schema: 'sara.email-source-continuation.v1',
        tenantId: claim.tenantId,
        sourceFamily: generation.sourceFamily,
        admissionPolicyRevision: generation.admissionPolicyRevision,
        admissionPolicyHash: generation.admissionPolicyHash,
        processingRevision: generation.processingRevision,
        cursor: {
          observedAt: generation.observedAt ?? generation.recordedAt,
          sourceObjectId: generation.sourceObjectId,
        },
        limit: 1,
        extraction: next,
      }
    },
  }
}

export function splitEmailExtractionRange(
  state: EmailExtractionContinuation,
  texts: readonly string[],
  inputOverflow: boolean
): EmailExtractionContinuation | null {
  if (!state.pending.length) return null
  const current = state.pending[0]!
  const middle = (current.start + current.end) / 2
  const boundaries: number[] = []
  let offset = 0
  for (const text of texts) {
    boundaries.push(...sentenceBoundaries(text).map((boundary) => offset + boundary))
    offset += text.length
  }
  const split = boundaries
    .filter((point) => point > current.start && point < current.end)
    .sort((a, b) => Math.abs(a - middle) - Math.abs(b - middle) || a - b)[0]
  if (split === undefined) {
    // A measured input failure can be caused by adjacent reference context alone. Retry the
    // unchanged primary sentence once without siblings; unresolved references remain explicit.
    const total = texts.reduce((sum, text) => sum + text.length, 0)
    if (inputOverflow && !state.focusOnlyContext && (current.start > 0 || current.end < total)) {
      return { ...state, boundedContext: true, focusOnlyContext: true }
    }
    return null
  }
  return {
    ...state,
    boundedContext: state.boundedContext || inputOverflow,
    pending: [
      { start: current.start, end: split },
      { start: split, end: current.end },
      ...state.pending.slice(1),
    ],
  }
}

function sentenceBoundaries(text: string): number[] {
  const boundaries = [0]
  for (const match of text.matchAll(/(?:[.!?][ \t]+|\n+)/g))
    boundaries.push(match.index + match[0].length)
  boundaries.push(text.length)
  return [...new Set(boundaries)]
}

export function isEmailProviderInputOverflow(error: unknown): boolean {
  const value = error as { code?: unknown; error?: { code?: unknown } } | null
  return (
    value?.code === 'context_length_exceeded' || value?.error?.code === 'context_length_exceeded'
  )
}
