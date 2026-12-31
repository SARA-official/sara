import type { Kysely } from 'kysely'
import { describe, expect, it } from 'vitest'

import type { Database } from '../../config/database'
import { listSemanticSourceAdapterRegistrations } from '../semantic-memory/registries/SemanticSourceAdapterRegistry'
import {
  AtomicUnitSourceDiscoveryService,
  createDefaultAtomicUnitSourceDiscoveryAdapters,
} from './AtomicUnitSourceDiscoveryService'
import { createEmailSemanticSourceProductionAdapters } from './EmailSemanticSourceProductionFactory'

// The executor must never reach the database for any of these assertions. A proxy that throws on
// every property access proves it: constructing the service and asking an unregistered family for
// discovery touches no query builder.
const unusableDb = new Proxy(
  {},
  {
    get(_target, property) {
      throw new Error(
        `Discovery registration must not touch the database (read ${String(property)})`
      )
    },
  }
) as Kysely<Database>

const registrations = listSemanticSourceAdapterRegistrations()
const adapterFamilies = [
  ...createDefaultAtomicUnitSourceDiscoveryAdapters(unusableDb),
  ...createEmailSemanticSourceProductionAdapters(unusableDb),
].map((adapter) => adapter.sourceFamily)

describe('Atomic Unit source discovery registration', () => {
  it('runs discovery for exactly the executable registered families', () => {
    const active = registrations
      .filter((registration) => registration.state !== 'reserved_disabled')
      .map((registration) => registration.source_family)
      .sort()

    // Both directions matter. A registered active family without an adapter would silently claim
    // coverage it never scans for; an adapter for an unregistered family would admit sources the
    // registry never authorized.
    expect([...adapterFamilies].sort()).toEqual(active)
  })

  it('registers no adapter for any reserved-disabled family', () => {
    const reserved = registrations
      .filter((registration) => registration.state === 'reserved_disabled')
      .map((registration) => registration.source_family)

    for (const family of reserved) {
      expect(adapterFamilies).not.toContain(family)
    }
  })

  it('binds each adapter to exactly one family', () => {
    expect(new Set(adapterFamilies).size).toBe(adapterFamilies.length)
  })

  it('claims no discovery coverage for an unregistered family', async () => {
    const service = new AtomicUnitSourceDiscoveryService(unusableDb)
    const result = await service.recoverFamily('not_registered', {
      tenantIds: null,
      limit: 10,
    })

    // An unregistered family completes the bounded step and reports nothing. It must not throw, and it
    // must not report examined or admitted work it never did.
    expect(result).toEqual({
      examined: 0,
      admitted: 0,
      idempotent: 0,
      skipped: 0,
      failed: 0,
      hasMore: false,
    })
  })

  it('exposes every adapter with a frozen admission policy identity', () => {
    for (const adapter of [
      ...createDefaultAtomicUnitSourceDiscoveryAdapters(unusableDb),
      ...createEmailSemanticSourceProductionAdapters(unusableDb),
    ]) {
      expect(adapter.admissionPolicyRevision).toMatch(/\S/)
      expect(adapter.admissionPolicyHash).toMatch(/^[0-9a-f]{64}$/)
      if (adapter.sourceFamily === 'chat') {
        expect(adapter.lookbackMs).toBeUndefined()
        expect(adapter.historyBoundary?.kind).toBe('processing_state')
      } else expect(adapter.lookbackMs).toBeGreaterThan(0)
    }
  })
})
