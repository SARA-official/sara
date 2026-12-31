import { describe, expect, it } from 'vitest'
import {
  deriveSubprocessDeliveryTarget,
  subprocessArtifactRefSchema,
  subprocessBusinessDeliveryIdentity,
  subprocessCreatedRefSchema,
  subprocessEvidenceRefSchema,
  subprocessNextActionRefSchema,
  subprocessReviewedResultIdentity,
  subprocessTerminalResultCandidateSchema,
  subprocessUnresolvedRefSchema,
  validateSubprocessTerminalResult,
  type ExpectedOutputContractValidator,
} from './result'
import { ids, subprocessEnvelope } from './testFixtures'

const otherTenant = '20000000-0000-4000-8000-000000000001'
const resultId = '10000000-0000-4000-8000-000000000009'

function candidate(overrides: Record<string, unknown> = {}) {
  return {
    id: resultId,
    tenant_id: ids.tenant,
    subprocess_id: ids.subprocess,
    terminal_status: 'completed',
    result_json: { answer: 'ref-backed' },
    evidence_refs: [{ evidence_ref: 'evidence:1', version_ref: 'v1' }],
    artifact_refs: [{ artifact_ref: 'artifact:1' }],
    created_refs: [{ created_ref: 'object:1', created_type: 'object' }],
    unresolved: [],
    next_actions: [{ action_ref: 'action:1', action_code: 'owner_review' }],
    ...overrides,
  }
}

describe('P11 terminal subprocess result contract', () => {
  it('validates completed output against the immutable dispatch expected-output contract', () => {
    let receivedSchema: Readonly<Record<string, unknown>> | null = null
    const validator: ExpectedOutputContractValidator = {
      validate: ({ expectedOutputSchema, output }) => {
        receivedSchema = expectedOutputSchema
        return {
          valid:
            expectedOutputSchema.type === 'object' && typeof output === 'object' && output !== null,
          issueRefs: [],
        }
      },
    }

    const result = validateSubprocessTerminalResult({
      dispatch: subprocessEnvelope(),
      candidate: candidate(),
      expectedOutputValidator: validator,
    })

    expect(receivedSchema).toEqual({ type: 'object' })
    expect(result).toMatchObject({ schema_valid: true, outbox_state: 'pending' })
    expect(Object.isFrozen(result)).toBe(true)
  })

  it('rejects completed output that fails its expected-output contract', () => {
    expect(() =>
      validateSubprocessTerminalResult({
        dispatch: subprocessEnvelope(),
        candidate: candidate({ result_json: 'wrong shape' }),
        expectedOutputValidator: {
          validate: () => ({ valid: false, issueRefs: ['schema#/type'] }),
        },
      })
    ).toThrow('SUBPROCESS_RESULT_SCHEMA_INVALID: schema#/type')
  })

  it('keeps evidence, artifact, created, unresolved, and next-action metadata ref-only', () => {
    const schemas = [
      [subprocessEvidenceRefSchema, { evidence_ref: 'e:1', content: 'leak' }],
      [subprocessArtifactRefSchema, { artifact_ref: 'a:1', bytes: 'leak' }],
      [subprocessCreatedRefSchema, { created_ref: 'c:1', created_type: 'object', value: 'leak' }],
      [
        subprocessUnresolvedRefSchema,
        { unresolved_ref: 'u:1', reason_code: 'missing', prose: 'leak' },
      ],
      [subprocessNextActionRefSchema, { action_ref: 'n:1', action_code: 'review', prose: 'leak' }],
    ] as const

    for (const [schema, value] of schemas) {
      expect(schema.safeParse(value).success).toBe(false)
    }
  })

  it('rejects cross-tenant results and child-nominated recipients', () => {
    expect(() =>
      validateSubprocessTerminalResult({
        dispatch: subprocessEnvelope(),
        candidate: candidate({ tenant_id: otherTenant }),
        expectedOutputValidator: { validate: () => ({ valid: true, issueRefs: [] }) },
      })
    ).toThrow('SUBPROCESS_PRINCIPAL_MISMATCH')
    expect(
      subprocessTerminalResultCandidateSchema.safeParse({
        ...candidate(),
        recipient_session_id: '20000000-0000-4000-8000-000000000002',
      }).success
    ).toBe(false)
  })

  it('rejects a child-supplied persisted creation timestamp', () => {
    expect(
      subprocessTerminalResultCandidateSchema.safeParse({
        ...candidate(),
        created_at: '2026-08-14T12:00:00.000Z',
      }).success
    ).toBe(false)
  })

  it('server-derives one owner-parent target and stable exactly-once business identity', () => {
    const binding = {
      resultId,
      tenantId: ids.tenant,
      subprocessId: ids.subprocess,
      terminalStatus: 'completed' as const,
    }
    const target = deriveSubprocessDeliveryTarget({
      dispatch: subprocessEnvelope(),
      result: binding,
    })
    const dispatch = subprocessEnvelope()
    const identity = subprocessBusinessDeliveryIdentity({ dispatch, result: binding })

    expect(target).toEqual({
      targetType: 'owner_parent_session',
      tenantId: ids.tenant,
      ownerEmployeeId: ids.owner,
      parentSessionId: ids.parentSession,
    })
    expect(subprocessBusinessDeliveryIdentity({ dispatch, result: binding })).toBe(identity)
    expect(() =>
      deriveSubprocessDeliveryTarget({
        dispatch: subprocessEnvelope(),
        result: { ...binding, tenantId: otherTenant },
      })
    ).toThrow('SUBPROCESS_REPORTING_TARGET_INVALID')
  })

  it('binds reviewed publication identity to canonical persisted result kind and revision', () => {
    const first = subprocessReviewedResultIdentity({
      schema: 'sara.evidence-research.final-pack.v2',
      answer: 'Reviewed answer',
      evidence_refs: ['email:1'],
    })
    const reordered = subprocessReviewedResultIdentity({
      evidence_refs: ['email:1'],
      answer: 'Reviewed answer',
      schema: 'sara.evidence-research.final-pack.v2',
    })
    const changedText = subprocessReviewedResultIdentity({
      schema: 'sara.evidence-research.final-pack.v2',
      answer: 'Changed answer',
      evidence_refs: ['email:1'],
    })
    const changedKind = subprocessReviewedResultIdentity({
      schema: 'sara.evidence-research.final-pack.v3',
      answer: 'Reviewed answer',
      evidence_refs: ['email:1'],
    })

    expect(first).toEqual(reordered)
    expect(first).toMatchObject({
      result_kind: 'sara.evidence-research.final-pack.v2',
      review_revision_hash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
    })
    expect(changedText.review_revision_hash).not.toBe(first.review_revision_hash)
    expect(changedKind.result_kind).not.toBe(first.result_kind)
    expect(changedKind.review_revision_hash).not.toBe(first.review_revision_hash)
    expect(() => subprocessReviewedResultIdentity({ answer: 'missing schema' })).toThrow(
      'SUBPROCESS_REVIEWED_RESULT_INVALID'
    )
  })
})
