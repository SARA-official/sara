import { describe, expect, it } from 'vitest'

import {
  buildChatUploadPreparationPlan,
  type StartChatUploadPreparationInput,
} from './ChatUploadPreparationBrokerService'

function inputWithAssetCount(count: number): StartChatUploadPreparationInput {
  return {
    tenantId: '00000000-0000-4000-8000-000000000001',
    requestedBy: '00000000-0000-4000-8000-000000000002',
    agentSessionId: '00000000-0000-4000-8000-000000000003',
    agentSessionRunId: '00000000-0000-4000-8000-000000000004',
    sourceMessageId: '00000000-0000-4000-8000-000000000005',
    assets: Array.from({ length: count }, (_, index) => ({
      asset_id: `10000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      asset_version_id: `20000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      filename: `file-${index + 1}.csv`,
    })),
  }
}

describe('ChatUploadPreparationBrokerService plan', () => {
  it('prepares 50 files in one run with bounded 20-file planner chunks', () => {
    const plan = buildChatUploadPreparationPlan(inputWithAssetCount(50))
    const startNodes = plan.nodes.filter((node) => node.node_type === 'extraction_job_start')
    const waitNodes = plan.nodes.filter((node) => node.node_type === 'extraction_job_wait')

    expect(startNodes).toHaveLength(3)
    expect(waitNodes).toHaveLength(3)
    expect(startNodes.map((node) => (node.input.assets as unknown[]).length)).toEqual([20, 20, 10])
    expect(waitNodes.map((node) => (node.input.assets as unknown[]).length)).toEqual([20, 20, 10])
    expect(plan.nodes.every((node) => node.required)).toBe(true)
  })
})
