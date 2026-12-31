import { describe, expect, it } from 'vitest'
import { validateWorkPlannerPlan } from './WorkPlannerService'
import { buildCaseResearchPlan } from './CaseResearchPlanBuilder'

describe('buildCaseResearchPlan', () => {
  it('builds parallel exact-ref traces before synthesis and durable persistence', () => {
    const plan = buildCaseResearchPlan({
      goal: 'Verify the evidence chain.',
      start_refs: ['email_message:one', 'asset_version:two'],
      claims: [
        {
          claim_key: 'document-sent',
          claim_type: 'attachment_transmission',
          predicate: 'sent',
          statement: 'The document was attached to the sent message.',
          evidence_refs: ['email_attachment:three'],
        },
      ],
      include_visual_verification: true,
    })

    expect(() => validateWorkPlannerPlan(plan)).not.toThrow()
    expect(plan.nodes.map((node) => node.node_key)).toEqual([
      'trace_01',
      'trace_02',
      'synthesize_claims',
      'persist_dossier',
    ])
    expect(plan.nodes[0].parallelizable).toBe(true)
    expect(plan.nodes[2].depends_on).toEqual(['trace_01', 'trace_02'])
    expect(plan.nodes[3].depends_on).toEqual(['trace_01', 'trace_02', 'synthesize_claims'])
  })

  it('keeps topology independent of fixture names, dates, and providers', () => {
    const build = (goal: string, ref: string) =>
      buildCaseResearchPlan({
        goal,
        start_refs: [ref],
        claims: [
          {
            claim_key: 'claim',
            claim_type: 'fact',
            predicate: 'exists',
            statement: goal,
            evidence_refs: [ref],
          },
        ],
      }).nodes.map(({ node_key, node_type, depends_on }) => ({ node_key, node_type, depends_on }))

    expect(build('Question A', 'email_message:first')).toEqual(
      build('Completely different question', 'asset:second')
    )
  })

  it('rejects a case without exact source refs or claims', () => {
    expect(() =>
      buildCaseResearchPlan({ goal: 'Missing source', start_refs: [], claims: [] })
    ).toThrow(/source ref/i)
  })
})
