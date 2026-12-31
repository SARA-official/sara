import { z } from 'zod'

/**
 * Vocabulary the email extractor may propose (extraction prompt v2, quality wave 2).
 *
 * The eight `email.*` labels carry the work state a mail asserts. The four `person.*` labels are
 * the shared person-knowledge vocabulary (registered for chat in Wave X, AtomicLabelRegistry):
 * who somebody IS, which is what a contact page has to answer first (owner decision
 * — identity frame, human layer, projects). Category names
 * mirror the chat extractor exactly so the two producers speak one grammar.
 */
export const EMAIL_SEMANTIC_CATEGORY_BY_LABEL = Object.freeze({
  'email.confirmed_decision': 'decision',
  'email.commitment': 'commitment',
  'email.project_fact': 'project_fact',
  'email.document_fact': 'document_fact',
  'email.requirement': 'requirement',
  'email.stated_constraint': 'constraint',
  'email.open_question': 'open_question',
  'email.pending_action': 'pending_action',
  'email.risk_or_blocker': 'risk',
  'email.correction': 'correction',
  'person.relation': 'person_relation',
  'person.attribute': 'person_attribute',
  'person.biography_event': 'person_biography_event',
  'person.style_note': 'person_style_note',
} as const)

export type EmailSemanticLabel = keyof typeof EMAIL_SEMANTIC_CATEGORY_BY_LABEL

export const EMAIL_PERSON_KNOWLEDGE_LABEL_KEYS = Object.freeze([
  'person.relation',
  'person.attribute',
  'person.biography_event',
  'person.style_note',
] as const)

export function isEmailContactKnowledgeLabel(labelKey: string): boolean {
  return (EMAIL_PERSON_KNOWLEDGE_LABEL_KEYS as readonly string[]).includes(labelKey)
}

const LabelSchema = z.enum(
  Object.keys(EMAIL_SEMANTIC_CATEGORY_BY_LABEL) as [EmailSemanticLabel, ...EmailSemanticLabel[]]
)
const CategorySchema = z.enum([
  'decision',
  'commitment',
  'requirement',
  'project_fact',
  'document_fact',
  'constraint',
  'open_question',
  'pending_action',
  'risk',
  'correction',
  'person_relation',
  'person_attribute',
  'person_biography_event',
  'person_style_note',
])
const AttributionSchema = z.enum([
  'sender_explicit',
  'quoted',
  'forwarded',
  'signature_or_footer',
  'third_party',
  'ambiguous',
])
/**
 * `unresolved` = the statement is about its author; the compiler binds the authoring participant.
 * `plausible` = about exactly one other supplied participant. `thread` = about a named person who
 * is NOT in the participant list; only person.* labels may use it, and the unit stays bound to the
 * email thread (owner decision: recorded on the thread rather than withheld).
 *
 * `subject_name` (extraction prompt v3) carries that named non-participant AS
 * THE MODEL NAMED THEM, so the about-subject reaches the unit as data instead of only as prose in
 * the summary. Optional on purpose: a required field would fail the WHOLE envelope — every
 * sibling proposal of that mail with it — over one missing string, and an entry the model did not
 * name still belongs on the page. A `thread` proposal without it lands in the same section, just
 * without a name in front of the statement.
 */
const SubjectSelectionSchema = z.discriminatedUnion('kind', [
  z
    .object({ kind: z.literal('company'), subject_name: z.string().trim().min(1).max(200) })
    .strict(),
  z.object({ kind: z.literal('unresolved') }).strict(),
  z
    .object({
      kind: z.literal('plausible'),
      candidate_indexes: z.array(z.number().int().nonnegative().safe()).min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal('thread'),
      subject_name: z.string().trim().min(1).max(200).optional(),
    })
    .strict(),
])

const ProposalDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

const ProposalSchema = z
  .object({
    basis_index: z.number().int().nonnegative().safe(),
    source_span: z
      .object({
        start: z.number().int().nonnegative().safe(),
        end: z.number().int().positive().safe(),
        quote: z.string().min(1),
      })
      .strict()
      .refine((span) => span.end > span.start)
      .optional(),
    category: z.unknown().optional(),
    label_key: LabelSchema,
    summary: z.string().trim().min(1).max(2_000),
    attribution: AttributionSchema,
    subject_selection: SubjectSelectionSchema,
    confidence: z.number().min(0).max(1),
    /**
     * Whole-day validity window for time-bound statements ("am Montag nicht verfügbar"),
     * resolved by the extractor from the basis's source time (owner review 2026-09-02, ledger
     * note au-timebound-validity-20260902). Both optional: an untimed statement carries none,
     * and an unresolvable reference must be omitted rather than guessed.
     */
    valid_from: ProposalDateSchema.nullish(),
    valid_until: ProposalDateSchema.nullish(),
    temporal_direction: z.enum(['past', 'future', 'none']).nullish(),
  })
  .strict()
  .superRefine((proposal, context) => {
    if (
      proposal.subject_selection.kind === 'thread' &&
      !isEmailContactKnowledgeLabel(proposal.label_key)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['subject_selection'],
        message: 'Thread selection is only valid for person knowledge',
      })
    }
    if (proposal.valid_from && proposal.valid_until && proposal.valid_from > proposal.valid_until) {
      context.addIssue({
        code: 'custom',
        path: ['valid_until'],
        message: 'Validity start must not exceed end',
      })
    }
  })
  .transform(({ valid_from, valid_until, temporal_direction, ...proposal }) => ({
    ...proposal,
    category: CategorySchema.parse(EMAIL_SEMANTIC_CATEGORY_BY_LABEL[proposal.label_key]),
    ...(valid_from != null ? { valid_from } : {}),
    ...(valid_until != null ? { valid_until } : {}),
    ...(temporal_direction != null ? { temporal_direction } : {}),
  }))

/** Mail assessment is separate from authored knowledge and never an Atomic Unit proposal. */
export const EmailMessageAssessmentSchema = z.object({
  important: z.boolean(),
  urgent: z.boolean(),
  reason: z.string().trim().min(1).transform((reason) => {
    if (reason.length <= 160) return reason
    // Reserve one character for the visible ellipsis. Never leave a partial final word.
    const prefix = reason.slice(0, 159)
    const boundary = /\s/.test(reason[159]!) ? prefix.length : prefix.search(/\s+\S*$/u)
    return `${prefix.slice(0, boundary < 0 ? 0 : boundary).trimEnd()}…`
  }).pipe(z.string().min(1).max(160)),
  needs_decision: z.boolean(),
  decision_question: z.string().trim().min(1).nullable(),
  due_at: z.string().datetime({ offset: true }).nullable(),
}).strict().refine((assessment) => !assessment.needs_decision || assessment.decision_question !== null)

export type EmailMessageAssessment = z.infer<typeof EmailMessageAssessmentSchema>
export type EmailMessageAssessmentResult =
  | { readonly status: 'complete'; readonly value: EmailMessageAssessment; readonly provider: string; readonly model: string }
  | { readonly status: 'unavailable'; readonly provider: string; readonly model: string }

/** One optional fact from the existing current-mail extraction, never a payment instruction. */
export const EmailPaymentFactSchema = z.object({
  kind: z.enum(['invoice', 'payment_request', 'payment_received', 'payment_failed', 'none']),
  amount_minor: z.number().int().safe().nullable(),
  currency: z.string().regex(/^[A-Z]{3}$/).refine((value) =>
    (Intl.supportedValuesOf('currency') as string[]).includes(value)).nullable(),
  due_at: z.string().date().nullable(),
  counterparty: z.string().trim().min(1).nullable(),
  reference: z.string().trim().min(1).nullable(),
}).strict()
export type EmailPaymentFact = z.infer<typeof EmailPaymentFactSchema>
export const NO_EMAIL_PAYMENT_FACT: EmailPaymentFact = Object.freeze({
  kind: 'none', amount_minor: null, currency: null, due_at: null, counterparty: null, reference: null,
})
export function parseEmailPaymentFact(value: unknown): EmailPaymentFact {
  const parsed = EmailPaymentFactSchema.safeParse(value)
  return parsed.success && parsed.data.kind !== 'none' ? parsed.data : NO_EMAIL_PAYMENT_FACT
}
export interface EmailPaymentExtraction {
  readonly fact: EmailPaymentFact
  readonly language: string | null
  /** Exact current-mail evidence already supplied to this extraction; never model-issued IDs. */
  readonly quote: string | null
}

export const EmailAtomicUnitSemanticEnvelopeSchema = z
  .object({
    abstain: z.boolean(),
    abstention_reason: z
      .string()
      .regex(/^[A-Z0-9_]{1,64}$/)
      .nullable(),
    proposals: z.array(ProposalSchema),
    // Parsed independently so an invalid optional contact candidate cannot discard AU facts.
    contact_fields: z.unknown().optional(),
    // Required by the mail prompt, parsed independently: missing/invalid must not discard facts.
    assessment: z.unknown().optional(),
    payment_fact: z.unknown().optional(),
    // Remains protected and never copied to errors or logs; unwrap provider text without rewriting it.
    unsupported_statements: z
      .array(
        z.union([
          z.string().trim().min(1),
          z
            .object({ text: z.string().refine((text) => text.trim().length > 0) })
            .passthrough()
            .transform(({ text }) => text),
        ])
      )
      .optional(),
  })
  .strict()
  .superRefine((envelope, context) => {
    if (envelope.abstain) {
      if (!envelope.abstention_reason) {
        context.addIssue({
          code: 'custom',
          path: ['abstention_reason'],
          message: 'Reason required',
        })
      }
      if (envelope.proposals.length !== 0) {
        context.addIssue({
          code: 'custom',
          path: ['proposals'],
          message: 'Abstention has no proposals',
        })
      }
      return
    }
    if (envelope.abstention_reason !== null) {
      context.addIssue({
        code: 'custom',
        path: ['abstention_reason'],
        message: 'Reason must be null',
      })
    }
  })

export type EmailAtomicUnitSemanticEnvelope = z.infer<typeof EmailAtomicUnitSemanticEnvelopeSchema>
export type EmailAtomicUnitSemanticProposal = EmailAtomicUnitSemanticEnvelope['proposals'][number]

export function parseEmailAtomicUnitSemanticEnvelope(
  value: unknown,
  bounds: { readonly basisCount: number; readonly participantCount: number; readonly sourceFamily?: string }
):
  | { readonly ok: true; readonly envelope: EmailAtomicUnitSemanticEnvelope }
  | {
      readonly ok: false
      readonly code:
        | 'EMAIL_EXTRACTION_MODEL_OUTPUT_INVALID'
        | 'EMAIL_EXTRACTION_BASIS_INDEX_INVALID'
        | 'EMAIL_EXTRACTION_CONTACT_SELECTION_INVALID'
    } {
  if (bounds.sourceFamily && bounds.sourceFamily !== 'email_message' && value && typeof value === 'object' && ('assessment' in value || 'payment_fact' in value)) {
    return { ok: false, code: 'EMAIL_EXTRACTION_MODEL_OUTPUT_INVALID' }
  }
  // Known mail-model vocabulary slips; keep the same source-thread fallback without inventing
  // a participant binding. This is input normalization, not a wider label/subject contract.
  if (bounds.sourceFamily === 'email_message' && value && typeof value === 'object' && 'proposals' in value && Array.isArray(value.proposals)) {
    value = { ...value, proposals: value.proposals.map((proposal: unknown) => {
      if (!proposal || typeof proposal !== 'object') return proposal
      const p = proposal as Record<string, unknown>
      const selection = p.subject_selection as Record<string, unknown> | undefined
      return { ...p,
        ...(typeof p.label_key === 'string' && p.label_key.startsWith('email.') && selection?.kind === 'thread'
          ? { subject_selection: { kind: 'unresolved' } } : {}),
      }
    }) }
  }
  const parsed = EmailAtomicUnitSemanticEnvelopeSchema.safeParse(value)
  if (!parsed.success) return { ok: false, code: 'EMAIL_EXTRACTION_MODEL_OUTPUT_INVALID' }
  // A valid empty result means no eligible knowledge, not unreadable model output.
  // Keep the assessment/payment fact for the existing completed-abstention path.
  if (
    !parsed.data.abstain &&
    parsed.data.proposals.length === 0 &&
    !(Array.isArray(parsed.data.contact_fields) && parsed.data.contact_fields.length) &&
    !parsed.data.unsupported_statements?.length
  ) {
    return {
      ok: true,
      envelope: {
        ...parsed.data,
        abstain: true,
        abstention_reason: 'EMAIL_EXTRACTION_NO_ELIGIBLE_STATEMENT',
      },
    }
  }
  for (const proposal of parsed.data.proposals) {
    if (proposal.basis_index >= bounds.basisCount) {
      return { ok: false, code: 'EMAIL_EXTRACTION_BASIS_INDEX_INVALID' }
    }
    const selection = proposal.subject_selection
    if (
      selection.kind === 'plausible' &&
      selection.candidate_indexes.some((index) => index >= bounds.participantCount)
    ) {
      return { ok: false, code: 'EMAIL_EXTRACTION_CONTACT_SELECTION_INVALID' }
    }
  }
  return { ok: true, envelope: parsed.data }
}

/** Schema-only repair hints. Do not serialize Zod messages, input values, or unknown keys. */
export function emailAtomicUnitSchemaRepairFeedback(rawOutput: string): readonly {
  readonly code: string
  readonly path: readonly (string | number)[]
}[] {
  let value: unknown
  try {
    value = JSON.parse(rawOutput)
  } catch {
    return [{ code: 'invalid_json', path: [] }]
  }
  const parsed = EmailAtomicUnitSemanticEnvelopeSchema.safeParse(value)
  if (parsed.success) return [{ code: 'EMAIL_EXTRACTION_MODEL_OUTPUT_INVALID', path: [] }]
  return parsed.error.issues.map((issue) => ({
    code: issue.code,
    // These paths come only from this strict schema; unrecognized keys are deliberately omitted.
    path: issue.path.filter((part): part is string | number =>
      typeof part === 'string' || typeof part === 'number'
    ),
  }))
}
