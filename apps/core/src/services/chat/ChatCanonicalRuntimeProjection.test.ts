import { describe, expect, it, vi } from 'vitest'

import { chatContextBrokerCoverage } from '../atomic-units/AtomicUnitChatContextSemanticSource'
import type { AtomicSemanticResolutionResult } from '../atomic-units/AtomicUnitSemanticResolutionFacade'
import {
  ChatCanonicalRuntimeProjectionService,
  readCoverageFromRuns,
  readCompactionDisclosure,
} from './ChatCanonicalRuntimeProjection'

interface JoinStub {
  onRef(...args: unknown[]): JoinStub
}

function fakeDb(rows: Record<string, unknown[] | Error>) {
  const calls: Array<{ table: string; selected: unknown }> = []
  return {
    calls,
    selectFrom: vi.fn((table: string) => {
      const chain: Record<string, any> = {}
      chain.select = vi.fn((selected: unknown) => {
        calls.push({ table, selected })
        return chain
      })
      chain.leftJoin = vi.fn((_table: string, callback: (join: any) => unknown) => {
        const join: JoinStub = { onRef: vi.fn(() => join) }
        callback(join)
        return chain
      })
      for (const method of ['where', 'orderBy']) {
        chain[method] = vi.fn(() => chain)
      }
      chain.execute = vi.fn(async () => {
        const value = rows[table]
        if (value instanceof Error) throw value
        return value ?? []
      })
      return chain
    }),
  }
}

const now = new Date('2026-07-12T10:00:00.000Z')

function broker(overrides: Record<string, unknown> = {}) {
  return {
    id: 'broker-1',
    agent_session_run_id: 'agent-run-1',
    capability_id: 'evidence_dossier_create',
    capability_version: '1.0.0',
    adapter_key: 'prepared_evidence',
    adapter_version: '1.0.0',
    status: 'executing',
    status_message: 'Building evidence.',
    result_json: null,
    coverage_json: {},
    semantic_progress_at: now,
    updated_at: now,
    ...overrides,
  }
}

function planner(overrides: Record<string, unknown> = {}) {
  return {
    id: 'planner-1',
    parent_broker_run_id: 'broker-1',
    status: 'waiting_for_user',
    status_message: 'Choose the source account to continue.',
    budget_profile: 'forensic',
    partial_result_json: { coverage_gaps: ['One mailbox is not connected.'] },
    final_result_json: null,
    coverage_json: {},
    semantic_progress_at: now,
    updated_at: now,
    ...overrides,
  }
}

function writeProposal(overrides: Record<string, unknown> = {}) {
  return {
    proposal_id: 'proposal-1',
    agent_session_run_id: 'agent-run-1',
    proposal_status: 'awaiting_confirmation',
    risk_class: 'external',
    capability_id: 'moco.invoice.create',
    capability_version: '1.0.0',
    provider_key: 'moco',
    resource_key: 'invoices',
    action_key: 'create',
    preview_json: {
      summary: 'Create invoice INV-42 for ACME GmbH.',
      changes: [{ field: 'amount', before: null, after: 1_250 }],
      warnings: ['This change affects an external system.'],
      affected_refs: ['moco:company:42'],
    },
    proposal_hash: 'a'.repeat(64),
    command_id: null,
    expires_at: new Date('2026-07-12T10:05:00.000Z'),
    confirmed_at: null,
    cancelled_at: null,
    created_at: now,
    updated_at: now,
    ...overrides,
  }
}

describe('ChatCanonicalRuntimeProjectionService', () => {
  it('projects a precise resumable needs-input state from canonical planner data', async () => {
    const service = new ChatCanonicalRuntimeProjectionService(
      fakeDb({
        tool_broker_run: [broker()],
        workplanner_run: [planner()],
        workplanner_node: [
          {
            run_id: 'planner-1',
            node_key: 'resolve_mailbox',
            node_type: 'entity_resolve',
            status: 'waiting_for_user',
            updated_at: now,
          },
        ],
        workplanner_event: [
          {
            run_id: 'planner-1',
            node_id: 'node-1',
            event_type: 'workplanner.node.needs_input',
            status: 'waiting_for_user',
            safe_detail_json: { question: 'Which mailbox should SARA inspect?' },
            created_at: now,
          },
        ],
      }) as any
    )

    const result = await service.loadOne({
      tenantId: 'tenant-1',
      agentSessionRunId: 'agent-run-1',
    })

    expect(result).toMatchObject({
      state: 'needs_input',
      title: 'SARA needs your input',
      needs_input: {
        message: 'Which mailbox should SARA inspect?',
        node_key: 'resolve_mailbox',
      },
      coverage_gaps: ['One mailbox is not connected.'],
      cancellable: true,
      write_proposals: [],
    })
  })

  it('projects a durable partial dossier instead of presenting it as a failure', async () => {
    const service = new ChatCanonicalRuntimeProjectionService(
      fakeDb({
        tool_broker_run: [
          broker({
            status: 'partial',
            status_message: 'Case research completed with explicit limits.',
            result_json: {
              dossier_ref: 'evidence_dossier:dossier-1',
              dossier_status: 'partial',
            },
            coverage_json: { gaps: ['Visual verification is unavailable.'] },
          }),
        ],
        workplanner_run: [
          planner({
            status: 'partial',
            status_message: 'The dossier is usable with limitations.',
            final_result_json: { status: 'partial' },
          }),
        ],
        workplanner_node: [],
        workplanner_event: [],
      }) as any
    )

    const result = await service.loadOne({
      tenantId: 'tenant-1',
      agentSessionRunId: 'agent-run-1',
    })

    expect(result).toMatchObject({
      state: 'partial',
      partial: true,
      cancellable: false,
      artifact: {
        kind: 'dossier',
        ref: 'evidence_dossier:dossier-1',
        status: 'partial',
      },
    })
    expect(result?.coverage_gaps).toContain('Visual verification is unavailable.')
  })

  it('carries a retrieval branch gap code from the run coverage into the projected gaps', async () => {
    // The run coverage is what `terminalWorkPlannerCoverageJson` writes from
    // `buildWorkPlannerPartialResult`: the retrieval node's branch gaps as stable codes. The chat
    // projection must hand them on verbatim so the page can label them.
    const service = new ChatCanonicalRuntimeProjectionService(
      fakeDb({
        tool_broker_run: [
          broker({ status: 'completed', status_message: 'Retrieval completed.' }),
        ],
        workplanner_run: [
          planner({
            status: 'completed',
            status_message: 'Planned work completed.',
            partial_result_json: null,
            final_result_json: {
              status: 'completed',
              coverage_gaps: ['retrieval.atomic.representation_store_unreadable'],
            },
            coverage_json: {
              completed_nodes: 1,
              failed_nodes: 0,
              coverage_gaps: [
                'retrieval.atomic.representation_store_unreadable',
                'retrieval.sparse.branch_partial',
              ],
            },
          }),
        ],
        workplanner_node: [],
        workplanner_event: [],
      }) as any
    )

    const result = await service.loadOne({
      tenantId: 'tenant-1',
      agentSessionRunId: 'agent-run-1',
    })

    expect(result?.coverage_gaps).toEqual([
      'retrieval.atomic.representation_store_unreadable',
      'retrieval.sparse.branch_partial',
    ])
  })

  it('recognizes an exact persistence-partial envelope on a completed broker run', async () => {
    const service = new ChatCanonicalRuntimeProjectionService(
      fakeDb({
        tool_broker_run: [
          broker({
            status: 'completed',
            result_json: {
              schema: 'sara.toolbroker.persistence-partial.v1',
              status: 'partial',
              partial: true,
              truncation: { reason: 'max_persisted_bytes_exceeded' },
            },
          }),
        ],
        workplanner_run: [planner({ status: 'completed', final_result_json: null })],
        workplanner_node: [],
        workplanner_event: [],
      }) as any
    )

    const result = await service.loadOne({
      tenantId: 'tenant-1',
      agentSessionRunId: 'agent-run-1',
    })

    expect(result).toMatchObject({
      state: 'partial',
      partial: true,
      artifact: { kind: 'broker_result', status: 'partial' },
    })
  })

  it('ignores partial decoys and preserves higher-priority runtime states', async () => {
    const load = (
      overrides: Record<string, unknown>,
      plannerOverrides: Record<string, unknown> = {}
    ) =>
      new ChatCanonicalRuntimeProjectionService(
        fakeDb({
          tool_broker_run: [broker(overrides)],
          workplanner_run: [
            planner({ status: 'completed', final_result_json: null, ...plannerOverrides }),
          ],
          workplanner_node: [],
          workplanner_event: [],
        }) as any
      ).loadOne({ tenantId: 'tenant-1', agentSessionRunId: 'agent-run-1' })

    await expect(
      load({
        status: 'completed',
        result_json: { schema: 'other.partial.v1', status: 'partial', partial: true },
      })
    ).resolves.toMatchObject({ state: 'completed', partial: false })
    await expect(
      load({
        status: 'completed',
        result_json: {
          schema: 'sara.toolbroker.persistence-partial.v1',
          status: 'partial',
          partial: false,
        },
      })
    ).resolves.toMatchObject({ state: 'completed', partial: false })
    await expect(
      load({
        status: 'completed',
        result_json: {
          result: {
            schema: 'sara.toolbroker.persistence-partial.v1',
            status: 'partial',
            partial: true,
          },
        },
      })
    ).resolves.toMatchObject({ state: 'completed', partial: false })
    await expect(
      load({
        status: 'failed',
        result_json: {
          schema: 'sara.toolbroker.persistence-partial.v1',
          status: 'partial',
          partial: true,
        },
      })
    ).resolves.toMatchObject({ state: 'failed', partial: false })
    await expect(
      load({
        status: 'timed_out',
        result_json: {
          schema: 'sara.toolbroker.persistence-partial.v1',
          status: 'partial',
          partial: true,
        },
      })
    ).resolves.toMatchObject({ state: 'timed_out', partial: false })
    await expect(
      load(
        {
          status: 'completed',
          result_json: {
            schema: 'sara.toolbroker.persistence-partial.v1',
            status: 'partial',
            partial: true,
          },
        },
        { status: 'waiting_for_user' }
      )
    ).resolves.toMatchObject({ state: 'needs_input', partial: false })
    await expect(
      load(
        {
          status: 'completed',
          result_json: {
            schema: 'sara.toolbroker.persistence-partial.v1',
            status: 'partial',
            partial: true,
          },
        },
        { status: 'cancelled' }
      )
    ).resolves.toMatchObject({ state: 'cancelled', partial: false })
    await expect(
      load({
        status: 'cancel_requested',
        result_json: {
          schema: 'sara.toolbroker.persistence-partial.v1',
          status: 'partial',
          partial: true,
        },
      })
    ).resolves.toMatchObject({ state: 'cancel_requested', partial: false })
  })

  it('projects adapter limitations losslessly from the canonical nested result metadata', async () => {
    const longLimitation = 'A'.repeat(301)
    const samePrefixLimitation = `${'A'.repeat(300)}B`
    const legacyLongGap = 'L'.repeat(301)
    const limitations = [
      'First limitation',
      longLimitation,
      samePrefixLimitation,
      ...Array.from({ length: 8 }, (_, index) => `Limitation ${index + 1}`),
      'First limitation',
      'Second limitation',
      legacyLongGap.slice(0, 300),
      null,
      { value: 'ignored object' },
      42,
      '   ',
    ]
    const existingGaps = [
      legacyLongGap,
      ...Array.from({ length: 9 }, (_, index) => `Existing gap ${index + 2}`),
    ]
    const service = new ChatCanonicalRuntimeProjectionService(
      fakeDb({
        tool_broker_run: [
          broker({
            result_json: {
              result: {
                read_adapter_meta: {
                  limitations,
                },
                limitations: ['ignored nested result limitation decoy'],
                read_adapter_meta_decoy: { limitations: ['ignored outer decoy'] },
                meta: { limitations: ['ignored result meta decoy'] },
                warnings: ['ignored warning'],
                nested: { limitations: ['ignored nested limitation'] },
              },
              read_adapter_meta: { limitations: ['ignored outer adapter decoy'] },
              limitations: ['ignored result limitation decoy'],
            },
            coverage_json: { gaps: existingGaps },
          }),
        ],
        workplanner_run: [
          planner({
            partial_result_json: { limitations: ['ignored planner limitation decoy'] },
            coverage_json: { gaps: ['ignored planner gap decoy'] },
          }),
        ],
      }) as any
    )

    const result = await service.loadOne({
      tenantId: 'tenant-1',
      agentSessionRunId: 'agent-run-1',
    })

    expect(result?.coverage_gaps).toEqual([
      legacyLongGap.slice(0, 300),
      'Existing gap 2',
      'Existing gap 3',
      'Existing gap 4',
      'Existing gap 5',
      'Existing gap 6',
      'Existing gap 7',
      'Existing gap 8',
      'First limitation',
      longLimitation,
      samePrefixLimitation,
      'Limitation 1',
      'Limitation 2',
      'Limitation 3',
      'Limitation 4',
      'Limitation 5',
      'Limitation 6',
      'Limitation 7',
      'Limitation 8',
      'Second limitation',
    ])
  })

  it('does not return another tenant or an unrelated agent run', async () => {
    const db = fakeDb({ tool_broker_run: [] })
    const service = new ChatCanonicalRuntimeProjectionService(db as any)

    await expect(
      service.loadOne({ tenantId: 'tenant-b', agentSessionRunId: 'agent-run-foreign' })
    ).resolves.toBeNull()
    expect(db.selectFrom).toHaveBeenCalledWith('tool_broker_run')
  })

  it('preserves canonical runtime history when the additive proposal table is not installed', async () => {
    const missingTable = Object.assign(
      new Error('relation "tool_broker_write_proposal" does not exist'),
      { code: '42P01' }
    )
    const service = new ChatCanonicalRuntimeProjectionService(
      fakeDb({
        'tool_broker_write_proposal as proposal': missingTable,
        tool_broker_run: [broker({ status: 'completed' })],
        workplanner_run: [],
      }) as any
    )

    await expect(
      service.loadOne({ tenantId: 'tenant-1', agentSessionRunId: 'agent-run-1' })
    ).resolves.toMatchObject({
      state: 'completed',
      broker: { id: 'broker-1' },
      write_proposals: [],
    })
  })

  it('preserves the existing broker projection when no write proposal exists', async () => {
    const service = new ChatCanonicalRuntimeProjectionService(
      fakeDb({
        'tool_broker_write_proposal as proposal': [],
        tool_broker_run: [broker()],
        workplanner_run: [],
      }) as any
    )

    await expect(
      service.loadOne({ tenantId: 'tenant-1', agentSessionRunId: 'agent-run-1' })
    ).resolves.toMatchObject({
      state: 'active',
      broker: { id: 'broker-1' },
      write_proposals: [],
    })
  })

  it('hydrates a proposal-only Agent Box snapshot after history reload', async () => {
    const db = fakeDb({
      'tool_broker_write_proposal as proposal': [writeProposal()],
      tool_broker_run: [],
    })

    const firstLoad = await new ChatCanonicalRuntimeProjectionService(db as any).loadOne({
      tenantId: 'tenant-1',
      agentSessionRunId: 'agent-run-1',
    })
    const reloaded = await new ChatCanonicalRuntimeProjectionService(db as any).loadOne({
      tenantId: 'tenant-1',
      agentSessionRunId: 'agent-run-1',
    })

    expect(firstLoad).toEqual(reloaded)
    expect(reloaded).toMatchObject({
      state: 'needs_input',
      title: 'SARA prepared a change for review',
      broker: null,
      cancellable: false,
      write_proposals: [
        {
          schema: 'sara.chat.controlled-write-proposal.v1',
          id: 'proposal-1',
          status: 'awaiting_confirmation',
          risk: 'external',
          capability: { id: 'moco.invoice.create', version: '1.0.0' },
          target: {
            provider_key: 'moco',
            resource_key: 'invoices',
            action_key: 'create',
          },
          proposal_hash: 'a'.repeat(64),
          command_id: null,
        },
      ],
    })
  })

  it('projects terminal proposal and command status without reactivating the chat run', async () => {
    const service = new ChatCanonicalRuntimeProjectionService(
      fakeDb({
        'tool_broker_write_proposal as proposal': [
          writeProposal({
            proposal_status: 'succeeded',
            command_id: '11111111-1111-4111-8111-111111111111',
            confirmed_at: new Date('2026-07-12T10:01:00.000Z'),
            updated_at: new Date('2026-07-12T10:02:00.000Z'),
          }),
        ],
        tool_broker_run: [],
      }) as any
    )

    const result = await service.loadOne({
      tenantId: 'tenant-1',
      agentSessionRunId: 'agent-run-1',
    })

    expect(result).toMatchObject({
      state: 'completed',
      cancellable: false,
      updated_at: '2026-07-12T10:02:00.000Z',
      write_proposals: [
        {
          status: 'succeeded',
          command_id: '11111111-1111-4111-8111-111111111111',
          confirmed_at: '2026-07-12T10:01:00.000Z',
        },
      ],
    })
  })

  it('surfaces a persisted proposal after a completed broker run as human input, not stale work', async () => {
    const service = new ChatCanonicalRuntimeProjectionService(
      fakeDb({
        'tool_broker_write_proposal as proposal': [
          writeProposal({ updated_at: new Date('2026-07-12T10:03:00.000Z') }),
        ],
        tool_broker_run: [broker({ status: 'completed' })],
        workplanner_run: [],
      }) as any
    )

    const result = await service.loadOne({
      tenantId: 'tenant-1',
      agentSessionRunId: 'agent-run-1',
    })

    expect(result).toMatchObject({
      state: 'needs_input',
      title: 'SARA prepared a change for review',
      updated_at: '2026-07-12T10:03:00.000Z',
      cancellable: false,
      needs_input: {
        message: 'Review the proposed change before confirming or cancelling it.',
      },
    })
  })

  it('surfaces a confirmed proposal as ready for explicit execution after reload', async () => {
    const service = new ChatCanonicalRuntimeProjectionService(
      fakeDb({
        'tool_broker_write_proposal as proposal': [
          writeProposal({
            proposal_status: 'confirmed',
            command_id: '11111111-1111-4111-8111-111111111111',
            updated_at: new Date('2026-07-12T10:04:00.000Z'),
          }),
        ],
        tool_broker_run: [broker({ status: 'completed' })],
        workplanner_run: [],
      }) as any
    )

    const result = await service.loadOne({
      tenantId: 'tenant-1',
      agentSessionRunId: 'agent-run-1',
    })

    expect(result).toMatchObject({
      state: 'needs_input',
      title: 'The approved change is ready to run',
      cancellable: false,
      needs_input: { message: 'The change is approved. Run it now or cancel it.' },
    })
  })

  it('returns only the bounded public preview and redacts sensitive values', async () => {
    const changes = Array.from({ length: 25 }, (_, index) => ({
      field: index === 0 ? 'api_key' : `field_${index}`,
      before: index === 0 ? 'old-secret' : index,
      after:
        index === 0
          ? 'new-secret'
          : { value: index, nested: { access_token: 'nested-secret', safe: 'visible' } },
    }))
    const db = fakeDb({
      'tool_broker_write_proposal as proposal': [
        writeProposal({
          preview_json: {
            summary: `api_key=sk-sensitivecredential123456 ${'x'.repeat(2_500)}`,
            changes,
            warnings: Array.from({ length: 15 }, (_, index) =>
              index === 0 ? 'Authorization: Bearer abcdefghijklmnop' : `warning-${index}`
            ),
            affected_refs: Array.from({ length: 25 }, (_, index) => `ref-${index}`),
          },
          origin_json: { agent_session_run_id: 'agent-run-1', access_token: 'origin-secret' },
          parameters_json: { password: 'parameter-secret' },
          preconditions_json: { secret: 'precondition-secret' },
          mechanics_json: { provider_payload: { api_key: 'mechanics-secret' } },
          connection_id: '22222222-2222-4222-8222-222222222222',
        }),
      ],
      tool_broker_run: [],
    })
    const service = new ChatCanonicalRuntimeProjectionService(db as any)

    const result = await service.loadOne({
      tenantId: 'tenant-1',
      agentSessionRunId: 'agent-run-1',
    })
    const proposal = result?.write_proposals[0]
    const serialized = JSON.stringify(proposal)

    expect(proposal?.preview.summary).toHaveLength(2_000)
    expect(proposal?.preview.changes).toHaveLength(20)
    expect(proposal?.preview.warnings).toHaveLength(10)
    expect(proposal?.preview.affected_refs).toHaveLength(20)
    expect(proposal?.preview.changes[0]).toEqual({
      field: 'api_key',
      before: '[redacted]',
      after: '[redacted]',
    })
    expect(serialized).toContain('visible')
    expect(serialized).not.toMatch(/old-secret|new-secret|nested-secret|origin-secret/)
    expect(serialized).not.toMatch(/parameter-secret|precondition-secret|mechanics-secret/)
    expect(serialized).not.toMatch(/sensitivecredential|abcdefghijklmnop/)
    expect(serialized).not.toContain('connection_id')

    const proposalSelect = db.calls.find(
      (call) => call.table === 'tool_broker_write_proposal as proposal'
    )?.selected
    expect(JSON.stringify(proposalSelect)).not.toMatch(
      /origin_json|parameters_json|preconditions_json|mechanics_json|connection_id/
    )
  })

  it('never projects a proposal from an unrequested agent run', async () => {
    const service = new ChatCanonicalRuntimeProjectionService(
      fakeDb({
        'tool_broker_write_proposal as proposal': [
          writeProposal(),
          writeProposal({ proposal_id: 'proposal-foreign', agent_session_run_id: 'agent-run-2' }),
        ],
        tool_broker_run: [],
      }) as any
    )

    const result = await service.loadMany({
      tenantId: 'tenant-1',
      agentSessionRunIds: ['agent-run-1'],
    })

    expect([...result.keys()]).toEqual(['agent-run-1'])
    expect(result.get('agent-run-1')?.write_proposals.map((proposal) => proposal.id)).toEqual([
      'proposal-1',
    ])
  })
  /*
   * The measured turn: the owner asked "Was weisst du ueber Nora?", one
   * workspace_read returned 20 of 147 wiki items, the run row said so, and the answer did not.
   */
  it('discloses an incomplete read even though the run itself completed', async () => {
    const service = new ChatCanonicalRuntimeProjectionService(
      fakeDb({
        tool_broker_run: [
          broker({
            capability_id: 'workspace.read',
            status: 'completed',
            status_message: null,
            result_json: null,
            coverage_json: {
              scope: 'requested_window',
              status: 'partial',
              has_more: true,
              completeness: 'bounded',
              omitted_count: 127,
              examined_count: 147,
              returned_count: 20,
              requested_count: 20,
            },
          }),
        ],
        workplanner_run: [],
        workplanner_node: [],
        workplanner_event: [],
      }) as any
    )

    const result = await service.loadOne({
      tenantId: 'tenant-1',
      agentSessionRunId: 'agent-run-1',
    })

    expect(result?.state).toBe('completed')
    expect(result?.partial).toBe(true)
    expect(result?.read_coverage).toEqual({
      incomplete_read_count: 1,
      returned_count: 20,
      examined_count: 147,
      omitted_count: 127,
    })
  })

  it('sums every read of the turn, not only the newest run row', async () => {
    const service = new ChatCanonicalRuntimeProjectionService(
      fakeDb({
        tool_broker_run: [
          broker({
            id: 'broker-newest',
            status: 'completed',
            coverage_json: { returned_count: 5, examined_count: 5, omitted_count: 0 },
          }),
          broker({
            id: 'broker-older',
            status: 'completed',
            coverage_json: {
              status: 'partial',
              has_more: true,
              returned_count: 20,
              examined_count: 147,
              omitted_count: 127,
            },
          }),
        ],
        workplanner_run: [],
        workplanner_node: [],
        workplanner_event: [],
      }) as any
    )

    const result = await service.loadOne({
      tenantId: 'tenant-1',
      agentSessionRunId: 'agent-run-1',
    })

    expect(result?.broker?.id).toBe('broker-newest')
    expect(result?.read_coverage).toEqual({
      incomplete_read_count: 1,
      returned_count: 20,
      examined_count: 147,
      omitted_count: 127,
    })
    expect(result?.partial).toBe(true)
  })

  it('claims nothing when every read delivered what it matched', async () => {
    const service = new ChatCanonicalRuntimeProjectionService(
      fakeDb({
        tool_broker_run: [
          broker({
            status: 'completed',
            result_json: null,
            coverage_json: {
              status: 'complete_for_request',
              has_more: false,
              returned_count: 12,
              examined_count: 12,
              omitted_count: 0,
            },
          }),
        ],
        workplanner_run: [],
        workplanner_node: [],
        workplanner_event: [],
      }) as any
    )

    const result = await service.loadOne({
      tenantId: 'tenant-1',
      agentSessionRunId: 'agent-run-1',
    })

    expect(result?.read_coverage).toBeNull()
    expect(result?.partial).toBe(false)
  })

  /*
   * C1 (AU5 C11): the Broker run the chat-context seam records for one Atomic semantic resolution
   * is read by the SAME projection as every other read. Its `coverage_json` is built by
   * `chatContextBrokerCoverage`, so this case consumes the producer's real output rather than a
   * hand-written look-alike: a partial resolution reaches the turn as a counted incomplete read and
   * its reason codes reach `coverage_gaps`.
   */
  it('projects a partial Atomic semantic resolution as an incomplete read with its reason codes', async () => {
    const selector = (
      status: 'complete' | 'partial' | 'disabled',
      counts: { examined: number; eligible: number; returned: number },
      limitations: string[] = []
    ) => ({
      status,
      examined_count: counts.examined,
      eligible_count: counts.eligible,
      returned_count: counts.returned,
      limitations,
    })
    const disabled = selector('disabled', { examined: 0, eligible: 0, returned: 0 })
    const result: AtomicSemanticResolutionResult = {
      schema: 'sara.atomic-semantic-resolution-result.v1',
      status: 'partial',
      coverage: {
        current: selector('complete', { examined: 4, eligible: 4, returned: 4 }),
        historical: selector('partial', { examined: 9, eligible: 9, returned: 2 }, [
          'HISTORICAL_EVENTS_OMITTED',
        ]),
        relationships: disabled,
        vector: disabled,
        evidence: disabled,
      },
      omissions: [
        {
          selector: 'historical',
          reason_code: 'HISTORICAL_EVENTS_OMITTED',
          count: 7,
          resumable: true,
          continuation_ref: 'a'.repeat(64),
        },
      ],
      continuations: { historical: 'a'.repeat(64) },
      fences: {
        route_revision: 'chat-context:au5.c10.chat-context-tier3.v1:rev-1',
        visibility_policy_revision: 'atomic-context.visibility-policy.unversioned.v1',
        unit_set_hash: 'b'.repeat(64),
        prepared_generation_ref: 'c'.repeat(64),
        representation_revision: null,
      },
      trace_ref: 'd'.repeat(64),
      working_context: { schema: 'sara.working-context.v1', items: [], omissions: { total_count: 0, reason_codes: [] } },
      semantic_claims: [],
      contradictions: [],
    }
    const coverage = chatContextBrokerCoverage({
      consumer_key: 'chat-context',
      result,
      fallback_reason: null,
    })
    const service = new ChatCanonicalRuntimeProjectionService(
      fakeDb({
        tool_broker_run: [
          broker({
            capability_id: 'atomic-units.chat-context-tier3',
            capability_version: '1.0.0',
            adapter_key: 'atomic-units.semantic-resolution-facade',
            status: 'partial',
            status_message: 'atomic semantic resolution partial',
            result_json: null,
            coverage_json: coverage,
          }),
        ],
        workplanner_run: [],
        workplanner_node: [],
        workplanner_event: [],
      }) as any
    )

    const projected = await service.loadOne({
      tenantId: 'tenant-1',
      agentSessionRunId: 'agent-run-1',
    })

    expect(projected?.read_coverage).toEqual({
      incomplete_read_count: 1,
      returned_count: 6,
      examined_count: 13,
      omitted_count: 7,
    })
    expect(projected?.coverage_gaps).toContain('HISTORICAL_EVENTS_OMITTED')
    expect(projected?.partial).toBe(true)
    /* The row carries no claim text, query text or working-context content to project. */
    expect(JSON.stringify(coverage)).not.toMatch(/rendered_content|"text"|"content"/)
  })
})

/** One run row of a turn, as the projection hands it to the aggregator. */
function coverageRun(coverage: unknown, overrides: Record<string, unknown> = {}) {
  return {
    capability_id: 'workspace.read',
    capability_version: '1.0.0',
    adapter_key: 'workspace_read',
    coverage,
    ...overrides,
  }
}

describe('readCoverageFromRuns', () => {
  it('treats has_more as incomplete even when the row reports no omission', () => {
    expect(
      readCoverageFromRuns([
        coverageRun({ returned_count: 20, examined_count: 20, omitted_count: 0, has_more: true }),
      ])
    ).toEqual({
      incomplete_read_count: 1,
      returned_count: 20,
      examined_count: 20,
      omitted_count: 0,
    })
  })

  it('never states a total the counts cannot add up to', () => {
    /* A ceiling-bounded examined_count below returned + omitted would print "20 of 40, 127 not
       read". The total is raised instead, because the sentence has to survive subtraction. */
    expect(
      readCoverageFromRuns([
        coverageRun({ returned_count: 20, examined_count: 40, omitted_count: 127 }),
      ])
    ).toEqual({
      incomplete_read_count: 1,
      returned_count: 20,
      examined_count: 147,
      omitted_count: 127,
    })
  })

  /*
   * The second measured turn, same question twelve hours later (thread
   * 62a2e77d-dc3c-4dbc-ab00-1e287a9ece7b, broker run 098ac55c-f5b4-4af5-be69-640e52cdf47a): 65 of
   * 145 items, descending sort, so the oldest 80 fell out. Here the model DID volunteer a sentence
   * -- and got the subject backwards ("Die Wissensseite umfasst aktuell 65 von 145 Eintraegen",
   * which says the page is short rather than that the read was). The counts below cannot say that.
   */
  it('states the second measured turn as 65 of 145 with 80 not read', () => {
    expect(
      readCoverageFromRuns([
        coverageRun({
          scope: 'requested_window',
          status: 'partial',
          completeness: 'bounded',
          has_more: true,
          returned_count: 65,
          examined_count: 145,
          omitted_count: 80,
          provider_page_size: 65,
        }),
      ])
    ).toEqual({
      incomplete_read_count: 1,
      returned_count: 65,
      examined_count: 145,
      omitted_count: 80,
    })
  })

  it('ignores rows that carry no counts at all', () => {
    expect(
      readCoverageFromRuns([
        coverageRun(null),
        coverageRun({}),
        coverageRun({ status: 'partial' }),
        coverageRun('partial'),
      ])
    ).toBeNull()
  })

  /*
   * Two pages of ONE corpus. `examined_count` is the corpus total restated by both pages and
   * `omitted_count` is recomputed against it per page, so summing the rows said "85 of 294, 209 not
   * read" about a wiki that holds 147 items. The read family is the unit, not the run row.
   */
  it('reports two pages of one corpus as one read of that corpus', () => {
    expect(
      readCoverageFromRuns([
        coverageRun({
          scope: 'requested_window',
          status: 'partial',
          has_more: true,
          returned_count: 65,
          examined_count: 147,
          omitted_count: 82,
          provider_page: 2,
          provider_page_size: 65,
        }),
        coverageRun({
          scope: 'requested_window',
          status: 'partial',
          has_more: true,
          returned_count: 20,
          examined_count: 147,
          omitted_count: 127,
          provider_page: 1,
          provider_page_size: 65,
        }),
      ])
    ).toEqual({
      incomplete_read_count: 1,
      returned_count: 85,
      examined_count: 147,
      omitted_count: 62,
    })
  })

  it('counts a retried page once', () => {
    const page = {
      scope: 'requested_window',
      status: 'partial',
      has_more: true,
      returned_count: 20,
      examined_count: 147,
      omitted_count: 127,
      provider_page: 1,
      provider_page_size: 20,
    }
    expect(readCoverageFromRuns([coverageRun(page), coverageRun({ ...page })])).toEqual({
      incomplete_read_count: 1,
      returned_count: 20,
      examined_count: 147,
      omitted_count: 127,
    })
  })

  /* The first page's row must not keep claiming a truncation that the second page then closed. */
  it('claims nothing once a later page completes the read', () => {
    expect(
      readCoverageFromRuns([
        coverageRun({
          scope: 'requested_window',
          status: 'complete_for_request',
          completeness: 'complete_for_request',
          has_more: false,
          returned_count: 47,
          examined_count: 147,
          omitted_count: 0,
          provider_page: 2,
          provider_page_size: 100,
        }),
        coverageRun({
          scope: 'requested_window',
          status: 'partial',
          completeness: 'bounded',
          has_more: true,
          returned_count: 100,
          examined_count: 147,
          omitted_count: 47,
          provider_page: 1,
          provider_page_size: 100,
        }),
      ])
    ).toBeNull()
  })

  /*
   * A relevance-ranked search states a candidate POOL, not a corpus: `examined_count` is everything
   * the ranking looked at and `omitted_count` is everything it did not pick. Counting that as an
   * incomplete read printed "10 of 200, 190 not read" under every complete search.
   */
  it('does not call a complete ranked search an incomplete read', () => {
    expect(
      readCoverageFromRuns([
        coverageRun(
          {
            scope: 'search_scope',
            status: 'complete_for_request',
            completeness: 'complete_for_request',
            has_more: false,
            returned_count: 10,
            examined_count: 200,
            omitted_count: 190,
          },
          { capability_id: 'email.retrieval', adapter_key: 'sara_email_retrieval' }
        ),
      ])
    ).toBeNull()
  })

  it('discloses a truncated ranked search without dressing its pool up as a corpus', () => {
    expect(
      readCoverageFromRuns([
        coverageRun(
          {
            scope: 'search_scope',
            status: 'partial',
            completeness: 'bounded',
            has_more: true,
            returned_count: 10,
            examined_count: 200,
            omitted_count: 190,
          },
          { capability_id: 'email.retrieval', adapter_key: 'sara_email_retrieval' }
        ),
      ])
    ).toEqual({
      incomplete_read_count: 1,
      returned_count: 10,
      examined_count: 10,
      omitted_count: 0,
    })
  })

  it('keeps two different corpora apart instead of adding their totals', () => {
    expect(
      readCoverageFromRuns([
        coverageRun({
          scope: 'requested_window',
          status: 'partial',
          has_more: true,
          returned_count: 20,
          examined_count: 147,
          omitted_count: 127,
          provider_page: 1,
        }),
        coverageRun(
          {
            scope: 'requested_window',
            status: 'partial',
            has_more: true,
            returned_count: 25,
            examined_count: 90,
            omitted_count: 65,
            provider_page: 1,
          },
          { capability_id: 'task.retrieval', adapter_key: 'sara_task_retrieval' }
        ),
      ])
    ).toEqual({
      incomplete_read_count: 2,
      returned_count: 45,
      examined_count: 237,
      omitted_count: 192,
    })
  })

  /*
   * Document retrieval writes no `provider_page` at all (`InternalCapabilityExecutors`: a constant
   * `provider_sort_expression: 'asset_service:created_at:desc'` and no page), and neither do the
   * email read or the workspace read. Two unrelated reads of equally sized corpora therefore shared
   * every field of the family identity, were handed `row:0`/`row:1` as their pages, and summed
   * their `returned_count`s against the ONE total they both restated: 26 delivered of 25 examined
   * proved the family complete, so it was dropped and the turn disclosed nothing. One such read
   * discloses; two silently did not.
   */
  const documentPage = {
    scope: 'requested_window',
    status: 'partial',
    completeness: 'bounded',
    has_more: true,
    requested_count: 25,
    returned_count: 13,
    examined_count: 25,
    normalized_count: 13,
    omitted_count: 12,
    provider_page: null,
    provider_page_size: 25,
    semantic_sort: { field: 'created_at', direction: 'desc' },
    provider_sort: {
      field: 'created_at',
      direction: 'desc',
      expression: 'asset_service:created_at:desc',
    },
  }
  const documentRead = () =>
    coverageRun(
      { ...documentPage },
      {
        capability_id: 'sara.document.retrieval',
        capability_version: '1.0.0',
        adapter_key: 'sara.asset-service',
      }
    )

  it('discloses a single page-less partial document read', () => {
    expect(readCoverageFromRuns([documentRead()])).toEqual({
      incomplete_read_count: 1,
      returned_count: 13,
      examined_count: 25,
      omitted_count: 12,
    })
  })

  it('keeps two page-less reads apart instead of letting them prove each other complete', () => {
    expect(readCoverageFromRuns([documentRead(), documentRead()])).toEqual({
      incomplete_read_count: 2,
      returned_count: 26,
      examined_count: 50,
      omitted_count: 24,
    })
  })

  it('counts every page-less read of the turn, not just the first two', () => {
    expect(readCoverageFromRuns([documentRead(), documentRead(), documentRead()])).toEqual({
      incomplete_read_count: 3,
      returned_count: 39,
      examined_count: 75,
      omitted_count: 36,
    })
  })
})

/*
 * AU5 C13-a. The canonical-agent injection envelope travels on the same `coverage_json` channel as
 * the semantic read, told apart by its own coverage schema. Three things have to hold at once: the
 * envelope reaches the turn, it never widens the response beyond its whitelist, and it never counts
 * as one of the turn's incomplete READS -- prompt composition is not a read.
 */
describe('the canonical-agent injection on a turn', () => {
  function injectionCoverage(overrides: Record<string, unknown> = {}) {
    return {
      schema: 'sara.atomic-unit-canonical-agent-injection.v1',
      scope: 'atomic_canonical_agent_injection',
      enabled: true,
      rollout_cell_id: 'au5.c11.canonical-agent-context.v1',
      rollout_stage: 'canary_read',
      rollout_decision_revision: 'rev-7',
      fallback_reason: null,
      included_unit_count: 3,
      omitted_item_count: 2,
      omitted_unit_count: 1,
      continuation_ref: 'continuation-cursor-abcdef',
      prompt_budget_cap_chars: 12_000,
      ...overrides,
    }
  }

  function injectionRun(overrides: Record<string, unknown> = {}) {
    return broker({
      id: 'broker-injection',
      capability_id: 'atomic-units.canonical-agent-context',
      adapter_key: 'atomic-units.canonical-agent-context',
      status: 'partial',
      status_message: 'atomic canonical-agent injection applied at canary_read',
      coverage_json: injectionCoverage(),
      ...overrides,
    })
  }

  it('projects the envelope the runtime loop used to discard', async () => {
    const service = new ChatCanonicalRuntimeProjectionService(
      fakeDb({ tool_broker_run: [broker(), injectionRun()] }) as any
    )

    const result = await service.loadOne({ tenantId: 'tenant-1', agentSessionRunId: 'agent-run-1' })

    expect(result?.atomic_injection).toEqual({
      enabled: true,
      rollout_cell_id: 'au5.c11.canonical-agent-context.v1',
      rollout_stage: 'canary_read',
      rollout_decision_revision: 'rev-7',
      fallback_reason: null,
      included_unit_count: 3,
      omitted_item_count: 2,
      omitted_unit_count: 1,
      has_continuation: true,
      prompt_budget_cap_chars: 12_000,
    })
  })

  /*
   * G3. The projection is a WHITELIST, exactly like `serializeToolBrokerRun`: a writer that puts
   * more into the column cannot widen the response by doing so, and the opaque continuation cursor
   * is reduced to the one thing a person can act on.
   */
  it('emits only the whitelist, never payload columns and never the raw cursor', async () => {
    const service = new ChatCanonicalRuntimeProjectionService(
      fakeDb({
        tool_broker_run: [
          injectionRun({
            coverage_json: injectionCoverage({
              intent_json: { query: 'What do we know about Nora?' },
              plan_json: { steps: ['read units'] },
              result_json: { rendered_content: 'Nora Sonntag is the head of operations.' },
              error_json: { message: 'connection string postgres://user:pw@host/db' },
              items: [{ content: 'Nora Sonntag is the head of operations.' }],
            }),
          }),
        ],
      }) as any
    )

    const result = await service.loadOne({ tenantId: 'tenant-1', agentSessionRunId: 'agent-run-1' })
    const serialized = JSON.stringify(result?.atomic_injection)

    expect(Object.keys(result?.atomic_injection ?? {}).sort()).toEqual([
      'enabled',
      'fallback_reason',
      'has_continuation',
      'included_unit_count',
      'omitted_item_count',
      'omitted_unit_count',
      'prompt_budget_cap_chars',
      'rollout_cell_id',
      'rollout_decision_revision',
      'rollout_stage',
    ])
    expect(serialized).not.toContain('Nora Sonntag')
    expect(serialized).not.toContain('postgres://')
    expect(serialized).not.toContain('continuation-cursor-abcdef')
  })

  it('does not count the injection as one of the turn’s incomplete reads', async () => {
    const service = new ChatCanonicalRuntimeProjectionService(
      fakeDb({ tool_broker_run: [injectionRun()] }) as any
    )

    const result = await service.loadOne({ tenantId: 'tenant-1', agentSessionRunId: 'agent-run-1' })

    expect(result?.read_coverage).toBeNull()
  })

  /*
   * The disabled path is the one with nothing else to report: no read ran, so no other Broker run
   * exists. Dropping the row would delete exactly the disclosure the dark path exists to make.
   */
  it('still projects a turn whose only run is the disabled injection', async () => {
    const service = new ChatCanonicalRuntimeProjectionService(
      fakeDb({
        tool_broker_run: [
          injectionRun({
            status: 'completed',
            coverage_json: injectionCoverage({
              enabled: false,
              rollout_stage: 'disabled',
              rollout_decision_revision: null,
              fallback_reason: null,
              included_unit_count: 0,
              omitted_item_count: 0,
              omitted_unit_count: 0,
              continuation_ref: null,
              prompt_budget_cap_chars: 0,
            }),
          }),
        ],
      }) as any
    )

    const result = await service.loadOne({ tenantId: 'tenant-1', agentSessionRunId: 'agent-run-1' })

    expect(result?.atomic_injection).toMatchObject({
      enabled: false,
      rollout_stage: 'disabled',
      has_continuation: false,
    })
  })

  /* The real run describes the turn's runtime state; the injection row never takes that over. */
  it('leaves the turn’s state to the run that actually executed', async () => {
    const service = new ChatCanonicalRuntimeProjectionService(
      fakeDb({ tool_broker_run: [injectionRun(), broker({ status: 'executing' })] }) as any
    )

    const result = await service.loadOne({ tenantId: 'tenant-1', agentSessionRunId: 'agent-run-1' })

    expect(result?.capability.id).toBe('evidence_dossier_create')
    expect(result?.broker?.id).toBe('broker-1')
    expect(result?.atomic_injection?.enabled).toBe(true)
  })

  it('reports no injection at all when the turn recorded none', async () => {
    const service = new ChatCanonicalRuntimeProjectionService(
      fakeDb({ tool_broker_run: [broker()] }) as any
    )

    const result = await service.loadOne({ tenantId: 'tenant-1', agentSessionRunId: 'agent-run-1' })

    expect(result?.atomic_injection).toBeNull()
  })
})


describe('read compaction disclosure', () => {
  it('exposes only proven scalar metadata, with no private notes or zero/unknown success', async () => {
    const metadata = { generation: 2, read_count: 3, source_count: 3, originals_retained: true, private_notes: 'NEVER_EXPOSE', proofs: ['private'] }
    expect(readCompactionDisclosure(metadata)).toEqual({ state: 'compacted', generation: 2, read_count: 3, source_count: 3, originals_retained: true })
    expect(readCompactionDisclosure({ ...metadata, originals_retained: false })).toBeNull()
    expect(readCompactionDisclosure({ ...metadata, read_count: 0 })).toBeNull()
    expect(readCompactionDisclosure({ ...metadata, read_count: 'malformed-legacy-count' })).toBeNull()
    const db = fakeDb({ tool_broker_run: [broker()], workplanner_run: [], workplanner_node: [], workplanner_event: [],
      'agent_session_context_block as block': [{ ...metadata, run_id: 'agent-run-1' }] })
    const snapshot = await new ChatCanonicalRuntimeProjectionService(db as never).loadOne({ tenantId: 'tenant-1', agentSessionRunId: 'agent-run-1' })
    expect(snapshot?.read_compaction).toEqual(readCompactionDisclosure(metadata))
    expect(JSON.stringify(snapshot)).not.toContain('NEVER_EXPOSE')
    expect(db.calls.find(call => call.table === 'agent_session_context_block as block')?.selected).not.toContain('metadata')
  })
})
