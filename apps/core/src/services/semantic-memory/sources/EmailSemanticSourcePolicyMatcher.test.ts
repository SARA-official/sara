import { describe, expect, it } from 'vitest'

import {
  normalizeSemanticSourceAdmissionOverrides,
  normalizeSemanticSourceSelector,
  type SemanticSourceAdmissionRule,
} from '../admission/SemanticSourceAdmissionContracts'
import { deriveSemanticSourceAdmissionPolicyIdentity } from '../admission/SemanticSourceAdmissionPolicyIdentity'
import {
  deriveEmailAdmissionPolicySnapshot,
  matchesEmailSemanticIncludeRule,
  type EmailSemanticPolicyCandidate,
} from './EmailSemanticSourcePolicyMatcher'

const tenantId = '11111111-1111-4111-8111-111111111111'
const accountId = '22222222-2222-4222-8222-222222222222'
const objectRefId = '33333333-3333-4333-8333-333333333333'
const containerId = '44444444-4444-4444-8444-444444444444'

function rule(
  input: {
    family?: 'email_message' | 'email_thread' | 'email_attachment'
    historyStartAt?: string | null
    historyEndAt?: string | null
    includeAttachments?: boolean | null
  } = {}
): SemanticSourceAdmissionRule {
  const family = input.family ?? 'email_attachment'
  return {
    schema: 'sara.semantic-source-admission-rule.v1',
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    tenantId,
    workspaceKey: '00000000-0000-0000-0000-000000000000',
    scopeKind: 'tenant',
    ownerUserId: null,
    ruleKey: `rule.sha256:${'a'.repeat(64)}`,
    revision: 1,
    isCurrent: true,
    selector: normalizeSemanticSourceSelector({
      sourceFamily: family,
      sourceObjectRefId: objectRefId,
      sourceAccountId: accountId,
      externalContainerId: containerId,
      partyRole: 'counterparty',
      partyMatchType: 'exact_email',
      partyMatchValue: 'customer@example.com',
      direction: 'inbound',
    }),
    overrides: normalizeSemanticSourceAdmissionOverrides({
      enabled: true,
      admissionAction: 'include',
      processingPolicy: 'inherit',
      historyStartAt: input.historyStartAt ?? '2026-08-01T00:00:00.000Z',
      historyEndAt: input.historyEndAt ?? '2026-08-31T23:59:59.000Z',
      includeThreadContext: true,
      includeAttachments: input.includeAttachments ?? true,
      attachmentMimeAllowlist: ['application/pdf'],
      maxAttachmentBytes: 1_000,
      priority: 0,
    }),
    selectorHash: 'b'.repeat(64),
    supersedesRuleId: null,
    operationId: '55555555-5555-4555-8555-555555555555',
    createdBy: '66666666-6666-4666-8666-666666666666',
    createdAt: new Date('2026-08-01T00:00:00.000Z'),
    retiredAt: null,
  }
}

function candidate(): EmailSemanticPolicyCandidate {
  return {
    sourceFamily: 'email_attachment',
    sourceObjectRefId: objectRefId,
    sourceAccountId: accountId,
    externalContainerIds: [containerId],
    direction: 'inbound',
    occurredAt: new Date('2026-08-07T12:00:00.000Z'),
    parties: [
      { role: 'sender', emailNorm: 'customer@example.com' },
      { role: 'recipient', emailNorm: 'owner@example.test' },
      { role: 'counterparty', emailNorm: 'customer@example.com' },
    ],
    attachment: { mime: 'application/pdf', byteSize: 999 },
  }
}

describe('email semantic source policy matcher', () => {
  it('requires the exact selector and attachment override intersection', () => {
    const current = rule()
    expect(matchesEmailSemanticIncludeRule(current, candidate())).toBe(true)
    expect(
      matchesEmailSemanticIncludeRule(current, {
        ...candidate(),
        sourceAccountId: '77777777-7777-4777-8777-777777777777',
      })
    ).toBe(false)
    expect(
      matchesEmailSemanticIncludeRule(current, {
        ...candidate(),
        occurredAt: new Date('2026-09-01T00:00:00.000Z'),
      })
    ).toBe(false)
    expect(
      matchesEmailSemanticIncludeRule(current, {
        ...candidate(),
        attachment: { mime: 'application/pdf', byteSize: 1_001 },
      })
    ).toBe(false)
  })

  it('excludes attachment-disabled rules and exposes the requested history boundary', () => {
    const disabled = rule({ includeAttachments: false })
    expect(
      deriveEmailAdmissionPolicySnapshot([disabled], 'email_attachment', {
        requireAttachments: true,
      })
    ).toBeNull()

    const bounded = deriveEmailAdmissionPolicySnapshot([rule()], 'email_attachment', {
      requireAttachments: true,
    })
    expect(bounded).toMatchObject({
      historyStartAt: new Date('2026-08-01T00:00:00.000Z'),
      historyEndAt: new Date('2026-08-31T23:59:59.000Z'),
      unboundedHistory: false,
    })
  })

  it('uses the same family-local identity returned by admission in a multi-family tenant', () => {
    const attachmentRule = rule()
    const messageRule: SemanticSourceAdmissionRule = {
      ...rule({ family: 'email_message' }),
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      ruleKey: `rule.sha256:${'c'.repeat(64)}`,
      selectorHash: 'c'.repeat(64),
    }
    const snapshot = deriveEmailAdmissionPolicySnapshot(
      [attachmentRule, messageRule],
      'email_attachment',
      { requireAttachments: true }
    )

    expect(snapshot).toMatchObject(deriveSemanticSourceAdmissionPolicyIdentity([attachmentRule]))
    expect(snapshot?.hash).not.toBe(
      deriveSemanticSourceAdmissionPolicyIdentity([attachmentRule, messageRule]).hash
    )
  })
})
