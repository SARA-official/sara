import { readKnowledge } from '../db/repositories/knowledgeRead'
import type { Kysely } from 'kysely'
import type { Database } from '../config/database'
import {
  hasReadableChatMemoryTarget, loadChatMemoryRuleContext, projectUserConventions, withChatMemoryReadSnapshot,
  type ChatMemoryTarget, type UserConventionRead,
} from '../ai-employees/canonical/sources/chat/ChatMemoryRuleContext'
import type { UserConvention } from '../ai-employees/canonical/sources/chat/chatMemoryModelView'
import {
  activeAtomicMemoryUnit, admitAtomicMemoryChatScope, collectCurrentAtomicContextPages,
  readableChatMemoryMessages, storedAtomicHeadCoverageScope,
} from '../db/repositories/atomicUnitContext'
import type { AtomicContextResponse } from './atomic-units/AtomicContextService'
import { getAtomicUnitProductionRuntime } from './atomic-units/AtomicUnitProductionRuntime'
import { TENANT_WORKSPACE_KEY } from './atomic-units/AtomicUnitStoreDomain'
import { agreementQualifierSchema, DecisionStructuredValueSchema, StringValueSchema } from './atomic-units/AtomicUnitTypes'
import { KnowledgePreferenceService } from './atomic-units/KnowledgePreferenceService'
import { chatMessageSender, isOwnerSenderClass } from './chat/ChatMessageSender'
import { redactSensitiveText } from './logging/SensitiveLogRedaction'

type Binding = {
  unit_id: string
  scope: string
  observed_at: string
  wording: string
  restriction?: string
  convention?: Pick<UserConvention, 'dimension' | 'speaker' | 'valid_until'>
}
type Part = { status: 'complete' | 'unavailable'; rows: Binding[] }
type OwnerBindingKey = 'rules' | 'preferences' | 'weekly_priorities' | 'agreements'
export type ProactiveOwnerBindings = Record<OwnerBindingKey, Part> & { terminology?: UserConventionRead }

const unavailable: Part = { status: 'unavailable', rows: [] }
const agreementLabel = 'chat.confirmed_decision'

function part(rows: Binding[], complete: boolean): Part {
  const safe = rows.filter(row => redactSensitiveText(row.wording) === row.wording &&
    (row.restriction === undefined || redactSensitiveText(row.restriction) === row.restriction))
  return { status: complete && safe.length === rows.length ? 'complete' : 'unavailable', rows: safe }
}

function isCurrentOwnerBinding(unit: AtomicContextResponse['units'][number], now: number) {
  return unit.head.exposure_state === 'active' && unit.assertion.source_state !== 'inactive' &&
    activeAtomicMemoryUnit(unit, now) && unit.assertion.assessment.confirmation_state === 'user_confirmed' &&
    ['user_explicit', 'user_confirmed', 'user_attributed'].includes(unit.assertion.assessment.authority_class)
}

function projectRules(
  context: Awaited<ReturnType<typeof loadChatMemoryRuleContext>>, input: ChatMemoryTarget, now: number,
): Part {
  const rows: Binding[] = []
  // The relation view describes how the correction evidence links are interpreted.
  // With zero head omissions, that relation notice does not make the stored rules unreadable.
  let complete = context.complete || (context.omitted_count === 0 && context.rules.length > 0 &&
    context.limitations.length === 1 &&
    context.limitations[0] === 'OWNER_CORRECTION_EVIDENCE_LINKS_ARE_PROVENANCE_NOT_SUPERSESSION')
  for (const rule of context.rules) {
    if (!isCurrentOwnerBinding(rule, now)) continue
    // Same applicability as the chat block. A user subject alone does not grant user-wide scope.
    const scope = rule.scope?.type === 'user' && rule.scope.id === input.userId ? 'user'
      : rule.scope?.type === 'chat_thread' && rule.scope.id === input.threadId ? 'thread' : null
    if (!scope) continue
    const value = StringValueSchema.safeParse(rule.assertion.value)
    if (!value.success) {
      complete = false
      continue
    }
    rows.push({ unit_id: rule.assertion.unit_id, scope, observed_at: rule.assertion.observed_at, wording: value.data.value })
  }
  return part(rows, complete)
}

async function readAgreements(db: Kysely<Database>, input: ChatMemoryTarget, now: number): Promise<Part> {
  // Discover the owner's head addresses only. AU4 reads the values and verifies the subject and source policies.
  const heads = await readKnowledge('head').selectAs(db, 'head')
    .innerJoin('object_ref as scope', join => join.onRef('scope.tenant_id', '=', 'head.tenant_id')
      .onRef('scope.id', '=', 'head.primary_scope_object_ref_id'))
    .innerJoin('object_ref as subject', join => join.onRef('subject.tenant_id', '=', 'head.tenant_id')
      .onRef('subject.id', '=', 'head.subject_object_ref_id'))
    .leftJoin('chat_threads as origin', join => join.onRef('origin.tenant_id', '=', 'scope.tenant_id')
      .onRef('origin.id', '=', 'scope.object_id'))
    .where('head.tenant_id', '=', input.tenantId)
    .where('head.workspace_key', '=', TENANT_WORKSPACE_KEY)
    .where('head.label_key', '=', agreementLabel)
    .where('head.exposure_state', '=', 'active')
    .where('scope.object_type', '=', 'chat_thread')
    .where(eb => eb.or([
      eb('origin.owner_user_id', '=', input.userId),
      eb.and([eb('origin.id', 'is', null), eb('scope.owner_user_id', '=', input.userId)]),
    ]))
    .select(['subject.id as subject_id', 'subject.object_type', 'head.current_unit_id'])
    .orderBy('subject.id').orderBy('head.current_unit_id').execute()
  const subjects = new Map<string, { type: string; unitIds: string[] }>()
  for (const head of heads) {
    if (!head.current_unit_id) continue
    const subject = subjects.get(head.subject_id) ?? { type: head.object_type, unitIds: [] }
    subject.unitIds.push(head.current_unit_id)
    subjects.set(head.subject_id, subject)
  }

  const reader = getAtomicUnitProductionRuntime(db, undefined, { ignoreHistoryWindow: true }).contextRead
  const scope = storedAtomicHeadCoverageScope(input)
  const exact = new Map([...subjects].map(([id, subject]) => [id, subject.unitIds]))
  const query = { tenant_id: input.tenantId, user_id: input.userId, label_keys: [agreementLabel], limit: 100 }
  const first = await reader.executeExactSubjects({
    ...query, subjects: [...subjects.keys()].map(object_ref_id => ({ object_ref_id })),
  }, scope, exact)
  const current: Array<AtomicContextResponse['units'][number] & { subjectType: string }> = []
  let complete = true
  for (const [subjectId, subject] of subjects) {
    const coverageScope = { ...scope, exactUnitIds: subject.unitIds }
    const page = await collectCurrentAtomicContextPages(async after => {
      const { context } = await reader.execute({ ...query, object_ref_id: subjectId,
        profile: 'current', after }, { coverageScope })
      return context
    }, 'PROACTIVE_AGREEMENTS', true, { context: first.get(subjectId) }).catch(() => null)
    if (!page) {
      complete = false
      continue
    }
    complete &&= page.complete
    const ownUnits = new Set(subject.unitIds)
    for (const unit of page.units) {
      if (ownUnits.has(unit.assertion.unit_id) && isCurrentOwnerBinding(unit, now)) {
        current.push({ ...unit, subjectType: subject.type })
      }
    }
  }
  const rows: Binding[] = []
  const admitted = await admitAtomicMemoryChatScope(db, input, current)
  complete &&= admitted.length === current.length
  for (const { assertion, subjectType } of admitted) {
    const confirmation = agreementQualifierSchema.safeParse(assertion.qualifiers)
    if (!confirmation.success && assertion.label_schema_version >= 2) {
      complete = false
      continue
    }
    if (confirmation.success && (confirmation.data.fields.confirmation === 'unconfirmed' ||
        !['owner', 'owner_attributed'].includes(confirmation.data.fields.confirmed_by_class))) continue
    const restricted = confirmation.success && confirmation.data.fields.confirmation === 'confirmed_restricted'
    const restriction = restricted ? await readAgreementRestriction(db, input, assertion) : undefined
    const value = DecisionStructuredValueSchema.safeParse(assertion.value)
    if (!value.success || (restricted && !restriction)) {
      complete = false
      continue
    }
    rows.push({ unit_id: assertion.unit_id, scope: subjectType === 'chat_thread' ? 'thread' : subjectType,
      observed_at: assertion.observed_at, wording: value.data.fields.summary, ...(restriction ? { restriction } : {}) })
  }
  return part(rows, complete)
}

async function readAgreementRestriction(
  db: Kysely<Database>, input: ChatMemoryTarget, assertion: AtomicContextResponse['units'][number]['assertion'],
) {
  const ids = [...new Set(assertion.lineage.evidence_refs
    .filter(ref => ref.object_type === 'chat_message' && ref.source_state !== 'no_longer_available' &&
      ['confirmation', 'independent_confirmation'].includes(ref.role))
    .map(ref => ref.object_id))]
  if (ids.length !== 1) return
  const message = await readableChatMemoryMessages(db, input, ids)
    .where('thread.owner_user_id', '=', input.userId)
    .select(['thread.tenant_id', 'message.role', 'message.created_at', 'message.message_params', 'message.content'])
    .executeTakeFirst()
  if (message?.content && isOwnerSenderClass(await chatMessageSender(db, message))) return message.content
}

export async function readProactiveOwnerBindings(
  db: Kysely<Database>, input: ChatMemoryTarget, { includeTerminology = true }: { includeTerminology?: boolean } = {},
): Promise<ProactiveOwnerBindings> {
  if (!await hasReadableChatMemoryTarget(db, input).catch(() => false)) return {
    rules: unavailable, preferences: unavailable, weekly_priorities: unavailable, agreements: unavailable,
    terminology: { status: 'unavailable', rows: [] },
  }
  const now = Date.now()
  const [preferences, context, agreements] = await Promise.all([
    new KnowledgePreferenceService(db).readCurrent(input).catch(() => null),
    loadChatMemoryRuleContext(db, input, { rulesOnly: true, includeTerminology }).catch(() => null),
    withChatMemoryReadSnapshot(db, trx => readAgreements(trx, input, now)).catch(() => unavailable),
  ])
  const conventions = preferences ? await projectUserConventions(db, input, preferences) : null
  const conventionsById = new Map(conventions?.rows.map(row => [row.unit_id, row]))
  const ownPreference = (item: { unit_id: string; observed_at: string; sentence: string }): Binding => {
    const row = conventionsById.get(item.unit_id)
    return { unit_id: item.unit_id, scope: 'user', observed_at: item.observed_at, wording: item.sentence,
      ...(row ? { convention: { dimension: row.dimension, speaker: row.speaker, valid_until: row.valid_until } } : {}) }
  }
  const terminology = context?.terminology_conventions.filter(row => redactSensitiveText(row.wording) === row.wording) ?? []
  return {
    rules: context ? projectRules(context, input, now) : unavailable, agreements,
    preferences: preferences ? part(preferences.preferences.map(ownPreference), preferences.complete) : unavailable,
    weekly_priorities: preferences ? part(preferences.weekly_priorities.map(ownPreference), preferences.complete) : unavailable,
    // A rules-only replay must never certify full terminology coverage.
    terminology: !includeTerminology ? { status: 'partial', rows: [] } : { status: !context ? 'unavailable' :
      context.terminology_complete && terminology.length === context.terminology_conventions.length ? 'complete' : 'partial',
      rows: terminology },
  }
}

/** Revalidation can withdraw pinned rows. A replay never gains data captured by a later wake. */
export function retainProactiveOwnerBindings(
  captured: ProactiveOwnerBindings, current?: ProactiveOwnerBindings,
): ProactiveOwnerBindings {
  const retain = (key: OwnerBindingKey): Part => {
    const original = captured[key]
    if (!current) return unavailable
    const fresh = new Map(current[key].rows.map(row => [row.unit_id, row]))
    const rows = original.rows.filter(row => {
      const match = fresh.get(row.unit_id)
      return match?.scope === row.scope && match.observed_at === row.observed_at &&
        match.wording === row.wording && match.restriction === row.restriction &&
        (!row.convention || (match.convention?.dimension === row.convention.dimension &&
          match.convention.speaker === row.convention.speaker && match.convention.valid_until === row.convention.valid_until))
    })
    return { status: original.status === 'complete' && current[key].status === 'complete' &&
      rows.length === original.rows.length ? 'complete' : 'unavailable', rows }
  }
  const retainTerminology = (original: UserConventionRead): UserConventionRead => {
    const latest = current?.terminology
    if (!latest) return { status: 'unavailable', rows: [] }
    const fresh = new Map(latest.rows.map(row => [row.unit_id, row]))
    const rows = original.rows.filter(row => {
      const match = fresh.get(row.unit_id)
      return match?.scope === row.scope && match.observed_at === row.observed_at &&
        match.wording === row.wording && match.speaker === row.speaker && match.valid_until === row.valid_until
    })
    return { status: original.status === 'complete' && latest.status === 'complete' &&
      rows.length === original.rows.length ? 'complete' : 'partial', rows }
  }
  return { rules: retain('rules'), preferences: retain('preferences'),
    weekly_priorities: retain('weekly_priorities'), agreements: retain('agreements'),
    ...(captured.terminology ? { terminology: retainTerminology(captured.terminology) } : {}) }
}
