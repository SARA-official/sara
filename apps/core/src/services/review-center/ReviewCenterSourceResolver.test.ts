import { describe, expect, it } from 'vitest'

import type { ToolBrokerRepresentativeSuiteReport } from '../../toolbroker/rollout/ToolBrokerRepresentativeSuite'
import { hashRepresentativeEvidence } from '../atomic-units/promotion/RepresentativeEvidenceContracts'
import { presentToolBrokerM13Source, toolBrokerM13ItemBinding } from './ReviewCenterSourceResolver'

describe('Tool Broker M13 Review Center presentation', () => {
  it('presents every permitted M13 comparison dimension and fails closed when payload details are absent', () => {
    const diff = {
      diff_key: 'ambiguous-diff-1',
      window_key: 'window-before',
      artifact_ref: 'tool-broker-diff:ambiguous-diff-1',
      artifact_hash: 'a'.repeat(64),
    }
    const report = {
      schema: 'sara.toolbroker.representative-suite-report.v3',
      artifact_hash: 'b'.repeat(64),
      suite_key: 'representative-suite',
      suite_version: '3.0.0',
      capability_id: 'provider-neutral.capability',
      capability_version: '1.0.0',
      window_keys: ['window-before', 'window-after'],
      policy_identity: {
        policy_key: 'policy',
        policy_version: '1.0.0',
        policy_hash: 'c'.repeat(64),
      },
      human_review: {
        ambiguous_diffs: [diff],
        reviews: [
          {
            review_key: 'prior-secret-review',
            diff_key: diff.diff_key,
            disposition: 'approved',
            reviewer_ref: 'prior-secret-reviewer',
            reviewed_at: '2026-07-14T10:00:00.000Z',
            artifact_ref: diff.artifact_ref,
            artifact_hash: diff.artifact_hash,
          },
        ],
      },
    } as unknown as ToolBrokerRepresentativeSuiteReport

    const presentation = presentToolBrokerM13Source(report, diff, {
      reportArtifactHash: 'd'.repeat(64),
      sourceHash: 'e'.repeat(64),
    })
    const serialized = JSON.stringify(presentation)
    const primaryPresentation = JSON.stringify({
      ...presentation,
      technical: undefined,
    })

    expect(presentation.reviewQuestion).toMatch(/cannot determine/i)
    expect(presentation.evidenceExcerpts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label: 'What changed',
          excerpt: expect.stringMatching(/does not identify the changed behavior/i),
        }),
        expect.objectContaining({
          label: 'Baseline and candidate',
          excerpt: expect.stringMatching(/not embedded/i),
        }),
        expect.objectContaining({
          label: 'Metric or dimension',
          excerpt: expect.stringMatching(/no comparison metric or dimension/i),
        }),
        expect.objectContaining({
          label: 'Why review is needed',
          excerpt: expect.stringMatching(/classified this comparison as ambiguous/i),
        }),
        expect.objectContaining({
          label: 'Evidence coverage',
          excerpt: expect.stringMatching(/2 immutable representative windows/i),
        }),
      ])
    )
    expect(presentation.limitations).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/you can review the evaluation scope/i),
        expect.stringMatching(/you cannot review what changed/i),
        expect.stringMatching(/not loaded or authorized/i),
      ])
    )
    expect(primaryPresentation).not.toContain(diff.artifact_ref)
    expect(primaryPresentation).not.toContain(diff.artifact_hash)
    expect(serialized).toContain(diff.artifact_ref)
    expect(serialized).toContain(diff.artifact_hash)
    expect(serialized).not.toContain('prior-secret-review')
    expect(serialized).not.toContain('prior-secret-reviewer')
    expect(serialized).not.toContain('approved')
    expect(presentation.redactedContext).toMatch(/does not embed the comparison payload/i)

    const binding = toolBrokerM13ItemBinding(report, diff)
    expect(binding).toMatchObject({
      packetHash: report.artifact_hash,
      sourceItemRef: diff.diff_key,
      sourceRef: diff.artifact_ref,
      sourceHash: hashRepresentativeEvidence(diff),
      policyHash: report.policy_identity.policy_hash,
      lane: 'tool_broker',
    })
  })
})
