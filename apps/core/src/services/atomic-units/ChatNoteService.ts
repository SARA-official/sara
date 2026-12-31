import { isRegisteredReadSnapshot, readOncePerSnapshot, snapshotReadKey, withRegisteredReadSnapshot } from './snapshotReadOnce'
import { executeReadOnlyDatabaseTransaction } from '../../config/database-query-access'
import { countChatNoteHeads, readChatNoteInventoryPage } from '../../db/repositories/atomicUnitSmallLists'
import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { OperationError } from '../../utils/errors'
import { ObjectWikiItemActionError } from '../semantic-memory/wiki/ObjectWikiItemActionContracts'
import { TenantAccessService } from '../TenantAccessService'
import type { z } from 'zod'
import type { agreementQualifierSchema } from '../chat/memoryContracts'
import { redactSensitiveText } from '../logging/SensitiveLogRedaction'
import type { AtomicContextCoverageScope } from './AtomicContextService'

export interface ChatNote {
  unit_id: string; text: string; observed_at: string; thread_id: string
  author: 'sara'; instruction_authority: false; foreign_content_read_or_not_excluded: true
  sources: unknown
  qualifiers?: z.infer<typeof agreementQualifierSchema>
}
export interface ChatNoteReplacementTarget {
  unitId: string
  value: string
  observedAt: string
  headKeyHash: string
  headVersion: number
  cardinalityKey: string
}

export function matchesChatNoteReplacementTarget(current: ChatNoteReplacementTarget, offered: ChatNoteReplacementTarget) {
  return current.unitId === offered.unitId && current.headKeyHash === offered.headKeyHash &&
    current.headVersion === offered.headVersion && current.cardinalityKey === offered.cardinalityKey &&
    current.observedAt === offered.observedAt && current.value === offered.value
}

export class ChatNoteAccessError extends Error {
  readonly code = 'CHAT_NOTE_NOT_FOUND'
  readonly statusCode = 404
  constructor() { super('CHAT_NOTE_NOT_FOUND') }
}

type ChatNoteReadInput = {
  tenantId: string; userId: string; threadId: string; limit?: number; after?: string
  coverageScope?: AtomicContextCoverageScope
  includeReplacementTargets?: boolean
}

/** One notebook reader for Chat, B and the chat block. Atomic Units own storage and paging. */
export class ChatNoteService {
  constructor(private readonly db: Kysely<Database>) {}

  async requireNotebookMembership(input: { tenantId: string; userId: string }) {
    try {
      const access = await new TenantAccessService({ db: this.db }).resolveTenantContextForRead({
        requestedTenantId: input.tenantId, userId: input.userId })
      if (access.tenantId !== input.tenantId || !access.memberships.some(m => m.tenant_id === input.tenantId))
        throw new ChatNoteAccessError()
    } catch { throw new ChatNoteAccessError() }
  }

  async requireOwnedThread(input: { tenantId: string; userId: string; threadId: string }) {
    await this.requireNotebookMembership(input)
    const thread = await this.db.selectFrom('chat_threads').select('id')
      .where('tenant_id', '=', input.tenantId).where('id', '=', input.threadId)
      .where('owner_user_id', '=', input.userId).where('is_archived', '=', false).executeTakeFirst()
    if (!thread) throw new ChatNoteAccessError()
  }

  /** The notebook's object_ref, after the same access checks every notebook read makes. */
  private async requireReadableNotebook(input: { tenantId: string; userId: string; threadId: string }) {
    await this.requireOwnedThread(input)
    const subject = await this.db.selectFrom('object_ref').select(['id', 'deleted_at', 'no_ai_usage'])
      .where('tenant_id', '=', input.tenantId).where('object_type', '=', 'chat_thread')
      .where('object_id', '=', input.threadId).executeTakeFirst()
    if (subject?.deleted_at || subject?.no_ai_usage) throw new ChatNoteAccessError()
    return subject
  }

  async deleteLine(input: { tenantId: string; userId: string; threadId: string; unitId: string; requestId: string }) {
    const notebook = await this.readCurrent(input)
    if (!notebook.notes.some(note => note.unit_id === input.unitId)) throw new ChatNoteAccessError()
    const { KnowledgeRetractionService } = await import('./KnowledgeRetractionService')
    const retirement = new KnowledgeRetractionService(this.db)
    const target = { tenantId: input.tenantId, userId: input.userId, unitId: input.unitId,
      objectType: 'chat_thread', objectId: input.threadId }
    try {
      const prepared = await retirement.prepare(target)
      const result = await retirement.retract({ ...target, requestId: input.requestId,
        expectedHeadVersions: prepared.expected_head_versions,
        expectedRevision: 'expected_revision' in prepared ? prepared.expected_revision : null })
      if (result.state !== 'completed') throw new Error('CHAT_NOTE_RETIREMENT_NOT_COMPLETED')
      return { unit_id: input.unitId, deleted: true as const }
    } catch (error) {
      // Chat's error handler keeps OperationError codes on both line and whole-thread deletes.
      if (error instanceof ObjectWikiItemActionError && error.statusCode === 403) {
        throw new OperationError('You cannot delete this scratchpad entry.', 'CHAT_SCRATCHPAD_DELETE_FORBIDDEN', 403)
      }
      throw error
    }
  }

  /** Retire every current line before the canonical chat owner removes the thread. */
  async deleteWithThread(input: { tenantId: string; userId: string; threadId: string }) {
    const notebook = await this.readCurrent(input)
    const { stableOperationId } = await import('./AtomicUnitStore')
    // AU4 can be partial because source preparation is pending even when every persisted
    // scratchpad line is returned. Prove the complete current ID inventory before retirement;
    // preparation quality is not deletion coverage, and an omitted/hidden line still blocks.
    const inventory = await collectAtomicQueryPages(after => readChatNoteInventoryPage(this.db, input.tenantId, input.threadId, after))
    const returned = new Set(notebook.notes.map(note => note.unit_id))
    if (notebook.omitted_count !== 0 || inventory.length !== returned.size ||
        inventory.some(unit => !returned.has(unit.id))) throw new Error('CHAT_NOTE_DELETE_COVERAGE_INCOMPLETE')
    for (const note of notebook.notes) await this.deleteLine({ ...input, unitId: note.unit_id,
      requestId: stableOperationId('chat-notebook-thread-delete-v1', { threadId: input.threadId, unitId: note.unit_id }) })
  }

  /**
   * Without `limit` this reads every note (deletion paths rely on the complete inventory). With
   * `limit` it reads one page in the Atomic Unit reader's stable cursor order and says what it did
   * not return: `has_more`/`next_cursor` (pass as `after`) and `total_count`.
   */
  async readCurrent(input: ChatNoteReadInput) {
    const { coverageScope: scope, ...request } = input
    // A complete read on the pool opens its own REPEATABLE READ, READ ONLY snapshot and
    // registers it, so the notebook path reads its heads once and hydrates them in one bundle instead
    // of ~25 RLS statements per 100-note page (Demo, 1,029 notes: 534 -> 47 statements, same result).
    // A caller transaction keeps its own snapshot; only its opener may register it.
    if (!isRegisteredReadSnapshot(this.db) && input.limit === undefined && !input.after && this.db.isTransaction === false) {
      return executeReadOnlyDatabaseTransaction(this.db, trx =>
        withRegisteredReadSnapshot(trx, () => new ChatNoteService(trx).readCurrent(input)), 'repeatable read')
    }
    if (!isRegisteredReadSnapshot(this.db)) return this.readNotebook(input)
    const result = await readOncePerSnapshot(this.db, snapshotReadKey('ChatNoteService.readCurrent', {
      ...request, scope: scope && {
        tenantId: scope.tenantId, userId: scope.userId, labels: scope.snapshot?.labelKeys,
        exactUnitIds: scope.exactUnitIds, exactMailSources: scope.exactMailSources,
        receiptMode: scope.receiptMode, completenessBatch: scope.completenessBatch,
      },
    }), () => this.readNotebook(input))
    return structuredClone(result)
  }

  private async readNotebook(input: ChatNoteReadInput) {
    const subject = await this.requireReadableNotebook(input)
    const notes: ChatNote[] = [], limitations = new Set<string>()
    const replacementTargets: ChatNoteReplacementTarget[] = []
    let complete = true, omittedCount = 0, inactiveCount = 0
    let nextCursor: string | null = null, totalCount = 0
    if (subject) {
      const { getAtomicUnitProductionRuntime } = await import('./AtomicUnitProductionRuntime')
      const reader = getAtomicUnitProductionRuntime(this.db, undefined, { ignoreHistoryWindow: true }).contextRead
      // This scope cannot outlive this single invocation on its registered connection.
      // A caller asking for one page must never trigger a full notebook read.
      const coverageScope: AtomicContextCoverageScope | undefined =
        input.limit === undefined && !input.after && isRegisteredReadSnapshot(this.db) &&
        !input.coverageScope?.exactMailSources && !input.coverageScope?.exactUnitIds
          ? { tenantId: input.tenantId, userId: input.userId, ...input.coverageScope,
              notebook: { heads: input.coverageScope?.snapshot ?? { labelKeys: ['sara.chat_note'], reads: new Map() },
                pages: new Map() } }
          : input.coverageScope
      let after: string | undefined = input.after
      const seen = new Set<string>()
      do {
        const pageLimit = input.limit === undefined ? 100 : Math.min(100, input.limit - notes.length)
        const { context } = await reader.execute({ tenant_id: input.tenantId, user_id: input.userId,
          object_ref_id: subject.id, profile: 'current', label_keys: ['sara.chat_note'], limit: pageLimit,
          ...(after ? { after } : {}) }, coverageScope ? { coverageScope } : undefined)
        if (!context) throw new Error('CHAT_NOTE_READER_UNAVAILABLE')
        complete = complete && context.status === 'success'
        omittedCount += context.omitted_count
        inactiveCount += context.coverage.other_source_state_count ?? 0
        for (const reason of [...context.limitations, ...context.coverage.limitations]) limitations.add(reason)
        const units = context.schema === 'sara.atomic-context-result.v2' ? context.current.units : context.units
        for (const { assertion, head } of units) {
          const value = assertion.value as { type?: string; value?: string }
          if (head.exposure_state !== 'active' || value.type !== 'string' || typeof value.value !== 'string') {
            complete = false; omittedCount += 1; limitations.add('CHAT_NOTE_VALUE_UNAVAILABLE'); continue
          }
          const qualifiers = assertion.qualifiers as ChatNote['qualifiers']
          notes.push({ unit_id: assertion.unit_id, text: value.value, observed_at: assertion.observed_at,
            thread_id: input.threadId, author: 'sara', instruction_authority: false,
            foreign_content_read_or_not_excluded: true, sources: assertion.lineage,
            ...(qualifiers?.schema_id === 'agreement.v1' ? { qualifiers } : {}) })
          // Only a fully admitted SARA observation can be offered for a source update.
          if (input.includeReplacementTargets && assertion.label_schema_version === 1 &&
              assertion.unit_type === 'observation' && assertion.lineage.origin_kind === 'model' &&
              assertion.assessment.authority_class === 'model_inferred' && assertion.source_state === 'active' &&
              qualifiers?.schema_id !== 'agreement.v1' && redactSensitiveText(value.value) === value.value &&
              redactSensitiveText(head.cardinality_key) === head.cardinality_key) {
            replacementTargets.push({ unitId: assertion.unit_id, value: value.value, observedAt: assertion.observed_at,
              headKeyHash: head.head_key_hash, headVersion: head.head_version, cardinalityKey: head.cardinality_key })
          }
        }
        const next = context.coverage.continuation_available ? context.continuation_ref : undefined
        if (context.coverage.continuation_available && (!next || seen.has(next)))
          throw new Error('CHAT_NOTE_CONTINUATION_UNAVAILABLE')
        if (next) seen.add(next)
        after = next ?? undefined
        // A page request stops once it holds `limit` notes; the cursor to the rest is returned.
        if (input.limit !== undefined && notes.length >= input.limit) { nextCursor = after ?? null; break }
      } while (after)
      if (input.limit !== undefined) {
        const total = await countChatNoteHeads(this.db, input.tenantId, subject.id)
        totalCount = Number(total?.count ?? 0)
      }
    }
    notes.sort((a,b) => b.observed_at.localeCompare(a.observed_at) || a.unit_id.localeCompare(b.unit_id))
    replacementTargets.sort((a, b) => b.observedAt.localeCompare(a.observedAt) ||
      a.unitId.localeCompare(b.unitId) || a.headKeyHash.localeCompare(b.headKeyHash))
    return { status: 'available' as const, thread_id: input.threadId, notes,
      complete: complete && omittedCount === 0, omitted_count: omittedCount, inactive_count: inactiveCount, limitations: [...limitations],
      // `complete` speaks for the notes in this response; `has_more` says whether others exist.
      has_more: nextCursor !== null, next_cursor: nextCursor,
      total_count: input.limit === undefined ? notes.length : totalCount,
      ...(input.includeReplacementTargets ? { replacementTargets } : {}),
      instruction_authority: false as const, application: 'session_observations_only' as const }
  }
}

async function collectAtomicQueryPages<Row>(read: (after: string | null) => Promise<{ rows: Row[]; next: string | null }>) {
  const rows: Row[] = []
  let after: string | null = null
  do {
    const page = await read(after)
    rows.push(...page.rows)
    after = page.next
  } while (after)
  return rows
}
