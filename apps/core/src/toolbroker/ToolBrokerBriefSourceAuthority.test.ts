import { describe, expect, it, vi } from 'vitest'

import { ToolBrokerBriefSourceAuthority } from './ToolBrokerBriefSourceAuthority'

const connectorTarget = {
  connection_id: 'connection-1',
  resource_id: 'resource-1',
  resource_key: 'invoices',
  provider: 'moco',
  entity: 'invoice',
  capability_id: 'moco.invoice.semantic',
  capability_version: '2.0.0',
  adapter_id: 'moco.invoice.semantic',
  adapter_version: '2.0.0',
  credential_api_key_id: 'credential-1',
  credential_revision: 7,
}

const emailScope = {
  owner_user_id: 'user-1',
  source_account_ids: ['44444444-4444-4444-8444-444444444444'],
  scope_digest: 'a'.repeat(64),
}

const connectorFact = {
  kind: 'connector_broker_run' as const,
  broker_run_id: 'broker-run-1',
  node_key: 'source_billing',
  attempt: 1,
}

function authority(
  connectorEvidence:
    | {
        kind: 'exact'
        nested_run_id: string
        source_authorization: typeof connectorTarget
      }
    | {
        kind: 'fresh_only'
        nested_run_id: string
        limitation: string
      }
    | { kind: 'unavailable'; reason: string }
) {
  const email = {
    authorizeMailboxSourceAuthorization: vi.fn(async () => true),
  }
  const connector = {
    authorizeSourceAuthorization: vi.fn(async () => true),
    getBriefSourceEvidenceForRun: vi.fn(async () => connectorEvidence),
  }
  return {
    service: new ToolBrokerBriefSourceAuthority({ email, connector }),
    email,
    connector,
  }
}

describe('ToolBrokerBriefSourceAuthority', () => {
  it('resolves and live-authorizes a complete exact source set', async () => {
    const { service, connector } = authority({
      kind: 'exact',
      nested_run_id: 'broker-run-1',
      source_authorization: connectorTarget,
    })

    const resolution = await service.resolve({
      tenantId: 'tenant-1',
      requestedBy: 'user-1',
      workPlannerRunId: 'planner-run-1',
      sourceScopeFacts: [connectorFact],
    })

    expect(resolution).toEqual({
      kind: 'exact',
      source_authorization: {
        schema: 'sara.toolbroker.source-authorization.v1',
        kind: 'source_set',
        email_scopes: [],
        connector_targets: [connectorTarget],
      },
    })
    await expect(service.authorizeResolution('tenant-1', resolution)).resolves.toBe(true)
    expect(connector.authorizeSourceAuthorization).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      sourceAuthorization: connectorTarget,
    })
  })

  it('keeps exact sibling scopes live-authorized but makes an incomplete set fresh-only', async () => {
    const limitation =
      'A connector source was read live without an exact credential revision; this brief cannot reuse the stored result and will re-read that source on a future request.'
    const { service, email, connector } = authority({
      kind: 'fresh_only',
      nested_run_id: 'broker-run-1',
      limitation,
    })

    const resolution = await service.resolve({
      tenantId: 'tenant-1',
      requestedBy: 'user-1',
      workPlannerRunId: 'planner-run-1',
      sourceScopeFacts: [connectorFact, { kind: 'email_scope', email_scope: emailScope }],
    })

    expect(resolution).toEqual({
      kind: 'fresh_only',
      current_source_authorization: {
        schema: 'sara.toolbroker.source-authorization.v1',
        kind: 'source_set',
        email_scopes: [emailScope],
        connector_targets: [],
      },
      nested_runs: [
        {
          kind: 'fresh_only',
          nested_run_id: 'broker-run-1',
          limitation,
        },
      ],
      limitations: [limitation],
    })
    await expect(service.authorizeResolution('tenant-1', resolution)).resolves.toBe(true)
    expect(email.authorizeMailboxSourceAuthorization).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      sourceAuthorization: emailScope,
    })
    expect(connector.authorizeSourceAuthorization).not.toHaveBeenCalled()
  })

  it('propagates unavailable nested evidence and refuses authorization', async () => {
    const { service } = authority({ kind: 'unavailable', reason: 'nested_run_lineage_mismatch' })

    const resolution = await service.resolve({
      tenantId: 'tenant-1',
      requestedBy: 'user-1',
      workPlannerRunId: 'planner-run-1',
      sourceScopeFacts: [connectorFact],
    })

    expect(resolution).toEqual({ kind: 'unavailable', reason: 'nested_run_lineage_mismatch' })
    await expect(service.authorizeResolution('tenant-1', resolution)).resolves.toBe(false)
  })
})
