import { createHash } from 'node:crypto'

export type EvidenceBackingState = 'complete' | 'partial' | 'unavailable'

export interface EvidenceReopenDescriptor {
  id: string
  tenantId: string
  revision: string
  contentHash: string
  sourceScope: string
  backingState: EvidenceBackingState
  expiresAt: number | null
  limitations: readonly string[]
}

export interface EvidenceReopenPort {
  authorize(tenantId: string, actorId: string, refId: string): Promise<boolean>
  descriptor(tenantId: string, refId: string): Promise<EvidenceReopenDescriptor | null>
  readBacking(descriptor: EvidenceReopenDescriptor): Promise<Uint8Array | null>
}

export type PersistedEvidenceSourcePin = {
  status: 'reopenable' | 'unavailable'
  ref: string | null
  revision: string | null
  content_hash: string | null
  source_scope: string | null
  unavailable_reason?: string
}

function objectRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/** Projects only the persisted source descriptor fields used by status and compaction. */
export function persistedEvidenceSourcePin(value: unknown): PersistedEvidenceSourcePin {
  const source = objectRecord(value)
  const ref = typeof source.ref === 'string' ? source.ref : null
  const revision = typeof source.revision === 'string' ? source.revision : null
  const contentHash = typeof source.content_hash === 'string' ? source.content_hash : null
  const sourceScope = typeof source.source_scope === 'string' ? source.source_scope : null
  const backingState = source.backing_state
  const unavailableReason = !ref
    ? 'SOURCE_REF_UNAVAILABLE'
    : !revision
      ? 'SOURCE_REVISION_UNAVAILABLE'
      : !contentHash
        ? 'SOURCE_CONTENT_HASH_UNAVAILABLE'
        : !sourceScope
          ? 'SOURCE_SCOPE_UNAVAILABLE'
          : backingState !== 'complete' && backingState !== 'partial'
            ? 'SOURCE_BACKING_UNAVAILABLE'
            : null
  return {
    status: unavailableReason ? 'unavailable' : 'reopenable',
    ref,
    revision,
    content_hash: contentHash,
    source_scope: sourceScope,
    ...(unavailableReason ? { unavailable_reason: unavailableReason } : {}),
  }
}

export class EvidenceReopenError extends Error {
  constructor(
    readonly code: string,
    readonly newerRevisionReadable = false
  ) {
    super(code)
    this.name = 'EvidenceReopenError'
  }
}

/** Reopens the pinned backing only; it never invokes a search or provider refresh. */
export async function reopenEvidence(
  port: EvidenceReopenPort,
  request: { tenantId: string; actorId: string; refId: string; revision: string; now: number }
) {
  if (!(await port.authorize(request.tenantId, request.actorId, request.refId))) {
    throw new EvidenceReopenError('EVIDENCE_NOT_ACCESSIBLE')
  }
  const descriptor = await port.descriptor(request.tenantId, request.refId)
  if (!descriptor || descriptor.tenantId !== request.tenantId) {
    throw new EvidenceReopenError('EVIDENCE_NOT_ACCESSIBLE')
  }
  if (descriptor.revision !== request.revision) {
    throw new EvidenceReopenError('EVIDENCE_REVISION_CHANGED')
  }
  if (descriptor.expiresAt !== null && descriptor.expiresAt <= request.now) {
    throw new EvidenceReopenError('EVIDENCE_EXPIRED')
  }
  const bytes = await port.readBacking(descriptor)
  if (!bytes || descriptor.backingState === 'unavailable') {
    throw new EvidenceReopenError('ORIGINAL_UNAVAILABLE')
  }
  const hash = createHash('sha256').update(bytes).digest('hex')
  if (hash !== descriptor.contentHash) {
    throw new EvidenceReopenError('EVIDENCE_INTEGRITY_FAILURE')
  }
  return {
    bytes,
    revision: descriptor.revision,
    sourceScope: descriptor.sourceScope,
    complete: descriptor.backingState === 'complete',
    limitations: descriptor.limitations,
  }
}
