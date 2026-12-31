export type AtomicUnitKnowledgeWriterKind = 'legacy_generation' | 'compatibility_projector'

export interface AtomicUnitKnowledgeWriterContext {
  writer: AtomicUnitKnowledgeWriterKind
  objectFamily?: string
  capabilityId?: string
  capabilityVersion?: string
  expectedDecisionId?: string
  expectedDecisionRevision?: string
}

export interface AtomicUnitKnowledgeWriterFenceInput {
  tenantId: string
  recordType: string
  primaryEntityType: string | null
  writer: AtomicUnitKnowledgeWriterContext
}

export interface AtomicUnitKnowledgeWriterFence {
  assertWriteAllowed(input: Readonly<AtomicUnitKnowledgeWriterFenceInput>): Promise<void>
}

export class AtomicUnitKnowledgeWriterFenceError extends Error {
  readonly code:
    | 'COMPATIBILITY_WRITER_DISABLED'
    | 'LEGACY_WRITER_FROZEN'
    | 'STALE_WRITER_DECISION'
    | 'WRITER_FAMILY_MISMATCH'
    | 'WRITER_CONTROL_UNPROVISIONED'
    | 'WRITER_OWNERSHIP_RETIRED'

  constructor(code: AtomicUnitKnowledgeWriterFenceError['code'], message: string) {
    super(message)
    this.name = 'AtomicUnitKnowledgeWriterFenceError'
    this.code = code
  }
}

/**
 * Runtime default: legacy generation remains the sole writer and a projector
 * cannot become primary merely because its code or schema has been deployed.
 */
export class DefaultOffAtomicUnitKnowledgeWriterFence implements AtomicUnitKnowledgeWriterFence {
  async assertWriteAllowed(input: Readonly<AtomicUnitKnowledgeWriterFenceInput>): Promise<void> {
    if (input.writer.writer === 'legacy_generation') return
    throw new AtomicUnitKnowledgeWriterFenceError(
      'COMPATIBILITY_WRITER_DISABLED',
      'The Atomic Unit compatibility writer is disabled until an exact governed family decision is default.'
    )
  }
}
