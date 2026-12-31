import { describe, expect, it } from 'vitest'

import { validateWorkPlannerPlan } from './WorkPlannerService'
import {
  buildToolBrokerBriefPlan,
  TOOL_BROKER_BRIEF_CAPABILITY_ID,
} from './ToolBrokerBriefPlanBuilder'

describe('buildToolBrokerBriefPlan', () => {
  it('builds independent source nodes and one final aggregation node', () => {
    const plan = buildToolBrokerBriefPlan({
      subject: { entity: 'company', query: 'Example Industries' },
      sources: [
        {
          source_key: 'mail',
          kind: 'email_retrieval',
          request: { query_terms: ['Example Industries'], order_by: 'newest_first' },
        },
        {
          source_key: 'billing',
          kind: 'semantic_connector_read',
          semantic_intent: {
            operation: 'read',
            entity: 'invoice',
            mode: 'latest_n',
            provider: 'configured-provider',
            count: 5,
            result_level: 'full',
          },
        },
      ],
    })

    expect(() => validateWorkPlannerPlan(plan)).not.toThrow()
    expect(plan.capability_id).toBe(TOOL_BROKER_BRIEF_CAPABILITY_ID)
    expect(plan.nodes.map((node) => node.node_key)).toEqual([
      'source_mail',
      'source_billing',
      'final_pack',
    ])
    expect(plan.nodes.slice(0, 2).every((node) => !('depends_on' in node))).toBe(true)
    expect(plan.nodes.slice(0, 2).every((node) => node.parallelizable === true)).toBe(true)
    expect(plan.nodes[2]).toMatchObject({
      node_type: 'final_pack',
      depends_on: ['source_mail', 'source_billing'],
      parallelizable: false,
    })
    expect((plan.nodes[1].input.semantic_intent as Record<string, unknown>).result_level).toBe(
      'preview'
    )
    expect((plan.nodes[1].input.semantic_intent as Record<string, unknown>).coverage_goal).toBe(
      'bounded'
    )
  })

  it('keeps topology independent of provider names and natural language', () => {
    const topology = (query: string, provider: string, entity: string) =>
      buildToolBrokerBriefPlan({
        subject: { entity, query },
        sources: [
          {
            source_key: 'messages',
            kind: 'email_retrieval',
            request: { query_terms: [query] },
          },
          {
            source_key: 'records',
            kind: 'semantic_connector_read',
            semantic_intent: {
              operation: 'read',
              entity,
              mode: 'search',
              provider,
              query,
              result_level: 'preview',
            },
          },
        ],
      }).nodes.map(({ node_key, node_type, depends_on, parallelizable }) => ({
        node_key,
        node_type,
        depends_on,
        parallelizable,
      }))

    expect(topology('Example Industries', 'system-a', 'company')).toEqual(
      topology('別の問い合わせ', 'system-b', 'organization')
    )
  })

  it('supports the maximum source fanout without introducing dependencies between sources', () => {
    const plan = buildToolBrokerBriefPlan({
      subject: { entity: 'customer', query: 'Target' },
      sources: Array.from({ length: 8 }, (_, index) => ({
        source_key: `source_${index + 1}`,
        kind: 'semantic_connector_read' as const,
        max_preview_records: 20,
        semantic_intent: {
          operation: 'read',
          entity: 'interaction',
          mode: 'search',
          provider: `provider-${index + 1}`,
          count: 100,
          result_level: 'full',
        },
      })),
    })

    expect(plan.nodes).toHaveLength(9)
    expect(plan.nodes.slice(0, 8).every((node) => node.depends_on === undefined)).toBe(true)
    expect(
      plan.nodes.slice(0, 8).every((node) => {
        const intent = node.input.semantic_intent as Record<string, unknown>
        return intent.count === 20 && intent.result_level === 'preview'
      })
    ).toBe(true)
  })

  it('rejects invalid source counts, duplicate keys, and unbounded previews', () => {
    const source = {
      source_key: 'only',
      kind: 'email_retrieval' as const,
      request: { query_terms: ['Target'] },
    }
    expect(() =>
      buildToolBrokerBriefPlan({
        subject: { entity: 'customer', query: 'Target' },
        sources: [source],
      })
    ).toThrow(/between 2 and 8/i)
    expect(() =>
      buildToolBrokerBriefPlan({
        subject: { entity: 'customer', query: 'Target' },
        sources: [source, source],
      })
    ).toThrow(/duplicate/i)
    expect(() =>
      buildToolBrokerBriefPlan({
        subject: { entity: 'customer', query: 'Target' },
        sources: [source, { ...source, source_key: 'other', max_preview_records: 21 }],
      })
    ).toThrow(/between 1 and 20/i)
  })
})
