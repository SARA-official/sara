import { z } from 'zod'

import { WORK_ORDER_CLOSED_STATES, WORK_ORDER_OUTCOMES } from './work-constants'

export * from './work-constants'

/**
 * Project management: Vorhaben ("project"), Themen ("topic"), Meilensteine ("milestone") and
 * Aufträge ("order"). An order is a task with an order number, so its drawer, comments, checks and
 * board keep using the task and board contracts. Everything here is served under `/api/work`.
 * Dates are ISO strings, ids are uuids.
 */

export const WORK_HARNESSES = ['sara', 'codex', 'claude', 'qwen', 'dsh'] as const
export type WorkHarness = (typeof WORK_HARNESSES)[number]

export interface WorkRef {
  id: string
  name: string
}

export interface WorkActor {
  kind: 'person' | 'employee'
  id: string
  name: string
  /** Employees only. */
  harness?: WorkHarness
}

export const WORK_ORDER_STATES = [
  'inbox',
  'open',
  'in_progress',
  'waiting',
  /** Bereit zur Abnahme: built and handed over, nobody checks yet. */
  'in_review',
  /** In Abnahme: an employee checks, see `checkedBy`. */
  'in_acceptance',
  /** Abgenommen by an employee; waits for the release by the owner. */
  'accepted',
  /** Fertig is `finished`. */
  ...WORK_ORDER_CLOSED_STATES,
] as const
export type WorkOrderState = (typeof WORK_ORDER_STATES)[number]

/** `closed` stands for everything that has ended; an accepted order that waits for the owner has not. */
export const WORK_ORDER_STATE_FILTERS = [...WORK_ORDER_STATES, 'closed'] as const

export interface WorkOrderReference {
  id: string
  number: string
  title: string
}

export interface WorkOrderRow {
  id: string
  /** Prefix of the project and running number, for example `SARA-12`. */
  number: string
  title: string
  state: WorkOrderState
  incident: boolean
  /** Stopped on purpose; nobody begins until somebody lets it go on. So are orders SARA wrote down in a chat. */
  held: boolean
  topic: WorkRef | null
  milestone: WorkRef | null
  assignee: WorkActor | null
  waitingOn: string | null
  /** Who has to answer, if that is a login or an employee. */
  waitingFor: WorkActor | null
  /** 1 at first; every return and every reopening begins the next run. */
  run: number
  /** Who accepts it right now (`in_acceptance`). */
  checkedBy: WorkActor | null
  /** Accepted orders only. `not_needed`: the setting said so when it was accepted. */
  ownerRelease: 'pending' | 'released' | 'not_needed' | null
  /** The employee who accepted it; null when the owner did so himself. */
  acceptedBy: WorkActor | null
  /** Who released it: the owner, or a guest he lets decide. */
  releasedBy: WorkActor | null
  checks: { met: number; total: number }
  tags: WorkRef[]
  /** Predecessors it still waits for. `afterRelease`: accepted already, only the release is missing. */
  blockedBy: (WorkOrderReference & { afterRelease: boolean })[]
  /** `replaced` only: the order that took it over. */
  successor: WorkOrderReference | null
  /** Its author took the proposal back; nobody had decided about it. */
  withdrawn: boolean
  updatedAt: string
  /** Only when the list is asked with `texts=1`: what a card of the Eingang shows of the order. */
  brief?: WorkOrderBrief
}

/** The same values the order itself reads under these names. */
export interface WorkOrderBrief {
  why: string | null
  what: string | null
  how: string | null
  origin: { note: string | null; cards: { id: string; title: string | null }[] }
  answer: { text: string; acceptedRecommendation: boolean; at: string } | null
  checks: { id: string; text: string }[]
}

export interface WorkCounts {
  inbox: number
  open: number
  inProgress: number
  waiting: number
  /** Ready for acceptance, or being accepted. */
  inReview: number
  /** Accepted by an employee, waits for the release by the owner. */
  accepted: number
  closed: number
}

export interface WorkTopicNode {
  id: string
  name: string
  label: string | null
  /** Parent at this place; null at the top. */
  parentId: string | null
  /**
   * A Thema appears once per parent. Its children hang only below the main place; the other places
   * (`false`) are pointers to it.
   */
  isMainPlace: boolean
  /** 1 at the top. */
  level: number
  state: 'ok' | 'broken'
  released: boolean
  archived: boolean
  responsible: WorkActor | null
  /** Orders whose main Thema this is. */
  counts: WorkCounts
  /** The same plus everything below its main place, each order once. */
  totals: WorkCounts
}

export interface WorkMilestone {
  id: string
  title: string
  description: string | null
  topic: WorkRef | null
  target: string | null
  current: string | null
  currentAt: string | null
  currentBy: WorkActor | null
  released: boolean
  status: 'planned' | 'in_progress' | 'done' | 'blocked'
  /** `YYYY-MM-DD` */
  dueDate: string | null
  counts: WorkCounts
}

export interface WorkProject {
  id: string
  name: string
  prefix: string
  boardId: string | null
  owner: WorkActor
  /** The reader is the owner, or works with his data. */
  mine: boolean
  /** The named acceptors may begin without being asked. Off by default; it starts nobody. */
  automaticAcceptance: boolean
}

export type WorkNeedsYouReason =
  | 'accept'
  | 'waiting'
  | 'question'
  | 'predecessor'
  /** A Meilenstein or Thema with orders in it, or an order written down in a chat, that may begin once he says so. */
  | 'release'
  | 'command'
  | 'session'
  | 'inbox'
  /** Accepted orders that wait for the release: one entry with their number. */
  | 'approve'

export interface WorkNeedsYouItem {
  reason: WorkNeedsYouReason
  /** For `inbox` and `approve` there is one entry for all of them: kind `project`, id of the project. */
  id: string
  kind: 'order' | 'milestone' | 'topic' | 'command' | 'session' | 'project'
  number: string | null
  title: string
  since: string | null
  count?: number
}

export interface WorkRunningItem {
  id: string
  employee: WorkActor
  order: WorkOrderReference | null
  topic: WorkRef | null
  activity: string | null
  activityAt: string | null
  /** `unreachable`: nobody has confirmed the session since `observedAt`. `ended`: for a few hours after its end. */
  state: 'waiting_for_person' | 'running' | 'unreachable' | 'unknown' | 'idle' | 'ended'
  /** When the state was last confirmed; show its age. */
  observedAt: string
}

export interface WorkOverview {
  project: WorkProject
  needsYou: WorkNeedsYouItem[]
  /** In the order to show: waiting for a person, running, unreachable, unknown, idle, ended. */
  running: WorkRunningItem[]
  /** false: no external harness has ever reported, so an empty list says nothing about the lanes. */
  runningKnown: boolean
  /** Living sessions the reporter only counts, because they are private or protected. */
  runningHidden: number
  topics: WorkTopicNode[]
  /** Orders without a Thema. They are in no topic count; `?topic=none` lists them. */
  withoutTopic: WorkCounts
}

export interface WorkOrderPage {
  items: WorkOrderRow[]
  /** All orders that match the filter, independent of the page. */
  total: number
  nextCursor: string | null
}

export interface WorkStand {
  version: number
  body: string
  by: WorkActor
  at: string
}

export interface WorkTopicPlace {
  parent: WorkRef
  isMain: boolean
  /** Names from the top down to and including the parent. */
  path: string[]
}

export interface WorkFreeLink {
  id: string
  /** Relationship type, for example `relates_to` or `converted_to`. */
  type: string
  direction: 'out' | 'in'
  /** `title` is null when SARA has no readable title for this kind of object. */
  object: { type: string; id: string; title: string | null }
}

/** A rule or decision SARA knows, linked to a Thema. It applies to everything below that Thema, too. */
export interface WorkRule {
  /** The link; used to take the rule off the Thema. */
  id: string
  /** The present wording in SARA's knowledge; another one than was linked, if the rule was replaced since. */
  unitId: string
  kind: 'rule' | 'decision'
  text: string
  at: string
  /** Where it is linked: the Thema itself or one above it. */
  topic: WorkRef
}
export interface WorkRules {
  /** The nearest Thema first. */
  items: WorkRule[]
  /** Linked, but withdrawn, expired or not readable for this reader. */
  missing: number
}
/** A rule or decision that can be linked. */
export type WorkRuleMatch = Pick<WorkRule, 'kind' | 'text' | 'at'> & { id: string }
export interface WorkRuleMatches {
  items: WorkRuleMatch[]
  /** There are more; ask with more words. */
  more: boolean
}

/** Does the owner still release what an employee has accepted? */
export interface WorkReleaseRule {
  /** What was set right here; null = inherited. */
  own: boolean | null
  /** What counts. */
  required: boolean
  /** The Thema that answers when nothing is set here; null = nobody does, and then it is needed. */
  topic: WorkRef | null
}

export interface WorkTopicDetail {
  topic: WorkTopicNode & {
    description: string | null
    goal: string | null
    /** The employee who accepts here, also when a Thema above names him; null = the owner. */
    acceptor: WorkActor | null
    /** What is set here; for `inherit` the Thema that answers, null = nobody does, and then the owner accepts. */
    acceptorRule: { own: 'inherit' | 'owner' | 'employee'; topic: WorkRef | null }
    releaseRule: WorkReleaseRule
    rowVersion: number
    tags: WorkRef[]
  }
  places: WorkTopicPlace[]
  stand: WorkStand | null
  children: WorkTopicNode[]
  milestones: WorkMilestone[]
  /** Orders whose main Thema this is, open and closed. */
  orders: WorkOrderRow[]
  links: WorkFreeLink[]
  rules: WorkRules
  knowledge: { count: number }
}

export interface WorkOrderCheck {
  id: string
  text: string
  met: boolean
  /** null with `met: false` means: not checked yet. */
  unmetState: 'failed' | 'not_measurable_yet' | null
  note: string | null
  evidence: { text: string | null; url: string | null; by: WorkActor | null; at: string | null } | null
}

export const WORK_ORDER_LINK_KINDS = ['after', 'follow_up_of', 'replaced_by'] as const
export type WorkOrderLinkKind = (typeof WORK_ORDER_LINK_KINDS)[number]

export interface WorkOrderLink {
  /** Opaque; used to delete the link. */
  id: string
  kind: WorkOrderLinkKind
  /** `out`: this order <kind> the other. `in`: the other order <kind> this one. */
  direction: 'out' | 'in'
  /** Kind `after`: waits for the release by the owner, not only for the acceptance. */
  afterRelease: boolean
  order: WorkOrderReference & { state: WorkOrderState }
}

export interface WorkOrderVerdict {
  /** `released`: by the owner. `returned`: back to work. `reopened`: a finished order was opened again. */
  result: 'accepted' | 'released' | 'returned' | 'faulty' | 'reopened'
  by: WorkActor | null
  at: string
  reason: string | null
  /** The checks as they stood at that moment. */
  checks: { text: string; met: boolean; unmetState: 'failed' | 'not_measurable_yet' | null; note: string | null }[]
}

/** One round of building and judging. */
export interface WorkOrderRun {
  number: number
  builtBy: WorkActor | null
  handedOverAt: string | null
  verdict: WorkOrderVerdict | null
  /** What the owner said after an employee had accepted. */
  release: WorkOrderVerdict | null
}

/** What an order is judged by, besides its own text and checks. */
export interface WorkOrderBasis {
  /** "Gilt hier": rules and decisions linked to the Thema of the order or above it. */
  rules: WorkRules
  /** From SARA's knowledge about the order, its Thema, its Meilenstein and the old cards of the order. */
  decisions: { text: string; about: string }[]
  /** How many more of those the reader may not see; missing when there are none. */
  decisionsHidden?: number
  /** Sections "Entscheidungen" and "Regeln" of the present Stand of the Thema. */
  stand: { version: number; body: string } | null
  /** Objects somebody has linked to the order, its Thema or its Meilenstein. */
  links: { about: string; type: string; object: { type: string; id: string; title: string | null } }[]
}

export interface WorkOrderAttempt {
  id: string
  purpose: 'work' | 'acceptance' | null
  employee: WorkActor
  decision: 'continued' | 'new' | null
  reason: string | null
  startedAt: string
  finishedAt: string | null
  state: string
}

export interface WorkOrderDetail {
  order: WorkOrderRow & {
    project: WorkRef
    boardId: string | null
    why: string | null
    /** `task.description` */
    what: string | null
    how: string | null
    sessionMode: 'automatic' | 'continue' | 'new'
    acceptanceBy: 'inherit' | 'owner' | 'employee'
    /** With `acceptanceBy: 'employee'`: who is named here. `acceptor` is who accepts in the end. */
    acceptorAgentId: string | null
    acceptor: WorkActor | null
    releaseRule: WorkReleaseRule
    /** Title, why, what, how and the text of the checks cannot change until the order is open again. */
    fieldsLocked: boolean
    closedReason: string | null
    closedAt: string | null
    createdBy: WorkActor | null
    createdAt: string
    /** `cards[].id` is the number people know, for example `24.8`. `note` says what is unsure. */
    origin: {
      cards: { id: string; title: string | null }[]
      note: string | null
      /** Ordered in a chat: the conversation, and the words with which it was ordered there. */
      chat: { id: string; words: string | null } | null
    }
    /** What the owner answered last to the question of this order. */
    answer: { text: string; acceptedRecommendation: boolean; at: string } | null
  }
  checks: WorkOrderCheck[]
  links: WorkOrderLink[]
  attempts: WorkOrderAttempt[]
  /** Newest first. */
  runs: WorkOrderRun[]
}

/* ------------------------------------------------------------------------------------------- */
/* Requests                                                                                     */
/* ------------------------------------------------------------------------------------------- */

const id = z.string().uuid()
const requiredText = z.string().trim().min(1)
/** Empty text means "nothing", so a cleared field and a missing one read the same. */
const optionalText = z
  .string()
  .nullable()
  .transform((value) => (value?.trim() ? value.trim() : null))
const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u)

/** Who is meant: a login or an employee. */
export const WorkActorInputSchema = z.object({ kind: z.enum(['person', 'employee']), id }).strict()
export type WorkActorInput = z.infer<typeof WorkActorInputSchema>

export const WorkOrderQuerySchema = z
  .object({
    /** A Thema, or `none` for orders without one. */
    topic: z.union([id, z.literal('none')]).optional(),
    /** `1`: also everything below the main place of the Thema, as in `totals`. */
    below: z.enum(['0', '1']).optional(),
    /** A Meilenstein, or `none` for single orders. */
    milestone: z.union([id, z.literal('none')]).optional(),
    /** One state or several, separated by commas. */
    state: z
      .string()
      .transform((value) => value.split(',').filter(Boolean))
      .pipe(z.array(z.enum(WORK_ORDER_STATE_FILTERS)))
      .optional(),
    tag: id.optional(),
    q: z.string().trim().optional(),
    cursor: z.string().optional(),
    /** `1`: every order comes with `brief`. */
    texts: z.literal('1').optional(),
  })
  .strict()
export type WorkOrderQuery = z.infer<typeof WorkOrderQuerySchema>

const topicFields = {
  name: requiredText,
  label: optionalText.optional(),
  description: optionalText.optional(),
  goal: optionalText.optional(),
  responsible: WorkActorInputSchema.nullable().optional(),
  /** Employee who accepts orders here and below; null = as the main parent says, unless `ownerAccepts`. Owner only. */
  acceptorAgentId: id.nullable().optional(),
  /** The owner accepts here himself, whatever the Themen above say. */
  ownerAccepts: z.boolean().optional(),
  /** Owner only: does he still release what an employee accepts? null = as the main parent says. */
  ownerRelease: z.boolean().nullable().optional(),
}
export const WorkTopicCreateSchema = z.object({ ...topicFields, parentId: id.nullable().optional() }).strict()
export const WorkTopicUpdateSchema = z
  .object({
    ...topicFields,
    name: requiredText.optional(),
    rowVersion: z.number().int().positive(),
    state: z.enum(['ok', 'broken']).optional(),
    archived: z.boolean().optional(),
    /** The complete list of tag ids. */
    tags: z.array(id).optional(),
    /**
     * New main place: moves the Thema from its present main parent to this one. null = to the top,
     * without any parent. Further places stay when a parent is given.
     */
    parentId: id.nullable().optional(),
  })
  .strict()
export const WorkTopicPlaceCreateSchema = z.object({ parentId: id, main: z.boolean().optional() }).strict()
export const WorkTopicPlaceUpdateSchema = z.object({ main: z.literal(true) }).strict()
/** `baseVersion` is the version that was read; 0 when there is no Stand yet. */
export const WorkStandCreateSchema = z
  .object({ body: requiredText, baseVersion: z.number().int().nonnegative() })
  .strict()
export const WorkTopicRuleLinkSchema = z.object({ ruleId: id }).strict()
export const WorkRuleQuerySchema = z.object({ q: z.string().trim().default('') }).strict()
export const WorkReleaseSchema = z.object({ released: z.boolean() }).strict()

const milestoneFields = {
  title: requiredText,
  description: optionalText.optional(),
  target: optionalText.optional(),
  current: optionalText.optional(),
  dueDate: dateOnly.nullable().optional(),
}
export const WorkMilestoneCreateSchema = z.object({ ...milestoneFields, topicId: id }).strict()
export const WorkMilestoneUpdateSchema = z
  .object({
    ...milestoneFields,
    title: requiredText.optional(),
    topicId: id.optional(),
    status: z.enum(['planned', 'in_progress', 'blocked']).optional(),
    tags: z.array(id).optional(),
  })
  .strict()

const orderFields = {
  title: requiredText,
  topicId: id.nullable().optional(),
  milestoneId: id.nullable().optional(),
  why: optionalText.optional(),
  what: optionalText.optional(),
  how: optionalText.optional(),
  assignee: WorkActorInputSchema.nullable().optional(),
  incident: z.boolean().optional(),
  sessionMode: z.enum(['automatic', 'continue', 'new']).optional(),
  acceptanceBy: z.enum(['inherit', 'owner', 'employee']).optional(),
  /** With `acceptanceBy: 'employee'`. */
  acceptorAgentId: id.nullable().optional(),
  /** Owner only; null = as the Thema says. */
  ownerRelease: z.boolean().nullable().optional(),
  priority: z.enum(['low', 'medium', 'high', 'urgent']).optional(),
}
export const WorkOrderCreateSchema = z
  .object({ ...orderFields, checks: z.array(requiredText).optional(), toInbox: z.boolean().optional() })
  .strict()
export const WorkOrderUpdateSchema = z
  .object({
    ...orderFields,
    title: requiredText.optional(),
    /** Working state. Results go through `/result`, `/reopen` and `/send-back`. */
    state: z.enum(['open', 'in_progress', 'waiting', 'in_review']).optional(),
    /** Mandatory with `state: 'waiting'`: whom or what it waits for. */
    waitingOn: optionalText.optional(),
    /** Whom it waits for, if that is a login or an employee; a login then sees it in `needsYou`. */
    waitingFor: WorkActorInputSchema.nullable().optional(),
    tags: z.array(id).optional(),
  })
  .strict()

export const WorkOrderInboxSchema = z
  .object({
    action: z.enum(['accept', 'dismiss', 'restore']),
    reason: optionalText.optional(),
    topicId: id.optional(),
    milestoneId: id.nullable().optional(),
  })
  .strict()
export const WorkOrderResultSchema = z
  .object({
    outcome: z.enum(WORK_ORDER_OUTCOMES),
    /** Mandatory for faulty, cancelled and retired. */
    reason: optionalText.optional(),
    /** Mandatory for replaced; optional for faulty: an order that already is the follow-up. */
    otherOrderId: id.optional(),
    /** Faulty only: creates the follow-up order. */
    followUp: z.object({ title: requiredText }).strict().optional(),
    /** Accepted by the owner although not every check is met: what is missing. */
    gapNote: optionalText.optional(),
  })
  .strict()
/** The owner answers the question of an order. The order stays where it is; nothing starts. */
export const WorkOrderAnswerSchema = z.object({ answer: requiredText, acceptedRecommendation: z.boolean() }).strict()
/** The question tag of an order; its answer replaces it by the second one. */
export const WORK_QUESTION_TAG = 'Frage an den Eigentümer'
export const WORK_ANSWERED_TAG = 'Beantwortet'
export const WorkOrderSendBackSchema = z.object({ reason: requiredText }).strict()
export const WorkOrderLinkCreateSchema = z
  .object({
    kind: z.enum(WORK_ORDER_LINK_KINDS),
    otherOrderId: id,
    /** Kind `after`: wait for the release by the owner. The same link again changes only this. */
    afterRelease: z.boolean().optional(),
  })
  .strict()
/** Accepted orders the owner releases together: all of them, or none. */
export const WorkOrdersReleaseSchema = z.object({ orderIds: z.array(id).min(1) }).strict()
export const WorkProjectUpdateSchema = z.object({ automaticAcceptance: z.boolean() }).strict()

/** Stable codes of refusals under `/api/work`; the web catalog holds the texts. */
export const WORK_ERROR_CODES = [
  'WORK_PROJECT_NOT_FOUND',
  'WORK_TOPIC_NOT_FOUND',
  'WORK_TOPIC_CHANGED',
  'WORK_TOPIC_CYCLE',
  'WORK_TOPIC_PLACE_NOT_FOUND',
  'WORK_TOPIC_HAS_OPEN_ORDERS',
  'WORK_TOPIC_ARCHIVED',
  'WORK_STAND_CHANGED',
  'WORK_RULE_NOT_FOUND',
  'WORK_MILESTONE_NOT_FOUND',
  'WORK_MILESTONE_HAS_OPEN_ORDERS',
  'WORK_MILESTONE_DONE',
  'WORK_ACTOR_NOT_FOUND',
  'WORK_TAG_NOT_FOUND',
  'WORK_OWNER_ONLY',
  'WORK_COMMENTS_ONLY',
  'WORK_WAITS_FOR_OWNER',
  'WORK_WAITS_FOR_ACCEPTANCE',
  'WORK_RESULT_OF_OTHER',
  'WORK_ORDER_AI_LOCKED',
  'WORK_ORDER_NOT_FOUND',
  'WORK_ORDER_FIELDS_LOCKED',
  'WORK_ORDER_TOPIC_CONFLICT',
  'WORK_ORDER_MILESTONE_INVALID',
  'WORK_ORDER_HAS_RESULT',
  'WORK_ORDER_NOT_CLOSED',
  'WORK_ORDER_NOT_IN_REVIEW',
  'WORK_ORDER_NOT_ACCEPTED',
  'WORK_ORDER_IN_INBOX',
  'WORK_ORDER_REASON_REQUIRED',
  'WORK_ORDER_OTHER_REQUIRED',
  'WORK_ORDER_GAP_NOTE_REQUIRED',
  'WORK_ORDER_CHECKS_OPEN',
  'WORK_ORDER_FROM_CLOSED_TASK',
  'WORK_LINK_CYCLE',
  'WORK_LINK_SELF',
  'WORK_LINK_EXISTS',
  'WORK_LINK_NOT_FOUND',
  'WORK_CONFLICT_RETRY',
  'WORK_INVALID_REQUEST',
  'WORK_UNAUTHORIZED',
] as const
export type WorkErrorCode = (typeof WORK_ERROR_CODES)[number]

export type WorkTopicCreateInput = z.infer<typeof WorkTopicCreateSchema>
export type WorkTopicUpdateInput = z.infer<typeof WorkTopicUpdateSchema>
export type WorkMilestoneCreateInput = z.infer<typeof WorkMilestoneCreateSchema>
export type WorkMilestoneUpdateInput = z.infer<typeof WorkMilestoneUpdateSchema>
export type WorkOrderCreateInput = z.infer<typeof WorkOrderCreateSchema>
export type WorkOrderUpdateInput = z.infer<typeof WorkOrderUpdateSchema>
export type WorkOrderInboxInput = z.infer<typeof WorkOrderInboxSchema>
export type WorkOrderAnswerInput = z.infer<typeof WorkOrderAnswerSchema>
export type WorkOrderResultInput = z.infer<typeof WorkOrderResultSchema>
