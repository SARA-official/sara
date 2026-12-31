import { readKnowledge } from './knowledgeRead'
import { sql, type Kysely, type RawBuilder } from 'kysely'
import type { Database } from '../../config/database'
import type { AtomicContextResponse, AtomicContextResponseV2 } from '../../services/atomic-units/AtomicContextService'
import { proactiveThreadVisibility } from '../../services/ProactivePrivacy'
import { resolveTenantConnection } from '../connection'
import { keysetPage } from '../paging'

/** Preserve the caller's snapshot; ordinary connections come from the tenant resolver. */
function contextConnection(db: Kysely<Database>, tenantId: string) {
  return db.isTransaction ? db : resolveTenantConnection(tenantId)
}

export async function atomicUnitExists(db: Kysely<Database>, tenantId: string, unitId: string) {
  return readKnowledge('unit').select(contextConnection(db, tenantId))
    .where('tenant_id', '=', tenantId)
    .where('id', '=', unitId)
    .select('id')
    .executeTakeFirst()
}

export async function readAtomicSummaryUnitsPage(
  db: Kysely<Database>,
  tenantId: string,
  ids: readonly string[],
  after?: string | null
) {
  if (!ids.length) return { rows: [], next: null }
  const query = readKnowledge('unit').select(contextConnection(db, tenantId))
    .where('tenant_id', '=', tenantId)
    .where('id', 'in', [...ids])
    .select([
      'id',
      'subject_object_ref_id',
      'primary_scope_object_ref_id',
      'canonical_meaning_hash',
    ])
  return keysetPage({ query, key: 'id', after })
}

export async function readAtomicSummaryUnit(db: Kysely<Database>, tenantId: string, id: string) {
  return readKnowledge('unit').select(contextConnection(db, tenantId))
    .where('tenant_id', '=', tenantId)
    .where('id', '=', id)
    .select([
      'id',
      'subject_object_ref_id',
      'primary_scope_object_ref_id',
      'canonical_meaning_hash',
    ])
    .executeTakeFirst()
}

export async function readAtomicSummaryHeadsPage(
  db: Kysely<Database>,
  tenantId: string,
  ids: readonly string[],
  after?: string | null
) {
  if (!ids.length) return { rows: [], next: null }
  const query = readKnowledge('head').select(contextConnection(db, tenantId))
    .where('tenant_id', '=', tenantId)
    .where('current_unit_id', 'in', [...ids])
    .select(['id', 'head_version', 'current_unit_id', 'current_assessment_id', 'exposure_state'])
  return keysetPage({ query, key: 'id', after })
}

export async function readAtomicSummaryDerivationsPage(
  db: Kysely<Database>,
  tenantId: string,
  ids: readonly string[],
  after?: string | null
) {
  if (!ids.length) return { rows: [], next: null }
  const query = readKnowledge('source').select(contextConnection(db, tenantId))
    .where('tenant_id', '=', tenantId)
    .where('unit_id', 'in', [...ids])
    .select([
      'id',
      'unit_id',
      'source_object_ref_id as object_ref_id',
      'source_version',
      'source_hash',
      sql<unknown>`policy_snapshot_json->'chat_program'`.as('chat_program'),
    ])
  const page = await keysetPage({ query, key: 'id', after })
  return { rows: page.rows.map(({ id: _id, ...row }) => row), next: page.next }
}

export async function readAtomicSummaryEvidencePage(
  db: Kysely<Database>,
  tenantId: string,
  ids: readonly string[],
  after?: string | null
) {
  if (!ids.length) return { rows: [], next: null }
  const query = readKnowledge('evidence').select(contextConnection(db, tenantId))
    .where('tenant_id', '=', tenantId)
    .where('unit_id', 'in', [...ids])
    .select([
      'id',
      'unit_id',
      'evidence_object_ref_id as object_ref_id',
      'source_version',
      'source_hash',
      sql<unknown>`policy_snapshot_json->'chat_program'`.as('chat_program'),
    ])
  const page = await keysetPage({ query, key: 'id', after })
  return { rows: page.rows.map(({ id: _id, ...row }) => row), next: page.next }
}

export async function readAtomicPrimaryScopesPage(
  db: Kysely<Database>,
  tenantId: string,
  ids: readonly string[],
  after?: string | null
) {
  if (!ids.length) return { rows: [], next: null }
  const matched = readKnowledge('unit').selectAs(contextConnection(db, tenantId), 'rule_unit')
    .where('rule_unit.tenant_id', '=', tenantId)
    .where('rule_unit.id', 'in', [...ids])
    .innerJoin('object_ref as rule_scope', (join) =>
      join
        .onRef('rule_scope.id', '=', 'rule_unit.primary_scope_object_ref_id')
        .onRef('rule_scope.tenant_id', '=', 'rule_unit.tenant_id')
    )
    .leftJoin('object_ref as unit_subject', (join) => join
      .onRef('unit_subject.id', '=', 'rule_unit.subject_object_ref_id')
      .onRef('unit_subject.tenant_id', '=', 'rule_unit.tenant_id'))
    .select([
      'rule_unit.id as unit_id',
      'rule_scope.object_type as scope_type',
      'rule_scope.object_id as scope_id',
      'unit_subject.object_type as subject_type',
    ])
  const query = contextConnection(db, tenantId)
    .selectFrom(matched.as('scopes'))
    .select(['unit_id', 'scope_type', 'scope_id', 'subject_type'])
  return keysetPage({ query, key: 'unit_id', after })
}

type AtomicMemoryActor = { tenantId: string; userId: string }
type AtomicMemoryUnit = AtomicContextResponse['units'][number] & { contradiction_group_id?: string }

/** Exact stored-head reads use AU4 source admission without the tenant-wide preparation census. */
export function storedAtomicHeadCoverageScope({ tenantId, userId }: AtomicMemoryActor) {
  return { tenantId, userId, sourceCoverage: Promise.resolve({ forcePartial: false, stale: false, limitations: [] }) }
}

export function activeAtomicMemoryUnit({ assertion, head }: AtomicMemoryUnit, now: number) {
  return (head.exposure_state === 'active' || head.exposure_state === 'contested') &&
    (!assertion.valid_from || Date.parse(assertion.valid_from) <= now) &&
    (!assertion.valid_until || Date.parse(assertion.valid_until) > now)
}

export const atomicChatWorkingStateLabels = {
  'chat.confirmed_decision': 'agreements',
  'chat.current_goal': 'goals',
  'chat.open_question': 'open_questions',
  'chat.pending_action': 'pending_actions',
} as const

export function activeAtomicChatWorkingStateUnit(unit: AtomicMemoryUnit, now: number) {
  return activeAtomicMemoryUnit(unit, now) &&
    ['user_explicit', 'user_confirmed', 'user_attributed'].includes(unit.assertion.assessment.authority_class)
}

export async function collectCurrentAtomicContextPages(
  read: (after?: string) => Promise<AtomicContextResponse | AtomicContextResponseV2 | undefined>,
  errorPrefix: string,
  storedHeadsOnly = false,
  firstPage?: { context: AtomicContextResponse | AtomicContextResponseV2 | undefined },
) {
  const units: AtomicMemoryUnit[] = []
  const omissions = { contradiction: 0, source_policy: 0, missing_lineage: 0, other: 0 }
  const limitations = new Set<string>()
  const cursors = new Set<string>()
  let omittedCount = 0
  let inactiveCount = 0
  let complete = true
  let after: string | undefined
  do {
    const context = !after && firstPage ? firstPage.context : await read(after)
    if (!context) throw new Error(`${errorPrefix}_CONTEXT_UNAVAILABLE`)
    const next = context.coverage.continuation_available ? context.continuation_ref : undefined
    if (context.coverage.continuation_available && (!next || cursors.has(next))) {
      throw new Error(`${errorPrefix}_CONTINUATION_UNAVAILABLE`)
    }
    // A recoverable page limit is resolved by following its cursor. Policy and reader gaps persist.
    const pageLimitations = [...context.limitations, ...context.coverage.limitations]
      .filter(reason => !(next && reason === 'SCAN_BOUND_REACHED'))
      .filter(reason => !storedHeadsOnly || !(
        reason.startsWith('PREPARED_GENERATION_') || reason === 'PREPARED_REQUIREMENTS_OMITTED' ||
        reason.startsWith('REQUIREMENT_WORK_') || reason === 'LEGACY_UNVERSIONED_LINEAGE'))
    omittedCount += context.omitted_count
    inactiveCount += context.coverage.other_source_state_count ?? 0
    const contradiction = context.omissions?.invalid_contradiction_count ?? 0
    const sourcePolicy = context.omissions?.policy_filtered_count ?? 0
    const missingLineage = context.omissions?.missing_source_count ?? 0
    omissions.contradiction += contradiction
    omissions.source_policy += sourcePolicy
    omissions.missing_lineage += missingLineage
    omissions.other += context.omitted_count - contradiction - sourcePolicy - missingLineage
    complete &&= context.status === 'success' ||
      (pageLimitations.length === 0 && context.omitted_count === 0 &&
        (storedHeadsOnly || (context.status === 'partial' && Boolean(next))))
    for (const reason of pageLimitations) limitations.add(reason)
    const current = context.schema === 'sara.atomic-context-result.v2' ? context.current : context
    units.push(...current.units)
    for (const group of current.contradictions ?? []) {
      for (const assertion of group.assertions) units.push({ head: group.head, assertion, contradiction_group_id: group.contradiction_group_id })
    }
    if (next) cursors.add(next)
    after = next ?? undefined
  } while (after)
  return { units, omittedCount, inactiveCount, omissions, complete: complete && omittedCount === 0, limitations }
}

export function readableChatMemoryThreads(db: Kysely<Database>, input: AtomicMemoryActor) {
  return db.selectFrom('chat_threads as thread')
    .where('thread.tenant_id', '=', input.tenantId)
    .where(eb => eb.or([eb('thread.owner_user_id', '=', input.userId), eb('thread.visibility', '=', 'tenant')]))
    .where(proactiveThreadVisibility('thread', input.userId))
}

export function readableChatMemoryMessages(db: Kysely<Database>, input: AtomicMemoryActor, ids: string[] | RawBuilder<string>) {
  return readableChatMemoryThreads(db, input)
    .innerJoin('chat_messages as message', 'message.thread_id', 'thread.id')
    .where('message.id', 'in', ids)
    .where('message.ai_context_enabled', '=', true).where('message.deleted_at', 'is', null)
    .where('message.superseded_by_message_id', 'is', null)
}

/** AU4 admits the units. Verify their chat scope and sources before moving them to another thread. */
export async function admitAtomicMemoryChatScope<Unit extends AtomicMemoryUnit>(
  db: Kysely<Database>, input: AtomicMemoryActor, units: Unit[],
): Promise<Unit[]> {
  if (!units.length) return []
  const scopes = new Map<string, { type: string; id: string }>()
  let after: string | null = null
  do {
    const page = await readAtomicPrimaryScopesPage(db, input.tenantId, units.map(unit => unit.assertion.unit_id), after)
    for (const row of page.rows) scopes.set(row.unit_id, { type: row.scope_type, id: row.scope_id })
    after = page.next
  } while (after)
  const references = units.map(({ assertion }) =>
    [...(assertion.lineage?.sources ?? []), ...(assertion.lineage?.evidence_refs ?? [])]
      .filter(ref => ref.source_state !== 'no_longer_available'))
  const sourceIds = (type: string) => references.flatMap(refs => refs.filter(ref => ref.object_type === type)
    .map(ref => ref.object_id))
  const threadScopeIds = [...new Set(
    [...scopes.values()].filter(scope => scope.type === 'chat_thread').map(scope => scope.id)
  )]
  const threadIds = [...new Set([...sourceIds('chat_thread'), ...threadScopeIds])]
  const messageIds = [...new Set(sourceIds('chat_message'))]
  const [threads, messages] = await Promise.all([
    threadIds.length ? readableChatMemoryThreads(db, input).select('thread.id')
      .where('thread.id', 'in', threadIds).execute() : [],
    messageIds.length ? readableChatMemoryMessages(db, input, messageIds).select('message.id').execute() : [],
  ])
  const readableThreads = new Set(threads.map(thread => thread.id))
  const unreadableScopes = threadScopeIds.filter(id => !readableThreads.has(id))
  // An existing private thread may be absent from the readable set. Only a missing native
  // thread can fall back to the owner of its canonical scope reference.
  const missingOwnedScopes = unreadableScopes.length
    ? await contextConnection(db, input.tenantId)
      .selectFrom('object_ref as scope')
      .select('scope.object_id as id')
      .where('scope.tenant_id', '=', input.tenantId)
      .where('scope.object_type', '=', 'chat_thread')
      .where('scope.object_id', 'in', unreadableScopes)
      .where('scope.owner_user_id', '=', input.userId)
      .where('scope.no_ai_usage', '=', false)
      .where('scope.visibility_scope', 'in', ['tenant', 'scope'])
      .where(sql<boolean>`(scope.deleted_at IS NULL OR scope.work_capture_owner_id IS NULL)`)
      .where(({ not, exists, selectFrom }) => not(exists(
        selectFrom('chat_threads as native_thread')
          .select('native_thread.id')
          .whereRef('native_thread.tenant_id', '=', 'scope.tenant_id')
          .whereRef('native_thread.id', '=', 'scope.object_id')
      )))
      .execute()
    : []
  const readableMessages = new Set(messages.map(message => message.id))
  const ownedMissingThreadScopes = new Set(missingOwnedScopes.map(scope => scope.id))
  return units.filter(({ assertion }, index) => {
    const scope = scopes.get(assertion.unit_id)
    if (!scope || (scope.type === 'chat_thread' && !readableThreads.has(scope.id) &&
        !ownedMissingThreadScopes.has(scope.id)) ||
        (scope.type === 'user' && scope.id !== input.userId)) return false
    return references[index]!.every(ref => {
      if (ref.object_type === 'chat_thread') return readableThreads.has(ref.object_id)
      if (ref.object_type === 'chat_message') return readableMessages.has(ref.object_id)
      return true
    })
  })
}

export function atomicUnitValidityBoundary(
  tenantId: string,
  userId: string,
  labels: readonly string[]
) {
  return sql`(
      WITH subjects AS (
        SELECT id FROM public.object_ref WHERE tenant_id = ${tenantId}::uuid
          AND ((object_type = 'user' AND object_id = ${userId}::uuid)
            OR (object_type = 'tenant' AND object_id = ${tenantId}::uuid))
      ), heads AS (
        SELECT head.current_unit_id, head.contradiction_group_id, head.exposure_state
        ${readKnowledge('head').from} head WHERE head.tenant_id = ${tenantId}::uuid
          AND head.workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
          AND head.subject_object_ref_id = ANY (ARRAY(SELECT id FROM subjects))
          AND head.label_key IN (${sql.join(labels)}) AND head.exposure_state IN ('active', 'contested')
      ), participants AS (
        SELECT current_unit_id AS id FROM heads WHERE current_unit_id IS NOT NULL
        UNION SELECT transition.unit_id ${readKnowledge('transition').from} transition
          WHERE transition.tenant_id = ${tenantId}::uuid
            AND transition.workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
            AND transition.contradiction_group_id = ANY (ARRAY(
              SELECT contradiction_group_id FROM heads
              WHERE exposure_state = 'contested' AND contradiction_group_id IS NOT NULL))
      ), relevant_units AS (
        SELECT id FROM participants
        UNION SELECT relation.unit_id ${readKnowledge('transition').from} relation
          WHERE relation.tenant_id = ${tenantId}::uuid
            -- Participants already include every direct ID. Only the reverse edge can add a unit.
            AND relation.workspace_key = '00000000-0000-0000-0000-000000000000'::uuid
            AND relation.superseding_unit_id IS NOT NULL
            AND relation.superseding_unit_id = ANY (ARRAY(SELECT id FROM participants))
      ), units AS (
        SELECT unit.valid_from, unit.valid_until ${readKnowledge('unit').from} unit
        WHERE unit.tenant_id = ${tenantId}::uuid AND unit.id = ANY (ARRAY(SELECT id FROM relevant_units))
      )
      SELECT valid_from AS at FROM units WHERE valid_from > statement_timestamp()
      UNION ALL SELECT valid_until AS at FROM units WHERE valid_until > statement_timestamp()
    )`
}
