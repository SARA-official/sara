import type {
  SemanticSourceAdmissionAction,
  SemanticSourceAdmissionRule,
  SemanticSourceDirection,
  SemanticSourceFamily,
  SemanticSourcePartyRole,
  SemanticSourceProcessingPolicy,
} from './SemanticSourceAdmissionContracts'

export type SemanticSourceAdmissionHardBlock =
  | 'wrong_scope'
  | 'source_deleted'
  | 'no_ai_usage'
  | 'account_unavailable'
  | 'content_unavailable'

export interface SemanticSourceAdmissionCandidate {
  readonly sourceFamily: SemanticSourceFamily
  readonly sourceObjectRefId: string | null
  readonly sourceAccountId: string | null
  readonly externalContainerIds: readonly string[]
  readonly direction: Exclude<SemanticSourceDirection, 'any'>
  readonly occurredAt: Date
  readonly parties: readonly {
    role: Exclude<SemanticSourcePartyRole, 'any'>
    emailNorm: string
  }[]
  readonly hardBlocks: readonly SemanticSourceAdmissionHardBlock[]
}

export interface SemanticSourceAdmissionDecision {
  readonly admitted: boolean
  readonly action: SemanticSourceAdmissionAction
  readonly processingPolicy: SemanticSourceProcessingPolicy
  readonly reason: 'hard_block' | 'matching_rule' | 'default_exclude'
  readonly hardBlock: SemanticSourceAdmissionHardBlock | null
  readonly ruleId: string | null
  readonly ruleKey: string | null
  readonly ruleRevision: number | null
  readonly selectorHash: string | null
  readonly specificity: number | null
}

const HARD_BLOCK_ORDER: readonly SemanticSourceAdmissionHardBlock[] = [
  'wrong_scope',
  'source_deleted',
  'no_ai_usage',
  'account_unavailable',
  'content_unavailable',
]

export function evaluateSemanticSourceAdmission(input: {
  candidate: SemanticSourceAdmissionCandidate
  rules: readonly SemanticSourceAdmissionRule[]
  /** See SemanticSourceAdmissionReadOptions. Processing never sets it. */
  ignoreHistoryWindow?: boolean
}): SemanticSourceAdmissionDecision {
  const hardBlock = HARD_BLOCK_ORDER.find((block) => input.candidate.hardBlocks.includes(block))
  if (hardBlock) {
    return {
      admitted: false,
      action: 'exclude',
      processingPolicy: 'inherit',
      reason: 'hard_block',
      hardBlock,
      ruleId: null,
      ruleKey: null,
      ruleRevision: null,
      selectorHash: null,
      specificity: null,
    }
  }

  const rules = input.rules.filter((rule) => rule.isCurrent && rule.overrides.enabled)
  // The dates only step back where no rule covers the source at all. A rule that does cover it has
  // decided, so whatever an exclusion hides stays hidden, and an exclusion never reaches further.
  const winner =
    bestMatch(rules, input.candidate) ??
    (input.ignoreHistoryWindow
      ? bestMatch(rules.filter(isInclude).map(withoutHistoryWindow), input.candidate)
      : undefined)
  if (!winner) {
    return {
      admitted: false,
      action: 'exclude',
      processingPolicy: 'inherit',
      reason: 'default_exclude',
      hardBlock: null,
      ruleId: null,
      ruleKey: null,
      ruleRevision: null,
      selectorHash: null,
      specificity: null,
    }
  }
  return {
    admitted: winner.rule.overrides.admissionAction === 'include',
    action: winner.rule.overrides.admissionAction,
    processingPolicy: winner.rule.overrides.processingPolicy,
    reason: 'matching_rule',
    hardBlock: null,
    ruleId: winner.rule.id,
    ruleKey: winner.rule.ruleKey,
    ruleRevision: winner.rule.revision,
    selectorHash: winner.rule.selectorHash,
    specificity: winner.specificity,
  }
}

function bestMatch(
  rules: readonly SemanticSourceAdmissionRule[],
  candidate: SemanticSourceAdmissionCandidate
): { rule: SemanticSourceAdmissionRule; specificity: number } | undefined {
  return rules
    .map((rule) => ({ rule, specificity: matchingSpecificity(rule, candidate) }))
    .filter(
      (match): match is { rule: SemanticSourceAdmissionRule; specificity: number } =>
        match.specificity !== null
    )
    .sort(compareMatches)[0]
}

function isInclude(rule: SemanticSourceAdmissionRule): boolean {
  return rule.overrides.admissionAction === 'include'
}

function withoutHistoryWindow(rule: SemanticSourceAdmissionRule): SemanticSourceAdmissionRule {
  return { ...rule, overrides: { ...rule.overrides, historyStartAt: null, historyEndAt: null } }
}

function matchingSpecificity(
  rule: SemanticSourceAdmissionRule,
  candidate: SemanticSourceAdmissionCandidate
): number | null {
  const selector = rule.selector
  if (selector.sourceFamily !== candidate.sourceFamily) return null
  if (
    selector.sourceObjectRefId !== null &&
    selector.sourceObjectRefId !== candidate.sourceObjectRefId
  )
    return null
  if (selector.sourceAccountId !== null && selector.sourceAccountId !== candidate.sourceAccountId)
    return null
  if (
    selector.externalContainerId !== null &&
    !candidate.externalContainerIds.includes(selector.externalContainerId)
  )
    return null
  if (selector.direction !== 'any' && selector.direction !== candidate.direction) return null
  if (!matchesHistory(rule, candidate.occurredAt)) return null
  if (!matchesParty(rule, candidate)) return null

  const object = selector.sourceObjectRefId !== null
  const account = selector.sourceAccountId !== null
  const container = selector.externalContainerId !== null
  const exact = selector.partyMatchType === 'exact_email'
  const domain = selector.partyMatchType === 'domain'

  if (object && account && container && exact) return 14
  if (account && container && exact) return 13
  if (account && container && domain) return 12
  if (account && exact) return 11
  if (account && domain) return 10
  if (container && exact) return 9
  if (container && domain) return 8
  if (exact) return 7
  if (domain) return 6
  if (account && container) return 5
  if (container) return 4
  if (account) return 3
  return 2
}

function matchesParty(
  rule: SemanticSourceAdmissionRule,
  candidate: SemanticSourceAdmissionCandidate
): boolean {
  const selector = rule.selector
  if (selector.partyRole === 'any') return true
  return candidate.parties.some((party) => {
    if (party.role !== selector.partyRole) return false
    const email = party.emailNorm.trim().toLowerCase()
    if (selector.partyMatchType === 'exact_email') return email === selector.partyMatchValueNorm
    if (selector.partyMatchType === 'domain') {
      return email.slice(email.lastIndexOf('@') + 1) === selector.partyMatchValueNorm
    }
    return false
  })
}

function matchesHistory(rule: SemanticSourceAdmissionRule, occurredAt: Date): boolean {
  const timestamp = occurredAt.getTime()
  const start = rule.overrides.historyStartAt
  const end = rule.overrides.historyEndAt
  return (
    (start === null || timestamp >= Date.parse(start)) &&
    (end === null || timestamp <= Date.parse(end))
  )
}

function compareMatches(
  left: { rule: SemanticSourceAdmissionRule; specificity: number },
  right: { rule: SemanticSourceAdmissionRule; specificity: number }
): number {
  if (left.specificity !== right.specificity) return right.specificity - left.specificity
  if (left.rule.overrides.priority !== right.rule.overrides.priority) {
    return right.rule.overrides.priority - left.rule.overrides.priority
  }
  if (left.rule.overrides.admissionAction !== right.rule.overrides.admissionAction) {
    return left.rule.overrides.admissionAction === 'exclude' ? -1 : 1
  }
  if (left.rule.revision !== right.rule.revision) return right.rule.revision - left.rule.revision
  return left.rule.id.localeCompare(right.rule.id)
}
