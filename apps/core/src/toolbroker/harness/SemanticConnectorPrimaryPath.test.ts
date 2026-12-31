import { describe, expect, it } from 'vitest'
import { resolveSemanticConnectorPrimaryPath } from './SemanticConnectorPrimaryPath'

function capability(input: {
  id: string
  provider: string
  connectionId: string
  resourceKey: string
  available?: boolean
}) {
  return {
    card: {
      id: input.id,
      version: '1.0.0',
      provider: input.provider,
      entities: ['interaction'],
      modes: ['search', 'latest_n'],
    },
    available: input.available ?? true,
    unavailable_reason: input.available === false ? 'Rollout-gated.' : null,
    connection: {
      id: input.connectionId,
      display_name: input.provider,
      base_host: null,
      status: 'connected',
    },
    resource: {
      id: `resource-${input.resourceKey}`,
      resource_key: input.resourceKey,
      display_name: input.resourceKey,
    },
    source_modes: ['live'],
    coverage: {
      cached_record_count: 0,
      latest_sync_status: null,
      latest_sync_completed_at: null,
    },
    rollout: {
      capability_id: input.id,
      capability_version: '1.0.0',
      managed: true,
      stage: input.available === false ? null : 'canary',
      execution_allowed: input.available !== false,
      emergency_disabled: false,
      decision_id: null,
      reason: null,
    },
  } as any
}

describe('resolveSemanticConnectorPrimaryPath', () => {
  it('redirects only an exact connection/resource overlap to reviewed semantic capabilities', () => {
    const result = resolveSemanticConnectorPrimaryPath({
      capabilities: [
        capability({
          id: 'pipedrive.interaction.semantic',
          provider: 'pipedrive',
          connectionId: 'pipedrive-1',
          resourceKey: 'notes',
        }),
        capability({
          id: 'dolibarr.invoice.semantic',
          provider: 'dolibarr',
          connectionId: 'dolibarr-1',
          resourceKey: 'invoices',
        }),
      ],
      connectionId: 'pipedrive-1',
      resourceKey: 'notes',
    })

    expect(result).toEqual({
      action: 'require_semantic_broker',
      capabilities: [
        expect.objectContaining({
          capability_id: 'pipedrive.interaction.semantic',
          connection_id: 'pipedrive-1',
          resource_key: 'notes',
        }),
      ],
    })
  })

  it('does not turn an unavailable reviewed card into a raw bypass', () => {
    const result = resolveSemanticConnectorPrimaryPath({
      capabilities: [
        capability({
          id: 'moco.invoice.semantic',
          provider: 'moco',
          connectionId: 'moco-1',
          resourceKey: 'invoices',
          available: false,
        }),
      ],
      connectionId: 'moco-1',
      resourceKey: 'invoices',
    })

    expect(result).toMatchObject({
      action: 'require_semantic_broker',
      capabilities: [
        expect.objectContaining({ available: false, unavailable_reason: 'Rollout-gated.' }),
      ],
    })
  })

  it('leaves a resource without a reviewed semantic card available to dynamic raw fallback', () => {
    const result = resolveSemanticConnectorPrimaryPath({
      capabilities: [
        capability({
          id: 'pipedrive.interaction.semantic',
          provider: 'pipedrive',
          connectionId: 'pipedrive-1',
          resourceKey: 'notes',
        }),
      ],
      connectionId: 'pipedrive-1',
      resourceKey: 'deal_changelog',
    })

    expect(result).toEqual({ action: 'allow_raw_fallback', capabilities: [] })
  })
})
