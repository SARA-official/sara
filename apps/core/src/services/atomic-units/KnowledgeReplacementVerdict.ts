import { compileWholeDayValidityWindow, WHOLE_DAY_DATE_PATTERN } from '../prepared-work/AtomicUnitValidityWindow'

export type KnowledgeReplacementRelation = 'new' | 'same_as' | 'updates' | 'contradicts' | 'forget'
export type KnowledgeReplacementAction = 'coexist' | 'confirm' | 'supersede' | 'preserve' | 'contest' | 'retract' | 'reject'

/** The caller proves target, source policy and relation; this table grants no write permission. */
export interface KnowledgeReplacementInput {
  relation: KnowledgeReplacementRelation
  incomingAuthority: string
  targetAuthority?: string
  incomingSourceAt?: string | Date
  targetSourceAt?: string | Date
  validFrom?: string
  validUntil?: string
  /** Only true proves an explicit owner correction/change. */
  correctionCue?: boolean
  /** Reference already resolved and authorized by the caller. */
  reference?: string
}

/** Internal execution plan using only existing transition and validity fields. */
export interface KnowledgeReplacementVerdict {
  action: KnowledgeReplacementAction
  strictWinner: boolean
  transition?: 'user_correct' | 'source_update' | 'user_retract'
  reasonCode: string
  reasonText?: string
  askQuestion: boolean
  authorityClass: string
  previousValidUntil?: string
  validFrom?: string
  validUntil?: string
}

const owner = (authority?: string) => authority === 'user_explicit' || authority === 'user_confirmed'
/** An owner-attributed relay outranks derived sources like user_confirmed, never an owner head. */
const attributed = (authority?: string) => authority === 'user_attributed'
const derived = (authority?: string) => authority === 'source_explicit' ||
  authority === 'model_inferred' || authority === 'corroborated_observation'

function realCalendarDate(value: string): boolean {
  const time = Date.parse(`${value}T00:00:00.000Z`)
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value
}

function sourceTime(value?: string | Date): number | undefined {
  if (!value) return undefined
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}(?:T|$)/u.test(value) &&
      !realCalendarDate(value.slice(0, 10))) return undefined
  const time = value instanceof Date ? value.getTime() : Date.parse(value)
  return Number.isFinite(time) ? time : undefined
}

function normalizedBoundary(value: string | undefined, edge: 'from' | 'until'): string | undefined {
  if (!value) return undefined
  if (WHOLE_DAY_DATE_PATTERN.test(value)) {
    // Date.parse rolls 30 February forward; that is not a supplied real calendar date.
    if (!realCalendarDate(value)) return undefined
    return compileWholeDayValidityWindow(edge === 'from' ? { valid_from: value } : { valid_until: value })
      .valid_time?.[edge]
  }
  // Adapters may already have compiled the whole-day fields to offset instants.
  if (!/^\d{4}-\d{2}-\d{2}T/u.test(value) || !realCalendarDate(value.slice(0, 10))) return undefined
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined
}

function validity(input: KnowledgeReplacementInput): Pick<KnowledgeReplacementVerdict, 'validFrom' | 'validUntil'> {
  const validFrom = normalizedBoundary(input.validFrom, 'from')
  const validUntil = normalizedBoundary(input.validUntil, 'until')
  // Keep an otherwise admitted fact when its supplied interval cannot be resolved.
  if (validFrom && validUntil && validFrom > validUntil) return {}
  return { ...(validFrom ? { validFrom } : {}), ...(validUntil ? { validUntil } : {}) }
}

/** One relation/rank/time verdict for chat, memory pass and mail. */
export function decideKnowledgeReplacement(input: KnowledgeReplacementInput): KnowledgeReplacementVerdict {
  const result = (action: KnowledgeReplacementAction, reasonCode: string,
    extra: Partial<KnowledgeReplacementVerdict> = {}): KnowledgeReplacementVerdict => ({
    action, reasonCode, strictWinner: false, askQuestion: false,
    authorityClass: input.incomingAuthority, ...extra,
  })
  const dates = validity(input)
  const supersede = (transition: 'user_correct' | 'source_update', reasonCode: string) =>
    result('supersede', reasonCode, { strictWinner: true, transition, ...dates,
      ...(input.reference ? { reasonText: `Verweis: ${input.reference}` } : {}),
      ...(dates.validFrom ? { previousValidUntil: new Date(Date.parse(dates.validFrom) - 1).toISOString() } : {}) })

  // Derived opposition never deactivates an owner head, including a proposed contradiction.
  if ((input.relation === 'updates' || input.relation === 'contradicts') &&
      (derived(input.incomingAuthority) || attributed(input.incomingAuthority)) && owner(input.targetAuthority))
    return result('preserve', 'CHAT_OWNER_HEAD_PRESERVED', dates)
  if ((input.relation === 'updates' || input.relation === 'contradicts') &&
      derived(input.incomingAuthority) && attributed(input.targetAuthority))
    return result('preserve', 'CHAT_OWNER_HEAD_PRESERVED', dates)

  if ((input.relation === 'updates' || input.relation === 'contradicts') &&
      (owner(input.incomingAuthority) || attributed(input.incomingAuthority)) && derived(input.targetAuthority))
    return supersede('user_correct',dates.validFrom?'KNOWLEDGE_OWNER_TEMPORAL_UPDATE':'CHAT_OWNER_OUTRANKS_DERIVED_KNOWLEDGE')

  switch (input.relation) {
    case 'new':
      return result('coexist', 'KNOWLEDGE_ADDITIONAL_VALUE', dates)
    case 'same_as':
      return result('confirm', owner(input.targetAuthority) && derived(input.incomingAuthority)
        ? 'CHAT_OWNER_ASSERTION_CORROBORATED' : 'KNOWLEDGE_SAME_MEANING', {
        authorityClass: owner(input.targetAuthority) ? input.targetAuthority! : input.incomingAuthority,
      })
    case 'updates': {
      if (owner(input.incomingAuthority) && owner(input.targetAuthority) &&
          input.correctionCue !== true && !dates.validFrom)
        return result('contest', 'KNOWLEDGE_CONTRADICTION', { askQuestion: true, ...dates })
      if (owner(input.incomingAuthority)) return supersede('user_correct',
        dates.validFrom ? 'KNOWLEDGE_OWNER_TEMPORAL_UPDATE'
          : derived(input.targetAuthority) ? 'CHAT_OWNER_OUTRANKS_DERIVED_KNOWLEDGE' : 'KNOWLEDGE_OWNER_UPDATE')
      const incoming = sourceTime(input.incomingSourceAt), target = sourceTime(input.targetSourceAt)
      if (derived(input.incomingAuthority) && derived(input.targetAuthority) &&
          incoming !== undefined && target !== undefined && incoming > target)
        return supersede('source_update', 'KNOWLEDGE_NEWER_SOURCE_UPDATE')
      // Missing/older source provenance proves no replacement: keep both visible (owner 22:38a).
      return result('coexist', 'POSSIBLY_OUTDATED', dates)
    }
    case 'contradicts':
      if (owner(input.incomingAuthority) && owner(input.targetAuthority) && input.correctionCue===true)
        return supersede('user_correct',dates.validFrom?'KNOWLEDGE_OWNER_TEMPORAL_UPDATE':'KNOWLEDGE_OWNER_UPDATE')
      return result('contest', 'KNOWLEDGE_CONTRADICTION', { askQuestion: true, ...dates })
    case 'forget':
      return owner(input.incomingAuthority)
        ? result('retract', 'USER_WITHDRAW', { transition: 'user_retract' })
        : result('reject', 'KNOWLEDGE_FORGET_REQUIRES_OWNER')
  }
}

export type PredecessorRelation = 'supersedes' | 'refines' | 'exception_to' | 'confirms' |
  'contradicts' | 'independent' | 'uncertain'

/** Neighbor proposals never inherit the explicit-target override for contradictions. */
export function decidePredecessor(input: Omit<KnowledgeReplacementInput, 'relation'> & {
  relation: PredecessorRelation
  sameScope: boolean
  wholeTarget: boolean
  split?: { replaced: string[]; retained: string[] }
  targetValidFrom?: string
  targetValidUntil?: string
  now: Date
}): KnowledgeReplacementVerdict {
  const dates = validity(input)
  const open = (reasonCode: string): KnowledgeReplacementVerdict => ({
    ...dates,
    action: 'contest', askQuestion: true, reasonCode, strictWinner: false, authorityClass: input.incomingAuthority,
  })
  if (input.relation === 'contradicts' || input.relation === 'uncertain')
    return open(input.relation === 'contradicts' ? 'KNOWLEDGE_CONTRADICTION' : 'KNOWLEDGE_UNCERTAIN')
  if (input.relation === 'confirms')
    return { ...dates, ...decideKnowledgeReplacement({ ...input, relation: 'same_as' }) }
  if (input.relation !== 'supersedes') {
    // A refinement or exception adds its own interval without closing the general rule.
    const reason = { independent: 'KNOWLEDGE_ADDITIONAL_VALUE', refines: 'KNOWLEDGE_REFINEMENT',
      exception_to: 'KNOWLEDGE_SCOPED_EXCEPTION' }[input.relation]
    return { ...decideKnowledgeReplacement({ ...input, relation: 'new' }), reasonCode: reason }
  }
  const incoming = sourceTime(input.incomingSourceAt), previous = sourceTime(input.targetSourceAt)
  if (incoming === undefined || previous === undefined || !input.targetAuthority)
    return open('KNOWLEDGE_MISSING_PROVENANCE')
  if (incoming <= previous) return { ...decideKnowledgeReplacement({ ...input, relation: 'new' }),
    action: 'preserve', reasonCode: 'POSSIBLY_OUTDATED' }
  const targetFrom = sourceTime(input.targetValidFrom), targetUntil = sourceTime(input.targetValidUntil)
  const covered = input.wholeTarget || (input.split?.replaced.length && input.split.retained.length)
  if (!input.sameScope || !covered ||
      (input.validFrom && (!dates.validFrom || Date.parse(dates.validFrom) > input.now.getTime())) ||
      (input.validUntil && (!dates.validUntil || !input.targetValidUntil ||
        targetUntil === undefined || Date.parse(dates.validUntil) < targetUntil || Date.parse(dates.validUntil) < input.now.getTime())) ||
      (input.targetValidFrom && (targetFrom === undefined || targetFrom > input.now.getTime())) ||
      (input.targetValidUntil && (targetUntil === undefined || targetUntil <= input.now.getTime())))
    return open('KNOWLEDGE_PARTIAL_SCOPE')
  if (input.incomingAuthority === 'model_inferred' || input.incomingAuthority === 'corroborated_observation')
    return open('KNOWLEDGE_UNVERIFIED_CHANGE')
  return decideKnowledgeReplacement({ ...input, relation: 'updates' })
}

export type PredecessorJudge = 'jev' | 'deepseek'
export function configuredPredecessorJudge(): PredecessorJudge | undefined {
  const setting = process.env.SARA_KNOWLEDGE_PREDECESSOR_JUDGE
  if (!setting) return process.env.SARA_RUNTIME_ENVIRONMENT === 'demo' ? 'deepseek' : undefined
  if (setting === 'jev' || setting === 'deepseek') return setting
  throw new Error('INVALID_KNOWLEDGE_PREDECESSOR_JUDGE')
}
