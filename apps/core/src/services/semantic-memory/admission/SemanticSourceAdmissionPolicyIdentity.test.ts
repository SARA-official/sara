import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'

import {
  normalizeSemanticSourceAdmissionOverrides,
  normalizeSemanticSourceSelector,
  type SemanticSourceAdmissionRule,
} from './SemanticSourceAdmissionContracts'
import {
  classifySemanticSourceAdmissionPolicyChange,
  deriveSemanticSourceAdmissionPolicyIdentity,
  MAIL_ADMISSION_IMPLEMENTATION_VERSION,
  EMAIL_MESSAGE_ADMISSION_IMPLEMENTATION_VERSION,
  SEMANTIC_SOURCE_ADMISSION_POLICY_IDENTITY_SCHEMA,
} from './SemanticSourceAdmissionPolicyIdentity'

const selector = normalizeSemanticSourceSelector({
  sourceFamily: 'email_message',
  sourceObjectRefId: null,
  sourceAccountId: null,
  externalContainerId: null,
  partyRole: 'any',
  partyMatchType: null,
  partyMatchValue: null,
  direction: 'any',
})

function overrides(
  input: Partial<ReturnType<typeof normalizeSemanticSourceAdmissionOverrides>> = {}
) {
  return normalizeSemanticSourceAdmissionOverrides({
    enabled: true,
    admissionAction: 'include',
    processingPolicy: 'inherit',
    historyStartAt: '2026-05-01T00:00:00.000Z',
    historyEndAt: null,
    includeThreadContext: true,
    includeAttachments: true,
    attachmentMimeAllowlist: null,
    maxAttachmentBytes: null,
    priority: 0,
    ...input,
  })
}

function rule(
  id: string,
  revision: number,
  ruleOverrides = overrides()
): SemanticSourceAdmissionRule {
  return {
    schema: 'sara.semantic-source-admission-rule.v1',
    id,
    tenantId: '11111111-1111-4111-8111-111111111111',
    workspaceKey: '00000000-0000-0000-0000-000000000000',
    scopeKind: 'tenant',
    ownerUserId: null,
    ruleKey: `rule.sha256:${id.replaceAll('-', '').padEnd(64, '0').slice(0, 64)}`,
    revision,
    isCurrent: true,
    selector,
    overrides: ruleOverrides,
    selectorHash: 'a'.repeat(64),
    supersedesRuleId: null,
    operationId: '22222222-2222-4222-8222-222222222222',
    createdBy: '33333333-3333-4333-8333-333333333333',
    createdAt: new Date('2026-08-02T00:00:00.000Z'),
    retiredAt: null,
  }
}

describe('Semantic source admission policy identity', () => {
  it('changes mail identity when code semantics are versioned, without changing the chat identity', () => {
    const mail = rule('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 1)
    const legacy = createHash('sha256').update(JSON.stringify({
      schema: SEMANTIC_SOURCE_ADMISSION_POLICY_IDENTITY_SCHEMA,
      current_rules: [{rule_key:mail.ruleKey,revision:mail.revision,selector_hash:mail.selectorHash}],
    })).digest('hex')
    const current = deriveSemanticSourceAdmissionPolicyIdentity([mail])
    expect(MAIL_ADMISSION_IMPLEMENTATION_VERSION).toBe('mail-admission.v2.8')
    expect(current.hash).not.toBe(legacy)
    expect(deriveSemanticSourceAdmissionPolicyIdentity([mail])).toEqual(current)
    const chat = {...mail,selector:{...mail.selector,sourceFamily:'chat' as const}}
    expect(deriveSemanticSourceAdmissionPolicyIdentity([chat]).hash).toBe(legacy)
  })
  it('refreshes message reasons once without changing the existing attachment identity', () => {
    const mail = rule('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 1)
    const previous = createHash('sha256').update(JSON.stringify({
      schema: SEMANTIC_SOURCE_ADMISSION_POLICY_IDENTITY_SCHEMA,
      current_rules: [{ rule_key: mail.ruleKey, revision: mail.revision, selector_hash: mail.selectorHash }],
      mail_admission_implementation: MAIL_ADMISSION_IMPLEMENTATION_VERSION,
    })).digest('hex')
    expect(EMAIL_MESSAGE_ADMISSION_IMPLEMENTATION_VERSION).toBe('mail-admission.v2.8-canonical-empty.1-V1')
    const current = deriveSemanticSourceAdmissionPolicyIdentity([mail])
    expect(current.hash).not.toBe(previous)
    expect(deriveSemanticSourceAdmissionPolicyIdentity([mail])).toEqual(current)
    const attachment = { ...mail, selector: { ...mail.selector, sourceFamily: 'email_attachment' as const } }
    expect(deriveSemanticSourceAdmissionPolicyIdentity([attachment]).hash).toBe(previous)
  })

  it('is stable across input order and changes with immutable revisions', () => {
    const left = rule('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 1)
    const right = rule('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 1)
    expect(deriveSemanticSourceAdmissionPolicyIdentity([left, right])).toEqual(
      deriveSemanticSourceAdmissionPolicyIdentity([right, left])
    )
    expect(deriveSemanticSourceAdmissionPolicyIdentity([left])).toEqual(
      deriveSemanticSourceAdmissionPolicyIdentity([
        { ...left, id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' },
      ])
    )
    expect(deriveSemanticSourceAdmissionPolicyIdentity([left]).hash).not.toBe(
      deriveSemanticSourceAdmissionPolicyIdentity([{ ...left, revision: 2 }]).hash
    )
  })

  it('classifies narrowing and exclusion as contraction', () => {
    const current = rule('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 1)
    expect(
      classifySemanticSourceAdmissionPolicyChange({
        current,
        next: overrides({ historyStartAt: '2026-07-01T00:00:00.000Z' }),
      })
    ).toBe('contraction')
    expect(
      classifySemanticSourceAdmissionPolicyChange({
        current,
        next: overrides({ admissionAction: 'exclude' }),
      })
    ).toBe('contraction')
  })

  it('classifies widening as expansion and processing-only changes separately', () => {
    const current = rule('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 1)
    expect(
      classifySemanticSourceAdmissionPolicyChange({
        current,
        next: overrides({ historyStartAt: '2026-01-01T00:00:00.000Z' }),
      })
    ).toBe('expansion')
    expect(
      classifySemanticSourceAdmissionPolicyChange({
        current,
        next: overrides({ processingPolicy: 'local_only' }),
      })
    ).toBe('profile_change')
  })

  it('gives conservative contraction precedence to mixed or priority changes', () => {
    const current = rule('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 1)
    expect(
      classifySemanticSourceAdmissionPolicyChange({
        current,
        next: overrides({
          historyStartAt: '2026-06-01T00:00:00.000Z',
          historyEndAt: '2026-06-30T00:00:00.000Z',
        }),
      })
    ).toBe('contraction')
    expect(
      classifySemanticSourceAdmissionPolicyChange({ current, next: overrides({ priority: 1 }) })
    ).toBe('contraction')
  })

  it('omits disabled rules from effective identity and classifies enabled no-op revisions', () => {
    const current = rule('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 1)
    const disabled = rule('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 1, overrides({ enabled: false }))
    expect(deriveSemanticSourceAdmissionPolicyIdentity([current, disabled])).toEqual(
      deriveSemanticSourceAdmissionPolicyIdentity([current])
    )
    expect(classifySemanticSourceAdmissionPolicyChange({ current, next: current.overrides })).toBe(
      'profile_change'
    )
  })
})
