import { z } from 'zod'
import {
  agreementQualifierSchema,
  ActionQualifierSetSchema,
  CommitmentStructuredValueSchema,
  DateTimeValueSchema,
  DateValueSchema,
  DecisionStructuredValueSchema,
  DEVELOPMENT_SUBJECT_TYPES,
  DevStatementQualifierSetSchema,
  EmptyQualifierSetSchema,
  EnumValueSchema,
  NumberValueSchema,
  ObjectRefValueSchema,
  PreferenceQualifierSetSchema,
  PreferenceStructuredValueSchema,
  SaraWorkingNoteStructuredValueSchema,
  ContactSubjectQualifierSetSchema,
  ProposalQualifierSetSchema,
  RelationshipQualifierSetSchema,
  RelationshipStructuredValueSchema,
  SourceLiteralStructuredValueSchema,
  StringValueSchema,
  StatementQualifierSetSchema,
  WeeklyAvailabilityStructuredValueSchema,
  type EvidencePolicy,
  type LabelDefinition,
  type ObjectType,
  type ScopeClass,
  type TypedQualifierSet,
  type TypedValue,
  type UnitType,
} from './AtomicUnitTypes'
import {
  ATOMIC_UNIT_SARA_WORKING_NOTE_LABEL,
  ATOMIC_UNIT_SARA_WORKING_NOTE_POLICY_ID,
} from './policies/AtomicUnitAuthorityPolicy'

export const ATOMIC_LABEL_REGISTRY_VERSION = 1

const canonicalEvidence = evidencePolicy('canonical-field-v1', {
  minimum_supporting: 1,
  allowed_locator_types: ['whole_object', 'structured_field', 'event_record'],
})
const explicitEvidence = evidencePolicy('explicit-source-v1', {
  minimum_supporting: 1,
  allowed_locator_types: ['structured_field', 'text_span', 'event_record', 'tool_artifact'],
})
const workingNoteEvidence = evidencePolicy('sara-working-note-source-v1', {
  minimum_supporting: 1,
  allowed_locator_types: ['whole_object', 'text_span'],
})
const visualEvidence = evidencePolicy('current-visual-v1', {
  minimum_supporting: 1,
  allowed_locator_types: ['document_page'],
  required_roles: ['visual_confirmation'],
  require_visual_inspection: true,
})
const relationshipEvidence = evidencePolicy('relationship-source-v1', {
  minimum_supporting: 1,
  allowed_locator_types: ['structured_field', 'text_span', 'event_record', 'tool_artifact'],
})

const initiativeSubjects = ['initiative'] as const
const initiativeScopes = ['object', 'thread', 'tenant'] as const
const assetSubjects = ['asset'] as const
const assetVersionSubjects = ['asset_version'] as const
const documentSubjects = ['document', 'asset_version'] as const
const objectScopes = ['object', 'tenant'] as const
const threadScopes = ['message', 'turn', 'thread'] as const
/**
 * Person knowledge answers "who is this", so in chat it is never about the conversation:
 * `chat_thread` is deliberately absent, and an unbound chat proposal fails the label contract
 * instead of landing on the thread as noise. `initiative` is absent too: an initiative has no
 * biography, relations or writing style, and admitting it would let person knowledge settle on a
 * project page.
 *
 * `email_thread` is the deliberate exception (quality wave 2, owner decision:
 * nothing withheld, nothing judged). An email can state person knowledge about somebody who is
 * not a thread participant ("meine Kollegin Anna ..."); binding that to a participant would be
 * wrong data and dropping it would withhold knowledge, so the email producer falls back to the
 * thread. The chat compiler's fallback subject is `chat_thread`, which stays disallowed, so chat
 * behavior is unchanged.
 */
const contactKnowledgeSubjects = ['contact', 'company', 'email_thread'] as const
/**
 * `thread` is required because the chat materializer stamps the originating thread as the primary
 * scope of every unit it compiles; `message` because the email materializer stamps the originating
 * mail (its scope fence requires the source object, GovernedEmailAtomicUnitPolicy). `object` and
 * `tenant` declare the truth this class of knowledge carries: it outlives the conversation the
 * sender happened to state it in.
 */
const contactKnowledgeScopes = ['message', 'thread', 'object', 'tenant'] as const

/**
 * The about-subject qualifier is admitted alongside the empty set rather than
 * replacing it: every person unit written before this revision carries `empty.v1`, the chat
 * producer still writes `empty.v1`, and a label contract that rejected those would invalidate
 * knowledge that is already stored. `assertSemanticEmailCandidate` parses the candidate's
 * qualifiers against this schema, so the union is what admits the marker at all.
 */
const contactKnowledgeQualifierSchema = z.union([
  EmptyQualifierSetSchema,
  ContactSubjectQualifierSetSchema,
])

const agreementOrEmptyQualifierSchema = z.union([EmptyQualifierSetSchema, agreementQualifierSchema])

const definitions: LabelDefinition[] = [
  canonical('initiative.name', initiativeSubjects, initiativeScopes, ['fact'], StringValueSchema),
  canonical(
    'initiative.current_status',
    initiativeSubjects,
    initiativeScopes,
    ['state'],
    enumValue(['planned', 'active', 'paused', 'completed', 'cancelled', 'unknown'])
  ),
  // The owner is a person ref for the AU2 pilot and a display name for the AU6 wiki page, which
  // renders values as text and would otherwise show `contact:<uuid>` to the reader.
  canonical(
    'initiative.owner',
    initiativeSubjects,
    initiativeScopes,
    ['relationship'],
    z.union([ObjectRefValueSchema, StringValueSchema])
  ),
  canonical(
    'initiative.target_date',
    initiativeSubjects,
    initiativeScopes,
    ['state'],
    DateValueSchema
  ),
  // Initiative virtual-unit supply v1 (Wave-1 spec §12.2, AU6.initiative-wiki): the rest of the
  // canonical `initiative` row and its child tables, all `virtual_only` — computed from the
  // canonical tables on read, never inserted into `atomic_unit`.
  canonical('initiative.code', initiativeSubjects, initiativeScopes, ['fact'], StringValueSchema),
  canonical(
    'initiative.definition',
    initiativeSubjects,
    initiativeScopes,
    ['fact'],
    StringValueSchema
  ),
  canonical('initiative.type', initiativeSubjects, initiativeScopes, ['fact'], StringValueSchema),
  canonical(
    'initiative.lead_agent',
    initiativeSubjects,
    initiativeScopes,
    ['relationship'],
    StringValueSchema
  ),
  canonical(
    'initiative.start_date',
    initiativeSubjects,
    initiativeScopes,
    ['state'],
    DateValueSchema
  ),
  canonical(
    'initiative.budget_planned',
    initiativeSubjects,
    initiativeScopes,
    ['metric'],
    NumberValueSchema
  ),
  canonical(
    'initiative.risk_level',
    initiativeSubjects,
    initiativeScopes,
    ['risk'],
    StringValueSchema
  ),
  canonical(
    'initiative.priority',
    initiativeSubjects,
    initiativeScopes,
    ['state'],
    NumberValueSchema
  ),
  // Child records: one unit per row, so the cardinality is many-current, keyed by value.
  canonicalMulti(
    'initiative.goal',
    initiativeSubjects,
    initiativeScopes,
    ['commitment'],
    StringValueSchema
  ),
  canonicalMulti(
    'initiative.deliverable',
    initiativeSubjects,
    initiativeScopes,
    ['commitment'],
    StringValueSchema
  ),
  canonicalMulti(
    'initiative.stakeholder',
    initiativeSubjects,
    initiativeScopes,
    ['relationship'],
    StringValueSchema
  ),
  canonicalMulti(
    'initiative.dependency',
    initiativeSubjects,
    initiativeScopes,
    ['relationship'],
    StringValueSchema
  ),
  label({
    key: 'initiative.proposed_target_date',
    subjects: initiativeSubjects,
    scopes: initiativeScopes,
    units: ['state'],
    valueSchema: DateValueSchema,
    qualifierSchema: ProposalQualifierSetSchema,
    conditionPolicy: 'allowed',
    cardinality: {
      kind: 'multi_current',
      dimensions: ['qualifiers.fields.proposer', 'condition'],
      max_members: 16,
    },
    conflictStrategy: 'coexist',
    persistencePolicy: 'scoped',
    evidencePolicy: explicitEvidence,
    authorityPolicyId: 'proposed-change-v1',
    canonicalStateRole: 'proposed_change',
  }),
  observed(
    'initiative.decision',
    initiativeSubjects,
    initiativeScopes,
    ['decision'],
    DecisionStructuredValueSchema,
    {
      cardinality: { kind: 'historical_event' },
      conflictStrategy: 'coexist',
    }
  ),
  observed(
    'initiative.conditional_decision',
    initiativeSubjects,
    initiativeScopes,
    ['decision'],
    DecisionStructuredValueSchema,
    {
      conditionPolicy: 'required',
      cardinality: { kind: 'historical_event' },
      conflictStrategy: 'coexist',
    }
  ),
  observed(
    'initiative.requirement',
    initiativeSubjects,
    initiativeScopes,
    ['requirement'],
    StringValueSchema
  ),
  observed(
    'initiative.blocker',
    initiativeSubjects,
    initiativeScopes,
    ['blocker'],
    StringValueSchema
  ),
  observed('initiative.risk', initiativeSubjects, initiativeScopes, ['risk'], StringValueSchema),
  observed(
    'initiative.next_action',
    initiativeSubjects,
    initiativeScopes,
    ['next_action'],
    StringValueSchema,
    {
      qualifierSchema: ActionQualifierSetSchema,
      cardinality: {
        kind: 'multi_current',
        dimensions: ['value', 'qualifiers.fields.assignee'],
        max_members: 32,
      },
    }
  ),
  observed(
    'initiative.open_question',
    initiativeSubjects,
    initiativeScopes,
    ['open_question'],
    StringValueSchema
  ),
  relationship('initiative.relationship', initiativeSubjects, initiativeScopes),

  canonical('asset.mime_type', assetSubjects, objectScopes, ['fact'], StringValueSchema),
  canonical('asset.original_filename', assetSubjects, objectScopes, ['fact'], StringValueSchema),
  canonical('asset.current_version', assetSubjects, objectScopes, ['state'], ObjectRefValueSchema),
  canonical(
    'asset.related_initiative',
    assetSubjects,
    objectScopes,
    ['relationship'],
    ObjectRefValueSchema
  ),
  canonical(
    'asset_version.author',
    assetVersionSubjects,
    objectScopes,
    ['fact'],
    StringValueSchema
  ),
  canonical(
    'asset_version.created_at',
    assetVersionSubjects,
    objectScopes,
    ['fact'],
    DateTimeValueSchema
  ),
  canonical(
    'asset_version.modified_at',
    assetVersionSubjects,
    objectScopes,
    ['state'],
    DateTimeValueSchema
  ),
  observed(
    'document.document_type',
    documentSubjects,
    objectScopes,
    ['observation'],
    enumValue([
      'contract',
      'invoice',
      'proposal',
      'order_confirmation',
      'legal_document',
      'other',
      'unknown',
    ])
  ),
  observed('document.author', documentSubjects, objectScopes, ['observation'], StringValueSchema),
  observed(
    'document.created_at',
    documentSubjects,
    objectScopes,
    ['observation'],
    DateTimeValueSchema
  ),
  observed(
    'document.modified_at',
    documentSubjects,
    objectScopes,
    ['observation'],
    DateTimeValueSchema
  ),
  observed(
    'document.contract_date',
    documentSubjects,
    objectScopes,
    ['observation'],
    DateValueSchema
  ),
  label({
    key: 'document.parties',
    subjects: documentSubjects,
    scopes: objectScopes,
    units: ['relationship'],
    valueSchema: ObjectRefValueSchema,
    qualifierSchema: RelationshipQualifierSetSchema,
    cardinality: { kind: 'multi_current', dimensions: ['value'], max_members: 64 },
    conflictStrategy: 'coexist',
    persistencePolicy: 'scoped',
    evidencePolicy: relationshipEvidence,
    authorityPolicyId: 'relationship-observation-v1',
    canonicalStateRole: 'observation_only',
  }),
  visual(
    'document.signature_state',
    enumValue([
      'visibly_signed',
      'unsigned_in_inspected_version',
      'not_visually_verified',
      'unknown',
    ])
  ),
  visual(
    'document.stamp_state',
    enumValue([
      'visibly_stamped',
      'unstamped_in_inspected_version',
      'not_visually_verified',
      'unknown',
    ])
  ),
  observed(
    'document.text_extraction_state',
    documentSubjects,
    objectScopes,
    ['state'],
    enumValue(['ready', 'partial', 'missing', 'failed', 'blocked', 'unknown'])
  ),
  observed(
    'document.visual_verification_state',
    documentSubjects,
    objectScopes,
    ['state'],
    enumValue(['verified', 'partial', 'not_verified', 'unavailable', 'unknown'])
  ),
  label({
    key: 'document.related_initiative',
    subjects: documentSubjects,
    scopes: objectScopes,
    units: ['relationship'],
    valueSchema: ObjectRefValueSchema,
    qualifierSchema: RelationshipQualifierSetSchema,
    cardinality: { kind: 'multi_current', dimensions: ['value'], max_members: 32 },
    conflictStrategy: 'coexist',
    persistencePolicy: 'scoped',
    evidencePolicy: relationshipEvidence,
    authorityPolicyId: 'relationship-observation-v1',
    canonicalStateRole: 'observation_only',
  }),

  chat('chat.current_goal', ['state'], StringValueSchema, {
    cardinality: { kind: 'single_current', key: 'current' },
  }),
  chat('chat.confirmed_decision', ['decision'], DecisionStructuredValueSchema, {
    cardinality: { kind: 'historical_event' },
  }),
  chat('chat.confirmed_decision', ['decision'], DecisionStructuredValueSchema, {
    version: 2, authorityPolicyId: 'chat-memory-agreement-v1', cardinality: { kind: 'multi_current', dimensions: ['value'] },
    subjects: ['chat_thread', 'contact', 'company', 'initiative', 'task'],
    qualifierSchema: agreementQualifierSchema,
  }),
  chat('chat.user_correction', ['correction'], StringValueSchema, {
    cardinality: { kind: 'historical_event' },
  }),
  chat('chat.rejected_option', ['rejected_option'], StringValueSchema, {
    cardinality: { kind: 'historical_event' },
    scopes: [...threadScopes, 'user'],
    subjects: ['chat_thread', 'contact', 'company', 'initiative', 'user'],
  }),
  label({
    key: 'sara.chat_note', subjects: ['chat_thread'], scopes: ['thread'], units: ['observation'],
    valueSchema: StringValueSchema, conditionPolicy: 'prohibited',
    qualifierSchema: agreementOrEmptyQualifierSchema,
    cardinality: { kind: 'multi_current', dimensions: ['value.value'] },
    conflictStrategy: 'require_resolution', persistencePolicy: 'scoped',
    evidencePolicy: workingNoteEvidence, authorityPolicyId: 'sara-chat-note-v1',
    canonicalStateRole: 'observation_only',
  }),
  chat('chat.user_asked', ['observation'], StringValueSchema, {
    cardinality: { kind: 'multi_current', dimensions: ['value'] },
  }),
  chat('chat.open_question', ['open_question'], StringValueSchema),
  chat('chat.active_object', ['relationship'], ObjectRefValueSchema, {
    cardinality: { kind: 'multi_current', dimensions: ['value'], max_members: 32 },
  }),
  chat('chat.stable_constraint', ['constraint'], StringValueSchema, {
    scopes: [...threadScopes, 'user'],
    // Own behavioral instructions belong to the existing user object; historical thread units remain valid.
    subjects: ['chat_thread', 'contact', 'company', 'initiative', 'user'],
  }),
  chat('chat.commitment', ['commitment'], CommitmentStructuredValueSchema, {
    cardinality: { kind: 'historical_event' },
  }),
  chat('chat.pending_action', ['next_action'], StringValueSchema, {
    qualifierSchema: ActionQualifierSetSchema,
    cardinality: {
      kind: 'multi_current',
      dimensions: ['value', 'qualifiers.fields.assignee'],
      max_members: 32,
    },
  }),
  chat('chat.terminology', ['preference'], StringValueSchema),
  chat('chat.source_fact', ['observation'], SourceLiteralStructuredValueSchema, {
    cardinality: { kind: 'historical_event' },
  }),
  chat('chat.source_fact', ['observation'], SourceLiteralStructuredValueSchema, {
    version: 2,
    cardinality: { kind: 'multi_current', dimensions: ['value'] },
  }),

  chat('chat.source_fact', ['observation'], StringValueSchema, {
    version: 3,
    subjects: ['chat_thread', 'contact', 'company', 'initiative', 'user'],
    scopes: [...threadScopes, 'object', 'user'],
    qualifierSchema: StatementQualifierSetSchema,
    cardinality: { kind: 'multi_current', dimensions: ['value'] },
  }),

  // Person knowledge (vocabulary v1). The work-state `chat.*` family can only say what the user is
  // doing; these four say who somebody IS, which is what a contact page has to answer.
  contactKnowledge('person.relation', ['relationship'], StringValueSchema),
  contactKnowledge('person.attribute', ['fact'], StringValueSchema),
  contactKnowledge('person.biography_event', ['observation'], StringValueSchema, {
    cardinality: { kind: 'historical_event' },
  }),
  contactKnowledge('person.style_note', ['observation'], StringValueSchema),

  email('email.confirmed_decision', ['decision'], DecisionStructuredValueSchema, {
    cardinality: { kind: 'historical_event' },
  }),
  email('email.commitment', ['commitment'], CommitmentStructuredValueSchema, {
    cardinality: { kind: 'historical_event' },
  }),
  email('email.project_fact', ['fact'], StringValueSchema),
  email('email.document_fact', ['fact'], StringValueSchema),
  email('email.requirement', ['requirement'], StringValueSchema),
  email('email.stated_constraint', ['constraint'], StringValueSchema),
  email('email.open_question', ['open_question'], StringValueSchema),
  email('email.pending_action', ['next_action'], StringValueSchema, {
    // The email compiler emits `action.v1` qualifiers for this label, following the ratified
    // sibling convention (`chat.pending_action`, `initiative.next_action`). The registry entry
    // originally defaulted to the empty qualifier set, so every pending-action candidate failed
    // `assertSemanticEmailCandidate` with EMAIL_ATOMIC_UNIT_SEMANTIC_LABEL_MISMATCH (measured
    // 2026-09-01 with a per-candidate validator harness against a live extraction).
    qualifierSchema: ActionQualifierSetSchema,
    cardinality: {
      kind: 'multi_current',
      dimensions: ['value', 'qualifiers.fields.assignee'],
      max_members: 32,
    },
  }),
  email('email.risk_or_blocker', ['risk'], StringValueSchema),
  email('email.correction', ['correction'], StringValueSchema, {
    cardinality: { kind: 'historical_event' },
  }),

  // Direct authenticated settings input, distinct from model-extracted memory.
  label({
    key: 'user.owner_statement', subjects: ['user'], scopes: ['user'], units: ['fact'],
    valueSchema: StringValueSchema, qualifierSchema: StatementQualifierSetSchema,
    cardinality: { kind: 'single_current', key: 'owner_importance_text' },
    conflictStrategy: 'supersede_by_authority_and_time', persistencePolicy: 'scoped',
    evidencePolicy: explicitEvidence, authorityPolicyId: 'thread-semantic-v1',
    canonicalStateRole: 'no_canonical_mapping',
  }),

  memory('user.terminology_preference', PreferenceStructuredValueSchema, ['user']),
  memory(
    'user.scheduling_preference',
    z.union([PreferenceStructuredValueSchema, WeeklyAvailabilityStructuredValueSchema]),
    ['user']
  ),
  memory('user.communication_preference', PreferenceStructuredValueSchema, ['user']),
  label({
    key: 'user.weekly_priority', subjects: ['user'], scopes: ['user'], units: ['preference'],
    valueSchema: PreferenceStructuredValueSchema, qualifierSchema: PreferenceQualifierSetSchema,
    cardinality: { kind: 'single_current', key: 'weekly-priority' },
    conflictStrategy: 'supersede_by_authority_and_time', persistencePolicy: 'memory_firewall',
    evidencePolicy: explicitEvidence, authorityPolicyId: 'memory-preference-v1',
    canonicalStateRole: 'no_canonical_mapping',
  }),
  label({
    key: ATOMIC_UNIT_SARA_WORKING_NOTE_LABEL,
    subjects: ['tenant'],
    scopes: ['tenant'],
    units: ['observation'],
    valueSchema: SaraWorkingNoteStructuredValueSchema,
    conditionPolicy: 'prohibited',
    // One current head per note, without a hidden result-count ceiling.
    cardinality: { kind: 'multi_current', dimensions: ['value.fields.note'] },
    conflictStrategy: 'require_resolution',
    persistencePolicy: 'memory_firewall',
    evidencePolicy: workingNoteEvidence,
    authorityPolicyId: ATOMIC_UNIT_SARA_WORKING_NOTE_POLICY_ID,
    canonicalStateRole: 'observation_only',
  }),
  label({
    key: 'contact.responsible_for',
    subjects: ['contact'],
    scopes: ['thread', 'object', 'tenant'],
    units: ['relationship'],
    valueSchema: RelationshipStructuredValueSchema,
    qualifierSchema: RelationshipQualifierSetSchema,
    cardinality: {
      kind: 'multi_current',
      dimensions: ['value.fields.target', 'value.fields.relation_type'],
      max_members: 64,
    },
    conflictStrategy: 'coexist',
    persistencePolicy: 'memory_firewall',
    evidencePolicy: relationshipEvidence,
    authorityPolicyId: 'relationship-observation-v1',
    canonicalStateRole: 'observation_only',
  }),
  dev('dev.owner_statement', 'fact', { kind: 'historical_event' }, 'coexist'),
  dev('dev.decision', 'decision', { kind: 'historical_event' }, 'coexist'),
  dev('dev.rule', 'constraint', { kind: 'multi_current', dimensions: ['qualifiers.fields.rule_key'], max_members: 4096 }, 'require_resolution'),
  dev('dev.finding', 'observation', { kind: 'historical_event' }, 'coexist'),
  dev('dev.issue', 'open_question', { kind: 'multi_current', dimensions: ['qualifiers.fields.issue_id'], max_members: 4096 }, 'require_resolution'),
  dev('dev.card_state', 'state', { kind: 'single_current', key: 'current' }, 'require_resolution'),
]

const registry = new Map<string, LabelDefinition>()
for (const definition of definitions) {
  const identity = labelIdentity(definition.key, definition.version)
  if (registry.has(identity)) throw new Error(`Duplicate Atomic Unit label definition: ${identity}`)
  registry.set(identity, Object.freeze(definition))
}

export const ATOMIC_LABEL_REGISTRY: ReadonlyMap<string, LabelDefinition> = registry
export const ATOMIC_LABEL_KEYS = Object.freeze([
  ...new Set(definitions.map((definition) => definition.key)),
])

export function getAtomicLabelDefinition(
  key: string,
  version: number,
  _qualifiers?: unknown,
): LabelDefinition | undefined {
  return ATOMIC_LABEL_REGISTRY.get(labelIdentity(key, version))
}

export function requireAtomicLabelDefinition(key: string, version: number): LabelDefinition {
  const definition = getAtomicLabelDefinition(key, version)
  if (!definition) throw new Error(`Unknown Atomic Unit label: ${key}@${version}`)
  return definition
}

/** A development statement that records a dated occurrence. It never owns a current head by design,
 * so a missing head says nothing against the record and nothing about whether it still applies. */
export function isDevelopmentHistoryLabel(key: string): boolean {
  return key.startsWith('dev.') && getAtomicLabelDefinition(key, 1)?.cardinality.kind === 'historical_event'
}

export function listAtomicLabelDefinitions(): readonly LabelDefinition[] {
  return definitions
}

function labelIdentity(key: string, version: number): string {
  return `${key}@${version}`
}

interface LabelInput {
  key: string
  version?: number
  subjects: readonly ObjectType[]
  scopes: readonly ScopeClass[]
  units: readonly UnitType[]
  valueSchema: z.ZodTypeAny
  qualifierSchema?: z.ZodTypeAny
  conditionPolicy?: LabelDefinition['condition_policy']
  cardinality?: LabelDefinition['cardinality']
  conflictStrategy?: LabelDefinition['conflict_strategy']
  persistencePolicy: LabelDefinition['persistence_policy']
  evidencePolicy: EvidencePolicy
  authorityPolicyId: string
  canonicalStateRole: LabelDefinition['canonical_state_role']
}

function label(input: LabelInput): LabelDefinition {
  const qualifierSchema = input.qualifierSchema ?? EmptyQualifierSetSchema
  const version = input.version ?? 1
  return {
    key: input.key,
    version,
    status: 'active',
    allowed_subject_types: input.subjects,
    allowed_scope_classes: input.scopes,
    allowed_unit_types: input.units,
    value_schema_id: `${input.key}.value.v${version}`,
    value_schema: input.valueSchema as z.ZodType<TypedValue>,
    qualifier_schema_id: `${input.key}.qualifiers.v${version}`,
    qualifier_schema: qualifierSchema as z.ZodType<TypedQualifierSet>,
    condition_policy: input.conditionPolicy ?? 'allowed',
    cardinality: input.cardinality ?? {
      kind: 'multi_current',
      dimensions: ['value'],
      max_members: 32,
    },
    conflict_strategy: input.conflictStrategy ?? 'require_resolution',
    persistence_policy: input.persistencePolicy,
    evidence_policy: input.evidencePolicy,
    authority_policy_id: input.authorityPolicyId,
    canonical_state_role: input.canonicalStateRole,
    sensitivity: 'normal',
    renderer_id: `${input.key}.renderer.v${version}`,
  }
}

function canonical(
  key: string,
  subjects: readonly ObjectType[],
  scopes: readonly ScopeClass[],
  units: readonly UnitType[],
  valueSchema: z.ZodTypeAny
): LabelDefinition {
  return label({
    key,
    subjects,
    scopes,
    units,
    valueSchema,
    conditionPolicy: 'prohibited',
    cardinality: { kind: 'single_current', key: 'current' },
    conflictStrategy: 'require_resolution',
    persistencePolicy: 'virtual_only',
    evidencePolicy: canonicalEvidence,
    authorityPolicyId: 'canonical-current-v1',
    canonicalStateRole: 'canonical_current',
  })
}

/** A canonical, virtual-only label whose source is a child table: many current members per subject. */
function canonicalMulti(
  key: string,
  subjects: readonly ObjectType[],
  scopes: readonly ScopeClass[],
  units: readonly UnitType[],
  valueSchema: z.ZodTypeAny
): LabelDefinition {
  return label({
    key,
    subjects,
    scopes,
    units,
    valueSchema,
    conditionPolicy: 'prohibited',
    cardinality: { kind: 'multi_current', dimensions: ['value'], max_members: 64 },
    conflictStrategy: 'require_resolution',
    persistencePolicy: 'virtual_only',
    evidencePolicy: canonicalEvidence,
    authorityPolicyId: 'canonical-current-v1',
    canonicalStateRole: 'canonical_current',
  })
}

function observed(
  key: string,
  subjects: readonly ObjectType[],
  scopes: readonly ScopeClass[],
  units: readonly UnitType[],
  valueSchema: z.ZodTypeAny,
  overrides: Partial<
    Pick<LabelInput, 'qualifierSchema' | 'conditionPolicy' | 'cardinality' | 'conflictStrategy'>
  > = {}
): LabelDefinition {
  return label({
    key,
    subjects,
    scopes,
    units,
    valueSchema,
    qualifierSchema: overrides.qualifierSchema,
    conditionPolicy: overrides.conditionPolicy,
    cardinality: overrides.cardinality,
    conflictStrategy: overrides.conflictStrategy,
    persistencePolicy: 'scoped',
    evidencePolicy: explicitEvidence,
    authorityPolicyId: 'source-observation-v1',
    canonicalStateRole: 'observation_only',
  })
}

function dev(
  key: string,
  unit: UnitType,
  cardinality: LabelDefinition['cardinality'],
  conflictStrategy: LabelDefinition['conflict_strategy']
): LabelDefinition {
  return label({
    key,
    subjects: DEVELOPMENT_SUBJECT_TYPES,
    scopes: ['object'],
    units: [unit],
    valueSchema: StringValueSchema,
    qualifierSchema: DevStatementQualifierSetSchema,
    conditionPolicy: 'prohibited',
    cardinality,
    conflictStrategy,
    persistencePolicy: 'scoped',
    evidencePolicy: explicitEvidence,
    authorityPolicyId: 'source-observation-v1',
    canonicalStateRole: 'observation_only',
  })
}

function visual(key: string, valueSchema: z.ZodTypeAny): LabelDefinition {
  return label({
    key,
    subjects: documentSubjects,
    scopes: objectScopes,
    units: ['observation', 'state'],
    valueSchema,
    conditionPolicy: 'prohibited',
    cardinality: { kind: 'single_current', key: 'current_asset_version' },
    conflictStrategy: 'require_resolution',
    persistencePolicy: 'scoped',
    evidencePolicy: visualEvidence,
    authorityPolicyId: 'visual-observation-v1',
    canonicalStateRole: 'observation_only',
  })
}

function relationship(
  key: string,
  subjects: readonly ObjectType[],
  scopes: readonly ScopeClass[]
): LabelDefinition {
  return label({
    key,
    subjects,
    scopes,
    units: ['relationship'],
    valueSchema: RelationshipStructuredValueSchema,
    qualifierSchema: RelationshipQualifierSetSchema,
    cardinality: {
      kind: 'multi_current',
      dimensions: ['value.fields.target', 'value.fields.relation_type'],
      max_members: 64,
    },
    conflictStrategy: 'coexist',
    persistencePolicy: 'scoped',
    evidencePolicy: relationshipEvidence,
    authorityPolicyId: 'relationship-observation-v1',
    canonicalStateRole: 'observation_only',
  })
}

function chat(
  key: string,
  units: readonly UnitType[],
  valueSchema: z.ZodTypeAny,
  overrides: Partial<Pick<LabelInput, 'version' | 'qualifierSchema' | 'cardinality' | 'subjects' | 'scopes' | 'authorityPolicyId'>> = {}
): LabelDefinition {
  return label({
    key,
    // A chat statement may be ABOUT a person, a company or an initiative; the extractor names the
    // object and the server resolves it (design section B, decision 9). The thread stays the scope
    // in every case, so an unresolved name still lands on `chat_thread`. Same shape as `email()`,
    // which has allowed a `contact` subject since the email producer landed.
    subjects: overrides.subjects ?? ['chat_thread', 'contact', 'company', 'initiative'],
    scopes: overrides.scopes ?? threadScopes,
    units,
    valueSchema,
    version: overrides.version,
    qualifierSchema: overrides.qualifierSchema,
    cardinality: overrides.cardinality,
    conflictStrategy:
      overrides.cardinality?.kind === 'historical_event' ? 'coexist' : 'require_resolution',
    persistencePolicy: 'scoped',
    evidencePolicy: explicitEvidence,
    authorityPolicyId: overrides.authorityPolicyId ?? 'thread-semantic-v1',
    canonicalStateRole: 'no_canonical_mapping',
  })
}

/**
 * Person knowledge stated explicitly by the user in a chat turn: who someone is, not what the user
 * is currently doing with them.
 *
 * It shares the authority and evidence policy of `chat()` — the statement is still an explicit user
 * statement made in a thread, and nothing here grants a model the right to infer. What differs is
 * the subject: these labels do not accept `chat_thread`, so a proposal the server could not bind to
 * a real contact or company is rejected by the label contract rather than stored against the
 * conversation.
 *
 * Every non-event member registers `require_resolution`. That is not a placeholder: it is the only
 * conflict strategy the chat head path can act on — `resolveChatAuthority` abstains visibly on any
 * other — so a restated attribute becomes a contested head with both assertions queryable instead
 * of a silent overwrite. Supersession by a newer user statement needs a head path that can express
 * it first.
 */
function contactKnowledge(
  key: string,
  units: readonly UnitType[],
  valueSchema: z.ZodTypeAny,
  overrides: Partial<Pick<LabelInput, 'cardinality'>> = {}
): LabelDefinition {
  return label({
    key,
    subjects: contactKnowledgeSubjects,
    scopes: contactKnowledgeScopes,
    units,
    valueSchema,
    qualifierSchema: contactKnowledgeQualifierSchema,
    cardinality: overrides.cardinality,
    conflictStrategy:
      overrides.cardinality?.kind === 'historical_event' ? 'coexist' : 'require_resolution',
    persistencePolicy: 'scoped',
    evidencePolicy: explicitEvidence,
    authorityPolicyId: 'thread-semantic-v1',
    canonicalStateRole: 'no_canonical_mapping',
  })
}

function email(
  key: string,
  units: readonly UnitType[],
  valueSchema: z.ZodTypeAny,
  overrides: Partial<Pick<LabelInput, 'cardinality' | 'qualifierSchema'>> = {}
): LabelDefinition {
  return label({
    key,
    subjects: ['email_thread', 'contact', 'company'],
    scopes: ['message', 'thread', 'object'],
    units,
    valueSchema,
    qualifierSchema: overrides.qualifierSchema,
    cardinality: overrides.cardinality,
    conflictStrategy:
      overrides.cardinality?.kind === 'historical_event' ? 'coexist' : 'require_resolution',
    persistencePolicy: 'scoped',
    evidencePolicy: explicitEvidence,
    authorityPolicyId: 'email-semantic-v1',
    canonicalStateRole: 'observation_only',
  })
}

function memory(
  key: string,
  valueSchema: z.ZodTypeAny,
  subjects: readonly ObjectType[]
): LabelDefinition {
  return label({
    key,
    subjects,
    scopes: ['thread', 'user', 'tenant'],
    units: ['preference'],
    valueSchema,
    qualifierSchema: PreferenceQualifierSetSchema,
    cardinality: {
      kind: 'multi_current',
      dimensions: ['qualifiers.fields.dimension', 'value.fields.preference'],
      max_members: 16,
    },
    conflictStrategy: 'require_resolution',
    persistencePolicy: 'memory_firewall',
    evidencePolicy: explicitEvidence,
    authorityPolicyId: 'memory-preference-v1',
    canonicalStateRole: 'no_canonical_mapping',
  })
}

function enumValue(values: readonly [string, ...string[]]): z.ZodTypeAny {
  return EnumValueSchema.refine(
    (value) => values.includes(value.value),
    `Expected one of: ${values.join(', ')}`
  )
}

function evidencePolicy(
  id: string,
  overrides: Partial<EvidencePolicy> &
    Pick<EvidencePolicy, 'minimum_supporting' | 'allowed_locator_types'>
): EvidencePolicy {
  return Object.freeze({
    id,
    version: 1,
    minimum_supporting: overrides.minimum_supporting,
    allowed_locator_types: overrides.allowed_locator_types,
    required_roles: overrides.required_roles,
    require_current_source: overrides.require_current_source ?? true,
    require_independent_lineages: overrides.require_independent_lineages ?? 1,
    require_visual_inspection: overrides.require_visual_inspection ?? false,
  })
}
