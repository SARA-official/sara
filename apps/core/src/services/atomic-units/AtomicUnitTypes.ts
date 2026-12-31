import { z } from 'zod'

const TOKEN_PATTERN = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/
const HASH_PATTERN = /^[a-f0-9]{64}$/
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

export const AtomicTokenSchema = z.string().min(1).max(128).regex(TOKEN_PATTERN)
export const AtomicHashSchema = z.string().regex(HASH_PATTERN)
export const AtomicVersionSchema = z.number().int().positive()
export const AtomicInstantSchema = z.string().datetime({ offset: true })
export const AtomicDateSchema = z
  .string()
  .regex(DATE_PATTERN)
  .refine(isExactCalendarDate, 'Invalid date')

export const DEVELOPMENT_SUBJECT_TYPES = ['dev_card', 'dev_topic', 'dev_file'] as const
export type DevelopmentSubjectType = typeof DEVELOPMENT_SUBJECT_TYPES[number]

export function isDevelopmentSubjectType(value: unknown): value is DevelopmentSubjectType {
  return DEVELOPMENT_SUBJECT_TYPES.some(type => type === value)
}

export const REGISTERED_OBJECT_TYPES = [
  'atomic_unit',
  'asset',
  'asset_version',
  'calendar_event',
  'chat_message',
  'chat_run',
  'chat_session',
  'chat_thread',
  'chat_turn',
  'company',
  'contact',
  'document',
  ...DEVELOPMENT_SUBJECT_TYPES,
  'dev_ledger_event',
  'email_attachment',
  'email_message',
  'email_message_segment',
  'email_thread',
  'evidence_dossier',
  'evidence_dossier_claim',
  'hat',
  'initiative',
  'object_wiki_revision',
  'outbound_draft',
  'owner_form_input',
  'prepared_document_page',
  'prepared_document_table',
  'source_text_segment',
  'task',
  'tenant',
  'tool_artifact',
  'user',
  'work_topic',
] as const

export const ObjectTypeSchema = z.enum(REGISTERED_OBJECT_TYPES)
export type ObjectType = z.infer<typeof ObjectTypeSchema>

export const ObjectRefSchema = z
  .object({
    tenant_id: z.string().uuid(),
    object_type: ObjectTypeSchema,
    object_id: z.string().min(1).max(512),
    source_system: AtomicTokenSchema.optional(),
  })
  .strict()
export type ObjectRef = z.infer<typeof ObjectRefSchema>

export const ScopeClassSchema = z.enum([
  'message',
  'turn',
  'thread',
  'session',
  'run',
  'object',
  'user',
  'hat',
  'tenant',
])
export type ScopeClass = z.infer<typeof ScopeClassSchema>

export const ScopeRefSchema = z
  .object({
    class: ScopeClassSchema,
    ref: ObjectRefSchema,
  })
  .strict()
  .refine(scopeRefMatchesClass, 'Scope class does not match its object reference')
export type ScopeRef = z.infer<typeof ScopeRefSchema>

export const ScopeBindingSchema = z
  .object({
    scope: ScopeRefSchema,
    role: z.enum(['applicable', 'visible', 'inherited']),
    priority: z.number().int().min(0).max(1000),
  })
  .strict()

export const ScopeSetSchema = z
  .object({
    primary: ScopeRefSchema,
    additional: z.array(ScopeBindingSchema).max(16),
  })
  .strict()
  .superRefine((scopes, context) => {
    const addresses = new Set<string>()
    for (const scope of [scopes.primary, ...scopes.additional.map((binding) => binding.scope)]) {
      const address = objectRefAddress(scope.ref)
      if (addresses.has(address)) {
        context.addIssue({ code: 'custom', message: 'Scope references must be unique' })
      }
      addresses.add(address)
    }
  })
export type ScopeSet = z.infer<typeof ScopeSetSchema>

export const UnitTypeSchema = z.enum([
  'fact',
  'observation',
  'state',
  'decision',
  'commitment',
  'preference',
  'requirement',
  'constraint',
  'metric',
  'risk',
  'blocker',
  'opportunity',
  'relationship',
  'hypothesis',
  'open_question',
  'recommendation',
  'next_action',
  'correction',
  'rejected_option',
])
export type UnitType = z.infer<typeof UnitTypeSchema>

export const StringValueSchema = z
  .object({ type: z.literal('string'), value: z.string().min(1).max(8192) })
  .strict()
export const NumberValueSchema = z
  .object({ type: z.literal('number'), value: z.number().finite() })
  .strict()
export const BooleanValueSchema = z
  .object({ type: z.literal('boolean'), value: z.boolean() })
  .strict()
export const DateValueSchema = z
  .object({ type: z.literal('date'), value: AtomicDateSchema })
  .strict()
export const DateTimeValueSchema = z
  .object({ type: z.literal('datetime'), value: AtomicInstantSchema })
  .strict()
export const EnumValueSchema = z
  .object({ type: z.literal('enum'), value: AtomicTokenSchema })
  .strict()
export const ObjectRefValueSchema = z
  .object({ type: z.literal('object_ref'), value: ObjectRefSchema })
  .strict()

export const REGISTERED_QUANTITY_UNITS = [
  'count',
  'percent',
  'seconds',
  'minutes',
  'hours',
  'days',
  'bytes',
  'kilobytes',
  'megabytes',
  'eur',
  'usd',
  'gbp',
] as const

export const QuantityValueSchema = z
  .object({
    type: z.literal('quantity'),
    amount: z.number().finite(),
    unit: z.enum(REGISTERED_QUANTITY_UNITS),
  })
  .strict()

const IntervalBoundSchema = z.discriminatedUnion('type', [
  NumberValueSchema,
  DateValueSchema,
  DateTimeValueSchema,
  QuantityValueSchema,
])

export const IntervalValueSchema = z
  .object({
    type: z.literal('interval'),
    lower: IntervalBoundSchema,
    upper: IntervalBoundSchema,
    lower_inclusive: z.boolean(),
    upper_inclusive: z.boolean(),
  })
  .strict()
  .superRefine((interval, context) => {
    if (interval.lower.type !== interval.upper.type) {
      context.addIssue({ code: 'custom', message: 'Interval bound types must match' })
      return
    }
    if (
      interval.lower.type === 'quantity' &&
      interval.upper.type === 'quantity' &&
      interval.lower.unit !== interval.upper.unit
    ) {
      context.addIssue({ code: 'custom', message: 'Interval quantity units must match' })
      return
    }
    if (compareIntervalBounds(interval.lower, interval.upper) > 0) {
      context.addIssue({ code: 'custom', message: 'Interval lower bound exceeds upper bound' })
    }
  })

export const DecisionStructuredValueSchema = z
  .object({
    type: z.literal('structured'),
    schema_id: z.literal('decision.v1'),
    fields: z
      .object({
        summary: z.string().min(1).max(8192),
        target: ObjectRefSchema.optional(),
        outcome: z.string().min(1).max(2048).optional(),
      })
      .strict(),
  })
  .strict()

export const CommitmentStructuredValueSchema = z
  .object({
    type: z.literal('structured'),
    schema_id: z.literal('commitment.v1'),
    fields: z
      .object({
        action: z.string().min(1).max(2048),
        beneficiary: ObjectRefSchema.optional(),
        due_at: AtomicInstantSchema.optional(),
      })
      .strict(),
  })
  .strict()

export const PreferenceStructuredValueSchema = z
  .object({
    type: z.literal('structured'),
    schema_id: z.literal('preference.v1'),
    fields: z
      .object({
        dimension: z.enum(['terminology', 'scheduling', 'communication']),
        preference: z.string().min(1).max(2048),
      })
      .strict(),
  })
  .strict()

export const SaraWorkingNoteStructuredValueSchema = z
  .object({
    type: z.literal('structured'),
    schema_id: z.literal('working_note.v1'),
    fields: z
      .object({
        note: z.string().min(1).max(8192).refine((value) => value.trim().length > 0),
        reason: z.string().min(1).max(2048).refine((value) => value.trim().length > 0),
        judgment: z.literal('working_method_only'),
      })
      .strict(),
  })
  .strict()

export const WeeklyAvailabilityStructuredValueSchema = z
  .object({
    type: z.literal('structured'),
    schema_id: z.literal('weekly_availability.v1'),
    fields: z
      .object({
        timezone: z.string().min(1).max(64),
        windows: z
          .array(
            z
              .object({
                day: z.enum([
                  'monday',
                  'tuesday',
                  'wednesday',
                  'thursday',
                  'friday',
                  'saturday',
                  'sunday',
                ]),
                start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
                end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
              })
              .strict()
              .refine(
                (window) => window.start < window.end,
                'Availability window start must precede end'
              )
          )
          .min(1)
          .max(14),
      })
      .strict(),
  })
  .strict()

export const RelationshipStructuredValueSchema = z
  .object({
    type: z.literal('structured'),
    schema_id: z.literal('relationship.v1'),
    fields: z
      .object({
        target: ObjectRefSchema,
        relation_type: z.enum([
          'responsible_for',
          'related_to',
          'owned_by',
          'discussed_in',
          'blocks',
          'depends_on',
        ]),
      })
      .strict(),
  })
  .strict()

export const SourceLiteralStructuredValueSchema = z
  .object({
    type: z.literal('structured'),
    schema_id: z.literal('source_literal.v1'),
    fields: z.object({ quote: z.string().min(1) }).strict(),
  })
  .strict()

export const StructuredValueSchema = z.discriminatedUnion('schema_id', [
  DecisionStructuredValueSchema,
  CommitmentStructuredValueSchema,
  PreferenceStructuredValueSchema,
  SaraWorkingNoteStructuredValueSchema,
  WeeklyAvailabilityStructuredValueSchema,
  RelationshipStructuredValueSchema,
  SourceLiteralStructuredValueSchema,
])

export const TypedValueSchema = z.discriminatedUnion('type', [
  StringValueSchema,
  NumberValueSchema,
  BooleanValueSchema,
  DateValueSchema,
  DateTimeValueSchema,
  EnumValueSchema,
  ObjectRefValueSchema,
  QuantityValueSchema,
  IntervalValueSchema,
  StructuredValueSchema,
])
export type TypedValue = z.infer<typeof TypedValueSchema>

export const EmptyQualifierSetSchema = z
  .object({
    schema_id: z.literal('empty.v1'),
    schema_version: z.literal(1),
    fields: z.object({}).strict(),
  })
  .strict()

/** Free statement metadata; source provenance belongs to evidence, never to this meaning. */
export const StatementQualifierSetSchema = z
  .object({
    schema_id: z.literal('statement.v1'),
    schema_version: z.literal(1),
    fields: z.object({
      concept: z.string().trim().min(1).max(60).optional(),
      speaker: z.literal('sara').optional(),
      subject_candidates: z.array(z.object({ object_id: z.string().uuid(), name: z.string().min(1),
        reason: z.enum(['recent_interaction', 'relation']), last_interaction_at: z.string().nullable().optional(),
        signal_present: z.boolean().optional() }).strict()).max(3).optional(),
      subject_unresolved: z.object({
        kind: z.enum(['contact', 'company', 'initiative']),
        name: z.string().trim().min(1),
        candidate_count: z.number().int().nonnegative().optional(),
      }).strict().optional(),
      subject_resolution_error: z.object({
        code: z.literal('SUBJECT_LOOKUP_FAILED'),
        kind: z.enum(['contact', 'company', 'initiative']),
        cause_code: z.string().regex(/^[0-9A-Z]{5}$/).optional(),
      }).strict().optional(),
    }).strict(),
  }).strict()

export const ProposalQualifierSetSchema = z
  .object({
    schema_id: z.literal('proposal.v1'),
    schema_version: z.literal(1),
    fields: z
      .object({
        proposer: ObjectRefSchema.optional(),
        decision_maker: ObjectRefSchema.optional(),
      })
      .strict(),
  })
  .strict()

export const ActionQualifierSetSchema = z
  .object({
    schema_id: z.literal('action.v1'),
    schema_version: z.literal(1),
    fields: z
      .object({
        assignee: ObjectRefSchema.optional(),
        due_at: AtomicInstantSchema.optional(),
      })
      .strict(),
  })
  .strict()

export const PreferenceQualifierSetSchema = z
  .object({
    schema_id: z.literal('preference.v1'),
    schema_version: z.literal(1),
    fields: z
      .object({
        dimension: z.enum(['terminology', 'scheduling', 'communication']),
      })
      .strict(),
  })
  .strict()

export const RelationshipQualifierSetSchema = z
  .object({
    schema_id: z.literal('relationship.v1'),
    schema_version: z.literal(1),
    fields: z
      .object({
        role: z.enum([
          'owner',
          'decision_maker',
          'participant',
          'responsible_party',
          'related_party',
        ]),
        direction: z.enum(['directed', 'symmetric']).default('directed'),
      })
      .strict(),
  })
  .strict()

/**
 * Who a `person.*` statement is ABOUT (owner decision
 *). Person knowledge extracted from a mail stays bound to the email
 * thread — the subject of the unit is the thread, and changing that would remove the unit from
 * the pages that reach it — so the person the statement describes has to travel as a qualifier
 * instead. Without it a contact page cannot tell a fact about the contact from a fact about
 * somebody the contact merely mentioned, which is exactly what the owner measured.
 *
 * `binding` says how the producer knew: `author` (the statement is about the person who wrote
 * the basis), `participant` (about exactly one other listed participant), `named_unbound` (about
 * a person the model named who is NOT a listed participant — recorded as a name, never resolved
 * to a contact, never guessed).
 *
 * `subject_object_ref_id` is the canonical contact `object_ref` id when the producer resolved
 * exactly one; `subject_name` is the display name or address AS EXTRACTED. Both optional because
 * a producer that resolved neither must still be able to say honestly what it does know; a
 * consumer that finds neither treats the unit as it did before this schema existed.
 */
export const ContactSubjectQualifierSetSchema = z
  .object({
    schema_id: z.literal('person_subject.v1'),
    schema_version: z.literal(1),
    fields: z
      .object({
        binding: z.enum(['author', 'participant', 'named_unbound']),
        subject_object_ref_id: z.string().uuid().optional(),
        subject_name: z.string().trim().min(1).max(200).optional(),
      })
      .strict(),
  })
  .strict()

export const DevStatementQualifierSetSchema = z
  .object({
    schema_id: z.literal('dev_statement.v1'),
    schema_version: z.literal(1),
    fields: z
      .object({
        kind: z.enum(['decision', 'note', 'rolenote', 'issue', 'fix', 'attempt', 'acceptance', 'stoerung', 'research', 'regression', 'correction']),
        author: z.string().min(1).max(80),
        author_kind: z.enum(['owner', 'agent']),
        event_id: z.string().regex(/^evt_[0-9a-f]{20,32}$/),
        occurred_at: AtomicInstantSchema,
        card: z.string().regex(/^\d{1,3}(\.\d{1,3})+$/).optional(),
        cards: z.array(z.string().regex(/^\d{1,3}(\.\d{1,3})+$/)).max(32).optional(),
        topics: z.array(z.string().min(1).max(60)).max(16).optional(),
        paths: z.array(z.string().min(1).max(512)).max(32).optional(),
        issue_id: z.string().min(1).max(40).optional(),
        rule_key: z.string().min(1).max(200).optional(),
        outcome: z.enum(['worked', 'failed', 'partial']).optional(),
        is_test: z.boolean().optional(),
        withdrawn: z.boolean().optional(),
        truncated: z.boolean().optional(),
        part_number: z.number().int().positive().optional(),
        part_count: z.number().int().positive().optional(),
        full_text_ref: z.string().min(1).max(512).optional(),
        supersedes_unit_ids: z.array(z.string().uuid()).max(16).optional(),
        supersede_reason: z.string().min(1).max(2048).optional(),
        author_form: z.enum(['typed', 'quoted']).optional(),
        source_ref: z.string().max(200).regex(/^plan\/points\/\d{1,3}(?:\.\d{1,3})+\.md:[1-9]\d*@[0-9a-f]{10}$/).optional(),
      })
      .strict(),
  })
  .strict()

export const CHAT_MEMORY_AGREEMENT_PRODUCER = 'chat-memory-agreement-v1'

export const agreementQualifierSchema = z.object({
  schema_id: z.literal('agreement.v1'),
  schema_version: z.literal(1),
  fields: z.object({
    confirmation: z.enum(['confirmed', 'confirmed_restricted', 'unconfirmed']),
    confirmed_by_class: z.enum(['owner', 'owner_attributed', 'owner_delegate', 'agent', 'machine', 'self', 'tool']),
  }).strict(),
}).strict()

export const TypedQualifierSetSchema = z.discriminatedUnion('schema_id', [
  EmptyQualifierSetSchema,
  StatementQualifierSetSchema,
  ProposalQualifierSetSchema,
  ActionQualifierSetSchema,
  PreferenceQualifierSetSchema,
  RelationshipQualifierSetSchema,
  ContactSubjectQualifierSetSchema,
  DevStatementQualifierSetSchema,
  agreementQualifierSchema,
])
export type TypedQualifierSet = z.infer<typeof TypedQualifierSetSchema>

export const REGISTERED_CONDITION_PREDICATES = [
  'condition.confirmed',
  'date.reached',
  'event.occurred',
  'object.exists',
  'object.status',
] as const
export const ConditionComparatorSchema = z.enum([
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'in_interval',
])

export type ConditionExpression =
  | {
      type: 'predicate'
      label_or_event: (typeof REGISTERED_CONDITION_PREDICATES)[number]
      subject?: ObjectRef
      comparator: z.infer<typeof ConditionComparatorSchema>
      operand: TypedValue
    }
  | { type: 'all_of'; conditions: ConditionExpression[] }
  | { type: 'any_of'; conditions: ConditionExpression[] }
  | { type: 'not'; condition: ConditionExpression }

export const ConditionExpressionSchema: z.ZodType<ConditionExpression> = z.lazy(() =>
  z.discriminatedUnion('type', [
    z
      .object({
        type: z.literal('predicate'),
        label_or_event: z.enum(REGISTERED_CONDITION_PREDICATES),
        subject: ObjectRefSchema.optional(),
        comparator: ConditionComparatorSchema,
        operand: TypedValueSchema,
      })
      .strict(),
    z
      .object({
        type: z.literal('all_of'),
        conditions: z.array(ConditionExpressionSchema).min(2).max(8),
      })
      .strict(),
    z
      .object({
        type: z.literal('any_of'),
        conditions: z.array(ConditionExpressionSchema).min(2).max(8),
      })
      .strict(),
    z.object({ type: z.literal('not'), condition: ConditionExpressionSchema }).strict(),
  ])
)

export const BoundedConditionExpressionSchema = ConditionExpressionSchema.superRefine(
  (condition, context) => {
    const bounds = conditionBounds(condition)
    if (bounds.depth > 3) {
      context.addIssue({ code: 'custom', message: 'Condition nesting exceeds three levels' })
    }
    if (bounds.leaves > 8) {
      context.addIssue({ code: 'custom', message: 'Condition exceeds eight leaf predicates' })
    }
  }
)

export const TimeIntervalSchema = z
  .object({
    from: AtomicInstantSchema.optional(),
    until: AtomicInstantSchema.optional(),
  })
  .strict()
  .refine(
    (interval) => !interval.from || !interval.until || interval.from <= interval.until,
    'Valid-time start must not exceed end'
  )

export const LabelRefSchema = z
  .object({ key: AtomicTokenSchema, version: AtomicVersionSchema })
  .strict()
export type LabelRef = z.infer<typeof LabelRefSchema>

export const AssertionMeaningSchema = z
  .object({
    subject: ObjectRefSchema,
    label: LabelRefSchema,
    unit_type: UnitTypeSchema,
    value: TypedValueSchema,
    qualifiers: TypedQualifierSetSchema,
    assertion_group_id: z.string().uuid().optional(),
    condition: BoundedConditionExpressionSchema.optional(),
    observed_at: AtomicInstantSchema.optional(),
    valid_time: TimeIntervalSchema.optional(),
  })
  .strict()
export type AssertionMeaning = z.infer<typeof AssertionMeaningSchema>

export const EvidenceRoleSchema = z.enum([
  'supporting',
  'contradicting',
  'contextual',
  'independent_confirmation',
  'visual_confirmation',
])
export type EvidenceRole = z.infer<typeof EvidenceRoleSchema>

export const PageRegionSchema = z
  .object({
    x: z.number().min(0),
    y: z.number().min(0),
    width: z.number().positive(),
    height: z.number().positive(),
    coordinate_space: z.enum(['pixels', 'normalized']),
  })
  .strict()
  .superRefine((region, context) => {
    if (
      region.coordinate_space === 'normalized' &&
      (region.x > 1 ||
        region.y > 1 ||
        region.width > 1 ||
        region.height > 1 ||
        region.x + region.width > 1 ||
        region.y + region.height > 1)
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Normalized page region must remain within the page',
      })
    }
  })

const FieldPathSchema = z.array(AtomicTokenSchema).min(1).max(16)

export const EvidenceLocatorSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('whole_object') }).strict(),
  z.object({ type: z.literal('structured_field'), field_path: FieldPathSchema }).strict(),
  z
    .object({
      type: z.literal('text_span'),
      segment_ref: ObjectRefSchema,
      start_offset: z.number().int().min(0),
      end_offset: z.number().int().positive(),
    })
    .strict()
    .refine(
      (locator) => locator.start_offset < locator.end_offset,
      'Text span start must precede end'
    ),
  z
    .object({
      type: z.literal('document_page'),
      page_ref: ObjectRefSchema,
      region: PageRegionSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('table_cell'),
      table_ref: ObjectRefSchema,
      row_key: z.string().min(1).max(256),
      column_key: z.string().min(1).max(256),
    })
    .strict(),
  z.object({ type: z.literal('event_record'), event_ref: ObjectRefSchema }).strict(),
  z
    .object({
      type: z.literal('tool_artifact'),
      artifact_ref: ObjectRefSchema,
      result_path: FieldPathSchema.optional(),
    })
    .strict(),
])
export type EvidenceLocator = z.infer<typeof EvidenceLocatorSchema>

export const VisibilityScopeSchema = z.enum(['scope', 'tenant', 'restricted', 'audit_only'])
export const SensitivityClassSchema = z.enum(['normal', 'sensitive', 'restricted'])
export const TrustTierSchema = z.enum([
  'system',
  'first_party',
  'tenant_internal',
  'connected_provider',
  'external',
  'untrusted',
  'malicious_suspected',
])
export const AllowedUseSchema = z.enum([
  'candidate_generation',
  'context',
  'retrieval',
  'projection',
  'memory',
  'audit',
  'export',
  'model_exposure',
])

/** Evidence metadata never participates in assertion meaning or evidence identity. */
export const AtomicEvidenceProvenanceSchema = z.object({
  // `agent`: a chat message of the sender classes agent or owner_delegate, never the owner.
  source: z.enum(['owner', 'mail', 'document', 'web', 'record', 'tool', 'sara', 'agent']),
  /** Server-set sender of a chat source that does not speak for the owner, with the agent role. */
  sender: z.object({
    class: z.enum(['owner', 'owner_attributed', 'owner_delegate', 'agent', 'machine', 'self', 'tool']),
    role: z.string().min(1).max(80).optional(),
  }).strict().optional(),
  object_type: ObjectTypeSchema.optional(),
  form: z.enum(['literal', 'summarized', 'inferred']),
  origin: z.enum(['chat', 'background_run', 'proactive_wake', 'mail_pipeline', 'document_pipeline', 'owner_form', 'user_action']),
  field_key: z.enum(['owner_importance_text', 'wiki_owner_fact']).optional(),
  saved_at: AtomicInstantSchema.optional(),
}).strict().refine(value => value.origin !== 'owner_form' ||
  (value.source === 'owner' && value.form === 'literal' && value.object_type === 'owner_form_input' &&
    (value.field_key === 'owner_importance_text' || value.field_key === 'wiki_owner_fact') && value.saved_at !== undefined), {
  message: 'Owner form provenance requires its owner, field and saved-at identity.',
}).refine(value => value.origin !== 'user_action' || (value.source === 'owner' && value.form === 'literal'), {
  message: 'User action provenance requires literal owner evidence.',
}).refine(value => value.source !== 'record' || value.object_type !== undefined, {
  path: ['object_type'], message: 'Record provenance requires its source object type.',
})
export type AtomicEvidenceProvenance = z.infer<typeof AtomicEvidenceProvenanceSchema>

export const AtomicEvidenceRefV1Schema = z
  .object({
    object: ObjectRefSchema,
    provenance: AtomicEvidenceProvenanceSchema.optional(),
    quote: z.string().min(1).optional(),
    source_version: z.string().min(1).max(256).optional(),
    source_hash: AtomicHashSchema.optional(),
    locator: EvidenceLocatorSchema,
    role: EvidenceRoleSchema,
    observed_at: AtomicInstantSchema.optional(),
    visibility_scope: VisibilityScopeSchema,
    sensitivity: SensitivityClassSchema,
    trust_tier: TrustTierSchema,
    allowed_use: z.array(AllowedUseSchema).min(1).max(8),
  })
  .strict()
  .superRefine((evidence, context) => {
    if (evidence.object.object_type === 'owner_form_input' && evidence.provenance?.origin !== 'owner_form') {
      context.addIssue({ code: 'custom', message: 'Owner form sources require explicit owner_form provenance.' })
    }
    if (evidence.role === 'visual_confirmation' && evidence.locator.type !== 'document_page') {
      context.addIssue({
        code: 'custom',
        message: 'Visual confirmation requires a document-page locator',
      })
    }
  })
export type AtomicEvidenceRefV1 = z.infer<typeof AtomicEvidenceRefV1Schema>

export const CandidateStateSchema = z.enum([
  'pending',
  'needs_review',
  'accepted',
  'rejected',
  'abstained',
  'expired',
  'superseded',
])
export type CandidateState = z.infer<typeof CandidateStateSchema>

export const SupportStateSchema = z.enum([
  'supported',
  'partially_supported',
  'unknown',
  'contradicted',
  'not_supported',
])
export type SupportState = z.infer<typeof SupportStateSchema>

export const SourceClassSchema = z.enum([
  'canonical_source',
  'coreengine_result',
  'user_explicit',
  'user_confirmed',
  'user_attributed',
  'provider_structured',
  'tenant_internal_structured',
  'source_explicit',
  'corroborated_observation',
  'model_inferred',
  'heuristic_signal',
  'legacy_compatibility',
])
export type SourceClass = z.infer<typeof SourceClassSchema>

export const FreshnessStateSchema = z.enum([
  'current',
  'stale',
  'expired',
  'retracted',
  'deleted',
  'unknown',
])
export type FreshnessState = z.infer<typeof FreshnessStateSchema>

export const ConfirmationStateSchema = z.enum([
  'unreviewed',
  'system_confirmed',
  'user_confirmed',
  'user_rejected',
  'review_required',
])
export type ConfirmationState = z.infer<typeof ConfirmationStateSchema>

export const TemporalApplicabilitySchema = z.enum([
  'current',
  'future',
  'past',
  'conditional_pending',
  'condition_satisfied',
  'condition_failed',
  'expired',
  'unknown',
])
export type TemporalApplicability = z.infer<typeof TemporalApplicabilitySchema>

export const ConfidenceValueSchema = z
  .object({
    kind: z.enum([
      'deterministic',
      'calibrated_probability',
      'model_self_assessment',
      'ranking_only',
      'heuristic',
    ]),
    value: z.number().min(0).max(1).optional(),
    calibration_ref: z.string().min(1).max(256).optional(),
  })
  .strict()
  .superRefine((confidence, context) => {
    if (
      confidence.kind === 'calibrated_probability' &&
      (!confidence.calibration_ref || confidence.value === undefined)
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Calibrated probability requires a score and calibration reference',
      })
    }
    if (confidence.kind !== 'calibrated_probability' && confidence.calibration_ref) {
      context.addIssue({
        code: 'custom',
        message: 'Only calibrated probability may carry a calibration reference',
      })
    }
  })
export type ConfidenceValue = z.infer<typeof ConfidenceValueSchema>

export const AbstentionReasonSchema = z.enum([
  'unknown_label',
  'ambiguous_subject',
  'ambiguous_scope',
  'invalid_ref',
  'invalid_value',
  'invalid_qualifier',
  'invalid_condition',
  'evidence_missing',
  'evidence_stale',
  'evidence_locator_invalid',
  'coverage_insufficient',
  'source_blocked',
  'authority_tied',
  'confirmation_required',
  'sensitivity_review_required',
  'condition_unknown',
  'terminal_fence_missing',
  'cancelled_origin',
  'policy_denied',
  'canonical_state_uncertain',
])
export type AbstentionReason = z.infer<typeof AbstentionReasonSchema>

export const CandidateReasonCodeSchema = z.enum([
  'memory_pass_commit',
  'canonical_projection',
  'explicit_source_statement',
  'model_extraction',
  'deterministic_extraction',
  'memory_firewall_promotion',
  'dossier_claim_adapter',
])

export const LimitationSchema = z
  .object({
    code: z.enum([
      'coverage_partial',
      'source_stale',
      'source_unavailable',
      'visual_not_verified',
      'identity_ambiguous',
      'date_uncertain',
      'authority_unresolved',
      'condition_pending',
      'policy_restricted',
    ]),
    detail: z.string().min(1).max(2048).optional(),
  })
  .strict()

export const ProducerIdentitySchema = z
  .object({
    kind: z.enum([
      'deterministic',
      'model',
      'extractor',
      'user',
      'coreengine',
      'memory_firewall',
      'dossier_adapter',
    ]),
    key: AtomicTokenSchema,
    version: z.string().min(1).max(128),
    model_provider: AtomicTokenSchema.optional(),
    model_name: z.string().min(1).max(128).optional(),
    prompt_version: z.string().min(1).max(128).optional(),
  })
  .strict()
  .superRefine((origin, context) => {
    if (
      origin.kind === 'model' &&
      (!origin.model_provider || !origin.model_name || !origin.prompt_version)
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Model producers require provider, model, and prompt versions',
      })
    }
  })
export type ProducerIdentity = z.infer<typeof ProducerIdentitySchema>

export const AtomicUnitCandidateV1Schema = z
  .object({
    id: z.string().uuid(),
    tenant_id: z.string().uuid(),
    state: CandidateStateSchema.default('pending'),
    meaning: AssertionMeaningSchema,
    scopes: ScopeSetSchema,
    source_refs: z.array(AtomicEvidenceRefV1Schema).min(1).max(64),
    evidence_refs: z.array(AtomicEvidenceRefV1Schema).max(64),
    contradiction_refs: z.array(AtomicEvidenceRefV1Schema).max(64),
    proposed_support: SupportStateSchema,
    confidence: ConfidenceValueSchema,
    persistence_intent: z.enum([
      'ephemeral',
      'run_scoped',
      'thread_scoped',
      'object_scoped',
      'cross_scope_candidate',
    ]),
    origin: ProducerIdentitySchema,
    origin_run: ObjectRefSchema.optional(),
    origin_turn: ObjectRefSchema.optional(),
    terminal_artifact: ObjectRefSchema.optional(),
    semantic_fingerprint: AtomicHashSchema,
    idempotency_key: z.string().min(1).max(512),
    reason_code: CandidateReasonCodeSchema,
    limitations: z.array(LimitationSchema).max(32),
  })
  .strict()
export type AtomicUnitCandidateV1 = z.infer<typeof AtomicUnitCandidateV1Schema>

export type CardinalityPolicy =
  | { kind: 'single_current'; key: string }
  | { kind: 'multi_current'; dimensions: readonly string[]; max_members?: number }
  | { kind: 'historical_event' }

export type ConflictStrategy = 'supersede_by_authority_and_time' | 'coexist' | 'require_resolution'
export type CanonicalStateRole =
  | 'canonical_current'
  | 'proposed_change'
  | 'observation_only'
  | 'no_canonical_mapping'

export interface EvidencePolicy {
  readonly id: string
  readonly version: number
  readonly minimum_supporting: number
  readonly allowed_locator_types: readonly EvidenceLocator['type'][]
  readonly required_roles?: readonly EvidenceRole[]
  readonly require_current_source: boolean
  readonly require_independent_lineages: number
  readonly require_visual_inspection: boolean
}

export interface LabelDefinition {
  readonly key: string
  readonly version: number
  readonly status: 'draft' | 'active' | 'deprecated' | 'retired'
  readonly allowed_subject_types: readonly ObjectType[]
  readonly allowed_scope_classes: readonly ScopeClass[]
  readonly allowed_unit_types: readonly UnitType[]
  readonly value_schema_id: string
  readonly value_schema: z.ZodType<TypedValue>
  readonly qualifier_schema_id: string
  readonly qualifier_schema: z.ZodType<TypedQualifierSet>
  readonly condition_policy: 'prohibited' | 'allowed' | 'required'
  readonly cardinality: CardinalityPolicy
  readonly conflict_strategy: ConflictStrategy
  readonly persistence_policy: 'virtual_only' | 'ephemeral' | 'scoped' | 'memory_firewall'
  readonly evidence_policy: EvidencePolicy
  readonly authority_policy_id: string
  readonly canonical_state_role: CanonicalStateRole
  readonly sensitivity: z.infer<typeof SensitivityClassSchema>
  readonly renderer_id: string
}

export interface AuthorityPolicy {
  readonly id: string
  readonly version: number
  readonly allowed_source_classes: readonly SourceClass[]
  readonly decisive_source_classes: readonly SourceClass[]
  readonly canonical_state_role: CanonicalStateRole
  readonly confirmation_policy: 'none' | 'competent_actor' | 'memory_firewall' | 'human_review'
  readonly tie_outcome: 'contested' | 'needs_review' | 'abstain'
}

export interface AuthorityInput {
  readonly source_classes: readonly SourceClass[]
  readonly freshness: readonly FreshnessState[]
  readonly confirmation: ConfirmationState
  readonly temporal_applicability: TemporalApplicability
  readonly actor_competent: boolean
  readonly policy_gate_satisfied?: boolean
  readonly authority_tied?: boolean
  readonly canonical_state_current?: boolean
}

export interface AuthorityDecision {
  readonly decision: 'activate' | 'activate_conditional' | 'reject' | 'abstain' | 'needs_review'
  readonly head_action:
    | 'select'
    | 'preserve'
    | 'supersede'
    | 'coexist'
    | 'contest'
    | 'historical_only'
    | 'none'
  readonly reason_codes: readonly AbstentionReason[]
  readonly authority_policy_id: string
  readonly authority_policy_version: number
}

export function objectRefAddress(ref: ObjectRef): string {
  return `${ref.tenant_id}:${ref.object_type}:${ref.object_id}:${ref.source_system ?? ''}`
}

export function evidenceRefAddress(ref: AtomicEvidenceRefV1): string {
  return `${objectRefAddress(ref.object)}:${ref.source_version ?? ''}:${ref.source_hash ?? ''}:${JSON.stringify(ref.locator)}`
}

function conditionBounds(
  condition: ConditionExpression,
  depth = 1
): { depth: number; leaves: number } {
  if (condition.type === 'predicate') return { depth, leaves: 1 }
  if (condition.type === 'not') return conditionBounds(condition.condition, depth + 1)
  return condition.conditions.reduce(
    (result, child) => {
      const childBounds = conditionBounds(child, depth + 1)
      return {
        depth: Math.max(result.depth, childBounds.depth),
        leaves: result.leaves + childBounds.leaves,
      }
    },
    { depth, leaves: 0 }
  )
}

function compareIntervalBounds(
  lower: z.infer<typeof IntervalBoundSchema>,
  upper: z.infer<typeof IntervalBoundSchema>
): number {
  if (lower.type === 'number' && upper.type === 'number') return lower.value - upper.value
  if (lower.type === 'date' && upper.type === 'date') return lower.value.localeCompare(upper.value)
  if (lower.type === 'datetime' && upper.type === 'datetime') {
    return Date.parse(lower.value) - Date.parse(upper.value)
  }
  if (lower.type === 'quantity' && upper.type === 'quantity') return lower.amount - upper.amount
  return 0
}

function isExactCalendarDate(value: string): boolean {
  const date = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}

function scopeRefMatchesClass(scope: { class: ScopeClass; ref: ObjectRef }): boolean {
  const expected: Record<ScopeClass, readonly ObjectType[]> = {
    message: ['chat_message', 'email_message'],
    turn: ['chat_turn'],
    thread: ['chat_thread', 'email_thread'],
    session: ['chat_session'],
    run: ['chat_run'],
    object: REGISTERED_OBJECT_TYPES.filter(
      (type) =>
        ![
          'chat_message',
          'chat_turn',
          'chat_thread',
          'chat_session',
          'chat_run',
          'user',
          'hat',
          'tenant',
        ].includes(type)
    ),
    user: ['user'],
    hat: ['hat'],
    tenant: ['tenant'],
  }
  return expected[scope.class].includes(scope.ref.object_type)
}
