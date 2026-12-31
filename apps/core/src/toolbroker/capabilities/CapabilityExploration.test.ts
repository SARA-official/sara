import { describe, expect, it } from 'vitest'
import { exploreCapabilitySnapshot } from './CapabilityExploration'

function snapshot() {
  const connections = [
    { id: 'sevdesk-1', canonical_account_id: null, display_name: 'Buchhaltung',
      connector_key: null, base_host: 'my.sevdesk.de', status: 'connected',
      health: { auth_state: 'verified', verified_at: '2026-10-18T13:30:47Z',
        checked_at: '2026-10-18T13:30:47Z', stale_at: null },
      resources: [{ id: 'sevdesk-invoice', resource_key: 'invoice', display_name: 'Invoice',
        source_type: 'openapi', operations: [{ method: 'GET', path: '/Invoice' }] }] },
    { id: 'moco-1', canonical_account_id: null, display_name: 'Agentur',
      connector_key: null, base_host: 'team.mocoapp.com', status: 'connected',
      resources: [{ id: 'moco-invoices', resource_key: 'invoices', display_name: 'Invoices',
        source_type: 'openapi', operations: [{ method: 'GET', path: '/invoices' }] }] },
  ]
  return {
    reference: { id: 'snapshot-1', graph_hash: 'a'.repeat(64), generated_at: '2026-10-01T10:00:00Z' },
    verified_at: '2026-10-18T13:49:34Z', materialization: { state: 'complete' },
    snapshot: { connector_catalog: connections, graph_errors: [], capabilities: connections.map((connection) => ({
      card: { id: `${connection.id.split('-')[0]}.invoice.semantic`, version: '1.0.0',
        provider: connection.id.split('-')[0], entities: ['invoice'], modes: ['latest_n', 'search'],
        purpose: 'Read invoices', when_to_use: 'Use for own source', when_not_to_use: 'Do not use for another source' },
      available: true, unavailable_reason: null, source_modes: ['live'], coverage: {},
      connection: { id: connection.id, display_name: connection.display_name, base_host: connection.base_host, status: connection.status },
      resource: { ...connection.resources[0], operations: undefined },
    })) },
  } as any
}

const input = () => ({ tenantId: 'tenant-1', principalId: 'user-1', pinnedToRun: true,
  snapshot: snapshot(), request: { user_intent: 'invoice availability' } })

describe('capability exploration', () => {
  it('keeps the provider filter contract in the actual model exploration card', () => {
    const base = input()
    base.snapshot.snapshot.capabilities[0].card.filter_contract = { status: 'open or closed' }
    const result = exploreCapabilitySnapshot(base)
    expect(result.capabilities.find(item => item.id === base.snapshot.snapshot.capabilities[0].card.id))
      .toHaveProperty('filter_contract', { status: 'open or closed' })
  })
  it('scopes a renamed sevDesk connection by source identity and emits its actual binding and observed time', () => {
    const result = exploreCapabilitySnapshot({ ...input(), request: {
      user_intent: 'sevDesk invoices', provider: 'sevdesk', resource: 'invoice' } })
    expect(result.capabilities).toHaveLength(1)
    expect(result.capabilities[0]).toMatchObject({ id: 'sevdesk.invoice.semantic',
      connection: { id: 'sevdesk-1' }, resource: { resource_key: 'invoice' } })
    expect(result.connected_systems).toMatchObject([{ id: 'sevdesk-1', display_name: 'Buchhaltung',
      health: { auth_state: 'verified', verified_at: '2026-10-18T13:30:47Z',
        checked_at: '2026-10-18T13:30:47Z', stale_at: null } }])
    expect(result.snapshot).toEqual({ id: 'snapshot-1', generated_at: '2026-10-01T10:00:00Z',
      verified_at: '2026-10-18T13:49:34Z', scope: 'captured_for_current_run' })
    expect(result.coverage.negative_claims_allowed).toBe(true)
    expect(JSON.stringify(result)).not.toContain('"path"')
  })

  it('uses connection and resource filters on capability cards as well as catalog rows', () => {
    const result = exploreCapabilitySnapshot({ ...input(), request: {
      user_intent: 'one account', connection_id: 'sevdesk-1', resource: 'invoice' } })
    expect(result.capabilities.map((entry) => entry.provider)).toEqual(['sevdesk'])
    expect(result.connected_systems.map((entry) => entry.id)).toEqual(['sevdesk-1'])
  })

  it('keeps legacy catalog snapshots without connection health readable', () => {
    const result = exploreCapabilitySnapshot({ ...input(), request: {
      user_intent: 'MOCO invoices', provider: 'moco', resource: 'invoice' } })
    expect(result.connected_systems).toMatchObject([{ id: 'moco-1', display_name: 'Agentur' }])
    expect(result.connected_systems[0]).not.toHaveProperty('health')
  })

  it('does not interpret free-text purpose as a provider selector', () => {
    const result = exploreCapabilitySnapshot({ ...input(), request: { user_intent: 'sevdesk' } })
    expect(result.capabilities).toHaveLength(2)
    expect(result.filters.provider).toBeNull()
    expect(result.limitations.join(' ')).toContain('actual filters')
  })

  it('returns every catalog entry exactly once through typed signed pages without prefix truncation', () => {
    const base = input()
    const keys: string[] = []
    let cursor: string | undefined
    let calls = 0
    do {
      const page = exploreCapabilitySnapshot({ ...base, request: {
        ...base.request, count: 1, ...(cursor ? { cursor } : {}) } })
      for (const capability of page.capabilities) keys.push(`cap:${capability.id}`)
      for (const system of page.connected_systems) {
        for (const resource of system.resources) keys.push(`res:${resource.id}`)
      }
      expect(page.coverage.complete_for_request).toBe(false)
      expect(page.coverage.negative_claims_allowed).toBe(false)
      if (page.coverage.has_more) expect(page.coverage.next_omitted_entry).toBeTruthy()
      cursor = page.continuation.token ?? undefined
      calls += 1
      expect(calls).toBeLessThan(10)
    } while (cursor)
    expect(keys).toHaveLength(4)
    expect(new Set(keys).size).toBe(4)
  })

  it.each(['tenant', 'actor', 'filters', 'snapshot'])('refuses a catalog continuation after %s changes', (change) => {
    const base = input()
    const first = exploreCapabilitySnapshot({ ...base, request: { ...base.request, count: 1 } })
    const changed = { ...base, request: { ...base.request, count: 1, cursor: first.continuation.token! } }
    if (change === 'tenant') changed.tenantId = 'tenant-2'
    if (change === 'actor') changed.principalId = 'user-2'
    if (change === 'filters') (changed.request as any).provider = 'sevdesk'
    if (change === 'snapshot') changed.snapshot = { ...base.snapshot,
      reference: { ...base.snapshot.reference, id: 'snapshot-2' } }
    expect(() => exploreCapabilitySnapshot(changed)).toThrow(/does not match this actor/)
  })

  it('discloses discovery failures instead of claiming an empty complete provider catalog', () => {
    const base = input()
    base.snapshot.snapshot.connector_catalog = []
    base.snapshot.snapshot.capabilities = []
    base.snapshot.snapshot.graph_errors = [{ code: 'CONNECTOR_DISCOVERY_FAILED', connection_id: null,
      message: 'The source query failed' }]
    const result = exploreCapabilitySnapshot(base)
    expect(result.coverage).toMatchObject({ complete_for_request: false, negative_claims_allowed: false,
      graph_complete: false, total_entries: 0 })
    expect(result.graph_errors).toHaveLength(1)
  })

  it('bounds a large current card set by whole entries and provides continuation before the result budget', () => {
    const base = input()
    const original = base.snapshot.snapshot.capabilities[0]
    base.snapshot.snapshot.capabilities = Array.from({ length: 40 }, (_, i) => ({ ...original,
      card: { ...original.card, id: `sevdesk.invoice-${i}`, when_to_use: 'x'.repeat(5000) } }))
    const result = exploreCapabilitySnapshot({ ...base, request: { ...base.request, count: 100 } })
    expect(Buffer.byteLength(JSON.stringify(result), 'utf8')).toBeLessThan(65_536)
    expect(result.coverage.has_more).toBe(true)
    expect(result.continuation.token).toBeTruthy()
    expect(result.capabilities.every((entry) => entry.when_to_use.length === 5000)).toBe(true)
  })
})
