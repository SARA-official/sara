import { requireKnowledgeRunAuthority } from './KnowledgeRunAuthority'
import type { Kysely } from 'kysely'

import { getDatabase, type Database } from '../../config/database'
import { TenantAccessService } from '../TenantAccessService'
import { readOncePerSnapshot, snapshotReadKey } from './snapshotReadOnce'
import type { WorkingNoteMaterializationInput } from '../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService'
import { KNOWLEDGE_PREFERENCE_PRECEDENCE } from './KnowledgePreferenceService'
import { memoryInspectionProvenance, type MemoryInspectionProvenance } from './AtomicUnitMemoryInspectionService'

export class KnowledgeWorkingNoteError extends Error {
  constructor(readonly code: string, readonly statusCode: number) {
    super(code)
    this.name = 'KnowledgeWorkingNoteError'
  }
}

/** Workspace working hints. They never grant authority or remove a source from consideration. */
export class KnowledgeWorkingNoteService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  private async authorize(tenantId: string, userId: string, write = false) {
    const access = new TenantAccessService({ db: this.db })
    const input = { requestedTenantId: tenantId, userId }
    // Writes stay fresh. A read in a registered memory snapshot shares the one tenant decision.
    const context = await (write ? access.resolveTenantContextFresh(input) : readOncePerSnapshot(this.db,
      snapshotReadKey('TenantAccessService.resolveTenantContextForRead', input), () => access.resolveTenantContextForRead(input)))
    if (context.tenantId !== tenantId || !context.memberships.some(member =>
      member.tenant_id === tenantId && (!write || ['admin', 'user'].includes(member.role)))) {
      throw new KnowledgeWorkingNoteError('WORKING_NOTE_WORKSPACE_ACCESS_DENIED', 403)
    }
  }

  async remember(input: WorkingNoteMaterializationInput) {
    await this.authorize(input.tenantId, input.requestedByUserId, true)
    const { GovernedChatAtomicUnitMaterializer } = await import(
      '../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService'
    )
    const origin = input.runScope ? (await requireKnowledgeRunAuthority(this.db, input.runScope)).origin : 'chat'
    const result = await new GovernedChatAtomicUnitMaterializer(this.db).materializeWorkingNote(input)
    return { ...result, ...(result.status === 'activated' ? {
      remembered_sentence: input.note, subject_type: 'tenant' as const,
      subject_id: input.tenantId, application: 'working_hint_only' as const,
      reason: input.reason, judgment: input.judgment, origin_run_id: input.runId,
      kind: 'working_method' as const,
      provenance: { source: 'sara' as const, form: 'inferred' as const,
        origin },
    } : {}) }
  }

  async readCurrent(input: { readonly tenantId: string; readonly userId: string }) {
    await this.authorize(input.tenantId, input.userId)
    const subject = await this.db.selectFrom('object_ref').select(['id', 'deleted_at', 'no_ai_usage'])
      .where('tenant_id', '=', input.tenantId).where('object_type', '=', 'tenant')
      .where('object_id', '=', input.tenantId).executeTakeFirst()
    if (subject && (subject.deleted_at || subject.no_ai_usage)) {
      throw new KnowledgeWorkingNoteError('WORKING_NOTE_SUBJECT_UNAVAILABLE', 403)
    }
    const notes: Array<{ unit_id: string; sentence: string; reason: string; observed_at: string;
      kind: 'working_method'; provenance: MemoryInspectionProvenance; lineage: unknown }> = []
    const limitations: string[] = []
    let complete = true
    let omittedCount = 0
    let inactiveCount = 0
    if (subject) {
      const { getAtomicUnitProductionRuntime } = await import('./AtomicUnitProductionRuntime')
      const reader = getAtomicUnitProductionRuntime(this.db, undefined, { ignoreHistoryWindow: true }).contextRead
      const cursors = new Set<string>()
      let after: string | undefined
      do {
        const { context } = await reader.execute({ tenant_id: input.tenantId, user_id: input.userId,
          object_ref_id: subject.id, profile: 'current', limit: 100,
          label_keys: ['sara.working_note'], ...(after ? { after } : {}) }, {
          coverageScope: { tenantId: input.tenantId, userId: input.userId,
            sourceCoverage: Promise.resolve({ forcePartial: false, stale: false, limitations: [] }) },
        })
        if (!context) throw new KnowledgeWorkingNoteError('WORKING_NOTE_CONTEXT_UNAVAILABLE', 503)
        complete = complete && context.status === 'success'
        omittedCount += context.omitted_count
        inactiveCount += context.coverage.other_source_state_count ?? 0
        limitations.push(...context.limitations, ...context.coverage.limitations)
        const current = context.schema === 'sara.atomic-context-result.v2' ? context.current.units : context.units
        for (const { assertion, head } of current) {
          if (head.exposure_state !== 'active') {
            complete = false
            omittedCount += 1
            limitations.push(`WORKING_NOTE_CONTESTED:${assertion.unit_id}`)
            continue
          }
          const value = assertion.value as { fields?: { note?: string; reason?: string } }
          if (!value.fields?.note || !value.fields.reason) {
            complete = false
            limitations.push(`WORKING_NOTE_VALUE_UNREADABLE:${assertion.unit_id}`)
            continue
          }
          notes.push({ unit_id: assertion.unit_id, sentence: value.fields.note,
            reason: value.fields.reason, observed_at: assertion.observed_at, lineage: assertion.lineage,
            kind: 'working_method', provenance: memoryInspectionProvenance({ ...assertion,
              label_key: 'sara.working_note' }) })
        }
        const next = context.coverage.continuation_available ? context.continuation_ref : undefined
        if (context.coverage.continuation_available && (!next || cursors.has(next))) {
          throw new KnowledgeWorkingNoteError('WORKING_NOTE_CONTINUATION_UNAVAILABLE', 503)
        }
        if (next) cursors.add(next)
        after = next ?? undefined
      } while (after)
    }
    return { notes, complete: complete && omittedCount === 0, omitted_count: omittedCount, inactive_count: inactiveCount,
      limitations: [...new Set(limitations)], precedence: KNOWLEDGE_PREFERENCE_PRECEDENCE,
      application: 'working_hint_only' as const, may_exclude_sources: false as const,
      may_change_permissions_or_sending: false as const }
  }
}
