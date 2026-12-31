import { describe, expect, it, vi } from 'vitest'
import type {
  CreateStoredWriteProposalInput,
  StoredToolBrokerWriteBundle,
  ToolBrokerWriteArtifactRepository,
} from './ToolBrokerWriteArtifactStore'
import { ToolBrokerWriteProposalService } from './ToolBrokerWriteProposalService'
import { ToolBrokerWriteError } from './errors'
import type {
  ToolBrokerResolvedWriteProposalInput,
  ToolBrokerWriteProposalArtifact,
} from './contracts'
import { buildToolBrokerWriteCompensation } from './contracts'

const ids = {
  tenant: '11111111-1111-4111-8111-111111111111',
  actor: '22222222-2222-4222-8222-222222222222',
  snapshot: '33333333-3333-4333-8333-333333333333',
  connection: '44444444-4444-4444-8444-444444444444',
  activation: '55555555-5555-4555-8555-555555555555',
  binding: '66666666-6666-4666-8666-666666666666',
}

function resolvedInput(): ToolBrokerResolvedWriteProposalInput {
  return {
    semantic: {
      tenant_id: ids.tenant,
      created_by: { type: 'agent', id: ids.actor },
      origin: {
        source: 'chat',
        requested_by_user_id: ids.actor,
        active_hat_id: ids.binding,
        agent_session_id: null,
        agent_session_run_id: null,
        thread_id: null,
        user_message_id: null,
        broker_run_id: null,
        tool_session_id: null,
        trace_id: null,
        intent_text: 'Create an invoice for customer 42.',
        selected_refs: ['customer:42'],
        evidence_refs: [],
      },
      capability: {
        id: 'dynamic.invoice.create',
        version: '1.0.0',
        graph_snapshot_id: ids.snapshot,
        graph_hash: 'a'.repeat(64),
      },
      target: {
        provider_key: 'dynamic-provider',
        connection_id: ids.connection,
        resource_key: 'invoices',
        action_key: 'invoice.create',
      },
      risk: 'external',
      parameters: { customer_ref: 'customer:42', amount: 1_200 },
      preconditions: {
        expected_decision_id: ids.actor,
        expected_write_authorization_revision: 4,
        compensation: buildToolBrokerWriteCompensation('create'),
        customer_status: 'active',
      },
      preview: {
        summary: 'Create one invoice.',
        changes: [{ field: 'invoice', after: 'new' }],
        warnings: [],
        affected_refs: ['customer:42'],
      },
      idempotency_key: 'chat-turn:invoice-create:42',
      expires_in_seconds: 300,
    },
    mechanics: {
      kind: 'uconnector',
      connection_id: ids.connection,
      activation_id: ids.activation,
      operation_binding_id: ids.binding,
      operation_role: 'create',
      credential_revision: 4,
      write_authorization_revision: 4,
      auth_config_fingerprint: 'auth-config-v4',
      activation_updated_at: '2026-07-13T08:00:00.000Z',
      binding_updated_at: '2026-07-13T08:00:00.000Z',
      target_record_id: null,
      target_record_payload_hash: null,
      target_external_id: null,
      provider_payload: { company_id: 42, net_total: 1_200 },
    },
  }
}

function artifact(input: CreateStoredWriteProposalInput): ToolBrokerWriteProposalArtifact {
  const semantic = input.resolved.semantic
  const now = input.createdAt.toISOString()
  return {
    schema: 'sara.toolbroker.write-proposal.v1',
    id: input.id,
    tenant_id: semantic.tenant_id,
    created_by: semantic.created_by,
    origin: semantic.origin,
    capability: semantic.capability,
    target: semantic.target,
    risk: semantic.risk,
    confirmation_policy: input.policy,
    status: 'awaiting_confirmation',
    parameters: semantic.parameters,
    preconditions: semantic.preconditions,
    preview: semantic.preview,
    idempotency_key: semantic.idempotency_key,
    proposal_hash: input.proposalHash,
    expires_at: input.expiresAt.toISOString(),
    confirmed_by: null,
    confirmed_at: null,
    cancelled_by: null,
    cancelled_at: null,
    created_at: now,
    updated_at: now,
  }
}

function repository() {
  let current: StoredToolBrokerWriteBundle | null = null
  const repo: ToolBrokerWriteArtifactRepository = {
    create: vi.fn(async (input) => {
      current = {
        proposal: artifact(input),
        command: null,
        mechanics: input.resolved.mechanics,
      }
      return current
    }),
    get: vi.fn(async () => current),
    confirm: vi.fn(async ({ actor, now }) => {
      if (!current) throw new Error('missing fixture')
      current.proposal.status = 'confirmed'
      current.proposal.confirmed_by = actor
      current.proposal.confirmed_at = now.toISOString()
      return current
    }),
    cancel: vi.fn(async () => {
      if (!current) throw new Error('missing fixture')
      current.proposal.status = 'cancelled'
      return current
    }),
    expire: vi.fn(async () => {
      if (!current) throw new Error('missing fixture')
      current.proposal.status = 'expired'
      return current
    }),
    markStale: vi.fn(async () => {
      if (!current) throw new Error('missing fixture')
      current.proposal.status = 'stale'
      return current
    }),
    recoverStaleExecution: vi.fn(async () => current),
    claim: vi.fn(),
    finalize: vi.fn(),
  }
  return repo
}

function connectorBindingBundle(
  bundle: StoredToolBrokerWriteBundle,
  withPreimage: boolean
): StoredToolBrokerWriteBundle {
  const mechanics: Record<string, unknown> = {
    kind: 'connector_binding',
    connection_id: ids.connection,
    legacy_connection_id: ids.connection,
  }
  if (withPreimage) {
    mechanics.preimage = {
      values: { status: 'open' },
      remote_hash: 'f'.repeat(64),
      observed_at: '2026-07-13T07:59:00.000Z',
    }
  }
  return { ...bundle, mechanics } as unknown as StoredToolBrokerWriteBundle
}

describe('ToolBrokerWriteProposalService', () => {
  it('creates an expiring semantic proposal without returning provider mechanics', async () => {
    const repo = repository()
    const service = new ToolBrokerWriteProposalService(repo, {
      now: () => new Date('2026-07-13T08:00:00.000Z'),
    })
    const result = await service.createResolvedProposal(resolvedInput())

    expect(result.proposal.expires_at).toBe('2026-07-13T08:05:00.000Z')
    expect(result.proposal.confirmation_policy).toMatchObject({
      gate: 'proposal_required',
      explicit_human_confirmation_required: true,
    })
    expect(result.proposal.proposal_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(result).not.toHaveProperty('mechanics')
    expect(result.command_id).toBeNull()
  })

  it('keeps the proposal hash stable across idempotent retries at different times', async () => {
    const repo = repository()
    let now = new Date('2026-07-13T08:00:00.000Z')
    const service = new ToolBrokerWriteProposalService(repo, { now: () => now })
    await service.createResolvedProposal(resolvedInput())
    now = new Date('2026-07-13T08:00:01.000Z')
    await service.createResolvedProposal(resolvedInput())

    const calls = vi.mocked(repo.create).mock.calls
    expect(calls).toHaveLength(2)
    expect(calls[0]?.[0].proposalHash).toBe(calls[1]?.[0].proposalHash)
    expect(calls[0]?.[0].expiresAt).not.toEqual(calls[1]?.[0].expiresAt)
  })

  it('binds user, chat, selected references, and evidence provenance into the proposal hash', async () => {
    const repo = repository()
    const service = new ToolBrokerWriteProposalService(repo, {
      now: () => new Date('2026-07-13T08:00:00.000Z'),
    })
    await service.createResolvedProposal(resolvedInput())
    const changed = resolvedInput()
    changed.semantic.origin.evidence_refs = ['evidence:invoice-policy']
    changed.semantic.idempotency_key = 'chat-turn:invoice-create:42:changed-origin'
    await service.createResolvedProposal(changed)

    const calls = vi.mocked(repo.create).mock.calls
    expect(calls[0]?.[0].proposalHash).not.toBe(calls[1]?.[0].proposalHash)
  })

  it('rejects agent confirmation before repository mutation', async () => {
    const repo = repository()
    const service = new ToolBrokerWriteProposalService(repo)
    await expect(
      service.confirm({
        tenantId: ids.tenant,
        proposalId: ids.snapshot,
        expectedProposalHash: 'c'.repeat(64),
        confirmedBy: { type: 'agent', id: ids.actor },
      })
    ).rejects.toMatchObject({ code: 'WRITE_HUMAN_CONFIRMATION_REQUIRED' })
    expect(repo.confirm).not.toHaveBeenCalled()
  })

  it('accepts explicit human confirmation only', async () => {
    const repo = repository()
    const clock = { now: () => new Date('2026-07-13T08:01:00.000Z') }
    const service = new ToolBrokerWriteProposalService(repo, clock)
    const created = await service.createResolvedProposal(resolvedInput())
    const confirmed = await service.confirm({
      tenantId: ids.tenant,
      proposalId: created.proposal.id,
      expectedProposalHash: created.proposal.proposal_hash,
      confirmedBy: { type: 'human', id: ids.actor },
    })

    expect(confirmed.proposal).toMatchObject({
      status: 'confirmed',
      confirmed_by: { type: 'human', id: ids.actor },
      confirmed_at: '2026-07-13T08:01:00.000Z',
    })
    expect(repo.confirm).toHaveBeenCalledOnce()
    expect(repo.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ expectedProposalHash: created.proposal.proposal_hash })
    )
  })

  it('requires a connector preimage before persisting a new proposal', async () => {
    const input = resolvedInput()
    input.semantic.capability.id = 'crm.deal.update'
    input.semantic.capability.version = '1.0.0'
    input.semantic.target.resource_key = 'deal'
    input.semantic.target.action_key = 'deal.update'
    input.semantic.risk = 'external'
    input.semantic.parameters = {
      operation_role: 'update',
      known_fields: { status: 'won' },
      target_ref: '42',
    }
    input.semantic.preconditions = {
      ...input.semantic.preconditions,
      target_ref: '42',
    }
    input.semantic.preview.changes = [{ field: 'status', before: 'open', after: 'won' }]
    input.mechanics = {
      kind: 'connector_binding',
      connection_id: ids.connection,
      legacy_connection_id: ids.connection,
      capability: { id: 'crm.deal.update', version: '1.0.0' },
      definition: { id: ids.snapshot, hash: 'b'.repeat(64) },
      adapter: { id: 'test-adapter', version: '1.0.0', manifest_hash: 'c'.repeat(64) },
      operation_key: 'deal.update',
      external_target: { resource_key: 'deal', external_id: '42' },
      config_revision: 1,
      credential_revision: 1,
      auth_verified_revision: 1,
      auth_config_fingerprint: 'd'.repeat(64),
      write_authorization_revision: 4,
      parameters: { status: 'won' },
    } as unknown as ToolBrokerResolvedWriteProposalInput['mechanics']

    const repo = repository()
    const service = new ToolBrokerWriteProposalService(repo)
    await expect(service.createResolvedProposal(input)).rejects.toMatchObject({
      code: 'WRITE_PREIMAGE_REQUIRED',
    })
    expect(repo.create).not.toHaveBeenCalled()
  })

  it('denies an old connector proposal without a preimage before creating a confirm command', async () => {
    const repo = repository()
    const created = await new ToolBrokerWriteProposalService(repo).createResolvedProposal(resolvedInput())
    const stored = await repo.get(ids.tenant, created.proposal.id)
    vi.mocked(repo.get).mockResolvedValueOnce(connectorBindingBundle(stored!, false))
    const guard = vi.fn(async () => undefined)
    const service = new ToolBrokerWriteProposalService(repo, {
      now: () => new Date('2026-07-13T08:01:00.000Z'),
    }, guard)

    await expect(service.confirm({
      tenantId: ids.tenant,
      proposalId: created.proposal.id,
      expectedProposalHash: created.proposal.proposal_hash,
      confirmedBy: { type: 'human', id: ids.actor },
    })).rejects.toMatchObject({ code: 'WRITE_PREIMAGE_REQUIRED' })
    expect(guard).not.toHaveBeenCalled()
    expect(repo.confirm).not.toHaveBeenCalled()
  })

  it('denies a non-requesting human before reading the connector target', async () => {
    const repo = repository()
    const created = await new ToolBrokerWriteProposalService(repo).createResolvedProposal(resolvedInput())
    const stored = await repo.get(ids.tenant, created.proposal.id)
    vi.mocked(repo.get).mockResolvedValueOnce(connectorBindingBundle(stored!, true))
    const guard = vi.fn(async () => undefined)
    const service = new ToolBrokerWriteProposalService(repo, {
      now: () => new Date('2026-07-13T08:01:00.000Z'),
    }, guard)

    await expect(service.confirm({
      tenantId: ids.tenant,
      proposalId: created.proposal.id,
      expectedProposalHash: created.proposal.proposal_hash,
      confirmedBy: { type: 'human', id: ids.snapshot },
    })).rejects.toMatchObject({ code: 'WRITE_CONFIRMATION_REQUIRED' })
    expect(guard).not.toHaveBeenCalled()
    expect(repo.confirm).not.toHaveBeenCalled()
  })

  it('checks the proposal hash before reading the connector target', async () => {
    const repo = repository()
    const created = await new ToolBrokerWriteProposalService(repo).createResolvedProposal(resolvedInput())
    const stored = await repo.get(ids.tenant, created.proposal.id)
    vi.mocked(repo.get).mockResolvedValueOnce(connectorBindingBundle(stored!, true))
    const guard = vi.fn(async () => undefined)
    const service = new ToolBrokerWriteProposalService(repo, {
      now: () => new Date('2026-07-13T08:01:00.000Z'),
    }, guard)

    await expect(service.confirm({
      tenantId: ids.tenant,
      proposalId: created.proposal.id,
      expectedProposalHash: '0'.repeat(64),
      confirmedBy: { type: 'human', id: ids.actor },
    })).rejects.toMatchObject({ code: 'WRITE_PROPOSAL_CHANGED' })
    expect(guard).not.toHaveBeenCalled()
    expect(repo.confirm).not.toHaveBeenCalled()
  })

  it('revalidates a connector target before the repository persists confirmation', async () => {
    const repo = repository()
    const created = await new ToolBrokerWriteProposalService(repo).createResolvedProposal(resolvedInput())
    const stored = await repo.get(ids.tenant, created.proposal.id)
    vi.mocked(repo.get).mockResolvedValueOnce(connectorBindingBundle(stored!, true))
    const guard = vi.fn(async () => undefined)
    const service = new ToolBrokerWriteProposalService(repo, {
      now: () => new Date('2026-07-13T08:01:00.000Z'),
    }, guard)

    await service.confirm({
      tenantId: ids.tenant,
      proposalId: created.proposal.id,
      expectedProposalHash: created.proposal.proposal_hash,
      confirmedBy: { type: 'human', id: ids.actor },
    })
    expect(guard).toHaveBeenCalledWith({
      tenantId: ids.tenant,
      bundle: expect.objectContaining({ mechanics: expect.objectContaining({ kind: 'connector_binding' }) }),
      actorId: ids.actor,
    })
    expect(guard.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(repo.confirm).mock.invocationCallOrder[0]!
    )
  })

  it('blocks a changed connector target without persisting confirmation', async () => {
    const repo = repository()
    const created = await new ToolBrokerWriteProposalService(repo).createResolvedProposal(resolvedInput())
    const stored = await repo.get(ids.tenant, created.proposal.id)
    vi.mocked(repo.get).mockResolvedValueOnce(connectorBindingBundle(stored!, true))
    const guard = vi.fn(async () => {
      throw new ToolBrokerWriteError('WRITE_REVALIDATION_FAILED', 'internal detail', {
        issues: [{ code: 'TARGET_RECORD_CHANGED', expected: 'private', observed: 'private' }],
      })
    })
    const service = new ToolBrokerWriteProposalService(repo, {
      now: () => new Date('2026-07-13T08:01:00.000Z'),
    }, guard)

    await expect(service.confirm({
      tenantId: ids.tenant,
      proposalId: created.proposal.id,
      expectedProposalHash: created.proposal.proposal_hash,
      confirmedBy: { type: 'human', id: ids.actor },
    })).rejects.toMatchObject({ code: 'WRITE_REVALIDATION_FAILED' })
    expect(repo.confirm).not.toHaveBeenCalled()
  })

  it('uses the time after the provider read for the transactional expiry check', async () => {
    const repo = repository()
    let now = new Date('2026-07-13T08:00:00.000Z')
    const created = await new ToolBrokerWriteProposalService(repo, { now: () => now }).createResolvedProposal(resolvedInput())
    const stored = await repo.get(ids.tenant, created.proposal.id)
    vi.mocked(repo.get).mockResolvedValueOnce(connectorBindingBundle(stored!, true))
    const guard = vi.fn(async () => { now = new Date('2026-07-13T08:06:00.000Z') })
    const service = new ToolBrokerWriteProposalService(repo, { now: () => now }, guard)
    await service.confirm({ tenantId: ids.tenant, proposalId: created.proposal.id,
      expectedProposalHash: created.proposal.proposal_hash, confirmedBy: { type: 'human', id: ids.actor } })
    expect(repo.confirm).toHaveBeenCalledWith(expect.objectContaining({ now: new Date('2026-07-13T08:06:00.000Z') }))
  })

  it('keeps duplicate terminal confirmation idempotent without a provider reread', async () => {
    const repo = repository()
    const created = await new ToolBrokerWriteProposalService(repo).createResolvedProposal(resolvedInput())
    const stored = await repo.get(ids.tenant, created.proposal.id)
    const duplicate = connectorBindingBundle(stored!, true)
    duplicate.proposal.status = 'confirmed'
    duplicate.command = { id: ids.snapshot } as StoredToolBrokerWriteBundle['command']
    vi.mocked(repo.get).mockResolvedValueOnce(duplicate)
    const guard = vi.fn(async () => undefined)
    const service = new ToolBrokerWriteProposalService(repo, {
      now: () => new Date('2026-07-13T08:01:00.000Z'),
    }, guard)

    await service.confirm({
      tenantId: ids.tenant,
      proposalId: created.proposal.id,
      expectedProposalHash: created.proposal.proposal_hash,
      confirmedBy: { type: 'human', id: ids.actor },
    })
    expect(guard).not.toHaveBeenCalled()
    expect(repo.confirm).toHaveBeenCalledOnce()
  })

  it('lets the repository expire a proposal without reading the connector target', async () => {
    const repo = repository()
    const created = await new ToolBrokerWriteProposalService(repo).createResolvedProposal(resolvedInput())
    const stored = await repo.get(ids.tenant, created.proposal.id)
    vi.mocked(repo.get).mockResolvedValueOnce(connectorBindingBundle(stored!, true))
    const guard = vi.fn(async () => undefined)
    const service = new ToolBrokerWriteProposalService(repo, {
      now: () => new Date('2026-07-13T08:06:00.000Z'),
    }, guard)

    await service.confirm({
      tenantId: ids.tenant,
      proposalId: created.proposal.id,
      expectedProposalHash: created.proposal.proposal_hash,
      confirmedBy: { type: 'human', id: ids.actor },
    })
    expect(guard).not.toHaveBeenCalled()
    expect(repo.confirm).toHaveBeenCalledOnce()
  })

  it('reconciles an abandoned execution before returning proposal status', async () => {
    const repo = repository()
    const clock = { now: () => new Date('2026-07-13T08:11:00.000Z') }
    const service = new ToolBrokerWriteProposalService(repo, clock)
    const created = await service.createResolvedProposal(resolvedInput())

    await service.get(ids.tenant, created.proposal.id)

    expect(repo.recoverStaleExecution).toHaveBeenCalledWith({
      tenantId: ids.tenant,
      proposalId: created.proposal.id,
      now: clock.now(),
      executionTimeoutMs: 600_000,
    })
  })
})
