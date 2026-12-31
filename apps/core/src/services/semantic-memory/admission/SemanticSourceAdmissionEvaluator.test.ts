import { randomUUID } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import {
  SEMANTIC_SOURCE_ADMISSION_RULE_SCHEMA,
  TENANT_WIDE_SEMANTIC_WORKSPACE_KEY,
  deriveSemanticSourceRuleKey,
  deriveSemanticSourceSelectorHash,
  normalizeSemanticSourceAdmissionOverrides,
  normalizeSemanticSourceSelector,
  type SemanticSourceAdmissionOverrides,
  type SemanticSourceAdmissionRule,
  type SemanticSourceAdmissionSelector,
} from './SemanticSourceAdmissionContracts'
import { evaluateSemanticSourceAdmission } from './SemanticSourceAdmissionEvaluator'

const tenantId = randomUUID()
const creatorId = randomUUID()
const accountId = randomUUID()
const containerId = randomUUID()
const sourceObjectRefId = randomUUID()

function selector(
  overrides: Partial<SemanticSourceAdmissionSelector> = {}
): SemanticSourceAdmissionSelector {
  return normalizeSemanticSourceSelector({
    sourceFamily: overrides.sourceFamily ?? 'email_message',
    sourceObjectRefId: overrides.sourceObjectRefId ?? null,
    sourceAccountId: overrides.sourceAccountId ?? null,
    externalContainerId: overrides.externalContainerId ?? null,
    partyRole: overrides.partyRole ?? 'any',
    partyMatchType: overrides.partyMatchType ?? null,
    partyMatchValue:
      overrides.partyMatchValueNorm === undefined ? null : overrides.partyMatchValueNorm,
    direction: overrides.direction ?? 'any',
  })
}

function admissionOverrides(
  values: Partial<SemanticSourceAdmissionOverrides> = {}
): SemanticSourceAdmissionOverrides {
  return normalizeSemanticSourceAdmissionOverrides({
    enabled: true,
    admissionAction: 'include',
    processingPolicy: 'inherit',
    historyStartAt: null,
    historyEndAt: null,
    includeThreadContext: null,
    includeAttachments: null,
    attachmentMimeAllowlist: null,
    maxAttachmentBytes: null,
    priority: 0,
    ...values,
  })
}

function rule(input: {
  selector: SemanticSourceAdmissionSelector
  overrides?: SemanticSourceAdmissionOverrides
  revision?: number
}): SemanticSourceAdmissionRule {
  const values = input.overrides ?? admissionOverrides()
  return {
    schema: SEMANTIC_SOURCE_ADMISSION_RULE_SCHEMA,
    id: randomUUID(),
    tenantId,
    workspaceKey: TENANT_WIDE_SEMANTIC_WORKSPACE_KEY,
    scopeKind: 'tenant',
    ownerUserId: null,
    ruleKey: deriveSemanticSourceRuleKey(input.selector),
    revision: input.revision ?? 1,
    isCurrent: true,
    selector: input.selector,
    overrides: values,
    selectorHash: deriveSemanticSourceSelectorHash({ selector: input.selector, overrides: values }),
    supersedesRuleId: null,
    operationId: randomUUID(),
    createdBy: creatorId,
    createdAt: new Date('2026-08-02T10:00:00.000Z'),
    retiredAt: null,
  }
}

const candidate = {
  sourceFamily: 'email_message' as const,
  sourceObjectRefId,
  sourceAccountId: accountId,
  externalContainerIds: [containerId],
  direction: 'inbound' as const,
  occurredAt: new Date('2026-08-02T09:00:00.000Z'),
  parties: [{ role: 'sender' as const, emailNorm: 'person@example.com' }],
  hardBlocks: [],
}

describe('SemanticSourceAdmissionEvaluator', () => {
  it('keeps exact-source precedence above a broader exclusion', () => {
    const exact = rule({
      selector: selector({
        sourceObjectRefId,
        sourceAccountId: accountId,
        externalContainerId: containerId,
        partyRole: 'sender',
        partyMatchType: 'exact_email',
        partyMatchValueNorm: 'person@example.com',
      }),
    })
    const broader = rule({
      selector: selector({ sourceAccountId: accountId }),
      overrides: admissionOverrides({ admissionAction: 'exclude', priority: 100_000 }),
    })

    expect(evaluateSemanticSourceAdmission({ candidate, rules: [broader, exact] })).toMatchObject({
      admitted: true,
      ruleId: exact.id,
      specificity: 14,
    })
  })

  it('lets exclusion win an exact precedence and priority tie', () => {
    const matchingSelector = selector({ sourceAccountId: accountId })
    const include = rule({ selector: matchingSelector })
    const exclude = rule({
      selector: matchingSelector,
      overrides: admissionOverrides({ admissionAction: 'exclude' }),
    })

    expect(evaluateSemanticSourceAdmission({ candidate, rules: [include, exclude] })).toMatchObject(
      {
        admitted: false,
        action: 'exclude',
        ruleId: exclude.id,
      }
    )
  })

  it.each([
    'wrong_scope',
    'source_deleted',
    'no_ai_usage',
    'account_unavailable',
    'content_unavailable',
  ] as const)('lets hard block %s override exact-source inclusion', (hardBlock) => {
    const exact = rule({
      selector: selector({
        sourceObjectRefId,
        sourceAccountId: accountId,
        externalContainerId: containerId,
        partyRole: 'sender',
        partyMatchType: 'exact_email',
        partyMatchValueNorm: 'person@example.com',
      }),
    })
    expect(
      evaluateSemanticSourceAdmission({
        candidate: { ...candidate, hardBlocks: [hardBlock] },
        rules: [exact],
      })
    ).toMatchObject({ admitted: false, reason: 'hard_block', hardBlock, ruleId: null })
  })

  it('includes exact-source identity in hashes without exposing it in rule keys', () => {
    const first = selector({
      sourceObjectRefId,
      sourceAccountId: accountId,
      externalContainerId: containerId,
      partyRole: 'sender',
      partyMatchType: 'exact_email',
      partyMatchValueNorm: 'person@example.com',
    })
    const second = { ...first, sourceObjectRefId: randomUUID() }
    const values = admissionOverrides()
    const firstKey = deriveSemanticSourceRuleKey(first)
    expect(firstKey).not.toContain(sourceObjectRefId)
    expect(firstKey).not.toMatch(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/)
    expect(deriveSemanticSourceRuleKey(second)).not.toBe(firstKey)
    expect(deriveSemanticSourceSelectorHash({ selector: second, overrides: values })).not.toBe(
      deriveSemanticSourceSelectorHash({ selector: first, overrides: values })
    )
  })

  it('rejects a partial exact-source selector', () => {
    expect(() => selector({ sourceObjectRefId, sourceAccountId: accountId })).toThrowError(
      'SOURCE_ADMISSION_SELECTOR_INVALID'
    )
  })

  describe('without the dates, for reading finished knowledge', () => {
    // The candidate is from 2 August.
    const later = { historyStartAt: '2026-10-01T00:00:00.000Z' }
    const earlier = { historyEndAt: '2026-07-01T00:00:00.000Z' }
    const evaluate = (rules: SemanticSourceAdmissionRule[], ignoreHistoryWindow?: boolean) =>
      evaluateSemanticSourceAdmission({ candidate, rules, ignoreHistoryWindow })

    it.each([['start', later], ['end', earlier]])('reads a source outside the %s date and still does not process it', (_name, dates) => {
      const include = rule({ selector: selector(), overrides: admissionOverrides(dates) })
      expect(evaluate([include])).toMatchObject({ admitted: false, reason: 'default_exclude' })
      expect(evaluate([include], true)).toMatchObject({ admitted: true, ruleId: include.id, selectorHash: include.selectorHash })
    })

    it('changes nothing about any other reason to refuse', () => {
      const include = rule({ selector: selector(), overrides: admissionOverrides(later) })
      const refused = (rules: SemanticSourceAdmissionRule[], more = {}) => evaluateSemanticSourceAdmission({
        candidate: { ...candidate, ...more }, rules, ignoreHistoryWindow: true }).admitted
      for (const hardBlock of ['wrong_scope', 'source_deleted', 'no_ai_usage', 'account_unavailable', 'content_unavailable'] as const) {
        expect(refused([include], { hardBlocks: [hardBlock] })).toBe(false)
      }
      expect(refused([])).toBe(false)
      expect(refused([rule({ selector: selector(), overrides: admissionOverrides({ ...later, enabled: false }) })])).toBe(false)
      expect(refused([{ ...include, isCurrent: false }])).toBe(false)
      expect(refused([rule({ selector: selector({ direction: 'outbound' }), overrides: admissionOverrides(later) })])).toBe(false)
      expect(refused([rule({ selector: selector({ sourceAccountId: randomUUID() }), overrides: admissionOverrides(later) })])).toBe(false)
    })

    it('keeps an exclusion that covers the source above every including rule outside its dates', () => {
      const domain = rule({
        selector: selector({ partyRole: 'sender', partyMatchType: 'domain', partyMatchValueNorm: 'example.com' }),
        overrides: admissionOverrides({ admissionAction: 'exclude' }),
      })
      const person = rule({
        selector: selector({ partyRole: 'sender', partyMatchType: 'exact_email', partyMatchValueNorm: 'person@example.com' }),
        overrides: admissionOverrides({ ...later, priority: 1 }),
      })
      expect(evaluate([domain, person], true)).toMatchObject({ admitted: false, ruleId: domain.id })
    })

    it('does not stretch the dates of an exclusion', () => {
      const include = rule({ selector: selector(), overrides: admissionOverrides(later) })
      const exclude = rule({
        selector: selector({ sourceAccountId: accountId }),
        overrides: admissionOverrides({ ...later, admissionAction: 'exclude' }),
      })
      expect(evaluate([include, exclude], true)).toMatchObject({ admitted: true, ruleId: include.id })
    })
  })
})
