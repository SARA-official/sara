import {
  answerDecision,
  validateDecisionRequest,
  type DecisionAnswer,
  type DecisionOption,
  type DecisionRequest,
  type DecisionTargetKind,
} from '@sara/plugin-contracts'

import type { StorageStatement, WorkItemStoragePort } from '../../work-items/src/store.js'

/**
 * D3 / PLG-L06 (partial): recorded decisions kept in the installation's own schema through the
 * storage capability, migration `sql/0004_dev_control_decisions.sql`.
 *
 * A record, not a request. `DecisionRequest` (`@sara/plugin-contracts`) models a question that is
 * still to be asked of someone -- at least two options, at least one target, a due time when it
 * blocks. What the owner records here is a decision as it stands: a title, the question or context
 * it answered (`DecisionRequest['question']`), its status and, once decided, the decision text.
 * The request's option/target validation is therefore not applied; nothing here invents options
 * or targets it was not given.
 *
 * One rule is taken from the contract as-is (`answerDecision`): **changing a decision is a new
 * decision, not an overwrite of the one people already acted on.** A `decided` record keeps its
 * decision text; the only move away from it is `superseded`, and a superseded record is final.
 * Re-sending the same state is `unchanged`, never an error.
 *
 * Writes are conditional on the revision they were computed from, as in the work-item store: a
 * concurrent writer makes the write refuse (`DecisionConflictError`) instead of overwriting.
 *
 * PLG-L06 (0.5.0, migration 0005): a decision may also be *asked* -- options (each with its
 * consequence) and recipients. Then it is a `DecisionRequest` and the contract applies as-is:
 * `validateDecisionRequest` decides whether it may be recorded (a question, at least two options
 * with labels and unique ids, at least one recipient as its target), and `answerDecision` decides
 * the answer (an unknown option is refused; the same option again is `unchanged`; a different one
 * is `ALREADY_ANSWERED`). A recipient is a contract target (`kind`, `ref` = `id`) plus a label to
 * show. Such a decision is decided only by answering it, never by writing a decision text.
 */
export const DECISION_STATUSES = ['proposed', 'decided', 'superseded'] as const
export type DecisionStatus = (typeof DECISION_STATUSES)[number]

export const DECISION_TARGET_KINDS: readonly DecisionTargetKind[] = [
  'lane',
  'plan_item',
  'pull_request',
  'host',
  'session',
]

/** Who is asked: a contract target (`kind`, `id` as its `ref`) plus the label a person reads. */
export interface DecisionRecipient {
  readonly kind: DecisionTargetKind
  readonly id: string
  readonly label: string
}

export const DECISION_MAX_OPTIONS = 4
export const DECISION_MAX_RECIPIENTS = 20

export interface DecisionRecord {
  readonly id: string
  readonly title: string
  /** The question or context the decision answers; may be empty. */
  readonly question: DecisionRequest['question']
  readonly status: DecisionStatus
  /** The decision text. Required once `decided`; kept when `superseded`. */
  readonly decision: string
  readonly decidedAtMs: number | null
  /** Optional reference to a dev-control work item this decision belongs to. */
  readonly workItemId: string | null
  /** The options to choose from (0.5.0); empty for a decision recorded as text. */
  readonly options: readonly DecisionOption[]
  readonly recipients: readonly DecisionRecipient[]
  /** The contract's answer once an option was chosen; null otherwise. */
  readonly answer: DecisionAnswer | null
  readonly createdAtMs: number
  readonly updatedAtMs: number
}

/** Untrusted handler input after parsing. `id` absent means "record a new decision". */
export interface DecisionInput {
  readonly id?: string
  readonly title: string
  readonly question: string
  readonly status: DecisionStatus
  readonly decision: string
  readonly decidedAtMs?: number
  readonly workItemId: string | null
  /** Absent keeps what is stored (an update); a new decision without them has none. */
  readonly options?: readonly DecisionOption[]
  readonly recipients?: readonly DecisionRecipient[]
}

export interface DecisionAnswerInput {
  readonly id: string
  readonly optionId: string
}

export type DecisionAnswerRefusal =
  | 'UNKNOWN_OPTION'
  | 'ALREADY_ANSWERED'
  | 'SUPERSEDED'
  | 'NOT_FOUND'

export type DecisionAnswerOutcome =
  | {
      readonly outcome: 'accepted' | 'unchanged'
      readonly decision: DecisionRecord
      readonly revision: number
    }
  | { readonly outcome: 'refused'; readonly reason: DecisionAnswerRefusal }

export interface DecisionStoreContext {
  readonly tenantId: string
  readonly newId: () => string
  readonly nowMs: () => number
}

export class DecisionConflictError extends Error {
  readonly name = 'DecisionConflictError'
}

export class DecisionTransitionError extends Error {
  readonly name = 'DecisionTransitionError'
}

export class DecisionStorageShapeError extends Error {
  readonly name = 'DecisionStorageShapeError'
}

export const DECISION_LIST_LIMIT = 1_000

const SELECT_ONE = `SELECT decision_id, revision::integer AS revision, record
  FROM dev_control_decision
 WHERE decision_id = $1`

const SELECT_ALL = `SELECT decision_id, revision::integer AS revision, record
  FROM dev_control_decision
 ORDER BY created_at DESC, decision_id`

// Options, recipients and the answer are repeated as columns (0005) so the database refuses an
// answer on a proposed decision and a half-recorded answer; the record stays what is read.
const INSERT = `INSERT INTO dev_control_decision (
  tenant_id, decision_id, revision, status, record, options, recipients,
  answer_option_id, answered_by, answered_at)
VALUES ($1, $2, 1, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7, $8, to_timestamp($9::double precision / 1000))
RETURNING revision::integer AS revision`

const UPDATE = `UPDATE dev_control_decision
   SET record = $4::jsonb, status = $3, revision = revision + 1, updated_at = now(),
       options = $5::jsonb, recipients = $6::jsonb, answer_option_id = $7, answered_by = $8,
       answered_at = to_timestamp($9::double precision / 1000)
 WHERE decision_id = $1 AND revision = $2
RETURNING revision::integer AS revision`

const columnsOf = (record: DecisionRecord): readonly (string | number | null)[] => [
  JSON.stringify(record.options),
  JSON.stringify(record.recipients),
  record.answer?.optionId ?? null,
  record.answer?.answeredBy ?? null,
  record.answer?.answeredAtMs ?? null,
]

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const boundedString = (value: unknown, maximum: number, allowEmpty = false): value is string =>
  typeof value === 'string' && value.length <= maximum && (allowEmpty || value.trim().length > 0)

const isStatus = (value: unknown): value is DecisionStatus =>
  DECISION_STATUSES.includes(value as DecisionStatus)

const isInstant = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/** Parses untrusted handler input into a decision input, or returns null. */
export const parseDecisionInput = (value: unknown): DecisionInput | null => {
  if (!isRecord(value)) return null
  if (value.id !== undefined && !boundedString(value.id, 200)) return null
  if (!boundedString(value.title, 500) || !isStatus(value.status)) return null
  const question = value.question ?? ''
  const decision = value.decision ?? ''
  if (!boundedString(question, 4000, true) || !boundedString(decision, 4000, true)) return null
  if (value.decidedAtMs !== undefined && !isInstant(value.decidedAtMs)) return null
  const workItemId = value.workItemId ?? null
  if (workItemId !== null && !boundedString(workItemId, 200)) return null
  if (value.status === 'decided' && decision.trim().length === 0) return null
  const options = value.options === undefined ? undefined : parseOptions(value.options)
  const recipients = value.recipients === undefined ? undefined : parseRecipients(value.recipients)
  if (options === null || recipients === null) return null
  return {
    ...(value.id === undefined ? {} : { id: value.id }),
    title: value.title.trim(),
    question: question.trim(),
    status: value.status,
    decision: decision.trim(),
    ...(value.decidedAtMs === undefined ? {} : { decidedAtMs: value.decidedAtMs }),
    workItemId,
    ...(options === undefined ? {} : { options }),
    ...(recipients === undefined ? {} : { recipients }),
  }
}

/** Options with trimmed labels; a missing id becomes its position (`o1`..). Shape only. */
const parseOptions = (value: unknown): DecisionOption[] | null => {
  if (!Array.isArray(value) || value.length > DECISION_MAX_OPTIONS) return null
  const options: DecisionOption[] = []
  for (const [index, option] of value.entries()) {
    if (!isRecord(option)) return null
    const id = option.id ?? `o${index + 1}`
    const consequence = option.consequence ?? ''
    if (!boundedString(id, 100) || !boundedString(option.label, 500, true)) return null
    if (!boundedString(consequence, 2000, true)) return null
    options.push({
      id: id.trim(),
      label: option.label.trim(),
      ...(consequence.trim().length === 0 ? {} : { consequence: consequence.trim() }),
    })
  }
  return options
}

const parseRecipients = (value: unknown): DecisionRecipient[] | null => {
  if (!Array.isArray(value) || value.length > DECISION_MAX_RECIPIENTS) return null
  const recipients: DecisionRecipient[] = []
  for (const recipient of value) {
    if (!isRecord(recipient)) return null
    const kind = recipient.kind as DecisionTargetKind
    if (!DECISION_TARGET_KINDS.includes(kind)) return null
    if (!boundedString(recipient.id, 200) || !boundedString(recipient.label, 200)) return null
    recipients.push({ kind, id: recipient.id.trim(), label: recipient.label.trim() })
  }
  return recipients
}

/** The record as the contract's `DecisionRequest`: recipients are its targets, nothing blocks. */
const requestOf = (record: DecisionRecord): DecisionRequest => ({
  id: record.id,
  question: record.question,
  options: record.options,
  targets: record.recipients.map((recipient) => ({ kind: recipient.kind, ref: recipient.id })),
  blocks: [],
  requestedBy: '',
  requestedAtMs: record.createdAtMs,
  dueAtMs: null,
})

/**
 * A record with options is a request: the contract's validation must pass, and it is open until
 * answered -- it cannot be written as `decided` with a text.
 */
const assertAskable = (record: DecisionRecord): void => {
  if (record.options.length === 0 && record.recipients.length === 0) return
  const issues = validateDecisionRequest(requestOf(record))
  if (issues.length > 0) throw new DecisionTransitionError(issues.join('; '))
  if (record.status === 'decided' && record.answer === null) {
    throw new DecisionTransitionError('a decision with options is decided by answering it')
  }
}

interface StoredDecision {
  readonly record: DecisionRecord
  readonly revision: number
}

const storedOf = (row: Readonly<Record<string, unknown>>): StoredDecision => {
  const { record, revision, decision_id: decisionId } = row
  if (
    typeof decisionId !== 'string' ||
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    !isRecord(record) ||
    record.id !== decisionId ||
    !isStatus(record.status) ||
    typeof record.title !== 'string'
  ) {
    throw new DecisionStorageShapeError('a stored decision does not have the expected shape')
  }
  // A 0.4.0 record predates options, recipients and answers: it has none of them.
  return {
    record: {
      ...(record as unknown as DecisionRecord),
      options: Array.isArray(record.options) ? (record.options as DecisionOption[]) : [],
      recipients: Array.isArray(record.recipients)
        ? (record.recipients as DecisionRecipient[])
        : [],
      answer: isRecord(record.answer) ? (record.answer as unknown as DecisionAnswer) : null,
    },
    revision,
  }
}

/**
 * The next record for `input` against `current`, or `'unchanged'`. Throws
 * `DecisionTransitionError` for a move the contract rules out.
 */
export const nextDecision = (
  current: DecisionRecord | null,
  input: DecisionInput,
  context: Pick<DecisionStoreContext, 'nowMs'> & { readonly id: string }
): DecisionRecord | 'unchanged' => {
  const now = context.nowMs()
  if (current === null) {
    return {
      id: context.id,
      title: input.title,
      question: input.question,
      status: input.status,
      decision: input.decision,
      decidedAtMs: input.status === 'proposed' ? null : (input.decidedAtMs ?? now),
      workItemId: input.workItemId,
      options: input.options ?? [],
      recipients: input.recipients ?? [],
      answer: null,
      createdAtMs: now,
      updatedAtMs: now,
    }
  }
  if (current.status === 'superseded') {
    if (input.status === 'superseded') return 'unchanged'
    throw new DecisionTransitionError('a superseded decision is final; record a new decision')
  }
  if (current.status === 'decided') {
    if (input.status === 'proposed') {
      throw new DecisionTransitionError('a decided decision cannot return to proposed')
    }
    if (input.decision.length > 0 && input.decision !== current.decision) {
      throw new DecisionTransitionError(
        'changing a decision is a new decision; supersede this one and record another'
      )
    }
    if (input.status === 'decided') return 'unchanged'
    return { ...current, status: 'superseded', updatedAtMs: now }
  }
  // proposed -> proposed | decided | superseded: the record is still open to edits.
  return {
    ...current,
    title: input.title,
    question: input.question,
    status: input.status,
    decision: input.decision,
    decidedAtMs: input.status === 'proposed' ? null : (input.decidedAtMs ?? now),
    workItemId: input.workItemId,
    options: input.options ?? current.options,
    recipients: input.recipients ?? current.recipients,
    updatedAtMs: now,
  }
}

export interface DecisionUpsertOutcome {
  readonly decision: DecisionRecord
  readonly revision: number
  readonly created: boolean
  readonly changed: boolean
}

export const upsertStoredDecision = async (
  storage: WorkItemStoragePort,
  context: DecisionStoreContext,
  input: DecisionInput
): Promise<DecisionUpsertOutcome> => {
  if (input.id === undefined) {
    const record = nextDecision(null, input, { nowMs: context.nowMs, id: context.newId() })
    if (record === 'unchanged')
      throw new DecisionStorageShapeError('a new decision cannot be unchanged')
    assertAskable(record)
    const written = await storage.transaction([insertOf(context.tenantId, record)])
    return {
      decision: record,
      revision: Number(written.statements[0]?.rows[0]?.revision ?? 1),
      created: true,
      changed: true,
    }
  }
  const found = await storage.query({ sql: SELECT_ONE, parameters: [input.id] })
  const existing = found.rows.map(storedOf)[0]
  if (existing === undefined) {
    throw new DecisionTransitionError(`decision ${input.id} does not exist`)
  }
  const next = nextDecision(existing.record, input, { nowMs: context.nowMs, id: input.id })
  if (next === 'unchanged') {
    return {
      decision: existing.record,
      revision: existing.revision,
      created: false,
      changed: false,
    }
  }
  assertAskable(next)
  const written = await storage.transaction([updateOf(next, existing.revision)])
  const updated = written.statements[0]
  if (updated === undefined || updated.row_count !== 1) {
    throw new DecisionConflictError(
      `decision ${next.id} changed since revision ${existing.revision}; nothing was written`
    )
  }
  return {
    decision: next,
    revision: Number(updated.rows[0]?.revision),
    created: false,
    changed: true,
  }
}

const insertOf = (tenantId: string, record: DecisionRecord): StorageStatement => ({
  sql: INSERT,
  parameters: [tenantId, record.id, record.status, JSON.stringify(record), ...columnsOf(record)],
})

const updateOf = (record: DecisionRecord, revision: number): StorageStatement => ({
  sql: UPDATE,
  parameters: [record.id, revision, record.status, JSON.stringify(record), ...columnsOf(record)],
})

/** Parses untrusted `decisions.answer` input, or returns null. */
export const parseDecisionAnswerInput = (value: unknown): DecisionAnswerInput | null => {
  if (!isRecord(value) || !boundedString(value.id, 200) || !boundedString(value.optionId, 100)) {
    return null
  }
  return { id: value.id, optionId: value.optionId }
}

/**
 * `decisions.answer`: chooses one option of an open decision, by the contract's `answerDecision`.
 * Accepted -> the record is `decided`, its decision text is the chosen option's label, and the
 * answer (option, who, when) is kept. A superseded decision is final; a decision decided as text
 * has already been answered.
 */
export const answerStoredDecision = async (
  storage: WorkItemStoragePort,
  context: Pick<DecisionStoreContext, 'nowMs'> & { readonly answeredBy: string },
  input: DecisionAnswerInput
): Promise<DecisionAnswerOutcome> => {
  const found = await storage.query({ sql: SELECT_ONE, parameters: [input.id] })
  const existing = found.rows.map(storedOf)[0]
  if (existing === undefined) return { outcome: 'refused', reason: 'NOT_FOUND' }
  const current = existing.record
  if (current.status === 'superseded') return { outcome: 'refused', reason: 'SUPERSEDED' }
  const now = context.nowMs()
  const result = answerDecision(requestOf(current), current.answer, {
    requestId: current.id,
    optionId: input.optionId,
    answeredBy: context.answeredBy,
    answeredAtMs: now,
  })
  if (result.outcome === 'refused') return { outcome: 'refused', reason: result.reason }
  if (result.outcome === 'unchanged') {
    return { outcome: 'unchanged', decision: current, revision: existing.revision }
  }
  if (current.status !== 'proposed') return { outcome: 'refused', reason: 'ALREADY_ANSWERED' }
  const chosen = current.options.find((option) => option.id === input.optionId)
  const next: DecisionRecord = {
    ...current,
    status: 'decided',
    decision: chosen?.label ?? input.optionId,
    decidedAtMs: now,
    answer: result.answer,
    updatedAtMs: now,
  }
  const written = await storage.transaction([updateOf(next, existing.revision)])
  const updated = written.statements[0]
  if (updated === undefined || updated.row_count !== 1) {
    throw new DecisionConflictError(
      `decision ${next.id} changed since revision ${existing.revision}; nothing was written`
    )
  }
  return { outcome: 'accepted', decision: next, revision: Number(updated.rows[0]?.revision) }
}

/** One stored decision by id, or null (PLG-L04: a fixed id makes asking idempotent). */
export const readStoredDecision = async (
  storage: WorkItemStoragePort,
  id: string
): Promise<DecisionRecord | null> => {
  const found = await storage.query({ sql: SELECT_ONE, parameters: [id] })
  return found.rows.map(storedOf)[0]?.record ?? null
}

export interface DecisionListOutcome {
  readonly decisions: readonly DecisionRecord[]
  readonly truncated: boolean
}

export const listStoredDecisions = async (
  storage: WorkItemStoragePort
): Promise<DecisionListOutcome> => {
  const found = await storage.query({ sql: SELECT_ALL, max_rows: DECISION_LIST_LIMIT })
  return { decisions: found.rows.map((row) => storedOf(row).record), truncated: found.truncated }
}
