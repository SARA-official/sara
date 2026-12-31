import { readKnowledge } from '../../../db/repositories/knowledgeRead'
import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import type { NativeToolCall } from '../../../ai-runtime/messages/chatTurnTypes'
import { preparedObjectMailboxAccessPredicate, resolvePreparedObjectMailboxAccess } from '../../../services/prepared-metadata/PreparedObjectReadService'
import { getDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import { knowledgeDecryptedSearchVectors, type DecryptedKnowledgeSearchRow } from '../../../db/repositories/atomicUnitKnowledge'
import { carriedChatMemory, readChatMemoryReceiver, withChatMemoryReadSnapshot } from '../sources/chat/ChatMemoryRuleContext'
import { exposedToolSchemas } from '../tools/schemas'
import { metadataMap } from '../tools/metadata'

type Scope = { tenantId: string; userId: string; threadId: string; turnId: string; sessionId: string }
type Grant = { ref: string; version: string; binding: string; readable: true; workingMethod?: true }
type Snapshot = { scope: Scope; grants: Grant[]
  receiver?: 'owner' | 'test' | 'planner'
  transcript: (Grant & { content: string; role: string })[] }
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
export const HISTORICAL_READ_UNAVAILABLE = 'COMPARE_HISTORICAL_READ_UNAVAILABLE'
const unavailable = () => new Error(HISTORICAL_READ_UNAVAILABLE)
const revoked = () => new Error('COMPARE_ACCESS_REVOKED')

// Only authenticated server carriers grant reads. Neither prompt text nor model arguments mint grants.
// Atomic unit IDs identify immutable assertions, not mutable heads.
export function captureComparisonSources(scope: Scope,
  memory: { message: { content: string }; meta: { source_identity?: string | null } }[],
  selected: string[], subjects: { userId: string; state: { versions: Record<string, string> } }[] = [],
  transcript: { ref: string; content: string; role: string }[] = [],
  receiver?: Snapshot['receiver'],
): Snapshot {
  const grants = new Map<string, Grant>()
  const add = (id: string, binding: string, item?: { part?: string; authority?: string; confirmation_line?: string; origins?: string[] }) => {
    const version = id.replace(/^atomic_unit:/, '')
    if (!uuid.test(version) || !binding) return
    // Only the server's workspace sentence is projected here, never a quote or a source read.
    const method = item?.part === 'notes' && item.authority === 'sara_working_method' &&
      !item.confirmation_line && !item.origins?.length
    grants.set(version, { ref: 'atomic_unit:' + version, version, binding, readable: true,
      ...(method ? { workingMethod: true as const } : {}) })
  }
  const carried = carriedChatMemory(memory.map(({ message, meta }) => ({
    content: message.content, provenance: 'runtime_context', source_identity: meta.source_identity ?? undefined,
  })), { tenant_id: scope.tenantId, actor_user_id: scope.userId, thread_id: scope.threadId })
  if (carried) for (const item of carried.values()) add(item.ref, item.version, item)
  for (const { message, meta } of memory) {
    let block
    try { block = JSON.parse(message.content.split('\n', 1)[0]!) } catch { continue }
    const source = block?.source
    if (block?.type !== 'current_memory_context' || !source || source.tenant_id !== scope.tenantId ||
        source.thread_id !== scope.threadId || source.actor_user_id !== scope.userId ||
        meta.source_identity !== 'memory_context:' + source.turn_id + ':' + source.source_message_id) continue
    if (source.turn_id === scope.turnId) {
      // The legacy arm also renders items suppressed by the visible question package.
      if (Array.isArray(block.items)) for (const item of block.items)
        if (typeof item?.ref === 'string' && typeof item.version === 'string') add(item.ref, item.version, item)
      for (const [id, binding] of Object.entries(block.question_package?.bindings ?? {}))
        if (typeof binding === 'string') add(id, binding)
    }
  }
  for (const id of selected) if (!grants.has(id)) add(id, 'atomic_unit:' + id)
  for (const subject of subjects) if (subject.userId === scope.userId)
    for (const [ref, binding] of Object.entries(subject.state.versions)) add(ref, binding)
  return { scope, receiver, grants: [...grants.values()], transcript: transcript.flatMap(message => {
    if (!message.ref.startsWith('chat_message:') || !uuid.test(message.ref.slice(13))) return []
    const version = createHash('sha256').update(message.content).digest('hex')
    return [{ ...message, version, readable: true as const, binding: scope.threadId }]
  }) }
}

async function authorizeSnapshot(trx: Kysely<Database>, scope: Scope, refs: string[], messages: string[],
  expectedReceiver?: Snapshot['receiver'], delivery?: { messageId: string; completed: boolean; workingMethods: string[] }) {
  const receiver = await readChatMemoryReceiver(trx, scope)
  if (!receiver || (expectedReceiver && receiver !== expectedReceiver)) throw revoked()
  // Authorize identifiers before asking the gateway to materialize any payload.
  const unitIds = refs.map(ref => ref.slice(12))
  const { rows } = await sql<{ id: string; object_type: string | null }>`
    with units as materialized (
      select a.id, a.subject_object_ref_id, a.primary_scope_object_ref_id, a.value_object_ref_id,
        ${delivery ? sql`a.id=any(${delivery.workingMethods}::uuid[]) and a.label_key='sara.working_note'
          and a.primary_scope_object_ref_id=a.subject_object_ref_id and exists (
            select 1 from object_ref subject where subject.tenant_id=a.tenant_id
              and subject.id=a.subject_object_ref_id and subject.object_type='tenant'
              and subject.object_id=a.tenant_id
          )` : sql`false`} as workspace_method
      ${readKnowledge('unit', 'local').from} a where a.tenant_id=${scope.tenantId}::uuid and a.id=any(${unitIds}::uuid[])
        and public.atomic_unit_visible_v1(a.tenant_id,a.workspace_key,a.id)
    ), lineage as materialized (
      select d.source_object_ref_id as ref, u.workspace_method ${readKnowledge('source', 'local').from} d
        join units u on u.id=d.unit_id where d.tenant_id=${scope.tenantId}::uuid
      union all
      select e.evidence_object_ref_id, u.workspace_method ${readKnowledge('evidence', 'local').from} e
        join units u on u.id=e.unit_id where e.tenant_id=${scope.tenantId}::uuid
      ${delivery ? sql`union all select unnest(array[subject_object_ref_id, primary_scope_object_ref_id,
        value_object_ref_id]), false from units` : sql``}
    ), objects as materialized (
      select l.ref, r.object_type, r.object_id, l.method_only
      from (select ref, bool_and(workspace_method is true) as method_only
        from lineage where ref is not null group by ref) l
      left join object_ref r on r.tenant_id=${scope.tenantId}::uuid and r.id=l.ref
    ), withheld_messages as materialized (
      select r.object_id from object_ref r where r.tenant_id=${scope.tenantId}::uuid
        and r.object_type='chat_message' and r.object_id=any(${messages}::uuid[])
        and (r.deleted_at is not null or r.no_ai_usage)
    ), admitted_turn as materialized (
      select t.id from chat_turn t
      join chat_threads th on th.tenant_id=t.tenant_id and th.id=t.thread_id and th.owner_user_id=t.requested_by_user_id
      join chat_messages m on m.id=t.user_message_id and m.thread_id=t.thread_id
        and m.deleted_at is null and m.ai_context_enabled and m.superseded_by_message_id is null
      where t.tenant_id=${scope.tenantId}::uuid and t.id=${scope.turnId}::uuid
        and t.thread_id=${scope.threadId}::uuid and t.requested_by_user_id=${scope.userId}::uuid
        and t.agent_session_id=${scope.sessionId}::uuid
        and ${delivery ? sql`t.user_message_id=${delivery.messageId}::uuid AND
        ${delivery.completed ? sql`t.status='completed' and t.final_message_id is not null` : sql`true`} AND` : sql``}
        not exists (
          select 1 from objects o where o.object_type='chat_message' and not exists (
            select 1 from chat_messages source join chat_threads thread on thread.id=source.thread_id
            where source.id=o.object_id and thread.tenant_id=t.tenant_id
              -- KnowledgeWorkingNoteService shares the method with tenant members.
              -- A direct read or any other use of this evidence still requires thread access.
              and (o.method_only or thread.owner_user_id=${scope.userId}::uuid or thread.visibility='tenant')
              and source.ai_context_enabled and source.deleted_at is null and source.superseded_by_message_id is null
          )
        )
        and exists (select 1 from user_roles ur where ur.user_id=t.requested_by_user_id and ur.tenant_id=t.tenant_id)
        and not exists (select 1 from object_ref r where r.tenant_id=t.tenant_id
          and ((r.object_type='chat_thread' and r.object_id=t.thread_id) or (r.object_type='chat_message' and r.object_id=m.id))
          and (r.deleted_at is not null or r.no_ai_usage))
    )
    select u.id, u.object_type from (
      ${delivery ? sql`select ${delivery.messageId}::uuid as id, null::text as object_type union all` : sql``}
      select id, null::text from units
      union all
      select ref, coalesce(object_type::text, 'missing') from objects
      union all
      select cm.id, null::text from chat_messages cm where cm.thread_id=${scope.threadId}::uuid and cm.id=any(${messages}::uuid[])
        and cm.ai_context_enabled and cm.deleted_at is null and cm.superseded_by_message_id is null
        and not exists (select 1 from withheld_messages w where w.object_id=cm.id)
    ) u
    where exists (select 1 from admitted_turn)
  `.execute(trx)
  const objects = rows.filter(row => row.object_type)
  const expected = refs.length + messages.length + (delivery ? 1 : 0)
  if (rows.length - objects.length !== expected) {
    console.warn('chat_comparison_input_access_changed', { expected, admitted: rows.length - objects.length })
    throw revoked()
  }
  // The queued prompt already contains payloads. Evaluate current object access once per
  // distinct source, using the gateway's type guard in this same repeatable-read snapshot.
  if (delivery && objects.length) {
    const types = [...new Set(objects.map(row => row.object_type!))]
    const access = preparedObjectMailboxAccessPredicate({
      tenantId: 'r.tenant_id', objectType: 'r.object_type', objectId: 'r.object_id',
      objectRefId: 'r.id', sourceProvider: 'r.source_provider',
    }, await resolvePreparedObjectMailboxAccess(trx, { ...scope, use: 'reading' }), types, { pointRead: true })
    const allowed = await sql`select r.id from object_ref r where r.tenant_id=${scope.tenantId}::uuid
      and r.id=any(${objects.map(row => row.id)}::uuid[]) and ${access}`.execute(trx)
    if (allowed.rows.length !== objects.length) throw revoked()
  }
  return receiver
}

// Validate even when the arm never calls a tool. The queued prompt itself contains data.
export async function authorizeComparisonInput(db: Kysely<Database>, snapshot: Snapshot,
  messageId: string | null | undefined, completed: boolean) {
  const { scope } = snapshot
  const actor = getDatabaseTenantContext()
  if (!messageId || actor?.tenantId !== scope.tenantId || actor.userId !== scope.userId) throw revoked()
  const refs = snapshot.grants.map(grant => grant.ref)
  const messages = [...new Set(snapshot.transcript.map(message => message.ref.slice(13)))]
  await withChatMemoryReadSnapshot(db, trx => authorizeSnapshot(trx, scope, refs, messages, snapshot.receiver,
    { messageId, completed, workingMethods: snapshot.grants.filter(g => g.workingMethod).map(g => g.version) }))
}

export async function readComparisonSnapshot(db: Kysely<Database>, scope: Scope, snapshot: Snapshot | undefined,
  offered: readonly string[], call: NativeToolCall) {
  if (call.validationError || !offered.includes(call.name)) throw new Error('COMPARE_UNOFFERED_CALL')
  if (call.name !== 'workspace_read') throw unavailable()
  const meta = metadataMap.workspace_read
  if (meta.action_class !== 'H1' || meta.side_effects !== false) throw new Error('COMPARE_UNOFFERED_CALL')
  const parsed = exposedToolSchemas.workspace_read.safeParse(call.arguments)
  if (!parsed.success) throw new Error('COMPARE_UNOFFERED_CALL')
  if (!snapshot) throw unavailable()
  const actor = getDatabaseTenantContext()
  if (actor?.tenantId !== scope.tenantId || actor.userId !== scope.userId ||
      (Object.keys(scope) as (keyof Scope)[]).some(key => snapshot.scope[key] !== scope[key])) throw revoked()
  const requests = 'reads' in parsed.data ? parsed.data.reads : [parsed.data]
  const plans = requests.map(request => {
    if (request.domain === 'chat' && request.read_mode === 'transcript' && request.record_ref &&
        !request.date_range && !request.topic_terms && !request.page) {
      const prefix = 'chat_thread:' + scope.threadId + '/'
      const ref = request.record_ref.startsWith(prefix) ? request.record_ref.slice(prefix.length) : request.record_ref
      const messages = snapshot.transcript.filter(m => m.readable && m.binding === scope.threadId &&
        (ref === 'chat_thread:' + scope.threadId || m.ref === ref))
      if (!messages.length) throw unavailable()
      return { messages, grants: [] }
    }
    if (request.domain !== 'knowledge' || request.source_state || request.section || request.name ||
        ('page' in request && request.page === 'next')) throw unavailable()
    const exact = request.record_ref?.startsWith('atomic_unit:') ? request.record_ref : undefined
    const grants = snapshot.grants.filter(g => g.readable && g.binding && uuid.test(g.version) &&
      g.ref === 'atomic_unit:' + g.version && (!exact || exact === g.ref))
    if (!grants.length || (request.read_mode === 'detail' && !exact)) throw unavailable()
    return { request, grants, exact }
  })
  const refs = [...new Set(plans.flatMap(p => p.grants.map(g => g.ref)))]
  const messages = [...new Set(plans.flatMap(p => p.messages?.map(m => m.ref.slice(13)) ?? []))]
  return withChatMemoryReadSnapshot(db, async trx => {
    const receiver = await authorizeSnapshot(trx, scope, refs, messages, snapshot.receiver)
    const { KnowledgeAtomicReadGateway } = await import('../../../services/read-adapters/KnowledgeAtomicReadGateway')
    const reader = new KnowledgeAtomicReadGateway(trx)
    const input = { tenantId: scope.tenantId, userId: scope.userId, memoryThreadId: scope.threadId,
      memoryReceiver: receiver, questionPackage: true as const }
    const page = refs.length ? await reader.readUnitVersions({ ...input, unitRefs: refs }) : null
    const versions = new Map(page?.records.map(row => [String(row.ref), row]))
    const units: (DecryptedKnowledgeSearchRow & { subject: string; observed: string })[] = []
    for (const ref of refs) {
      let row = versions.get(ref)
      if (row?.lifecycle_notice && row.status === 'superseded') {
        const history = await reader.readUnitVersions({ ...input, unitRefs: [ref], includeHistory: true })
        row = history?.records.find(item => item.ref === ref)
      }
      if (!row || row.lifecycle_notice || row.source_state !== 'active') throw revoked()
      // Never forward the live endpoint, history, validity notices, source previews or new links.
      units.push({ id: ref.slice(12), label_key: String(row.label_key), observed: String(row.observed_at),
        subject: String(row.subject_ref), value_json: row.value, qualifiers_json: row.qualifiers })
    }
    return Promise.all(plans.map(async plan => {
      if (plan.messages) return { scope: 'Captured transcript only', records: plan.messages.map(({ ref, role, content }) => ({ ref, role, content })) }
      const { request, grants, exact } = plan
      const subject = request.subject ? request.subject.type + ':' + request.subject.id :
        request.read_mode === 'about_me' ? 'user:' + scope.userId : exact ? undefined : request.record_ref
      const ids = new Set(grants.map(g => g.version))
      const candidates = units.filter(unit => ids.has(unit.id) && (!subject || unit.subject === subject) &&
        (!request.label || request.label === unit.label_key) &&
        (exact || unit.label_key.startsWith('dev.') === (request.category === 'dev')))
      if ((exact || subject) && !candidates.length) throw unavailable()
      const query = request.read_mode === 'search' ? request.question : undefined
      const matches = query ? new Set((await sql<{ id: string }>`
        select id from (${knowledgeDecryptedSearchVectors(candidates)}) as frozen
        where frozen.vector @@ plainto_tsquery('simple', ${query})
      `.execute(trx)).rows.map(row => row.id)) : undefined
      return { scope: 'Authorized input snapshot only. Absence does not establish nonexistence.',
        records: candidates.filter(unit => !matches || matches.has(unit.id)).map(unit => ({
          ref: 'atomic_unit:' + unit.id, label: unit.label_key, observed: unit.observed,
          value: unit.value_json, qualifiers: unit.qualifiers_json,
        })) }
    }))
  })
}
