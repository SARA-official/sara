import { describe, expect, it } from 'vitest'
import type { AIProposalTable } from '../../../../../config/database'
import {
  ContactProposalReader,
  presentProposal,
  proposalActions,
} from '../../../work/proposal-reader'

const proposal: AIProposalTable = {
  id: '00000000-0000-4000-8000-000000000010',
  interaction_id: '00000000-0000-4000-8000-000000000011',
  agent_id: '00000000-0000-4000-8000-000000000012',
  hat_id: '00000000-0000-4000-8000-000000000013',
  person_id: '00000000-0000-4000-8000-000000000003',
  project_id: null,
  company_id: null,
  type: 'draft_reply',
  status: 'proposed',
  title: 'Reply to contact',
  summary: 'A summary',
  original_text: 'Original proposal',
  final_text: 'Edited proposal',
  actions: [{ type: 'reply' }],
  plan: {},
  source_automation_run_id: null,
  auto_execute: false,
  was_edited: true,
  feedback_notes: null,
  cost_tokens: 1,
  performance_metrics: {},
  accepted_at: null,
  decided_by_user_profile_id: null,
  decided_at: null,
  executed_at: null,
  tenant_id: '00000000-0000-4000-8000-000000000001',
  created_at: new Date('2026-09-01T10:00:00.000Z'),
  updated_at: new Date('2026-09-01T11:00:00.000Z'),
}

describe('W03-A2 proposal reader', () => {
  it('T02 preserves canonical proposal text, status, actor, timestamps, version and actions', () => {
    expect(presentProposal(proposal)).toMatchObject({
      id: proposal.id,
      type: 'draft_reply',
      status: 'proposed',
      originalText: 'Original proposal',
      finalText: 'Edited proposal',
      wasEdited: true,
      authorAgentRef: proposal.agent_id,
      createdAt: '2026-09-01T10:00:00.000Z',
      updatedAt: '2026-09-01T11:00:00.000Z',
      version: '2026-09-01T11:00:00.000Z',
      actions: ['edit', 'accept', 'reject'],
    })
  })

  it('does not expose send or approval behavior for terminal proposals', () => {
    expect(proposalActions('executed')).toEqual([])
    expect(proposalActions('rejected')).toEqual([])
    expect(proposalActions('cancelled')).toEqual([])
  })

  it('keeps direct company provenance without fabricating a missing interaction source', () => {
    const result = presentProposal({
      ...proposal,
      interaction_id: null,
      company_id: '00000000-0000-4000-8000-000000000020',
    })

    expect(result.sourceRefs).toContain('company:00000000-0000-4000-8000-000000000020')
    expect(result.sourceRefs).not.toContain('interaction:null')
  })

  it('reads proposals through the canonical list port and bounds the preview', async () => {
    const port = {
      list: async () => [proposal, { ...proposal, id: '00000000-0000-4000-8000-000000000014' }],
    }
    const result = await new ContactProposalReader(port).read(
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000003',
      1
    )
    expect(result.total).toBe(2)
    expect(result.items).toHaveLength(1)
  })
})
