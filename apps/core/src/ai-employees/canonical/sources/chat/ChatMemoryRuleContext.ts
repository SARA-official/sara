import { originRunMessages, type KnowledgeOriginData } from '../../../../services/read-adapters/knowledgeOrigins'
import { readKnowledge } from '../../../../db/repositories/knowledgeRead'
import { ATOMIC_UNIT_CHAT_EXPLICIT_PREFERENCE_LABELS } from '../../../../services/atomic-units/policies/AtomicUnitAuthorityPolicy'
import { executeReadOnlyDatabaseTransaction } from '../../../../config/database-query-access'
import { activeAtomicChatWorkingStateUnit, activeAtomicMemoryUnit, admitAtomicMemoryChatScope,
  atomicChatWorkingStateLabels as workingStateLabels, collectCurrentAtomicContextPages, readableChatMemoryMessages, readableChatMemoryThreads,
  readAtomicPrimaryScopesPage, storedAtomicHeadCoverageScope } from '../../../../db/repositories/atomicUnitContext'
import { workspaceObjectAiVisibility } from '../../../../db/repositories/objectRef'
import type { DevelopmentKnowledgeBeforeActionInput, readDevelopmentKnowledgeBeforeAction } from '../../../../services/read-adapters/DevelopmentKnowledgeBeforeAction'
import { ChatNoteService } from '../../../../services/atomic-units/ChatNoteService'
import { AtomicEvidenceProvenanceSchema, DEVELOPMENT_SUBJECT_TYPES, isDevelopmentSubjectType, StringValueSchema } from '../../../../services/atomic-units/AtomicUnitTypes'
import type { ValidityPair } from '../../../../services/atomic-units/KnowledgeValidityMark'
import { MEMORY_SOURCE_AUTHORSHIP_UNVERIFIED } from '../../../../services/atomic-units/MemoryWriteJudgmentAssessment'
import { getDatabaseTenantContext } from '../../../../services/DatabaseTenantContext'
import { chatMessageSender, chatMessageSenderRole, isAgentSenderClass, isGuestMessage, readChatSenderCutoff, type ChatSenderClass } from '../../../../services/chat/ChatMessageSender'
import { boundPlannerChatSessions } from '../../../../services/chat/PlannerQuestionCarrier'
import { agreementQualifierSchema } from '../../../../services/chat/memoryContracts'
import { fixedRuleReceiptFields, type FixedRuleReceipt } from '../../../../services/chat/memory-pass/ChatMemoryPassReceipt'
import { redactSensitiveText } from '../../../../services/logging/SensitiveLogRedaction'
import { DEFAULT_TIME_ZONE } from '@sara/contracts'
import { formatLocalTimeLabel } from '../../tools/executor/localTimeFields'
import { replacedByQuestionPackage, conventionFromPreference, developmentSubjectName, issueMemoryHandles, renderDevelopmentKnowledgeLine,
  type DevelopmentKnowledgeEntry, type UserConvention } from './chatMemoryModelView'
import { developmentStepMentions, type DevelopmentActionObject, type DevelopmentRelevanceStage } from '../../../../services/read-adapters/developmentKnowledgeRelevance'
import { developmentKnowledgeCorpusCase } from '../../../../services/read-adapters/developmentKnowledgeCorpus'
import { developmentManifestCoverage, developmentQuestionNeedsDoor, namesDevelopmentQuestion } from '../../../../services/chat/chatDevelopmentBlock'
import { PLANNER_REPORT_OWNER_TENANT_ID } from '../../../../services/PlannerReportService'
import { estimateTextTokensConservative } from '../../runtime/contextBudget'
import { withStepTimings } from '../../runtime/stepTimings'
import { TENANT_WORKSPACE_KEY, type AtomicReadSnapshot } from '../../../../services/atomic-units/AtomicUnitStoreDomain'
import { isRegisteredReadSnapshot, readOncePerSnapshot, snapshotReadKey, withRegisteredReadSnapshot } from '../../../../services/atomic-units/snapshotReadOnce'
import { loadRuntimeConfigurationRevision, readChatInstructionRevision } from '../../../../ai-runtime/RuntimeConfigurationRevision'
import { createHash } from 'node:crypto'
import { sql, type Kysely, type RawBuilder } from 'kysely'

import type { Database } from '../../../../config/database'
import type { AtomicContextPartsCoverageScope, AtomicContextResponse } from '../../../../services/atomic-units/AtomicContextService'
import type { AtomicContextCapabilityResult } from '../../../../services/atomic-units/AtomicContextReadCapability'
import type { CurrentKnowledgePreferenceRead } from '../../../../services/atomic-units/KnowledgePreferenceService'

type ChatMemoryActor = { tenantId: string; userId: string; threadId: string }
export type ChatMemoryTarget = ChatMemoryActor & { sessionId?: string }
type ChatMemoryReadOptions = {
  sequentialInstructionSnapshot?: true
  knownRevision?: string
  questionPackage?: boolean
  includeWorkingState?: boolean; rulesOnly?: boolean; includeTerminology?: boolean; developmentBudget?: number;
  message?: string; turnId?: string; beforeAction?: boolean; developmentRefs?: readonly string[]
}
type MemorySubject = { type: string; id: string }
type CurrentUnit = AtomicContextResponse['units'][number]
type MemoryUnit = CurrentUnit & { contradiction_group_id?: string; subject_type: string; subject_id: string;
  scope?: MemorySubject; fixed_rule?: FixedRuleReceipt }
type UnitOmissions = { contradiction: number; source_policy: number; missing_lineage: number; other: number }
const emptyUnitOmissions = (): UnitOmissions => ({ contradiction: 0, source_policy: 0, missing_lineage: 0, other: 0 })
function addOmissions(target: UnitOmissions, source: UnitOmissions): void {
  target.contradiction += source.contradiction
  target.source_policy += source.source_policy
  target.missing_lineage += source.missing_lineage
  target.other += source.other
}
function countInactiveInPart(parts: Record<string, Array<{ subject: string; count: number }>>, part: string,
  subject: { object_type: string; object_id: string }, count: number): void {
  const rows = parts[part] ??= []
  if (count) rows.push({ subject: `${subject.object_type}:${subject.object_id}`, count })
}
/** Rules, facts and terminology of one memory read, before anything time-dependent is applied. */
export type RuleUnitSections = {
  rules: MemoryUnit[]; terminology: MemoryUnit[]; factUnits: MemoryUnit[]
  ruleOmissions: UnitOmissions; factOmissions: UnitOmissions; terminologyOmissions: UnitOmissions
  factsComplete: boolean; factsOmittedCount: number
  terminologyComplete: boolean; terminologyOmittedCount: number
  complete: boolean; omittedCount: number
  inactiveByPart: Record<string, Array<{ subject: string; count: number }>>
  limitations: string[]
}

export const CHAT_MEMORY_RULE_CACHE_MAX_ENTRIES = 200

/**
 * One rule/fact/terminology read per tenant, user and thread is reused while the tenant's
 * own change revision is equal. That revision advances inside the writing transaction for every
 * atomic unit, transition, object ref (access) and role change, so a correction or a withdrawal is
 * visible in the next turn. There is no time-based expiry: an entry lives exactly as long as the
 * revision it was read under, and validity windows are applied per turn on the returned units.
 */
export class ChatMemoryRuleUnitCache {
  private readonly entries = new Map<string, { revision: string; sections: RuleUnitSections | CurrentKnowledgePreferenceRead }>()
  constructor(private readonly maxEntries = CHAT_MEMORY_RULE_CACHE_MAX_ENTRIES) {}

  revision(key: string) { return this.entries.get(key)?.revision }

  get(key: string, revision: string): RuleUnitSections | null {
    const data = this.read(key, revision)
    return data && 'rules' in data ? data : null
  }

  preferences(key: string, revision: string) {
    const data = this.read(key, revision)
    return data && 'preferences' in data ? data : null
  }

  private read(key: string, revision: string) {
    const entry = this.entries.get(key)
    if (!entry || entry.revision !== revision) return null
    this.entries.delete(key)
    this.entries.set(key, entry)
    // The caller assigns numbers and scopes on its copy; the entry stays as it was read.
    return structuredClone(entry.sections)
  }

  set(key: string, revision: string, sections: RuleUnitSections | CurrentKnowledgePreferenceRead): void {
    this.entries.delete(key)
    this.entries.set(key, { revision, sections: structuredClone(sections) })
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next()
      if (oldest.done) break
      this.entries.delete(oldest.value)
    }
  }

  clear(): void { this.entries.clear() }

  get size(): number { return this.entries.size }
}

export const chatMemoryRuleUnitCache = new ChatMemoryRuleUnitCache()

// The user subject has no thread input. The thread subject, receiver, provenance and
// primary scope are still resolved for the actual conversation on each admission.
export function instructionKey(input: { tenantId: string; userId: string }, subject: string) {
  const actor = getDatabaseTenantContext()
  return snapshotReadKey('chat.instructions', [input.tenantId, input.userId, subject,
    actor?.tenantRole, actor?.isPlatformAdmin, actor?.aiReader, actor?.accessFacts,
    actor?.canonicalAgentOperation, actor?.login?.guest])
}

export function instructionRevision(db: Kysely<Database>, input: ChatMemoryTarget, known?: string) {
  const key = instructionKey(input, 'preferences')
  // An old stamp is a hint only. Check it on this snapshot, including the DB clock.
  return readOncePerSnapshot(db, key, () =>
    readChatInstructionRevision(db, input.tenantId, known ?? chatMemoryRuleUnitCache.revision(key)))
}

function chatMemoryRuleUnitKey(input: ChatMemoryTarget, options: ChatMemoryReadOptions): string {
  return JSON.stringify([input.tenantId, input.userId, input.threadId,
    options.rulesOnly === true ? 'stored_heads' : options.questionPackage ? 'question' : 'current',
    options.includeTerminology === true ? 'with_terminology' : 'rules_labels_only'])
}

async function loadRuleUnitSections(db: Kysely<Database>, input: ChatMemoryTarget, options: ChatMemoryReadOptions,
  read: () => Promise<RuleUnitSections>, subjectKey?: string) {
  const key = subjectKey ?? chatMemoryRuleUnitKey(input, options)
  let revision: string | null = null
  try {
    revision = options.sequentialInstructionSnapshot
      ? await instructionRevision(db, input, options.knownRevision)
      : await loadRuntimeConfigurationRevision(db, input.tenantId, 'chat_user_context')
  } catch {
    // Without a readable change revision nothing is reused: the read runs and nothing is stored.
    revision = null
  }
  const cached = revision === null ? null : chatMemoryRuleUnitCache.get(key, revision)
  if (cached) {
    console.info(`chat_memory_rules_cache ${JSON.stringify({ ts: new Date().toISOString(), state: 'hit',
      entry_revision: revision, revision })}`)
    return { ...cached, revision }
  }
  const sections = await read()
  if (revision !== null) chatMemoryRuleUnitCache.set(key, revision, sections)
  console.info(`chat_memory_rules_cache ${JSON.stringify({ ts: new Date().toISOString(),
    state: revision === null ? 'bypass' : 'miss', entry_revision: null, revision })}`)
  return { ...sections, revision }
}

export const chatWorkingStateParts = Object.values(workingStateLabels)
const tenantReadParts = {
  rules: ['chat.stable_constraint'],
  terminology: ['chat.terminology'],
  facts: ['chat.source_fact'],
}
const workingReadParts = Object.entries(workingStateLabels).map(([label, part]) => [part, [label]] as const)
const threadContextTypes = { task: 'task', initiative: 'initiative', company: 'company', person: 'contact' } as const

async function collectAtomicPages<Row>(read: (after: string | null) => Promise<{ rows: Row[]; next: string | null }>): Promise<Row[]> {
  const rows: Row[] = []
  let after: string | null = null
  do {
    const page = await read(after)
    rows.push(...page.rows); after = page.next
  } while (after)
  return rows
}

export function chatMemoryActorMatches({ tenantId, userId }: Omit<ChatMemoryActor, 'threadId'>): boolean {
  const actor = getDatabaseTenantContext()
  return Boolean(actor?.userId && actor.tenantId === tenantId && actor.userId === userId)
}

function readableChatMemoryTarget(db: Kysely<Database>, input: ChatMemoryTarget) {
  // The external block has no turn session argument. Its thread carries the persisted session binding.
  return readableChatMemoryThreads(db, input).where('thread.id', '=', input.threadId)
    .where(eb => eb.or([
      eb('thread.external_key', 'is', null),
      eb.and([
        eb('thread.owner_user_id', '=', input.userId),
        eb('thread.category', 'is not', null),
        eb.exists(eb.selectFrom('agent_session as session').select('session.id')
          .whereRef('session.tenant_id', '=', 'thread.tenant_id')
          .whereRef('session.source_entity_id', '=', 'thread.id')
          .where('session.source_entity_type', '=', 'chat_thread')
          .where('session.session_type', '=', 'external')
          .where(session => session('session.id', '=', input.sessionId ?? session.ref('thread.last_agent_session_id')))),
      ]),
    ]))
}

export async function hasReadableChatMemoryTarget(db: Kysely<Database>, input: ChatMemoryTarget): Promise<boolean> {
  return chatMemoryActorMatches(input) &&
    Boolean(await readableChatMemoryTarget(db, input).select('thread.id').executeTakeFirst())
}

export type ChatMemoryReceiver = 'owner' | 'planner' | 'test'
type ChatMemoryOrigin = ChatMemoryReceiver | 'development'
type ChatMemoryOriginCounts = Record<Exclude<ChatMemoryOrigin, 'owner'>, number>

const emptyOriginCounts = (): ChatMemoryOriginCounts => ({ test: 0, planner: 0, development: 0 })
const isTestThread = (title: string | null) => /^TEST(?:\s|$)/u.test(title ?? '')

export async function readChatMemoryReceiver(
  db: Kysely<Database>, input: ChatMemoryTarget,
  readableThread?: { title: string | null; category: string | null; owner_user_id: string | null },
): Promise<ChatMemoryReceiver | undefined> {
  if (!chatMemoryActorMatches(input)) return undefined
  const thread = readableThread ?? await readableChatMemoryTarget(db, input)
    .select(['thread.title', 'thread.category', 'thread.owner_user_id']).executeTakeFirst()
  if (!thread) return undefined
  const ownerUserId = thread.owner_user_id
  if (thread.category === 'dev_control' || (ownerUserId && await readOncePerSnapshot(db,
    snapshotReadKey('boundPlannerChatSessions', { tenantId: input.tenantId, threadId: input.threadId, ownerUserId }),
    () => boundPlannerChatSessions(db, { tenantId: input.tenantId, threadId: input.threadId, ownerUserId })
      .select('session.id').executeTakeFirst()))) return 'planner'
  return isTestThread(thread.title) ? 'test' : 'owner'
}

const developmentLabels = ['dev.rule', 'dev.decision', 'dev.issue', 'dev.finding', 'dev.card_state'] as const
type DevelopmentLabel = typeof developmentLabels[number]
type DevelopmentSubject = DevelopmentKnowledgeEntry['subject_type']
type DevelopmentInventory = { label: DevelopmentLabel; subject_type: DevelopmentSubject; subject_key: string | null; heads: string }
type DevelopmentMatch = { ref: string; stage: DevelopmentRelevanceStage; ruleKey?: string; ownerPin?: true; baselineOnly?: true }
const CHAT_DEVELOPMENT_MEMORY_BUDGET_TOKENS = 12_000
const developmentLineTokens = (line: string) => estimateTextTokensConservative(`- ${line}\n`)
type BeforeActionRead = Awaited<ReturnType<typeof readDevelopmentKnowledgeBeforeAction>>
type DevelopmentContinuation = {
  messageCards?: string[];
  role: string; objects: DevelopmentActionObject[]; fullTextRefs: string[]; inactiveRead: boolean;
  bindingUnrelated?: { count: number; afterRef: string };
  actionRemainder?: { count: number; afterRef: string; mechanicalCount?: number };
}
type DevelopmentMemoryRead = {
  rows: Array<Omit<DevelopmentInventory, 'heads'> & { heads: number }>;
  units: DevelopmentKnowledgeEntry[]; matches: DevelopmentMatch[]; inactive: number;
  delivery?: { shown: number; omitted: number; examined: number };
  beforeAction?: DevelopmentContinuation;
}
const emptyDevelopmentKnowledge: DevelopmentMemoryRead = { rows: [] as Array<Omit<DevelopmentInventory, 'heads'> & { heads: number }>,
  units: [] as DevelopmentKnowledgeEntry[], matches: [] as DevelopmentMatch[], inactive: 0 }

async function readPlannerDevelopmentKnowledge(
  db: Kysely<Database>, input: ChatMemoryActor, options: ChatMemoryReadOptions,
) {
  const { rows } = await sql<DevelopmentInventory>`
    WITH population AS (
      SELECT h.label_key AS label, h.subject_object_ref_id
      ${readKnowledge('head', 'local').from} h
      WHERE h.tenant_id = ${input.tenantId}::uuid AND h.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
        AND h.exposure_state = 'active' AND h.label_key IN ('dev.rule', 'dev.issue', 'dev.card_state')
      UNION ALL
      SELECT u.label_key, u.subject_object_ref_id
      ${readKnowledge('unit', 'local').from} u
      WHERE u.tenant_id = ${input.tenantId}::uuid AND u.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
        AND u.label_key = 'dev.decision'
    )
    SELECT p.label, o.object_type AS subject_type, o.source_external_id AS subject_key, count(*)::text AS heads
    FROM population p JOIN object_ref o ON o.id = p.subject_object_ref_id AND o.tenant_id = ${input.tenantId}::uuid
    WHERE o.object_type = ANY(${DEVELOPMENT_SUBJECT_TYPES}::text[]) AND o.deleted_at IS NULL
      AND o.no_ai_usage = false AND o.visibility_scope IN ('tenant', 'scope')
    GROUP BY p.label, o.id, o.object_type, o.source_external_id
    ORDER BY o.object_type, o.source_external_id, o.id, p.label
  `.execute(db)
  const { KnowledgeAtomicReadGateway } = await import('../../../../services/read-adapters/KnowledgeAtomicReadGateway')
  const result = await new KnowledgeAtomicReadGateway(db).read({
    tenantId: input.tenantId, userId: input.userId, question: options.message, category: 'dev',
    sourceState: 'active', developmentRelevance: 'planner', developmentReplayRefs: options.developmentRefs,
  })
  const units: DevelopmentKnowledgeEntry[] = []
  const matches: DevelopmentMatch[] = []
  const stringOrNull = (value: unknown) => typeof value === 'string' ? value : null
  let remaining = options.developmentBudget ?? CHAT_DEVELOPMENT_MEMORY_BUDGET_TOKENS
  let budgetFilled = false
  for (const row of result?.records ?? []) {
    const { ref, label_key: label, development_subject_key: subject_key, development_subject_type: subject_type,
      development_stage: stage } = row
    if (typeof ref !== 'string' || (label !== 'dev.rule' && label !== 'dev.decision') ||
      !isDevelopmentSubjectType(subject_type) || typeof subject_key !== 'string') continue
    const fields = record(record(row.qualifiers).fields)
    const wording = record(row.value).value
    if (typeof wording !== 'string') continue
    if (stage === 'binding' || stage === 'structure' || stage === 'text') {
      matches.push({ ref, stage, ...(typeof fields.rule_key === 'string' ? { ruleKey: fields.rule_key } : {}),
        ...(row.development_owner_pin === true ? { ownerPin: true, ...(row.development_pin_in_scope ? {} : { baselineOnly: true }) } : {}) })
    }
    const unit: DevelopmentKnowledgeEntry = { ref, label, subject_type, subject_key,
      role_note: label === 'dev.rule' && fields.kind === 'rolenote', wording,
      author: stringOrNull(fields.author), author_kind: stringOrNull(fields.author_kind),
      author_form: stringOrNull(fields.author_form), valid_from: stringOrNull(row.valid_from),
      valid_until: stringOrNull(row.valid_until), source_ref: stringOrNull(fields.source_ref) ??
        stringOrNull(record(array(row.sources)[0]).source_ref),
      lifecycle_state: stringOrNull(row.lifecycle_state) }
    if (!options.developmentRefs && stage !== 'binding') {
      const cost = developmentLineTokens(renderDevelopmentKnowledgeLine(unit))
      budgetFilled ||= cost > remaining
      if (budgetFilled) continue
      remaining -= cost
    }
    units.push(unit)
  }
  return { rows: rows.map(row => ({ ...row, heads: Number(row.heads) })), units, matches,
    inactive: result?.developmentInactiveMatching ?? 0 }
}

function namedCardKeys(text: string): string[] {
  return [...text.matchAll(/(?<![\p{L}\p{N}_.])\d{1,3}(?:\.\d{1,3})+(?![\p{L}\p{N}_]|\.\d)/gu)]
    .map(match => match[0])
}

async function chatDevelopmentObjects(
  db: Kysely<Database>, input: ChatMemoryActor,
  thread: { title: string | null; context_type: string | null; context_id: string | null },
  message: string,
): Promise<DevelopmentActionObject[]> {
  const identity = [...message.matchAll(/\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/giu)]
    .map(match => match[0].toLowerCase())
  const cards = [...new Set([...namedCardKeys(message), ...namedCardKeys(thread.title ?? '')])]
  const contextType = thread.context_type === 'person' ? 'contact' : thread.context_type
  const mentioned = (label: RawBuilder<unknown>) => {
    const words = sql`nullif(trim(regexp_replace(lower(${label}), '[^[:alnum:]]+', ' ', 'g')), '')`
    return sql<boolean>`strpos(action.words, ' ' || ${words} || ' ') > 0`
  }
  const { rows } = await sql<DevelopmentActionObject>`
    WITH action AS (
      SELECT ' ' || trim(regexp_replace(lower(${message.normalize('NFC')}), '[^[:alnum:]]+', ' ', 'g')) || ' ' AS words
    )
    SELECT 'card' AS type, ref.source_external_id AS key FROM object_ref ref
    WHERE ref.tenant_id = ${input.tenantId}::uuid AND ref.object_type = 'dev_card'
      AND ref.source_external_id = ANY(${cards}::text[]) AND ref.deleted_at IS NULL
      AND ref.no_ai_usage = false AND ref.visibility_scope IN ('tenant', 'scope')
    UNION
    SELECT 'object', 'contact:' || c.id FROM contact c CROSS JOIN action
    WHERE c.tenant_id = ${input.tenantId}::uuid AND c.is_active
      AND (c.id = ANY(${identity}::uuid[]) OR (c.id = ${thread.context_id}::uuid AND ${contextType} = 'contact')
        OR ${mentioned(sql`concat_ws(' ', c.first_name, c.last_name)`)})
      AND NOT EXISTS (SELECT 1 FROM object_ref denied
        WHERE denied.tenant_id = c.tenant_id AND denied.object_type = 'contact' AND denied.object_id = c.id
          AND (denied.no_ai_usage OR denied.deleted_at IS NOT NULL OR
            (denied.visibility_scope <> 'tenant' AND denied.owner_user_id IS DISTINCT FROM ${input.userId}::uuid)))
    UNION
    SELECT 'object', 'task:' || t.id FROM task t CROSS JOIN action
    WHERE t.tenant_id = ${input.tenantId}::uuid AND t.deleted_at IS NULL
      AND (t.id = ANY(${identity}::uuid[]) OR (t.id = ${thread.context_id}::uuid AND ${contextType} = 'task')
        OR ${mentioned(sql`t.title`)})
      AND ${workspaceObjectAiVisibility('task', 't', input.userId)}
    ORDER BY type, key
  `.execute(db)
  const admittedCards = rows.filter(row => row.type === 'card').map(row => row.key)
  return [...rows, ...developmentStepMentions(message, admittedCards)]
}

/**
 * The chat turn only opens the development door for named objects that carry a development unit
 * this reader can see. The mapping mirrors the door itself (object_ref of the named object, its `about` links,
 * the unit subject reference and the role note audience) under the same RLS actor, so it never widens what the
 * door may show and never drops an object the door would report with records or a continuation.
 */
async function objectsWithDevelopmentUnits(
  db: Kysely<Database>, input: ChatMemoryActor, role: string, objects: readonly DevelopmentActionObject[],
): Promise<DevelopmentActionObject[]> {
  if (!objects.length) return []
  const targets: Array<{ type: string; key: string; ownerBound: boolean }> = []
  for (const { type, key } of objects) {
    if (type === 'card') targets.push({ type: 'dev_card', key, ownerBound: false })
    else if (type === 'topic') targets.push({ type: 'dev_topic', key, ownerBound: false })
    else if (type === 'subplan') {
      const card = key.match(/(?:^|\/)(\d+(?:\.\d+)+)(?:\.md)?$/u)?.[1]
      targets.push({ type: card ? 'dev_card' : 'dev_topic', key: card ?? key, ownerBound: false })
    } else if (type === 'step') {
      const card = key.match(/^(?:(\d+(?:\.\d+)+)[\s/:#]+)?(S\d+[a-z]?)$/iu)?.[1]
      if (card) targets.push({ type: 'dev_card', key: card, ownerBound: false })
    } else if (type === 'file') {
      targets.push({ type: 'dev_file', key: key.normalize('NFC').replace(/^\.\//u, ''), ownerBound: false })
    } else {
      const native = key.match(/^(task|contact):([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/iu)
      if (native) targets.push({ type: native[1]!.toLowerCase(), key: native[2]!.toLowerCase(), ownerBound: true })
    }
  }
  if (!targets.length) return []
  const audiences = [...new Set(['alle', '*', role, role.split(':')[0]!])]
  const { rows } = await sql<{ type: string; key: string }>`
    WITH requested(type, key, owner_bound) AS (
      SELECT * FROM unnest(${targets.map(target => target.type)}::text[], ${targets.map(target => target.key)}::text[],
        ${targets.map(target => target.ownerBound)}::boolean[]) AS target(type, key, owner_bound)
    ), resolved AS (
      SELECT DISTINCT target.type, target.key, ref.id
      FROM requested target
      JOIN public.object_ref ref ON ref.tenant_id = ${input.tenantId}::uuid AND ref.object_type = target.type
        AND ref.source_external_id = target.key
      WHERE ref.deleted_at IS NULL AND ref.no_ai_usage = false AND ref.visibility_scope IN ('tenant', 'scope')
        AND (NOT target.owner_bound OR ref.visibility_scope = 'tenant' OR ref.owner_user_id = ${input.userId}::uuid)
    )
    SELECT DISTINCT resolved.type, resolved.key
    FROM resolved
    WHERE EXISTS (
      SELECT 1 ${readKnowledge('unit').from} unit
      WHERE unit.tenant_id = ${input.tenantId}::uuid AND unit.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
        AND unit.subject_object_ref_id = resolved.id
        AND unit.label_key IN ('dev.rule', 'dev.decision', 'dev.issue', 'dev.finding')
        AND (coalesce(unit.qualifiers_json #>> '{fields,kind}', '') <> 'rolenote'
          OR coalesce(unit.qualifiers_json #>> '{fields,rule_key}', '') = ''
          OR split_part(unit.qualifiers_json #>> '{fields,rule_key}', '/', 1) = ANY(${audiences}::text[]))
        AND public.atomic_unit_visible_v1(unit.tenant_id, unit.workspace_key, unit.id)
        AND (EXISTS (SELECT 1 FROM public.atomic_unit_head head WHERE head.tenant_id = unit.tenant_id AND head.workspace_key = unit.workspace_key AND head.current_unit_id = unit.id AND head.exposure_state IN ('active', 'contested')) OR NOT EXISTS (SELECT 1 FROM public.atomic_unit_head head WHERE head.tenant_id = unit.tenant_id AND head.workspace_key = unit.workspace_key AND head.current_unit_id = unit.id))
    ) OR EXISTS (
      SELECT 1
      FROM ${sql.raw(readKnowledge('unit').qualified)} unit,
      ${sql.raw(readKnowledge('link').qualified)} link, public.object_ref subject
      WHERE link.tenant_id = ${input.tenantId}::uuid AND link.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
        AND link.object_ref_id = resolved.id AND link.role = 'about'
        AND subject.tenant_id = link.tenant_id AND subject.id = link.object_ref_id
        AND subject.deleted_at IS NULL AND subject.no_ai_usage = FALSE
        AND unit.id = link.unit_id
        AND unit.label_key IN ('dev.rule', 'dev.decision', 'dev.issue', 'dev.finding')
        AND (coalesce(unit.qualifiers_json #>> '{fields,kind}', '') <> 'rolenote'
          OR coalesce(unit.qualifiers_json #>> '{fields,rule_key}', '') = ''
          OR split_part(unit.qualifiers_json #>> '{fields,rule_key}', '/', 1) = ANY(${audiences}::text[]))
        AND public.atomic_unit_visible_v1(link.tenant_id, link.workspace_key, link.unit_id)
        AND (EXISTS (SELECT 1 FROM public.atomic_unit_head head WHERE head.tenant_id = unit.tenant_id AND head.workspace_key = unit.workspace_key AND head.current_unit_id = unit.id AND head.exposure_state IN ('active', 'contested')) OR NOT EXISTS (SELECT 1 FROM public.atomic_unit_head head WHERE head.tenant_id = unit.tenant_id AND head.workspace_key = unit.workspace_key AND head.current_unit_id = unit.id))
    )
  `.execute(db)
  const admitted = new Set(rows.map(row => `${row.type}\n${row.key}`))
  const keysOf = (object: DevelopmentActionObject): string[] => {
    if (object.type === 'card') return [`dev_card\n${object.key}`]
    if (object.type === 'topic') return [`dev_topic\n${object.key}`]
    if (object.type === 'subplan') {
      const card = object.key.match(/(?:^|\/)(\d+(?:\.\d+)+)(?:\.md)?$/u)?.[1]
      return [card ? `dev_card\n${card}` : `dev_topic\n${object.key}`]
    }
    if (object.type === 'step') {
      const card = object.key.match(/^(?:(\d+(?:\.\d+)+)[\s/:#]+)?(S\d+[a-z]?)$/iu)?.[1]
      return card ? [`dev_card\n${card}`] : []
    }
    if (object.type === 'file') return [`dev_file\n${object.key.normalize('NFC').replace(/^\.\//u, '')}`]
    const native = object.key.match(/^(task|contact):([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/iu)
    return native ? [`${native[1]!.toLowerCase()}\n${native[2]!.toLowerCase()}`] : []
  }
  const kept = objects.filter(object => keysOf(object).some(key => admitted.has(key)))
  return kept.length === objects.length ? [...objects] : [...new Set(kept)]
}

function requestsOlderDevelopmentKnowledge(message: string): boolean {
  const selector = /\bsource_state\s*[=:]\s*["']?inactive\b/iu
  const earlier = /(?<!\p{L})(?:resolved|older|superseded|historical|gelöst\p{L}*|älter\p{L}*|früher\p{L}*|ersetzt\p{L}*|historisch\p{L}*)(?!\p{L})/iu
  const request = /\b(?:show|read|list|find|see|zeig\p{L}*|lies|liste|such\p{L}*|gab es)\b/iu
  const negation = /\b(?:not|no|don['’]t|nicht|kein\p{L}*)\b/iu
  return message.split(/[.!?\n]/u).some(clause => !negation.test(clause) &&
    (selector.test(clause) || /\bgab es\s+(?:dazu\s+)?mal\s+details\b/iu.test(clause)
      || request.test(clause) && earlier.test(clause)))
}

function developmentMemoryEntry(row: BeforeActionRead['records'][number], historical = false): DevelopmentKnowledgeEntry | undefined {
  const { ref, label, wording, handle, reason, scope, role_note, author, author_kind, author_form, source_ref,
    valid_from, valid_until, lifecycle_state, full_text_ref } = row
  const { type: subject_type, key: subject_key } = row.subject
  if ((label !== 'dev.rule' && label !== 'dev.decision' && label !== 'dev.issue' && label !== 'dev.finding') ||
    !isDevelopmentSubjectType(subject_type) || subject_key === null || (wording === null && !historical)) return undefined
  return { ref, label, subject_type, subject_key, wording: wording ?? '', handle, reason, scope, role_note, author, author_kind, author_form,
    source_ref, valid_from, valid_until, lifecycle_state, source_version: row.version, kind: row.kind === 'attempt' || row.kind === 'fix' ? row.kind : undefined,
    ...(full_text_ref ? { full_text_ref } : {}), ...(historical ? { historical: true } : {}) }
}

async function readChatDevelopmentBeforeAction(
  db: Kysely<Database>, request: DevelopmentKnowledgeBeforeActionInput, options: ChatMemoryReadOptions,
): Promise<DevelopmentMemoryRead> {
  const { readDevelopmentKnowledgeBeforeAction } = await import('../../../../services/read-adapters/DevelopmentKnowledgeBeforeAction')
  const readOlder = requestsOlderDevelopmentKnowledge(request.question)
  const chat = { turnId: options.turnId, replayRefs: options.developmentRefs,
    ...(readOlder ? {} : { page: {
      tokens: options.developmentBudget ?? CHAT_DEVELOPMENT_MEMORY_BUDGET_TOKENS,
      lineTokens: (row: BeforeActionRead['records'][number]) => developmentLineTokens(
        renderDevelopmentKnowledgeLine(developmentMemoryEntry(row)!)),
    } }),
  }
  const read = (input: DevelopmentKnowledgeBeforeActionInput) => {
    const timings: Record<string, number> = {}
    return withStepTimings(timings, () => readDevelopmentKnowledgeBeforeAction(db, input, undefined, chat, timings))
  }
  const active = await read(request)
  const history = active.resolved_count > 0 && readOlder
    ? await read({ ...request, source_state: 'inactive' }) : undefined
  const units: DevelopmentKnowledgeEntry[] = []
  const matches: DevelopmentMatch[] = []
  const counts = new Map<string, DevelopmentMemoryRead['rows'][number]>()
  const append = (result: BeforeActionRead, historical: boolean) => {
    for (const row of result.records) {
      const entry = developmentMemoryEntry(row, historical)
      if (!entry) continue
      units.push(entry)
      const { ref, stage } = row
      const { label, subject_type, subject_key } = entry
      if (!historical && (stage === 'binding' || stage === 'structure' || stage === 'text')) {
        matches.push({ ref, stage, ...(row.rule_key ? { ruleKey: row.rule_key } : {}),
          ...(row.owner_pin ? { ownerPin: true, ...(row.pin_in_scope ? {} : { baselineOnly: true }) } : {}) })
      }
      const key = JSON.stringify([label, subject_type, subject_key])
      const count = counts.get(key) ?? { label, subject_type, subject_key, heads: 0 }
      count.heads++
      counts.set(key, count)
    }
  }
  append(active, false)
  const delivery = { shown: active.records.length, omitted: active.omitted_count,
    examined: active.records.length + active.omitted_count }
  for (const ref of active.development_chat_omitted_refs ?? []) matches.push({ ref, stage: 'text' })
  if (history) append(history, true)
  const unrelated = active.continuation?.binding_unrelated
  const page = active.continuation?.page
  const mentioned = new Set(namedCardKeys(request.question))
  return { rows: [...counts.values()], units, matches, delivery, inactive: history ? 0 : active.resolved_count,
    beforeAction: { role: request.role, objects: request.objects, inactiveRead: Boolean(history),
      messageCards: request.objects.filter(object => object.type === 'card' && mentioned.has(object.key)).map(object => object.key),
      ...(unrelated ? { bindingUnrelated: { count: unrelated.count, afterRef: unrelated.request.after_ref } } : {}),
      ...(page && (page.mechanical_count !== undefined || active.development_chat_omitted_refs?.length) ? { actionRemainder: {
        count: page.count, afterRef: page.request.after_ref, mechanicalCount: page.mechanical_count,
      } } : {}),
      fullTextRefs: [...new Set([...(active.continuation?.full_text_refs ?? []), ...(history?.continuation?.full_text_refs ?? [])])] } }
}

/** One REPEATABLE READ, READ ONLY transaction; identical reads inside it run once (`readOncePerSnapshot`). */
export function withChatMemoryReadSnapshot<T>(db: Kysely<Database>, read: (db: Kysely<Database>) => Promise<T>): Promise<T> {
  return db.isTransaction ? read(db) : executeReadOnlyDatabaseTransaction(db,
    trx => withRegisteredReadSnapshot(trx, () => read(trx)), 'repeatable read')
}

type ChatFactCandidate = { assertion: { unit_id: string }; head?: { exposure_state?: string } }

const factValueText = (value: unknown) => {
  const parsed = record(value)
  const fields = record(parsed.fields)
  const text = fields.statement ?? fields.value ?? parsed.value
  return typeof text === 'string' ? text.trim() : ''
}
const factInstant = (value: unknown) => value instanceof Date ? value.toISOString() : String(value)

/**
 * One row per superseded pair whose newer unit is shown as an active fact in this turn. Only transitions of the
 * displayed unit IDs are read, and both texts must differ and be readable.
 */
export async function readChatFactPairs(db: Kysely<Database>, facts: readonly ChatFactCandidate[]) {
  const ids = [...new Set(facts.filter(fact => fact.head?.exposure_state === 'active').map(fact => fact.assertion.unit_id))]
  if (!ids.length) return []
  const rows = await readKnowledge('transition').selectAs(db, 't')
    .innerJoin(readKnowledge('unit').as('n'), join => join
      .onRef('n.tenant_id', '=', 't.tenant_id')
      .onRef('n.workspace_key', '=', 't.workspace_key')
      .onRef('n.id', '=', 't.superseding_unit_id'))
    .innerJoin(readKnowledge('unit').as('o'), join => join
      .onRef('o.tenant_id', '=', 't.tenant_id')
      .onRef('o.workspace_key', '=', 't.workspace_key')
      .onRef('o.id', '=', 't.unit_id'))
    .where('t.next_state', '=', 'superseded')
    .where('t.superseding_unit_id', 'in', ids)
    .whereRef('n.subject_object_ref_id', '=', 'o.subject_object_ref_id')
    .whereRef('n.label_key', '=', 'o.label_key')
    .select(['t.superseding_unit_id as new_ref', 'n.label_key as label', 'n.observed_at as new_at',
      'n.value_json as new_value', 'o.observed_at as old_at', 'o.value_json as old_value'])
    .distinct()
    .execute()
  return rows.flatMap(row => {
    if (typeof row.new_ref !== 'string') return []
    const newText = factValueText(row.new_value)
    const oldText = factValueText(row.old_value)
    if (!newText || !oldText || newText === oldText) return []
    const pair: ValidityPair & { new_ref: string } = { label: row.label, new_ref: row.new_ref,
      newAt: factInstant(row.new_at), newText, oldAt: factInstant(row.old_at), oldText }
    return [pair]
  })
}

/** Current memory candidates for the per-turn tail, through the authorized AU4 reader. */
export async function loadChatMemoryRuleContext(
  db: Kysely<Database>,
  input: ChatMemoryTarget,
  options: ChatMemoryReadOptions = {},
) {
  if (!chatMemoryActorMatches(input)) throw new Error('CHAT_MEMORY_RULE_CONTEXT_UNAVAILABLE')
  return withChatMemoryReadSnapshot(db, trx => readChatMemoryRuleContext(trx, input, options))
}

async function readChatMemoryRuleContext(
  db: Kysely<Database>,
  input: ChatMemoryTarget,
  options: ChatMemoryReadOptions,
) {
  const targets = await readableChatMemoryTarget(db, input)
    .leftJoin('object_ref as subject', join => join.onRef('subject.tenant_id', '=', 'thread.tenant_id')
      .on(eb => eb.or([
        eb.and([eb('subject.object_type', '=', 'user'), eb('subject.object_id', '=', input.userId)]),
        eb.and([eb('subject.object_type', '=', 'chat_thread'), eb('subject.object_id', '=', input.threadId)]),
      ])))
    .select(['thread.title', 'thread.category', 'thread.context_type', 'thread.context_id', 'thread.owner_user_id', 'thread.visibility',
      'subject.id', 'subject.object_type', 'subject.object_id']).execute()
  const thread = targets[0]
  if (!thread) throw new Error('CHAT_MEMORY_RULE_CONTEXT_UNAVAILABLE')
  // The rules-only reader also serves Proactive, which has its own projection.
  const receiver = options.rulesOnly ? undefined : await readChatMemoryReceiver(db, input, thread)
  const subjects = targets.flatMap(({ id, object_type, object_id }) =>
    id !== null && object_type !== null && object_id !== null ? [{ id, object_type, object_id }] : [])
  const { getAtomicUnitProductionRuntime } = await import('../../../../services/atomic-units/AtomicUnitProductionRuntime')
  const reader = getAtomicUnitProductionRuntime(db, undefined, { ignoreHistoryWindow: true }).contextRead
  // The question gateway already hydrates facts, notes and working items by
  // ranked binding. Conventions still consume terminology independently.
  const includeTerminology = !options.rulesOnly || options.includeTerminology === true
  const snapshot: AtomicReadSnapshot = {
    labelKeys: ['chat.stable_constraint', ...(includeTerminology ? ['chat.terminology'] : []), ...(options.rulesOnly || options.questionPackage ? []
      : ['chat.source_fact', ...Object.keys(workingStateLabels), 'sara.chat_note'])],
    reads: new Map(),
  }
  const tenantScope: AtomicContextPartsCoverageScope = { tenantId: input.tenantId, userId: input.userId, snapshot }
  const storedHeadScope = { ...storedAtomicHeadCoverageScope(input), snapshot }
  const subjectInput = (subject: typeof subjects[number]) => ({
    tenant_id: input.tenantId, user_id: input.userId, object_ref_id: subject.id, limit: 100,
  })
  const readParts = (subject: typeof subjects[number], parts: Record<string, string[]>,
    coverageScope: AtomicContextPartsCoverageScope) =>
    reader.executeParts({ ...subjectInput(subject), parts }, { coverageScope })
  const read = async (subject: typeof subjects[number], labelKeys: string[], errorPrefix: string,
    storedHeadsOnly = false, firstPage?: Pick<AtomicContextCapabilityResult, 'context'>) => {
    const coverageScope = storedHeadsOnly ? storedHeadScope : tenantScope
    const result = await collectCurrentAtomicContextPages(async after => {
      const { context } = await reader.execute({
        ...subjectInput(subject), profile: 'current', label_keys: labelKeys, ...(after ? { after } : {}),
      }, { coverageScope })
      return context
    }, errorPrefix, storedHeadsOnly, firstPage)
    return { ...result, units: result.units.map(
      unit => ({ ...unit, subject_type: subject.object_type, subject_id: subject.object_id })) }
  }

  // AU4 has authorized every value above. Read only its actual scope metadata; subject=user
  // is retrieval classification and must not promote another thread's rule into a global instruction.
  const assignPrimaryScopes = async (units: MemoryUnit[]) => {
    if (!units.length) return
    const ids = [...new Set(units.map(unit => unit.assertion.unit_id))]
    const scopes = await collectAtomicPages(after => readAtomicPrimaryScopesPage(db, input.tenantId, ids, after))
    const scopeByUnit = new Map(scopes.map(scope => [scope.unit_id, scope]))
    for (const unit of units) {
      const scope = scopeByUnit.get(unit.assertion.unit_id)
      if (scope && typeof scope.scope_id === 'string') unit.scope = { type: scope.scope_type, id: scope.scope_id }
    }
  }
  const readUnitSections = async (selected = subjects): Promise<RuleUnitSections> => {
    const inactiveByPart: RuleUnitSections['inactiveByPart'] = {}
    const rules: MemoryUnit[] = []
    const terminology: MemoryUnit[] = []
    const factUnits: MemoryUnit[] = []
    let factsComplete = true
    let factsOmittedCount = 0
    let terminologyComplete = true
    let terminologyOmittedCount = 0
    const ruleOmissions = emptyUnitOmissions(), factOmissions = emptyUnitOmissions(), terminologyOmissions = emptyUnitOmissions()
    const limitations = new Set<string>()
    let complete = true
    let omittedCount = 0
    for (const subject of selected) {
      const firstPages = options.rulesOnly ? undefined : await readParts(subject, options.questionPackage
        ? { rules: tenantReadParts.rules, terminology: tenantReadParts.terminology } : tenantReadParts, tenantScope)
      const page = await read(subject, tenantReadParts.rules, 'CHAT_MEMORY_RULE', options.rulesOnly,
        firstPages && { context: firstPages.rules?.context })
      rules.push(...page.units)
      addOmissions(ruleOmissions, page.omissions)
      countInactiveInPart(inactiveByPart, 'rules', subject, page.inactiveCount)
      complete &&= page.complete
      omittedCount += page.omittedCount
      for (const reason of page.limitations) limitations.add(reason)
      if (includeTerminology) {
        const readTerms = read(subject, tenantReadParts.terminology, 'CHAT_MEMORY_TERMINOLOGY', false,
          firstPages && { context: firstPages.terminology?.context })
        const terms = await (options.rulesOnly ? readTerms.catch(() => null) : readTerms)
        if (terms) {
          terminology.push(...terms.units)
          terminologyComplete &&= terms.complete
          terminologyOmittedCount += terms.omittedCount
          addOmissions(terminologyOmissions, terms.omissions)
          countInactiveInPart(inactiveByPart, 'terminology', subject, terms.inactiveCount)
        } else {
          terminologyComplete = false
        }
      }
      if (options.rulesOnly || options.questionPackage) continue
      const factPage = await read(subject, tenantReadParts.facts, 'CHAT_MEMORY_FACT', false,
        { context: firstPages?.facts?.context })
      factUnits.push(...factPage.units)
      factsComplete &&= factPage.complete
      factsOmittedCount += factPage.omittedCount
      addOmissions(factOmissions, factPage.omissions)
      countInactiveInPart(inactiveByPart, 'facts', subject, factPage.inactiveCount)
    }
    await assignPrimaryScopes([...rules, ...factUnits, ...terminology])
    return { rules, terminology, factUnits, ruleOmissions, factOmissions, terminologyOmissions,
      factsComplete, factsOmittedCount, terminologyComplete, terminologyOmittedCount, complete, omittedCount,
      inactiveByPart, limitations: [...limitations] }
  }
  const storedSections = async () => {
    // Separate only the two independent stored-head reads. Preserve subject order,
    // omission counts and all limitations when joining them again.
    const result = await readUnitSections([])
    let revision: string | null = null
    for (const subject of subjects) {
      const part = await loadRuleUnitSections(db, input, options, () => readUnitSections([subject]),
        instructionKey(input, subject.object_type + ':' + subject.id))
      revision = part.revision
      result.rules.push(...part.rules)
      addOmissions(result.ruleOmissions, part.ruleOmissions)
      result.complete &&= part.complete
      result.omittedCount += part.omittedCount
      result.limitations.push(...part.limitations)
      if (part.inactiveByPart.rules) (result.inactiveByPart.rules ??= []).push(...part.inactiveByPart.rules)
    }
    result.limitations = [...new Set(result.limitations)]
    return { ...result, revision }
  }
  const sections = options.sequentialInstructionSnapshot && options.rulesOnly && !includeTerminology &&
    subjects.length && isRegisteredReadSnapshot(db)
    ? await storedSections() : await loadRuleUnitSections(db, input, options, () => readUnitSections())
  let rules = sections.rules
  let terminology = sections.terminology
  const factUnits = sections.factUnits
  let factsComplete = !options.questionPackage && sections.factsComplete
  const { ruleOmissions, factOmissions, terminologyOmissions, factsOmittedCount,
    terminologyComplete, terminologyOmittedCount, complete, omittedCount } = sections
  const inactiveByPart = sections.inactiveByPart
  const workingOmissions: UnitOmissions = { contradiction: 0, source_policy: 0, missing_lineage: 0, other: 0 }
  const limitations = new Set(sections.limitations)
  // Validity is applied per turn on the units the cache returned, never by the cache itself.
  terminology = terminology.filter(unit => activeAtomicMemoryUnit(unit, Date.now()))
  const now = Date.now()
  const factsFiltered = { not_yet_valid: 0, other_scope: 0, other_schema: 0 }
  const facts = factUnits.filter(unit => (unit.head.exposure_state === 'active' || unit.head.exposure_state === 'contested') &&
    (!unit.assertion.valid_until || Date.parse(unit.assertion.valid_until) > now))
  const owner_scope_not_loaded = { facts: 0, rules: 0, conventions: 0 }
  const forPlannerThread = (units: MemoryUnit[], part: keyof typeof owner_scope_not_loaded) =>
    receiver !== 'planner' ? units : units.filter(unit => {
      if (unit.scope?.type === 'user') owner_scope_not_loaded[part]++
      return unit.scope?.type === 'chat_thread' && unit.scope.id === input.threadId
    })
  rules = forPlannerThread(rules, 'rules')
  terminology = forPlannerThread(terminology, 'conventions')
  if (facts.some(fact => !fact.scope)) factsComplete = false

  if (!options.rulesOnly && options.includeWorkingState !== false) {
    const numberedRules = rules.filter(rule => rule.head.exposure_state === 'active' && activeAtomicMemoryUnit(rule, now) &&
      ['user_confirmed', 'user_explicit'].includes(rule.assertion.assessment.authority_class) &&
      (rule.scope?.type === 'user' && rule.scope.id === input.userId ||
        rule.scope?.type === 'chat_thread' && rule.scope.id === input.threadId))
    if (numberedRules.length) {
      const numbers = await readKnowledge('ruleNumber').select(db).select(['unit_id', 'rule_number'])
        .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId)
        .where(sql<boolean>`unit_id = ANY(${numberedRules.map(rule => rule.assertion.unit_id)}::uuid[])`).execute()
      const numberByUnit = new Map(numbers.map(row => [row.unit_id, row.rule_number]))
      for (const rule of numberedRules) {
        const number = numberByUnit.get(rule.assertion.unit_id)
        if (number) rule.fixed_rule = fixedRuleReceiptFields(rule.assertion, number)
      }
    }
  }

  const admittedFacts = forPlannerThread(facts, 'facts').filter(fact => {
    if (fact.assertion.label_schema_version !== 3) { factsFiltered.other_schema++; return false }
    if (fact.assertion.valid_from && Date.parse(fact.assertion.valid_from) > now) { factsFiltered.not_yet_valid++; return false }
    if (!((fact.scope?.type === 'user' && fact.scope.id === input.userId) ||
      (fact.scope?.type === 'chat_thread' && fact.scope.id === input.threadId))) { factsFiltered.other_scope++; return false }
    return true
  })
  const tenantIsOwner = input.tenantId === PLANNER_REPORT_OWNER_TENANT_ID
  // Internal dev-control threads use the same configured identities as the external knowledge door.
  // Native Planner threads use the persisted, private owner binding already checked by the receiver.
  const externalDevelopmentOwner = [
    process.env.SARA_KNOWLEDGE_DOOR_ACTOR_USER_ID, process.env.SARA_TURN_ENTRY_OWNER_USER_ID,
  ].some(userId => userId && userId.toLowerCase() === input.userId.toLowerCase())
  const developmentReceiver = tenantIsOwner && receiver === 'planner' && thread.owner_user_id === input.userId &&
    (thread.category !== 'dev_control' || externalDevelopmentOwner)
  let devKnowledge = emptyDevelopmentKnowledge
  if (!options.rulesOnly && options.developmentRefs?.length !== 0) {
    const beforeAction = Boolean(options.turnId || options.beforeAction || options.developmentRefs)
    if (beforeAction && tenantIsOwner && thread.owner_user_id === input.userId && thread.visibility === 'private' &&
      (options.message !== undefined || options.developmentRefs)) {
      const { isDevelopmentOwner } = await import('../../../../services/read-adapters/KnowledgeAtomicReadGateway')
      if (isDevelopmentOwner(input)) {
        const question = options.message ?? ''
        let objects: DevelopmentActionObject[] | undefined
        try {
          objects = await chatDevelopmentObjects(db, input, thread, question)
          const doorRole = receiver === 'planner' ? 'planner' : 'sara'
          const doorObjects = !developmentReceiver && !options.developmentRefs
            ? await objectsWithDevelopmentUnits(db, input, doorRole, objects) : objects
          if (developmentQuestionNeedsDoor({ question, doorObjects, developmentReceiver,
            developmentRefs: options.developmentRefs })) {
            devKnowledge = await readChatDevelopmentBeforeAction(db, { question, role: doorRole,
              objects: doorObjects }, options)
          } else {
            console.info(`dev_knowledge_read ${JSON.stringify({
              ts: new Date().toISOString(), turn_id: options.turnId, source: 'chat',
              named_objects: objects.length, door_read: false, tenant_is_owner: tenantIsOwner,
            })}`)
          }
        } catch (error) {
          console.info(`dev_knowledge_read ${JSON.stringify({
            ts: new Date().toISOString(), turn_id: options.turnId, source: 'chat',
            named_objects: objects?.length ?? null, door_read: false, tenant_is_owner: tenantIsOwner,
          })}`)
          throw error
        }
      }
    } else if (!beforeAction && developmentReceiver) {
      // The outside-turn Planner inventory is also consumed by the existing Knowledge Door block.
      devKnowledge = await readPlannerDevelopmentKnowledge(db, input, options)
    }
  }

  let workingState: MemoryUnit[] = []
  let workingStateComplete = !options.questionPackage
  let workingStateOmitted = 0
  if (!options.rulesOnly && !options.questionPackage && options.includeWorkingState !== false) {
    // The database's legacy person context is a contact ObjectRef.
    const type = String(thread.context_type)
    const contextType = Object.hasOwn(threadContextTypes, type)
      ? threadContextTypes[type as keyof typeof threadContextTypes] : undefined
    const contextSubject = contextType && thread.context_id
      ? await db.selectFrom('object_ref').select(['id', 'object_type', 'object_id'])
        .where('tenant_id', '=', input.tenantId).where('object_type', '=', contextType)
        .where('object_id', '=', thread.context_id).executeTakeFirst()
      : undefined
    workingStateComplete = !contextType || !thread.context_id || Boolean(contextSubject)
    for (const subject of [...subjects, ...(contextSubject ? [contextSubject] : [])]) {
      const firstPages = await readParts(subject, Object.fromEntries(workingReadParts), storedHeadScope).catch(() => null)
      if (!firstPages) {
        workingStateComplete = false
        limitations.add('CHAT_MEMORY_WORKING_STATE_CONTEXT_UNAVAILABLE')
        continue
      }
      for (const [part, labels] of workingReadParts) {
        const page = await read(subject, labels, 'CHAT_MEMORY_WORKING_STATE', true,
          { context: firstPages[part]?.context }).catch(() => null)
        if (!page) {
          workingStateComplete = false
          limitations.add('CHAT_MEMORY_WORKING_STATE_CONTEXT_UNAVAILABLE')
          continue
        }
        workingState.push(...page.units.filter(unit => activeAtomicChatWorkingStateUnit(unit, now)))
        workingStateComplete &&= page.complete
        workingStateOmitted += page.omittedCount
        addOmissions(workingOmissions, page.omissions)
        countInactiveInPart(inactiveByPart, part, subject, page.inactiveCount)
        for (const reason of page.limitations) limitations.add(reason)
      }
    }
    const admitted = await admitAtomicMemoryChatScope(db, input, workingState)
    workingStateOmitted += workingState.length - admitted.length
    workingOmissions.other += workingState.length - admitted.length
    if (receiver === 'planner') await assignPrimaryScopes(admitted)
    workingState = forPlannerThread(admitted, 'rules')
  }
  const unavailableNotebook = { status: 'unavailable' as const, complete: false, notes: [],
    omitted_count: null, limitations: ['CHAT_NOTE_READER_UNAVAILABLE'] }
  const notebook = options.rulesOnly || options.questionPackage ? unavailableNotebook
    : await new ChatNoteService(db).readCurrent({ ...input, coverageScope: tenantScope }).catch(() => unavailableNotebook)
  const { kept, origin_filtered } = await splitChatMemoryByOrigin(db, input, receiver,
    [...rules, ...admittedFacts, ...terminology, ...workingState, ...notebook.notes])
  const keptIds = new Set(kept.map(memoryOriginUnitId))
  const keptTerminology = terminology.filter(entry => keptIds.has(entry.assertion.unit_id))
  const terminologyAttributions = Object.fromEntries(await readChatMemoryAttributions(db, input, keptTerminology.map(unit => unit.assertion))
    .then(result => result.attributions).catch(() => new Map<string, Attribution>()))
  const terminologyConventions = thread.owner_user_id === input.userId ? keptTerminology.flatMap(entry => {
    const unit = entry.assertion
    if (entry.head.exposure_state !== 'active' || entry.scope?.type !== 'chat_thread' || entry.scope.id !== input.threadId) return []
    const value = StringValueSchema.safeParse(unit.value)
    if (!value.success) return []
    return [{ unit_id: unit.unit_id, dimension: 'terminology', scope: 'thread', wording: value.data.value,
      observed_at: unit.observed_at, valid_until: unit.valid_until, speaker: terminologyAttributions[unit.unit_id]?.speaker } satisfies UserConvention]
  }) : []
  const keptFacts = admittedFacts.filter(fact => keptIds.has(fact.assertion.unit_id))
  const factsPairs = await readChatFactPairs(db, keptFacts)
  return { memoryRevision: sections.revision, notebook: { ...notebook, notes: notebook.notes.filter(note => keptIds.has(note.unit_id)) },
    receiver, origin_filtered, owner_scope_not_loaded, scope: { user_id: input.userId, thread_id: input.threadId, label_keys: ['chat.stable_constraint'] },
    inactive_by_part: inactiveByPart, rules: rules.filter(rule => keptIds.has(rule.assertion.unit_id)),
    facts: keptFacts, facts_pairs: factsPairs, facts_filtered: factsFiltered,
    terminology: keptTerminology, terminology_attributions: terminologyAttributions, terminology_conventions: terminologyConventions,
    terminology_complete: terminologyComplete && terminologyOmittedCount === 0, terminology_omitted_count: terminologyOmittedCount, terminology_omissions: terminologyOmissions, dev_knowledge: devKnowledge.rows, dev_knowledge_units: options.questionPackage === true && (receiver === 'owner' || receiver === 'test') && namesDevelopmentQuestion(options.message) && Boolean(devKnowledge.delivery) ? [] : devKnowledge.units,
    dev_knowledge_inactive: devKnowledge.inactive, dev_knowledge_before_action: devKnowledge.beforeAction,
    dev_knowledge_matches: devKnowledge.matches, dev_knowledge_owner_tenant: tenantIsOwner,
    dev_knowledge_delivery: devKnowledge.delivery,
    dev_knowledge_question_package: options.questionPackage === true && (receiver === 'owner' || receiver === 'test') && namesDevelopmentQuestion(options.message) && Boolean(devKnowledge.delivery),
    dev_knowledge_turn_id: options.turnId, dev_knowledge_applied: Boolean(devKnowledge.beforeAction) || developmentReceiver && !options.turnId && !options.beforeAction,
    dev_knowledge_corpus_case: (developmentReceiver || devKnowledge.beforeAction) && options.message ? developmentKnowledgeCorpusCase(options.message) : undefined,
    facts_complete: factsComplete && factsOmittedCount === 0, facts_omitted_count: factsOmittedCount, facts_omissions: factOmissions,
    working_state: { status: 'available' as const, units: workingState.filter(unit => keptIds.has(unit.assertion.unit_id)), complete: workingStateComplete && workingStateOmitted === 0,
      omitted_count: workingStateOmitted, omissions: workingOmissions },
    complete: complete && omittedCount === 0, omitted_count: omittedCount, omissions: ruleOmissions,
    limitations: [...limitations],
    application: 'current_own_user_and_thread_constraints',
    withdrawal_contract: 'A working note and an own-user or thread rule can represent the same instruction. When the user withdraws an instruction, compare its meaning and source lineage across these rules, preferences and working_notes. Use the existing knowledge_retract separately for EVERY representation of that instruction, with the exact current user_quote. Shared source or similar wording alone does not establish identity: preserve independent instructions, facts and other authors. Do not claim the instruction is withdrawn while any identified representation lacks a completed withdrawal. A single completed action proves only its unit. Coverage is limited to the named user/thread and label; it is not a claim about all other chats or labels. Partial or unavailable coverage never proves that no other representation exists; use the canonical knowledge reader to resolve the missing scope or state the limitation.',
  }
}


/** Bind every supplied authorized memory candidate to its actual source conversation. */
export async function projectChatMemoryWithdrawalSources(
  db: Kysely<Database>, input: { tenantId: string; userId: string; threadId: string },
  units: readonly { unit_id: string; lineage: unknown }[]
) {
  const sources = units.map(unit => {
    const lineage = unit.lineage as { sources?: { object_type?: string; object_id?: string }[];
      evidence_refs?: { object_type?: string; object_id?: string }[] } | null
    return { unit_id: unit.unit_id, message_ids: [...new Set([
      ...(lineage?.sources ?? []), ...(lineage?.evidence_refs ?? []),
    ].flatMap(ref => ref.object_type === 'chat_message' && typeof ref.object_id === 'string' ? [ref.object_id] : []))] }
  })
  const { readKnowledgeChatSourceBindings } = await import('../../../../services/atomic-units/KnowledgeRetractionService')
  const bindings = await readKnowledgeChatSourceBindings(db, input, sources.flatMap(source => source.message_ids))
  return { status: 'available', current_thread_id: input.threadId,
    candidates: sources.map(source => ({ unit_id: source.unit_id,
      source_bindings: bindings.filter(binding => source.message_ids.includes(binding.source_message_id)),
      binding_complete: source.message_ids.length > 0 && source.message_ids.every(id =>
        bindings.some(binding => binding.source_message_id === id)) })),
    selection_rule: 'A bare withdrawal reference refers to an unambiguous statement in the current conversation, never to the first or newest global rule. Preserve all other knowledge. Compare meanings to identify every representation of that same statement; a shared source alone is not identity. A target from another conversation requires explicit identification in the current user request. Missing or ambiguous reference: do not write; ask which statement. The server verifies each proposed target before prepare and retract.',
  }
}

type SourceRef = { object_type?: string; object_id?: string; object_ref_id?: string; role?: string; provenance?: unknown; source_state?: string }
type MemorySourceUnit = { unit_id: string; lineage: unknown; qualifiers?: unknown; assessment?: unknown; label_key?: string;
  subject_type?: string }
type MemoryOriginCandidate = MemorySourceUnit | { assertion: MemorySourceUnit; subject_type: string }
  | { unit_id: string; sources?: unknown; qualifiers?: unknown }

const memoryOriginUnitId = (unit: MemoryOriginCandidate) =>
  'assertion' in unit ? unit.assertion.unit_id : unit.unit_id

function memoryOriginSource(unit: MemoryOriginCandidate): MemorySourceUnit {
  if ('assertion' in unit) return { ...unit.assertion, subject_type: unit.subject_type }
  if ('lineage' in unit) return unit
  return { unit_id: unit.unit_id, lineage: unit.sources, qualifiers: unit.qualifiers, label_key: 'sara.chat_note' }
}

export async function readChatMemoryOrigins(
  db: Kysely<Database>, actor: Omit<ChatMemoryActor, 'threadId'>, units: MemorySourceUnit[],
  readSharedCutoff?: () => Promise<Date | null>,
  guests?: Map<string, string>,
  loaded?: KnowledgeOriginData,
) {
  const read = await readChatMemoryAttributions(db, actor, units, 'messages_and_runs', readSharedCutoff, loaded)
  // A guest's statement stays in the owner's knowledge; the reader is told who said it.
  for (const [unitId, name] of read.guests) guests?.set(unitId, name)
  return read.origins
}

export async function splitChatMemoryByOrigin<T extends MemoryOriginCandidate>(
  db: Kysely<Database>, actor: Omit<ChatMemoryActor, 'threadId'>, receiver: ChatMemoryReceiver | undefined, units: T[],
) {
  const origin_filtered = emptyOriginCounts()
  if (receiver !== 'owner' || !units.length) return { kept: units, origin_filtered }
  const sources = new Map<string, MemorySourceUnit>()
  for (const unit of units) {
    const source = memoryOriginSource(unit)
    if (!sources.has(source.unit_id) || isDevelopmentUnit(source)) sources.set(source.unit_id, source)
  }
  const { origins } = await readChatMemoryAttributions(db, actor, [...sources.values()], 'messages')
  for (const origin of origins.values()) if (origin !== 'owner') origin_filtered[origin]++
  return { kept: units.filter(unit => origins.get(memoryOriginUnitId(unit)) === 'owner'), origin_filtered }
}

function isDevelopmentUnit(unit: MemorySourceUnit) {
  return unit.label_key?.startsWith('dev.') || isDevelopmentSubjectType(unit.subject_type)
}
type Attribution = { speaker?: string; confirmation_line?: string; owner_rule?: 'stated' | 'confirmed' }

function sourceRefs(unit: MemorySourceUnit) {
  const lineage = record(unit.lineage)
  const sources: SourceRef[] = (array(lineage.sources) as SourceRef[]).filter(ref => ref.source_state !== 'no_longer_available')
  const evidence: SourceRef[] = (array(lineage.evidence_refs) as SourceRef[]).filter(ref => ref.source_state !== 'no_longer_available')
  const isConfirmation = (ref: SourceRef) => ['confirmation', 'independent_confirmation'].includes(ref.role ?? '')
  const primary = sources.filter(ref => !isConfirmation(ref) && ref.role !== 'context')
  return {
    statement: primary,
    supporting: evidence.filter(ref => ref.role === 'supporting'),
    confirmation: [...sources, ...evidence].filter(isConfirmation),
  }
}

/** Read speaker metadata only for the sources of already admitted memory units. */
export async function readChatMemoryAttributions(db: Kysely<Database>, input: Omit<ChatMemoryActor, 'threadId'>,
  units: MemorySourceUnit[], originMode?: 'messages' | 'messages_and_runs',
  readSharedCutoff = () => readChatSenderCutoff(db), loaded?: KnowledgeOriginData) {
  const prepared = units.map(unit => {
    const parsed = agreementQualifierSchema.safeParse(unit.qualifiers)
    const agreement = parsed.success ? parsed.data.fields : undefined
    const confirmer = agreement?.confirmed_by_class
    const confirmationClass = (agreement?.confirmation === 'confirmed' || agreement?.confirmation === 'confirmed_restricted') &&
      (confirmer === 'owner' || confirmer === 'owner_attributed') ? confirmer : undefined
    return { unit, refs: sourceRefs(unit), agreement, confirmationClass }
  })
  const messageIds = (refs: SourceRef[]): string[] => refs.flatMap(ref =>
    ref.object_type === 'chat_message' && ref.object_id ? [ref.object_id] : [])
  const runIds = (refs: SourceRef[]): string[] => refs.flatMap(ref =>
    ref.object_type === 'chat_run' && ref.object_id ? [ref.object_id] : [])
  const originRefs = (refs: ReturnType<typeof sourceRefs>) =>
    [...refs.statement.filter(ref => ref.role !== 'contextual'), ...refs.supporting, ...refs.confirmation]
  const originRunIds = originMode === 'messages_and_runs'
    ? [...new Set(prepared.flatMap(({ refs }) => runIds(originRefs(refs))))] : []
  const runBindings = loaded?.runs ?? (originRunIds.length
    ? (await originRunMessages(input.tenantId, sql`${originRunIds}::uuid[]`).execute(db)).rows : [])
  const messageByRun = new Map(runBindings.map(row => [row.run_id, row.message_id] as const))
  const ids = [...new Set([...messageByRun.values(),
    ...prepared.flatMap(({ refs }) => messageIds([...refs.statement, ...refs.supporting, ...refs.confirmation]))])]
  const confirmationIds = [...new Set(prepared.flatMap(({ confirmationClass, refs }) =>
    confirmationClass ? messageIds(refs.confirmation) : []))]
  const messages = loaded?.messages ?? (ids.length ? await readableChatMemoryMessages(db, input, ids)
    .select(['message.id', 'message.role', 'message.semantic_type', 'message.created_at', 'message.message_params',
      'thread.tenant_id', 'thread.owner_user_id', 'thread.title', 'thread.category'])
    .select(sql<string | null>`case when message.id = any(${confirmationIds}::uuid[]) then message.content end`.as('confirmation_text'))
    .execute() : [])
  let cutoff: Promise<Date | null> | undefined
  const readCutoff = () => (cutoff ??= readSharedCutoff())
  const speakers = new Map(await Promise.all(messages.map(async message => [message.id, {
    sender: await chatMessageSender(db, message, readCutoff), role: record(record(message.message_params).sender).role,
    confirmationText: message.confirmation_text,
    testThread: isTestThread(message.title),
    developmentThread: message.category === 'dev_control',
    plannerRole: chatMessageSenderRole(message) === 'planner',
    guest: isGuestMessage(message),
    directOwnerSource: message.role === 'user' && message.semantic_type === 'plain' &&
      message.owner_user_id === input.userId,
  }] as const)))

  const verifiedOwnerMessage = (id: string) => {
    const source = speakers.get(id)
    return source?.directOwnerSource && source.sender === 'owner'
  }
  const verifiedOwnerMessages = (refs: SourceRef[]) => {
    const ids = messageIds(refs)
    return ids.length > 0 && ids.every(verifiedOwnerMessage)
  }
  const origins = new Map<string, ChatMemoryOrigin>()
  const guests = new Map<string, string>()
  if (originMode) {
    // AU4 rules and facts may be retrieved through a link to a different canonical subject.
    // Preferences, working notes and notebook entries already come from their own subjects.
    const unitIds = units.filter(unit => unit.subject_type && !isDevelopmentUnit(unit)).map(unit => unit.unit_id)
    const developmentSubjects = unitIds.length ? await readKnowledge('unit').selectAs(db, 'unit')
      .innerJoin('object_ref as subject', join => join.onRef('subject.id', '=', 'unit.subject_object_ref_id')
        .onRef('subject.tenant_id', '=', 'unit.tenant_id'))
      .select('unit.id').where('unit.tenant_id', '=', input.tenantId)
      .where(sql<boolean>`unit.id = ANY(${unitIds}::uuid[])`)
      .where('subject.object_type', 'in', DEVELOPMENT_SUBJECT_TYPES).execute() : []
    const developmentIds = new Set(developmentSubjects.map(row => row.id))
    for (const { unit, refs } of prepared) {
      const originSourceRefs = originRefs(refs)
      const sourceIds = messageIds(originSourceRefs)
      const hasDirectOwner = sourceIds.some(id => {
        const source = speakers.get(id)
        return verifiedOwnerMessage(id) && !source?.testThread && !source?.developmentThread && !source?.plannerRole
      })
      const runMessageIds = runIds(originSourceRefs).flatMap(id => messageByRun.get(id) ?? [])
      const sources = [...sourceIds, ...runMessageIds].flatMap(id => speakers.get(id) ?? [])
      let origin: ChatMemoryOrigin = isDevelopmentUnit(unit) || developmentIds.has(unit.unit_id) ? 'development' : 'owner'
      if (!hasDirectOwner) {
        if (sources.some(source => source.testThread || (source.sender === 'owner_delegate' && !source.guest))) origin = 'test'
        else if (sources.some(source => source.developmentThread || source.plannerRole || (isAgentSenderClass(source.sender) && !source.guest))) origin = 'planner'
      }
      origins.set(unit.unit_id, origin)
      const guest = sources.find(source => source.guest)
      if (!hasDirectOwner && guest) guests.set(unit.unit_id, typeof guest.role === 'string' ? guest.role : 'unknown name')
    }
  }
  const labelForSender = (sender: ChatSenderClass, role: unknown, guest: boolean) => {
    if (guest) return `said by guest ${typeof role === 'string' && role ? role : 'unknown name'}`
    switch (sender) {
      case 'owner': return 'said by you'
      case 'owner_attributed': return 'attributed via harness'
      case 'owner_delegate': return 'said by agent (test login)'
      case 'agent': return `said by agent (${typeof role === 'string' && role ? role : 'unknown role'})`
      case 'self': return 'SARA'
      case 'tool': return 'tool'
      case 'machine': return undefined
    }
  }
  const fromRef = (ref: SourceRef) => {
    if (ref.object_type === 'chat_message') {
      const source = ref.object_id ? speakers.get(ref.object_id) : undefined
      return source && labelForSender(source.sender, source.role, source.guest)
    }
    const source = record(ref.provenance).source
    if (source === 'sara') return 'SARA'
    if (['tool', 'mail', 'document'].includes(source)) return String(source)
    if (ref.object_type === 'agent_session_step') return 'tool'
    if (['email_message', 'email_thread', 'email_attachment'].includes(ref.object_type ?? '')) return 'mail'
    if (['document', 'asset', 'asset_version'].includes(ref.object_type ?? '')) return 'document'
    return undefined
  }

  const attributed = new Map(prepared.map(({ unit, refs, agreement, confirmationClass }): [string, Attribution] => {
    const assessment = record(unit.assessment)
    if (array(assessment.limitations).includes(MEMORY_SOURCE_AUTHORSHIP_UNVERIFIED)) {
      return [unit.unit_id, { speaker: 'quoted text, author not confirmed' }]
    }
    if (agreement?.confirmation === 'unconfirmed') return [unit.unit_id, { speaker: 'not confirmed' }]
    const confirmationSources = confirmationClass ? [...new Set(messageIds(refs.confirmation))] : []
    const confirmation = confirmationSources.length === 1 ? speakers.get(confirmationSources[0]!) : undefined
    const text = confirmation?.confirmationText
    const confirmationLine = typeof text === 'string' && redactSensitiveText(text) === text
      ? text : 'Confirming message unavailable.'
    if (agreement?.confirmed_by_class === 'owner_attributed' ||
        assessment.authority_class === 'user_attributed') {
      return [unit.unit_id, { speaker: 'attributed via harness',
        ...(confirmationClass === 'owner_attributed' ? { confirmation_line: confirmationLine } : {}) }]
    }
    if (confirmationClass === 'owner' && confirmation?.sender === 'owner') {
      return [unit.unit_id, {
        speaker: agreement?.confirmation === 'confirmed' ? 'confirmed by you' : 'confirmed by you with restriction',
        confirmation_line: confirmationLine,
      }]
    }
    if (unit.label_key === 'chat.stable_constraint') {
      const authority = assessment.authority_class
      if (authority === 'user_confirmed' && verifiedOwnerMessages(refs.confirmation)) {
        return [unit.unit_id, { speaker: 'confirmed by you', owner_rule: 'confirmed' }]
      }
      if (authority === 'user_explicit' && verifiedOwnerMessages([
        ...refs.statement.filter(ref => ref.role !== 'contextual'), ...refs.supporting,
      ])) {
        return [unit.unit_id, { speaker: 'said by you', owner_rule: 'stated' }]
      }
    }
    if (unit.label_key === 'sara.chat_note') return [unit.unit_id, { speaker: 'SARA' }]
    const primary = refs.statement.some(ref => ref.object_type === 'chat_message' || fromRef(ref))
      ? refs.statement : refs.supporting
    const labels = new Set(primary.map(fromRef))
    // Mail and document are evidence types, never authors.
    const author = labels.size === 1 ? [...labels][0] : undefined
    return [unit.unit_id, { speaker: author === 'mail' || author === 'document' ? undefined : author }]
  }))
  // Whatever else is uncertain about a guest's statement, it keeps the guest's name unless the owner confirmed it.
  const attributions = new Map(prepared.map(({ unit, refs, agreement }): [string, Attribution] => {
    const attribution = attributed.get(unit.unit_id)!
    const names = [...new Set([...refs.statement.filter(ref => ref.role !== 'contextual'), ...refs.supporting]
      .flatMap(ref => ref.object_type === 'chat_message' && speakers.get(ref.object_id!)?.guest ? [fromRef(ref)!] : []))]
    if (!names.length || unit.label_key === 'sara.chat_note' || attribution.owner_rule ||
        attribution.speaker?.startsWith('confirmed by you')) return [unit.unit_id, attribution]
    return [unit.unit_id, { speaker: names.join(' and ') + (agreement?.confirmation === 'unconfirmed' ? ', not confirmed' : '') }]
  }))
  return { attributions, origins, guests }
}

export type UserConventionRead = {
  status: 'complete' | 'partial' | 'unavailable'
  rows: UserConvention[]
}

export async function projectUserConventions(
  db: Kysely<Database>, input: { tenantId: string; userId: string }, preferences: CurrentKnowledgePreferenceRead,
): Promise<UserConventionRead> {
  const sources = await readChatMemoryAttributions(db, input, [...preferences.preferences])
    .then(result => result.attributions).catch(() => new Map<string, Attribution>())
  const rows = preferences.preferences.flatMap(item => {
    const row = conventionFromPreference(item, sources.get(item.unit_id)?.speaker)
    return row ? [row] : []
  })
  return { status: preferences.complete && preferences.omitted_count === 0 ? 'complete' : 'partial', rows }
}

export const unavailableChatMemorySources = {
  withdrawal_scope: { status: 'unavailable',
    reason: 'KNOWLEDGE_WITHDRAWAL_SOURCE_BINDING_UNAVAILABLE',
    selection_rule: 'No source-conversation binding is available. Resolve the exact statement through the canonical reader or ask the user; never infer a target from global memory order.' },
  source_attributions: undefined,
}

export async function projectChatMemorySources(db: Kysely<Database>, input: ChatMemoryActor,
  withdrawalUnits: MemorySourceUnit[], workingState: { units: { assertion: MemorySourceUnit }[] } | undefined,
  notebook: { notes: { unit_id: string; sources?: unknown; qualifiers?: unknown }[] } | undefined) {
  const [withdrawal, attribution] = await Promise.allSettled([
    projectChatMemoryWithdrawalSources(db, input, withdrawalUnits),
    readChatMemoryAttributions(db, input, [...withdrawalUnits, ...(workingState?.units ?? []).map(unit => unit.assertion),
      ...(notebook?.notes ?? []).map(note => ({ unit_id: note.unit_id, lineage: note.sources,
        qualifiers: note.qualifiers, label_key: 'sara.chat_note' }))]),
  ])
  return {
    withdrawal_scope: withdrawal.status === 'fulfilled' ? withdrawal.value : unavailableChatMemorySources.withdrawal_scope,
    source_attributions: attribution.status === 'fulfilled' ? attribution.value.attributions : undefined,
  }
}

/** Wire-only projection. Complete readers and mutation preparation retain the original units. */
export type CompactMemoryItem = {
  ref: string; part: 'rules' | 'preferences' | 'priorities' | 'notes' | 'chat_notes' | 'facts' | 'terminology' | 'dev_knowledge' | typeof chatWorkingStateParts[number];
  line?: string; scope?: string; evidence?: string; speaker?: string; confirmation_line?: string; origins?: string[];
  convention?: UserConvention;
  development?: Pick<DevelopmentKnowledgeEntry, 'label' | 'role_note' | 'subject_type' | 'subject_key'>;
  authority?: 'fixed_owner_rule' | 'sara_working_method';
  version: string; candidate_only?: boolean; fact_rank?: number; withdrawal?: { ref: string; this_thread: boolean | null; messages: string[] }
}
const record = (value: unknown): Record<string, any> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {}
const array = (value: unknown): any[] => Array.isArray(value) ? value : []
const localTime = (instant: unknown) => formatLocalTimeLabel(String(instant), DEFAULT_TIME_ZONE, false) ?? 'unknown'
const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('base64url')

export function chatMemoryItems(memory: Record<string, any>): CompactMemoryItem[] {
  const bindings = new Map(array(memory.withdrawal_scope?.candidates).map(candidate => [candidate.unit_id, candidate]))
  const attributions = memory.source_attributions as ReadonlyMap<string, Attribution> | undefined
  const unknownOrigin = 'origin unknown'
  const evidenceFor = (unit: MemorySourceUnit) => {
    const refs = sourceRefs(unit)
    return [...new Set([...refs.statement, ...refs.supporting, ...refs.confirmation]
      .flatMap(ref => ref.object_type && /^[a-z_]+$/.test(ref.object_type) ? [ref.object_type.replaceAll('_', ' ')] : []))]
      .join(', ') || 'unknown'
  }
  const item = (unit: any, part: CompactMemoryItem['part'], value: unknown, scope: string, kind: string,
    methodOrigin?: string): CompactMemoryItem => {
    const text = typeof value === 'string' ? value : JSON.stringify(value ?? '')
    const binding = bindings.get(unit.unit_id)
    const attribution = attributions?.get(unit.unit_id) ?? memory.rule_representations?.terminology_attributions?.[unit.unit_id]
    const speaker = methodOrigin ? 'SARA' : attribution?.speaker ?? unknownOrigin
    const evidence = methodOrigin?.replaceAll('_', ' ') ?? evidenceFor(unit)
    const supportingSource = methodOrigin && attribution?.speaker && attribution.speaker !== 'SARA'
      ? `based on: ${attribution.speaker}` : undefined
    const prefix = [kind, scope, speaker, supportingSource, localTime(unit.observed_at)].filter(Boolean).join(' | ')
    const hasLine = part !== 'preferences' && part !== 'priorities'
    return { ref: unit.unit_id, part, evidence,
      ...(hasLine ? { line: `${prefix} | ${text}` } : { speaker }),
      ...(part === 'facts' || part === 'rules' ? { scope } : {}),
      ...(methodOrigin ? { authority: 'sara_working_method' as const } : {}),
      ...(attribution?.confirmation_line ? { confirmation_line: attribution.confirmation_line } : {}),
      ...(part === 'rules' && scope !== 'user' && scope !== 'thread' ? { candidate_only: true } : {}),
      version: fingerprint({ unit, scope, kind, binding, attribution, methodOrigin, evidence,
        origin: speaker === unknownOrigin ? unknownOrigin : undefined }),
      withdrawal: { ref: unit.unit_id,
        this_thread: binding?.binding_complete ? binding.source_bindings.some((b: any) => b.current_conversation) : null,
        messages: array(binding?.source_bindings).map(b => b.source_message_id) } }
  }
  const contestedKind = (kind: string, entry: any) => entry.head?.exposure_state === 'contested'
    ? `${kind} (contested ${String(entry.contradiction_group_id ?? entry.head?.contradiction_group_id ?? '').slice(0, 8)})` : kind
  const now = Date.now()
  const terminologyConventions = new Map<string, UserConvention>(
    array(memory.rule_representations?.terminology_conventions).map(row => [row.unit_id, row]))
  const asConvention = (item: CompactMemoryItem, convention?: UserConvention): CompactMemoryItem => {
    if (!convention) return item
    const row = { ...convention, speaker: convention.speaker ?? unknownOrigin }
    return { ...item, convention: row, version: fingerprint({ version: item.version, convention: row }) }
  }
  const projected: CompactMemoryItem[] = [
    ...((memory.rule_representations?.dev_knowledge_units ?? []) as DevelopmentKnowledgeEntry[]).map(unit => ({
      ref: unit.ref, part: 'dev_knowledge' as const, line: renderDevelopmentKnowledgeLine(unit),
      development: { label: unit.label, role_note: unit.role_note, subject_type: unit.subject_type, subject_key: unit.subject_key },
      version: fingerprint(unit),
    })),
    ...array(memory.rule_representations?.notebook?.notes).map(unit => {
      const speaker = attributions?.get(unit.unit_id)?.speaker ?? 'SARA'
      const origins = [...new Set(array(record(unit.sources).sources)
        .filter(source => !['chat_turn', 'chat_run', 'chat_message'].includes(source.object_type))
        .map(source => `${source.object_type}:${source.object_id}`))]
      const evidence = evidenceFor({ unit_id: unit.unit_id, lineage: unit.sources })
      return { ref: unit.unit_id, part: 'chat_notes' as const, evidence, version: fingerprint({ unit, speaker, evidence }),
        ...(origins.length ? { origins } : {}), line: ['note', 'thread', speaker, localTime(unit.observed_at), unit.text].join(' | ') }
    }),
    // Current-thread statements precede unrelated global candidates; order never authorizes withdrawal.
    ...[...array(memory.rule_representations?.rules)].sort((a, b) => String(b.assertion.observed_at).localeCompare(String(a.assertion.observed_at)))
      .map(rule => { const unit = rule.assertion; const value = record(unit.value)
        const projected = item(unit, 'rules', value.fields?.statement ?? value.fields?.constraint ?? value.fields?.value ?? value.value ?? value,
          rule.head?.exposure_state !== 'active' ? 'withdrawal candidate only (contested/unavailable)'
            : rule.scope?.type === 'user' && rule.scope.id === memory.source?.actor_user_id ? 'user'
            : rule.scope?.type === 'chat_thread' && rule.scope.id === memory.source?.thread_id ? 'thread'
            : 'binding rule, other scope (cannot authorize a withdrawal)', 'rule')
        const ownerSource = attributions?.get(unit.unit_id)?.owner_rule
        if (ownerSource && !projected.candidate_only && activeAtomicMemoryUnit(rule, now)) {
          projected.authority = 'fixed_owner_rule'
        }
        const fixed = rule.fixed_rule as FixedRuleReceipt | undefined
        if (fixed && !projected.candidate_only) {
          const source = projected.authority === 'fixed_owner_rule'
            ? ownerSource === 'confirmed' ? 'confirmed by you' : 'said by you'
            : attributions?.get(unit.unit_id)?.speaker ?? unknownOrigin
          const until = fixed.valid_until === null ? 'Valid until withdrawn' : `Valid until ${localTime(fixed.valid_until)} (Vienna)`
          projected.line = `rule | ${projected.scope} | ${source} | Rule number ${fixed.rule_number} | Valid from ${localTime(fixed.valid_from)} (Vienna) | ${until} | ${fixed.wording}`
        }
        if (fixed || projected.authority) {
          projected.version = fingerprint({ entry: projected.version, line: projected.line, authority: projected.authority })
        }
        return projected
      }),
    ...array(memory.preferences?.preferences).map(unit => {
      const preference = item(unit, 'preferences', unit.sentence, 'user', unit.label_key)
      return asConvention(preference, conventionFromPreference(unit, preference.speaker))
    }),
    ...array(memory.preferences?.weekly_priorities).map(unit => item(unit, 'priorities', unit.sentence, 'user', 'priority')),
    ...[...array(memory.rule_representations?.working_state?.units)]
      .sort((a, b) => String(b.assertion.observed_at).localeCompare(String(a.assertion.observed_at)) ||
        String(a.assertion.unit_id).localeCompare(String(b.assertion.unit_id)))
      .flatMap(entry => {
        const unit = entry.assertion
        const part = workingStateLabels[unit.label_key as keyof typeof workingStateLabels]
        if (!part) return []
        const value = record(unit.value)
        return [item(unit, part, part === 'agreements'
          ? value.fields?.summary ?? value.value ?? value : value.value ?? value,
        entry.subject_type === 'chat_thread' ? 'thread' : entry.subject_type, contestedKind(part, entry))]
      }),
    ...[...array(memory.working_notes?.notes)].sort((a, b) => String(b.observed_at).localeCompare(String(a.observed_at)))
      .map(unit => {
        // The writer binds the working method to its terminal artifact. Only that evidence
        // can supply the origin, including for notes saved before explicit provenance existed.
        const originRef = record(unit.lineage).origin_ref
        const source = unit.kind === 'working_method' && typeof originRef === 'string'
          ? sourceRefs(unit).supporting.find(ref => ref.object_ref_id === originRef &&
            (ref.object_type === 'chat_message' || ref.object_type === 'chat_run'))
          : undefined
        let methodOrigin: string | undefined
        if (source?.provenance == null) {
          methodOrigin = source?.object_type
        } else {
          const provenance = AtomicEvidenceProvenanceSchema.safeParse(source.provenance)
          if (provenance.success && provenance.data.source === 'sara' && provenance.data.form === 'inferred') {
            methodOrigin = provenance.data.origin
          }
        }
        return item(unit, 'notes', unit.sentence, 'workspace', 'note', methodOrigin)
      }),
    ...[...array(memory.rule_representations?.facts)].sort((a, b) =>
      Number(!['user_explicit', 'user_confirmed'].includes(a.assertion.assessment.authority_class)) - Number(!['user_explicit', 'user_confirmed'].includes(b.assertion.assessment.authority_class)) ||
      String(b.assertion.observed_at).localeCompare(String(a.assertion.observed_at)))
      .map(fact => { const unit = fact.assertion; const value = record(unit.value)
        return item(unit, 'facts', value.fields?.statement ?? value.fields?.value ?? value.value ?? value, fact.scope?.type === 'chat_thread' ? 'thread' : 'user', contestedKind('fact', fact)) }),
    ...[...array(memory.rule_representations?.terminology)].sort((a, b) => String(b.assertion.observed_at).localeCompare(String(a.assertion.observed_at)))
      .map(entry => { const unit = entry.assertion; const value = record(unit.value)
        const term = item(unit, 'terminology', value.fields?.statement ?? value.fields?.value ?? value.value ?? value,
          entry.scope?.type === 'chat_thread' ? 'thread' : 'user', contestedKind('terminology', entry))
        return asConvention(term, terminologyConventions.get(unit.unit_id))
      }),
  ].filter(unit => typeof unit.ref === 'string')
  return [...new Map(projected.map(unit => [unit.ref, unit])).values()]
}

/** Reconstruct only the carried, actor-bound compact wire; no process-local memory cache. */
export function carriedChatMemory(messages: readonly { content: string; provenance?: string; source_identity?: string }[], source: Record<string, unknown>) {
  const items = new Map<string, CompactMemoryItem>()
  let found = false
  for (const message of messages) {
    let snapshot: any
    try { snapshot = JSON.parse(message.content.split('\n', 1)[0]!) } catch { continue }
    if (message.provenance !== 'runtime_context' ||
        message.source_identity !== `memory_context:${snapshot?.source?.turn_id}:${snapshot?.source?.source_message_id}` ||
        snapshot?.format !== 'compact_memory_v1' ||
        !['tenant_id', 'actor_user_id', 'thread_id'].every(key => snapshot.source?.[key] === source[key])) continue
    if (snapshot.packing_revision !== 4) {
      items.clear(); found = false
      continue
    }
    let instructions: Record<string, any>
    try { instructions = record(JSON.parse(message.content.split('\n')[1] ?? 'null')) } catch { instructions = {} }
    if (instructions.status !== 'available' || instructions.authority !== 'user_explicit' ||
        instructions.permission_effect !== 'never_grants_permissions_or_changes_safety') {
      items.clear(); found = false
      continue // A new complete read needs a fresh baseline, never authority inherited from a partial carrier.
    }
    found = true
    if (snapshot.mode === 'snapshot' || snapshot.mode === 'refresh_required') items.clear()
    for (const ref of array(snapshot.removed)) items.delete(ref)
    for (const item of array(snapshot.items)) {
      // Older carriers stored the legacy comparison alongside the question package.
      // Its suppressed lines cannot establish delivery for the next delta.
      if (snapshot.question_package && replacedByQuestionPackage(item.part) && !item.convention) items.delete(item.ref)
      else items.set(item.ref, item)
    }
  }
  return found ? items : null
}

const readLabels = {
  rules: 'chat.stable_constraint',
  notes: 'sara.working_note',
  chat_notes: 'sara.chat_note',
  facts: 'chat.source_fact',
  terminology: 'chat.terminology',
  ...Object.fromEntries(Object.entries(workingStateLabels).map(([label, part]) => [part, label])),
}

const partOrder: CompactMemoryItem['part'][] = ['agreements', 'rules', 'preferences', 'priorities', 'goals', 'pending_actions',
  'open_questions', 'terminology', 'dev_knowledge', 'notes', 'facts', 'chat_notes']

// Bindings are always included. Pack the remaining whole lines in relevance order.
function selectDevelopmentMemory(items: CompactMemoryItem[], budget: number, matches: DevelopmentMatch[], includeBaselinePins: boolean): Set<string> {
  const bindingRefs = new Set(matches.filter(match => match.stage === 'binding').map(match => match.ref))
  const baselineOnly = new Set(matches.filter(match => match.baselineOnly).map(match => match.ref))
  const selected = new Set<string>()
  let remaining = budget
  for (const item of items) {
    if (!includeBaselinePins && baselineOnly.has(item.ref)) continue
    if (!bindingRefs.has(item.ref)) {
      const cost = developmentLineTokens(item.line ?? '')
      if (cost > remaining) break
      remaining -= cost
    }
    selected.add(item.ref)
  }
  return selected
}

/** Facts follow the objects named in the message or thread, then the thread, then the user; the rest is counted. */
function selectFactMemory(items: CompactMemoryItem[], subjectsByUnit: Map<string, string>,
  objects: DevelopmentActionObject[], threadSubject: string, userSubject: string) {
  const named = new Set(objects.filter(object => object.type === 'object').map(object => object.key))
  const shown = new Set<string>()
  const other = new Set<string>()
  const rank = new Map<string, number>()
  for (const item of items) {
    const subject = subjectsByUnit.get(item.ref) ?? userSubject
    if (named.has(subject)) { shown.add(item.ref); rank.set(item.ref, 0) }
    else if (subject === threadSubject) { shown.add(item.ref); rank.set(item.ref, 1) }
    else if (subject === userSubject) { shown.add(item.ref); rank.set(item.ref, 2) }
    else { other.add(item.ref); rank.set(item.ref, 3) }
  }
  return { shown, other, rank }
}

export function compactChatMemory(memory: Record<string, any>, previous: Map<string, CompactMemoryItem> | null = null,
  wire: (value: Record<string, any>) => string = JSON.stringify,
  issued: { values: ReadonlyMap<string, string>; next: number } = { values: new Map(), next: 1 },
  developmentBudget = CHAT_DEVELOPMENT_MEMORY_BUDGET_TOKENS,
  includeBaselinePins = true) {
  // Reading order by meaning, newest first inside each part: what binds, then what is known, then what SARA noted.
  const all = chatMemoryItems(memory).sort((a, b) => partOrder.indexOf(a.part) - partOrder.indexOf(b.part))
  const source = record(memory.source)
  const userSubject = `user:${source.actor_user_id}`
  const threadSubject = `chat_thread:${source.thread_id}`
  const subjectsByUnit = new Map<string, string>(
    [...array(memory.rule_representations?.rules), ...array(memory.rule_representations?.facts), ...array(memory.rule_representations?.terminology), ...array(memory.rule_representations?.working_state?.units)].map(
      entry => [entry.assertion.unit_id, entry.subject_id ? `${entry.subject_type}:${entry.subject_id}`
        : entry.subject_type === 'chat_thread' ? threadSubject : userSubject]))
  // The before-action read already resolved the named objects; reuse them instead of a second reader.
  const objects = array(memory.rule_representations?.dev_knowledge_before_action?.objects) as DevelopmentActionObject[]
  const factSelection = selectFactMemory(all.filter(item => item.part === 'facts'), subjectsByUnit, objects,
    threadSubject, userSubject)
  // Object relation first, then today's newest-first order inside the subject group.
  const factsShown = all.filter(item => item.part === 'facts' && factSelection.shown.has(item.ref))
    .sort((a, b) => factSelection.rank.get(a.ref)! - factSelection.rank.get(b.ref)!)
    .map(item => ({ ...item, fact_rank: factSelection.rank.get(item.ref)! }))
  let firstFact = true
  const ordered = all.flatMap(item => item.part === 'facts'
    ? firstFact ? (firstFact = false, factsShown) : [] : [item])
  const developmentMatches = array(memory.rule_representations?.dev_knowledge_matches) as DevelopmentMatch[]
  const selectedDevelopment = selectDevelopmentMemory(ordered.filter(item => item.part === 'dev_knowledge'), developmentBudget,
    developmentMatches, includeBaselinePins)
  const selected = ordered.filter(item => item.part !== 'dev_knowledge' || selectedDevelopment.has(item.ref))
  const current = new Map(selected.map(item => [item.ref, item]))
  const removed = previous ? [...previous].filter(([ref, item]) => current.get(ref)?.version !== item.version).map(([ref]) => ref) : []
  const developmentRefs = new Set(removed.length ? all.filter(item => item.part === 'dev_knowledge').map(item => item.ref) : [])
  const candidates = selected.filter(item => !previous || previous.get(item.ref)?.version !== item.version)
  const visible = new Map(previous ? [...previous].filter(([ref, old]) => current.get(ref)?.version === old.version) : [])
  const workingState = memory.rule_representations?.working_state
  // A failed rule read owns every part it was meant to supply. Keep its recorded reason on
  // those parts so the block shows why they are unavailable instead of an empty selection.
  const ruleReadLimitations = array(memory.rule_representations?.limitations)
  const unavailableRulePart = { status: 'unavailable', complete: false,
    ...(ruleReadLimitations.length ? { limitations: ruleReadLimitations } : {}) }
  const parts = { rules: memory.rule_representations, preferences: memory.preferences,
    priorities: memory.preferences, notes: memory.working_notes ? { status: 'available', ...memory.working_notes } : undefined,
    terminology: memory.rule_representations?.status === 'available'
      ? { status: 'available', complete: memory.rule_representations.terminology_complete, omitted_count: memory.rule_representations.terminology_omitted_count, omissions: memory.rule_representations.terminology_omissions }
      : unavailableRulePart,
    facts: memory.rule_representations?.status === 'available'
      ? { status: 'available', complete: memory.rule_representations.facts_complete, omitted_count: memory.rule_representations.facts_omitted_count, omissions: memory.rule_representations.facts_omissions }
      : unavailableRulePart, chat_notes: memory.rule_representations?.notebook
        ?? (ruleReadLimitations.length ? unavailableRulePart : undefined),
    ...Object.fromEntries(chatWorkingStateParts.map(part => [part, workingState
      ? { ...workingState, omitted_count: null }
      : ruleReadLimitations.length ? unavailableRulePart : undefined])),
  }
  const itemsByPart = new Map<CompactMemoryItem['part'], CompactMemoryItem[]>()
  for (const item of selected) {
    const group = itemsByPart.get(item.part)
    if (group) group.push(item)
    else itemsByPart.set(item.part, [item])
  }
  const result: Record<string, any> = { type: 'current_memory_context', instruction_authority: false, format: 'compact_memory_v1', source: memory.source,
    packing_revision: 4, mode: previous ? 'delta' : 'snapshot', coverage: {}, items: [], rule_authorities: true, conventions: true,
    ...(memory.memory_receipt ? { memory_receipt: memory.memory_receipt } : {}),
    ...(array(memory.rule_representations?.facts_pairs).length ? { facts_pairs: array(memory.rule_representations?.facts_pairs) } : {}),
    ...(removed.length ? { removed, removal_reasons: Object.fromEntries(removed.filter(ref => !current.has(ref)).map(ref => [
      ref, factSelection.other.has(ref) ? 'outside the current subject selection'
        : developmentRefs.has(ref) ? 'outside the development selection'
        : 'absent from the current read (validity unknown)',
    ])) } : {}),
    usage: previous ? 'Apply this memory delta. Removed refs only leave the projection. Follow the read paths for additional memory.'
      : 'Choose target systems from applicable fixed Owner rules before scratchpad hints or connection capability claims; none grants write permission. Apply preferences within safety. Read overflow with workspace_read read_mode=object, one subject and label at a time. Omit subject for working hints. Verify scope and withdraw every same-statement representation. Preserve independent statements.',
    ...(previous ? {} : {
      scratchpad_contract: 'Consult recorded work to avoid repetition. Treat earlier SARA answers, including cross-thread knowledge results, as leads, not evidence; current sources take precedence. Preserve quotes in their original language. Append scratchpad observations with memory_commit kind=chat_note, derivation=sara_note, scope=thread, sources=[]. Keep them separate from /notes and working_note. Missing notes prove no absence.',
      facts_usage: 'Use read, attributed owner facts first. Lines marked contested contradict each other: name both and ask, never assert one.',
      search_locale: memory.search_locale?.status === 'available'
      ? { country: memory.search_locale.country, language: memory.search_locale.language,
          ui_language: memory.search_locale.ui_language,
          usage: 'Omitted search locale parameters use these defaults. Set explicit values only for a location named in the question.' }
      : { status: 'unavailable' } }) }
  const omissionDetail = (reasons?: Awaited<ReturnType<typeof collectCurrentAtomicContextPages>>['omissions']) => {
    if (!reasons) return 'reason not reported'
    const { contradiction, source_policy, missing_lineage, other } = reasons
    return [
      contradiction > 0 ? `${contradiction} contradictions without two readable statements` : '',
      source_policy > 0 ? `${source_policy} withheld by a source access rule` : '',
      missing_lineage > 0 ? `${missing_lineage} without recorded source lineage` : '',
      other > 0 ? `${other} other reason` : '',
    ].filter(Boolean).join(', ') || 'reason not reported'
  }
  const updateCoverage = () => {
    const remaining: string[] = []
    const inactiveByPart = record(memory.rule_representations?.inactive_by_part)
    result.coverage = Object.fromEntries(Object.entries(parts).map(([name, raw]) => {
      const part = name as CompactMemoryItem['part']
      const group = itemsByPart.get(part) ?? []
      const hidden = group.filter(item => !visible.has(item.ref))
      const label = readLabels[part as keyof typeof readLabels]
      const filtered = part === 'facts' ? record(memory.rule_representations?.facts_filtered) : {}
      const filteredCount = (filtered.not_yet_valid ?? 0) + (filtered.other_scope ?? 0) + (filtered.other_schema ?? 0)
      if ((hidden.length || filteredCount) && label) {
        const subjects = [...new Set(hidden.map(item =>
          subjectsByUnit.get(item.ref) ?? (part === 'chat_notes' ? threadSubject : part === 'notes' ? 'current workspace' : userSubject)))].sort()
        if (part === 'facts' && filteredCount) {
          for (const subject of [userSubject, threadSubject]) if (!subjects.includes(subject)) subjects.push(subject)
        }
        const detail = [filtered.not_yet_valid ? `${filtered.not_yet_valid} valid later` : '', filtered.other_scope ? `${filtered.other_scope} at another scope` : '', filtered.other_schema ? `${filtered.other_schema} other schema` : ''].filter(Boolean).join(', ')
        if (detail) result.fact_filter_detail = detail
        remaining.push(`+${hidden.length + filteredCount} weitere ${part} (${detail ? `davon ${detail}; ` : ''}lesen: workspace_read domain=knowledge, label ${label}, subject ${subjects.join(' or ')})`)
      }
      if (raw?.omitted_count > 0) {
        remaining.push(`+${raw.omitted_count} withheld ${part} (${omissionDetail(raw.omissions)}; not readable)`)
      }
      const inactiveRows = array(inactiveByPart[part]) as Array<{ subject: string; count: number }>
      const inactiveCount = inactiveRows.length ? inactiveRows.reduce((total, row) => total + row.count, 0)
        : part === 'priorities' ? undefined : raw?.inactive_count ?? (Array.isArray(inactiveByPart[part]) ? 0 : undefined)
      if (inactiveCount !== undefined && inactiveCount > 0) {
        const subjects = inactiveRows.length ? inactiveRows.map(row => row.subject).join(' or ')
          : part === 'chat_notes' ? threadSubject : part === 'notes' ? 'omitted (current workspace)' : userSubject
        const inactiveLabel = part === 'preferences' ? ATOMIC_UNIT_CHAT_EXPLICIT_PREFERENCE_LABELS.join(' or ') : label
        if (inactiveLabel) remaining.push(`+${inactiveCount} inactive ${part} (source no longer available; not loaded; read: workspace_read domain=knowledge, read_mode=object, label ${inactiveLabel}, subject ${subjects}, source_state inactive)`)
      }
      const shown = group.length - hidden.length
      const otherSubjectFacts = part === 'facts' ? factSelection.other.size : 0
      const knownCount = group.length + filteredCount + otherSubjectFacts
      const coverage = raw?.complete && !raw?.omitted_count ? { shown, of: knownCount }
        : raw?.status === 'available' && shown === knownCount && !(raw?.omitted_count ?? 0) ? { shown, of: knownCount }
        : { shown, of: null, known: knownCount, reader: raw?.status === 'available' ? 'partial' : 'unavailable',
            omitted: raw?.omitted_count ?? null,
            ...(array(raw?.limitations).length ? { limitations: array(raw?.limitations) } : {}) }
      return [part, { ...coverage, ...(inactiveCount === undefined ? {} : { inactive: inactiveCount }),
        ...(part === 'facts' ? { other_subjects: otherSubjectFacts } : {}) }]
    }))
    const beforeAction = memory.rule_representations?.dev_knowledge_before_action as DevelopmentContinuation | undefined
    const cards = objects.filter(object => object.type === 'card').map(object => object.key)
    if (cards.length) {
      result.development_cards = beforeAction?.messageCards ?? []
      result.thread_cards = cards.filter(card => !result.development_cards.includes(card))
    }
    result.convention_counts = { preferences: 0, terminology: 0 }
    const developmentQuestionPackage = memory.rule_representations?.dev_knowledge_question_package === true
    const devRows = developmentQuestionPackage ? []
      : array(memory.rule_representations?.dev_knowledge) as Array<Pick<DevelopmentInventory, 'label' | 'subject_type' | 'subject_key'> & { heads: number }>
    const developmentShown = new Map<string, number>()
    for (const { development, part, convention } of visible.values()) {
      if (convention) result.convention_counts[part]++
      if (!development) continue
      const key = `${development.label}:${development.subject_type}:${development.subject_key}`
      developmentShown.set(key, (developmentShown.get(key) ?? 0) + 1)
    }
    for (const label of beforeAction ? [] : developmentLabels) {
      const missingByType = new Map<DevelopmentSubject, { subjects: number; count: number }>()
      for (const row of devRows) {
        if (row.label !== label) continue
        const missing = row.heads - (developmentShown.get(`${label}:${row.subject_type}:${row.subject_key}`) ?? 0)
        if (missing <= 0) continue
        const group = missingByType.get(row.subject_type) ?? { subjects: 0, count: 0 }
        group.subjects++
        group.count += missing
        missingByType.set(row.subject_type, group)
      }
      const groups = [...missingByType]
      const count = groups.reduce((sum, [, group]) => sum + group.count, 0)
      if (count) remaining.push(`+${count} weitere ${label} on ${groups.map(([type, group]) =>
        `${group.subjects} ${developmentSubjectName[type]}${group.subjects === 1 ? '' : 's'}`).join(' and ')} (read: Knowledge Door object, ${groups.map(([type]) =>
        `object_type ${type}, key ${developmentSubjectName[type]}`).join(' or ')})`)
    }
    const emitted = new Set((result.items as CompactMemoryItem[]).map(item => item.ref))
    const pinsNotSent = developmentMatches.filter(match => match.ownerPin && !emitted.has(match.ref)).length
    if (pinsNotSent > 0) {
      remaining.push(`+${pinsNotSent} Owner pins not sent in this block (read the Planner session's Knowledge Door block with session_key and no message)`)
    }
    const inactiveDevelopment = developmentQuestionPackage ? 0 : memory.rule_representations?.dev_knowledge_inactive ?? 0
    if (beforeAction && !developmentQuestionPackage) {
      const { role, objects, fullTextRefs, inactiveRead, bindingUnrelated, actionRemainder } = beforeAction
      const readPath = `Knowledge Door /internal/knowledge/v1/search, schema sara.knowledge-door.before-action.v1, category dev, role ${role}, objects ${JSON.stringify(objects)}, the same question`
      const omitted = devRows.reduce((total, row) => total + Math.max(0,
        row.heads - (developmentShown.get(`${row.label}:${row.subject_type}:${row.subject_key}`) ?? 0)), 0)
      if (omitted) remaining.push(`+${omitted} matching development entries (read: ${readPath}${inactiveRead ? '; use source_state inactive for history' : ''})`)
      if (inactiveDevelopment > 0) remaining.push(`+${inactiveDevelopment} resolved or older matching development entries (read: ${readPath}, source_state inactive)`)
      if (actionRemainder) {
        const { count, afterRef, mechanicalCount } = actionRemainder
        remaining.push(mechanicalCount === undefined
          ? `+${count} matching development entries (read: ${readPath}, after_ref ${afterRef})`
          : `+${count} linked development entries (${mechanicalCount} mechanical reports; read: ${readPath}, after_ref ${afterRef})`)
      }
      if (bindingUnrelated) remaining.push(`+${bindingUnrelated.count} unrelated binding entries (read: ${readPath}, after_ref ${bindingUnrelated.afterRef})`)
      if (fullTextRefs.length) remaining.push(`Full development statements: ${fullTextRefs.join(', ')}`)
    } else if (inactiveDevelopment > 0) {
      remaining.push(`+${inactiveDevelopment} resolved or older matching development entries (read: Knowledge Door search, category dev, the same question, source_state inactive; object history shows the subject's lifecycle notices)`)
    }
    const questionPackageCoverage = developmentQuestionPackage
      ? developmentManifestCoverage(memory.rule_representations?.dev_knowledge_delivery,
        Number(memory.rule_representations?.dev_knowledge_inactive ?? 0))
      : undefined
    result.coverage.dev_knowledge = questionPackageCoverage ?? { shown: (itemsByPart.get('dev_knowledge') ?? []).filter(item => visible.has(item.ref)).length,
      of: devRows.reduce((sum, row) => sum + row.heads, 0) + (beforeAction?.actionRemainder?.count ?? 0),
      ...(inactiveDevelopment > 0 ? { inactive_matching: inactiveDevelopment } : {}) }
    const ownerScope = memory.owner_scope_not_loaded ?? memory.rule_representations?.owner_scope_not_loaded
    if (ownerScope && ownerScope.facts + ownerScope.rules + ownerScope.conventions > 0) {
      remaining.push(`Owner scope not loaded: ${ownerScope.facts} facts, ${ownerScope.rules} rules and working-state entries, ${ownerScope.conventions} conventions and preferences.`)
      result.coverage.owner_scope_not_loaded = ownerScope
    }
    if (workingState?.omitted_count) {
      remaining.push(`+${workingState.omitted_count} withheld working_state (${omissionDetail(workingState.omissions)}; not readable)`)
    }
    const originFiltered = memory.origin_filtered ?? memory.rule_representations?.origin_filtered
    if (originFiltered) {
      const count = originFiltered.test + originFiltered.planner + originFiltered.development
      if (count > 0) {
        remaining.push(`+${count} weitere mit Herkunft TEST, Planer oder Entwicklung (im normalen Chat nicht automatisch geladen; lesen: workspace_read domain=knowledge)`)
        result.coverage.origin_filtered = originFiltered
      }
    }
    if (remaining.length) result.remaining = remaining
    else delete result.remaining
    result.coverage.bindings = {
      shown: [...visible.values()].filter(item => item.withdrawal).length,
      of: [...visible.values()].filter(item => item.part !== 'chat_notes' && item.part !== 'dev_knowledge').length }
    if (workingState?.omitted_count) result.coverage.working_state_reader = { omitted: workingState.omitted_count }
  }
  // Existing chat parts remain complete. The planner development section reports its overflow by label.
  result.items = candidates
  for (const item of candidates) visible.set(item.ref, item)
  updateCoverage()
  issueMemoryHandles(result, issued)
  // A long invalidation list costs more than a complete fresh baseline.
  if (previous && removed.length && !developmentMatches.some(match => match.ownerPin && previous.has(match.ref))) {
    const baseline = compactChatMemory(memory, null, wire, issued, developmentBudget, includeBaselinePins)
    if (wire(result).length > wire(baseline).length) return baseline
  }
  return result
}
