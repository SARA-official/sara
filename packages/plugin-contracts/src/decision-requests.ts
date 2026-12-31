/**
 * The decision domain: a question someone must answer, the options they may choose, what the answer
 * unblocks, and when it stops being reasonable to wait.
 *
 * This exists because "waiting for a decision" is otherwise not a state anything can observe. A
 * `PENDING` written into a note by whoever is blocked is a sentence, not a system fact: nobody is
 * notified, nothing is unblocked when it is answered, and an abandoned wait is indistinguishable
 * from an ongoing one. A decision that lives here has a question, at least two options, at least one
 * target, and — when it blocks something — a time by which it must be answered.
 *
 * Two of the validation rules are load-bearing and worth stating plainly, because both encode a
 * failure that has actually happened rather than a preference:
 *
 * - **A single-option decision is an announcement.** If there is nothing to choose between, the
 *   thing being asked for is acknowledgement, and calling it a decision hides that no judgement was
 *   ever requested.
 * - **A blocking decision without a due time is an outage wearing a wait's clothes.** A frozen lane
 *   looks exactly like a finished one from outside. The deadline is what makes the difference
 *   observable, so it is required in the same breath as the block.
 *
 * Nothing here reads a clock or performs I/O; `nowMs` is a parameter so an expiry is testable at a
 * chosen instant.
 */

export interface DecisionOption {
  readonly id: string
  readonly label: string
  /** What choosing this option commits to. Optional, but the reason the option list is not a poll. */
  readonly consequence?: string
}

export type DecisionTargetKind = 'lane' | 'plan_item' | 'pull_request' | 'host' | 'session'

export interface DecisionTarget {
  readonly kind: DecisionTargetKind
  readonly ref: string
}

export interface DecisionRequest {
  readonly id: string
  readonly question: string
  readonly options: readonly DecisionOption[]
  /** What the decision is about. A decision that names nothing cannot be closed by anything. */
  readonly targets: readonly DecisionTarget[]
  /** What cannot proceed until this is answered. May be empty; if it is not, `dueAtMs` is required. */
  readonly blocks: readonly DecisionTarget[]
  readonly requestedBy: string
  readonly requestedAtMs: number
  readonly dueAtMs: number | null
}

export interface DecisionAnswer {
  readonly requestId: string
  readonly optionId: string
  readonly answeredBy: string
  readonly answeredAtMs: number
  readonly note?: string
}

export type DecisionState = 'open' | 'overdue' | 'answered'

const sameTarget = (left: DecisionTarget, right: DecisionTarget): boolean =>
  left.kind === right.kind && left.ref === right.ref

/**
 * Returns every reason the request may not be published, empty when it may.
 *
 * A list rather than a throw: a caller assembling a request wants all of the reasons at once, and a
 * form that reveals its objections one refusal at a time trains people to stop reading them.
 */
export const validateDecisionRequest = (request: DecisionRequest): readonly string[] => {
  const issues: string[] = []
  if (request.question.trim().length === 0) issues.push('question must not be empty')
  if (request.options.length < 2) {
    issues.push('a decision needs at least two options; one option is an announcement')
  }
  const optionIds = new Set(request.options.map((option) => option.id))
  if (optionIds.size !== request.options.length) issues.push('option ids must be unique')
  if (request.options.some((option) => option.label.trim().length === 0)) {
    issues.push('every option needs a label')
  }
  if (request.targets.length === 0) {
    issues.push('a decision needs at least one target; otherwise nothing is closed by answering it')
  }
  if (request.blocks.length > 0 && request.dueAtMs === null) {
    issues.push('a blocking decision needs a due time; an open block without one is an outage')
  }
  if (request.dueAtMs !== null && request.dueAtMs <= request.requestedAtMs) {
    issues.push('the due time must be after the request')
  }
  return issues
}

export type DecisionAnswerResult =
  | { readonly outcome: 'accepted'; readonly answer: DecisionAnswer }
  | { readonly outcome: 'unchanged'; readonly answer: DecisionAnswer }
  | { readonly outcome: 'refused'; readonly reason: 'UNKNOWN_OPTION' | 'ALREADY_ANSWERED' }

/**
 * Records an answer.
 *
 * Re-answering with the same option is `unchanged` rather than an error — a delivery that arrived
 * twice must not look like a contradiction. A *different* option is refused: changing a decision is
 * a new decision, with its own question and its own record, not an overwrite of the one people
 * already acted on.
 */
export const answerDecision = (
  request: DecisionRequest,
  existing: DecisionAnswer | null,
  answer: DecisionAnswer
): DecisionAnswerResult => {
  if (!request.options.some((option) => option.id === answer.optionId)) {
    return { outcome: 'refused', reason: 'UNKNOWN_OPTION' }
  }
  if (existing !== null) {
    return existing.optionId === answer.optionId
      ? { outcome: 'unchanged', answer: existing }
      : { outcome: 'refused', reason: 'ALREADY_ANSWERED' }
  }
  return { outcome: 'accepted', answer }
}

export const decisionState = (
  request: DecisionRequest,
  existing: DecisionAnswer | null,
  nowMs: number
): DecisionState => {
  if (existing !== null) return 'answered'
  if (request.dueAtMs !== null && nowMs >= request.dueAtMs) return 'overdue'
  return 'open'
}

/**
 * The unanswered decisions standing in the way of one target.
 *
 * This is the question the domain exists to make answerable — *"why is this not moving?"* — and it
 * is answered from the requests themselves rather than from whatever the blocked party wrote down.
 */
export const blockersFor = (
  requests: readonly DecisionRequest[],
  answers: ReadonlyMap<string, DecisionAnswer>,
  target: DecisionTarget
): readonly DecisionRequest[] =>
  requests.filter(
    (request) =>
      !answers.has(request.id) && request.blocks.some((blocked) => sameTarget(blocked, target))
  )
