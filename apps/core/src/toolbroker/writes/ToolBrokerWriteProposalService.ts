import { randomUUID } from 'node:crypto'
import {
  assertResolvedWriteProposalInput,
  hashToolBrokerWriteValue,
  toolBrokerWriteActorSchema,
  type ToolBrokerResolvedWriteProposalInput,
  type ToolBrokerWriteActor,
  type ToolBrokerWriteProposalArtifact,
} from './contracts'
import {
  ToolBrokerWriteArtifactStore,
  type StoredToolBrokerWriteBundle,
  type ToolBrokerWriteArtifactRepository,
} from './ToolBrokerWriteArtifactStore'
import { ToolBrokerWriteError } from './errors'
import { resolveToolBrokerWritePolicy } from './policy'

export interface ToolBrokerWriteProposalClock {
  now(): Date
}

const systemClock: ToolBrokerWriteProposalClock = {
  now: () => new Date(),
}

export type ConnectorDealWritePreimageGuard = (input: {
  tenantId: string
  bundle: StoredToolBrokerWriteBundle
  actorId: string
}) => Promise<void>

function hasConnectorBindingPreimage(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const mechanics = (value as Record<string, unknown>).mechanics
  if (!mechanics || typeof mechanics !== 'object' || Array.isArray(mechanics)) return false
  const binding = mechanics as Record<string, unknown>
  return binding.kind !== 'connector_binding' || Boolean(binding.preimage)
}

const assertCanonicalConnectorPreimage: ConnectorDealWritePreimageGuard = async (input) => {
  const { universalConnectorService } = await import('../../services/uconnector/UniversalConnectorService')
  await universalConnectorService.assertConnectorDealWritePreimage(input)
}

export const TOOL_BROKER_WRITE_EXECUTION_TIMEOUT_MS = 10 * 60_000

function publicBundle(bundle: StoredToolBrokerWriteBundle): {
  proposal: ToolBrokerWriteProposalArtifact
  command_id: string | null
} {
  return {
    proposal: bundle.proposal,
    command_id: bundle.command?.id ?? null,
  }
}

/**
 * Creates semantic write proposals from trusted Broker resolution output.
 * The resolved mechanics input is deliberately not a model tool schema and is
 * never returned from this service.
 */
export class ToolBrokerWriteProposalService {
  constructor(
    private readonly repository: ToolBrokerWriteArtifactRepository = new ToolBrokerWriteArtifactStore(),
    private readonly clock: ToolBrokerWriteProposalClock = systemClock,
    private readonly connectorPreimageGuard: ConnectorDealWritePreimageGuard =
      assertCanonicalConnectorPreimage
  ) {}

  async createResolvedProposal(input: ToolBrokerResolvedWriteProposalInput) {
    if (!hasConnectorBindingPreimage(input)) {
      throw new ToolBrokerWriteError(
        'WRITE_PREIMAGE_REQUIRED',
        'A fresh target record snapshot is required before creating this write proposal.'
      )
    }
    const resolved = assertResolvedWriteProposalInput(input)
    const policy = resolveToolBrokerWritePolicy({
      risk: resolved.semantic.risk,
      capabilityId: resolved.semantic.capability.id,
      actionKey: resolved.semantic.target.action_key,
    })
    const now = this.clock.now()
    const expiresAt = new Date(now.getTime() + resolved.semantic.expires_in_seconds * 1_000)
    const parametersHash = hashToolBrokerWriteValue(resolved.semantic.parameters)
    const preconditionsHash = hashToolBrokerWriteValue(resolved.semantic.preconditions)
    const previewHash = hashToolBrokerWriteValue(resolved.semantic.preview)
    const mechanicsHash = hashToolBrokerWriteValue(resolved.mechanics)
    const proposalHash = hashToolBrokerWriteValue({
      schema: 'sara.toolbroker.write-proposal.v1',
      tenant_id: resolved.semantic.tenant_id,
      created_by: resolved.semantic.created_by,
      origin: resolved.semantic.origin,
      capability: resolved.semantic.capability,
      target: resolved.semantic.target,
      risk: resolved.semantic.risk,
      policy_hash: policy.hash,
      idempotency_key: resolved.semantic.idempotency_key,
      parameters_hash: parametersHash,
      preconditions_hash: preconditionsHash,
      preview_hash: previewHash,
      mechanics_hash: mechanicsHash,
      lifetime_seconds: resolved.semantic.expires_in_seconds,
    })
    const bundle = await this.repository.create({
      id: randomUUID(),
      resolved,
      policy,
      createdAt: now,
      expiresAt,
      proposalHash,
      parametersHash,
      preconditionsHash,
      previewHash,
      mechanicsHash,
    })
    return publicBundle(bundle)
  }

  async get(tenantId: string, proposalId: string) {
    const bundle = await this.repository.recoverStaleExecution({
      tenantId,
      proposalId,
      now: this.clock.now(),
      executionTimeoutMs: TOOL_BROKER_WRITE_EXECUTION_TIMEOUT_MS,
    })
    if (!bundle) {
      throw new ToolBrokerWriteError('WRITE_PROPOSAL_NOT_FOUND', 'Write proposal not found.')
    }
    return publicBundle(bundle)
  }

  async confirm(input: {
    tenantId: string
    proposalId: string
    expectedProposalHash: string
    confirmedBy: ToolBrokerWriteActor
  }) {
    const actor = toolBrokerWriteActorSchema.parse(input.confirmedBy)
    if (actor.type !== 'human') {
      throw new ToolBrokerWriteError(
        'WRITE_HUMAN_CONFIRMATION_REQUIRED',
        'A human must explicitly confirm this write proposal.'
      )
    }
    const now = this.clock.now()
    const existing = await this.repository.get(input.tenantId, input.proposalId)
    if (!existing) {
      throw new ToolBrokerWriteError('WRITE_PROPOSAL_NOT_FOUND', 'Write proposal not found.')
    }
    if (existing.proposal.proposal_hash !== input.expectedProposalHash) {
      throw new ToolBrokerWriteError(
        'WRITE_PROPOSAL_CHANGED',
        'The write proposal changed after it was displayed.'
      )
    }
    if (existing.proposal.origin.requested_by_user_id !== actor.id) {
      throw new ToolBrokerWriteError(
        'WRITE_CONFIRMATION_REQUIRED',
        'Only the requesting human may confirm this write proposal.'
      )
    }

    const isNewConfirmation =
      existing.proposal.status === 'awaiting_confirmation' &&
      existing.command === null &&
      new Date(existing.proposal.expires_at).getTime() > now.getTime()
    if (isNewConfirmation && existing.mechanics.kind === 'connector_binding') {
      if (!hasConnectorBindingPreimage(existing)) {
        throw new ToolBrokerWriteError(
          'WRITE_PREIMAGE_REQUIRED',
          'A fresh target record snapshot is required before confirming this write proposal.'
        )
      }
      await this.connectorPreimageGuard({
        tenantId: input.tenantId,
        bundle: existing,
        actorId: actor.id,
      })
    }
    return publicBundle(
      await this.repository.confirm({
        tenantId: input.tenantId,
        proposalId: input.proposalId,
        expectedProposalHash: input.expectedProposalHash,
        actor,
        // The provider read may have crossed the expiry boundary. The transaction must use
        // the current time when deciding whether it may persist a human confirmation.
        now: this.clock.now(),
      })
    )
  }

  async cancel(input: { tenantId: string; proposalId: string; cancelledBy: ToolBrokerWriteActor }) {
    const actor = toolBrokerWriteActorSchema.parse(input.cancelledBy)
    return publicBundle(
      await this.repository.cancel({
        tenantId: input.tenantId,
        proposalId: input.proposalId,
        actor,
        now: this.clock.now(),
      })
    )
  }
}
