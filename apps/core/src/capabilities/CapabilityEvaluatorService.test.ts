import { describe, expect, it } from 'vitest'
import { evaluateCapabilityTaskEvidence } from './CapabilityEvaluatorService'
import type { CapabilityBuildContext, SandboxExecutionResult } from './types'

function context(input: {
  template?: string | null
  items?: unknown[]
  assertions?: Record<string, unknown>
  attemptTestPlan?: Array<Record<string, unknown>>
}): CapabilityBuildContext {
  return {
    attempt: {
      plan_json: input.attemptTestPlan ? { test_plan: input.attemptTestPlan } : {},
    },
    spec: {
      execution_policy: {
        capability_template: input.template ?? null,
      },
      test_plan: [
        {
          input: {
            raw_request: 'Find newsletter emails.',
            items: input.items ?? [],
          },
          expected_output: {
            status: 'ok',
          },
          assertions: input.assertions ?? {},
        },
      ],
    },
  } as unknown as CapabilityBuildContext
}

function sandbox(output_json: Record<string, unknown>): SandboxExecutionResult {
  return {
    success: true,
    output_json,
    logs_ref: null,
    duration_ms: 10,
    error: null,
    resource_usage: {},
  }
}

describe('evaluateCapabilityTaskEvidence', () => {
  it('rejects generic placeholder output as task evidence', () => {
    const result = evaluateCapabilityTaskEvidence(
      context({
        assertions: {
          reject_generic_placeholder: true,
          require_non_empty_items: true,
        },
      }),
      sandbox({
        status: 'ok',
        data: {
          top_terms: [['newsletter', 1]],
          candidate_count: 0,
          request_token_count: 2,
        },
        confidence: 0.72,
        warnings: ['no_items_supplied'],
        metadata: {
          runtime: 'python_sandbox',
          side_effects: 'none',
        },
      })
    )

    expect(result.passed).toBe(false)
    expect(result.issues).toEqual(
      expect.arrayContaining(['representative_test_items_missing', 'generic_placeholder_output'])
    )
  })

  it('accepts representative newsletter discovery evidence', () => {
    const result = evaluateCapabilityTaskEvidence(
      context({
        template: 'email_newsletter_discovery_v1',
        items: [{ id: 'email-1' }, { id: 'email-2' }],
        assertions: {
          require_non_empty_items: true,
          min_candidate_count: 2,
          max_candidate_count: 2,
          candidate_array_key: 'newsletter_candidates',
          unique_candidate_key: 'sender_key',
          expected_candidate_ids: ['newsletter-sender-a', 'newsletter-sender-b'],
          expected_unique_candidate_values: ['a@example.test', 'b@example.test'],
          rejected_unique_candidate_values: ['security@example.test'],
          required_data_keys: ['newsletter_candidates', 'candidate_count', 'candidate_ids'],
          disallow_warnings: ['no_items_supplied', 'no_email_items_supplied'],
          min_confidence: 0.75,
          require_metadata: {
            capability_template: 'email_newsletter_discovery_v1',
            side_effects: 'none',
            network: false,
          },
        },
      }),
      sandbox({
        status: 'ok',
        data: {
          candidate_count: 2,
          candidate_ids: ['newsletter-sender-a', 'newsletter-sender-b'],
          newsletter_candidates: [
            { id: 'newsletter-sender-a', sender_key: 'a@example.test' },
            { id: 'newsletter-sender-b', sender_key: 'b@example.test' },
          ],
        },
        confidence: 0.82,
        warnings: [],
        metadata: {
          runtime: 'python_sandbox',
          side_effects: 'none',
          network: false,
          capability_template: 'email_newsletter_discovery_v1',
        },
      })
    )

    expect(result).toEqual({
      passed: true,
      issues: [],
      requiredChanges: [],
    })
  })

  it('rejects newsletter discovery evidence with duplicate unsubscribe sender targets', () => {
    const result = evaluateCapabilityTaskEvidence(
      context({
        template: 'email_newsletter_discovery_v1',
        items: [{ id: 'email-1' }, { id: 'email-2' }, { id: 'email-3' }],
        assertions: {
          require_non_empty_items: true,
          min_candidate_count: 2,
          max_candidate_count: 2,
          candidate_array_key: 'newsletter_candidates',
          unique_candidate_key: 'sender_key',
          required_data_keys: ['newsletter_candidates', 'candidate_count', 'candidate_ids'],
        },
      }),
      sandbox({
        status: 'ok',
        data: {
          candidate_count: 3,
          candidate_ids: ['email-1', 'email-2', 'email-3'],
          newsletter_candidates: [
            { id: 'email-1', sender_key: 'newsletter@example.test' },
            { id: 'email-2', sender_key: 'newsletter@example.test' },
            { id: 'email-3', sender_key: 'digest@example.test' },
          ],
        },
        confidence: 0.82,
        warnings: [],
        metadata: {
          runtime: 'python_sandbox',
          side_effects: 'none',
          network: false,
          capability_template: 'email_newsletter_discovery_v1',
        },
      })
    )

    expect(result.passed).toBe(false)
    expect(result.issues).toEqual(
      expect.arrayContaining([
        'candidate_count_above_expected',
        'duplicate_candidate_key:sender_key',
      ])
    )
  })

  it('requires real email-message provenance for real-data evidence tests', () => {
    const result = evaluateCapabilityTaskEvidence(
      context({
        template: 'email_newsletter_discovery_v1',
        attemptTestPlan: [
          {
            input: {
              raw_request: 'Find newsletter emails.',
              items: [
                {
                  id: 'fixture-1',
                  from_email: 'newsletter@acme.example',
                  subject: 'Synthetic fixture newsletter',
                },
              ],
            },
            expected_output: {
              status: 'ok',
              min_source_row_count: 1,
            },
            assertions: {
              require_real_data_source: 'email_message',
              min_source_row_count: 1,
              reject_synthetic_domains: ['.example', '.test', '.invalid'],
              candidate_array_key: 'newsletter_candidates',
              unique_candidate_key: 'sender_key',
              required_data_keys: ['newsletter_candidates', 'candidate_count', 'candidate_ids'],
            },
          },
        ],
      }),
      sandbox({
        status: 'ok',
        data: {
          candidate_count: 1,
          candidate_ids: ['newsletter-sender-newsletter@acme.example'],
          newsletter_candidates: [
            {
              id: 'newsletter-sender-newsletter@acme.example',
              sender_key: 'newsletter@acme.example',
            },
          ],
        },
        confidence: 0.82,
        warnings: [],
        metadata: {
          runtime: 'python_sandbox',
          side_effects: 'none',
          network: false,
          capability_template: 'email_newsletter_discovery_v1',
        },
      })
    )

    expect(result.passed).toBe(false)
    expect(result.issues).toEqual(
      expect.arrayContaining([
        'real_data_source_missing:email_message',
        'real_data_source_row_count_below_expected',
        'synthetic_fixture_domain_in_real_data_evidence',
      ])
    )
  })

  it('accepts real email-message provenance with deduped real sender targets', () => {
    const realDataSource = {
      source: 'tenant_email_message',
      table: 'email_message',
      source_row_count: 2,
      matched_row_count: 2,
      analyzed_row_count: 2,
      page_size: 1000,
      max_rows: 10000,
      has_more: false,
      coverage_status: 'complete',
      retrieved_at: '2026-05-13T08:00:00.000Z',
      sample_strategy: 'data_plan_predicate_scan',
      query_strategy: 'data_plan_predicate_scan:email_message:signals',
      query_hash: 'query-hash',
      tenant_scoped: true,
      synthetic_fixture: false,
      fields: ['id', 'from_email_norm', 'subject'],
      signal_terms: ['unsubscribe', 'newsletter'],
      warnings: [],
    }
    const dataPlan = {
      version: '2026-05-13.v1',
      source: 'email_message',
    }
    const result = evaluateCapabilityTaskEvidence(
      context({
        template: 'email_newsletter_discovery_v1',
        attemptTestPlan: [
          {
            input: {
              raw_request: 'Find newsletter emails.',
              data_plan: dataPlan,
              real_data_source: realDataSource,
              items: [
                { id: 'real-email-1', from_email: 'fixture216@example.invalid' },
                { id: 'real-email-2', from_email: 'fixture216@example.invalid' },
              ],
            },
            expected_output: {
              status: 'ok',
              min_source_row_count: 1,
            },
            assertions: {
              require_non_empty_items: true,
              require_data_plan: true,
              require_real_data_source: 'email_message',
              min_source_row_count: 1,
              reject_sample_strategy: 'recent_email_message_sample',
              require_complete_coverage: true,
              min_candidate_count: 1,
              reject_synthetic_domains: ['.example', '.test', '.invalid'],
              candidate_array_key: 'newsletter_candidates',
              unique_candidate_key: 'sender_key',
              required_data_keys: ['newsletter_candidates', 'candidate_count', 'candidate_ids'],
            },
          },
        ],
      }),
      sandbox({
        status: 'ok',
        data: {
          candidate_count: 1,
          candidate_ids: ['fixture5@example.invalid'],
          newsletter_candidates: [
            {
              id: 'fixture5@example.invalid',
              sender_key: 'fixture216@example.invalid',
              message_count: 2,
            },
          ],
        },
        confidence: 0.82,
        warnings: [],
        metadata: {
          runtime: 'python_sandbox',
          side_effects: 'none',
          network: false,
          capability_template: 'email_newsletter_discovery_v1',
          real_data_source: realDataSource,
          data_plan: dataPlan,
        },
      })
    )

    expect(result).toEqual({
      passed: true,
      issues: [],
      requiredChanges: [],
    })
  })

  it('allows truncated candidate arrays for real-data newsletter evidence', () => {
    const realDataSource = {
      source: 'tenant_email_message',
      table: 'email_message',
      source_row_count: 16172,
      matched_row_count: 9326,
      analyzed_row_count: 9326,
      page_size: 1000,
      max_rows: 10000,
      has_more: false,
      coverage_status: 'complete',
      retrieved_at: '2026-05-13T08:00:00.000Z',
      sample_strategy: 'data_plan_predicate_scan',
      query_strategy: 'data_plan_predicate_scan:email_message:signals',
      query_hash: 'query-hash',
      tenant_scoped: true,
      synthetic_fixture: false,
      fields: ['id', 'from_email_norm', 'subject'],
      signal_terms: ['unsubscribe', 'newsletter'],
      warnings: [],
    }
    const dataPlan = {
      version: '2026-05-13.v1',
      source: 'email_message',
    }
    const result = evaluateCapabilityTaskEvidence(
      context({
        template: 'email_newsletter_discovery_v1',
        attemptTestPlan: [
          {
            input: {
              raw_request: 'Find newsletter emails.',
              data_plan: dataPlan,
              real_data_source: realDataSource,
              items: [{ id: 'real-email-1', from_email: 'a@example.org' }],
            },
            expected_output: {
              status: 'ok',
              min_source_row_count: 1,
            },
            assertions: {
              require_non_empty_items: true,
              require_data_plan: true,
              require_real_data_source: 'email_message',
              min_source_row_count: 1,
              reject_sample_strategy: 'recent_email_message_sample',
              require_complete_coverage: true,
              min_candidate_count: 1,
              allow_candidate_truncation: true,
              candidate_array_key: 'newsletter_candidates',
              unique_candidate_key: 'sender_key',
              required_data_keys: ['newsletter_candidates', 'candidate_count', 'candidate_ids'],
            },
          },
        ],
      }),
      sandbox({
        status: 'ok',
        data: {
          candidate_count: 150,
          candidate_ids: ['newsletter-sender-a@example.org'],
          newsletter_candidates: [
            { id: 'newsletter-sender-a@example.org', sender_key: 'a@example.org' },
          ],
        },
        confidence: 0.82,
        warnings: [],
        metadata: {
          runtime: 'python_sandbox',
          side_effects: 'none',
          network: false,
          capability_template: 'email_newsletter_discovery_v1',
          real_data_source: realDataSource,
          data_plan: dataPlan,
        },
      })
    )

    expect(result).toEqual({
      passed: true,
      issues: [],
      requiredChanges: [],
    })
  })

  it('rejects representative evidence that misses expected candidates or returns rejected ones', () => {
    const result = evaluateCapabilityTaskEvidence(
      context({
        template: 'generic_item_scanner_v1',
        items: [{ id: 'positive' }, { id: 'negative' }],
        assertions: {
          require_non_empty_items: true,
          min_candidate_count: 1,
          expected_candidate_ids: ['positive'],
          rejected_candidate_ids: ['negative'],
          min_confidence: 0.7,
        },
      }),
      sandbox({
        status: 'ok',
        data: {
          candidate_count: 1,
          candidate_ids: ['negative'],
          candidates: [{ id: 'negative', confidence: 0.8 }],
        },
        confidence: 0.6,
        warnings: [],
        metadata: {
          runtime: 'python_sandbox',
          side_effects: 'none',
          network: false,
          capability_template: 'generic_item_scanner_v1',
        },
      })
    )

    expect(result.passed).toBe(false)
    expect(result.issues).toEqual(
      expect.arrayContaining([
        'expected_candidate_missing:positive',
        'rejected_candidate_returned:negative',
        'confidence_below_expected',
      ])
    )
  })

  it('accepts representative generic scanner evidence', () => {
    const result = evaluateCapabilityTaskEvidence(
      context({
        template: 'generic_item_scanner_v1',
        items: [{ id: 'item-1' }, { id: 'item-2' }],
        assertions: {
          reject_generic_placeholder: true,
          require_non_empty_items: true,
          min_candidate_count: 1,
          required_data_keys: ['candidates', 'candidate_count', 'candidate_ids'],
          disallow_warnings: ['no_items_supplied'],
          require_metadata: {
            capability_template: 'generic_item_scanner_v1',
            side_effects: 'none',
            network: false,
          },
        },
      }),
      sandbox({
        status: 'ok',
        data: {
          candidate_count: 1,
          candidate_ids: ['item-1'],
          candidates: [{ id: 'item-1', confidence: 0.75 }],
        },
        confidence: 0.86,
        warnings: [],
        metadata: {
          runtime: 'python_sandbox',
          side_effects: 'none',
          network: false,
          capability_template: 'generic_item_scanner_v1',
        },
      })
    )

    expect(result).toEqual({
      passed: true,
      issues: [],
      requiredChanges: [],
    })
  })

  it('uses repaired attempt test plans when evaluating task evidence', () => {
    const result = evaluateCapabilityTaskEvidence(
      context({
        template: 'generic_item_scanner_v1',
        assertions: {},
        attemptTestPlan: [
          {
            input: {
              raw_request: 'Find repeated senders.',
              items: [{ id: 'message-1' }, { id: 'message-2' }],
            },
            expected_output: {
              status: 'ok',
            },
            assertions: {
              require_non_empty_items: true,
              min_candidate_count: 1,
              required_data_keys: ['candidates', 'candidate_count', 'candidate_ids'],
              require_metadata: {
                capability_template: 'generic_item_scanner_v1',
              },
            },
          },
        ],
      }),
      sandbox({
        status: 'ok',
        data: {
          candidate_count: 1,
          candidate_ids: ['message-1'],
          candidates: [{ id: 'message-1' }],
        },
        confidence: 0.75,
        warnings: [],
        metadata: {
          capability_template: 'generic_item_scanner_v1',
        },
      })
    )

    expect(result).toEqual({
      passed: true,
      issues: [],
      requiredChanges: [],
    })
  })
})
