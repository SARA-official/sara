/**
 * Shared compatibility-write contracts. The sole runtime implementation is
 * AtomicUnitPersistedCompatibilityWriter, which reads a fenced current
 * object_projection instead of rendering directly from an unfenced selection.
 */
export interface AtomicUnitKnowledgeCompatibilityWriteRequest {
  tenantId: string
  objectFamily: string
  recordType: string
  primaryEntityId: string
  capabilityId: string
  capabilityVersion: string
  expectedDecisionId: string
  expectedDecisionRevision: string
}

export class AtomicUnitCompatibilityStaleWriterError extends Error {
  readonly code = 'ATOMIC_UNIT_COMPATIBILITY_STALE_WRITER' as const

  constructor(message: string) {
    super(message)
    this.name = 'AtomicUnitCompatibilityStaleWriterError'
  }
}
