import { describe, expect, it, vi } from 'vitest'

import {
  KyselyAtomicUnitProjectionWriterControlReader,
  PersistentAtomicUnitKnowledgeWriterFence,
  type AtomicUnitProjectionWriterControlReader,
} from './AtomicUnitProjectionWriterControl'
import type { AtomicUnitProjectionWriterControl } from './AtomicUnitProjectionContracts'

const base = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  recordType: 'initiative_context',
  primaryEntityType: 'initiative',
}

function reader(
  stage: AtomicUnitProjectionWriterControl['stage']
): AtomicUnitProjectionWriterControlReader {
  return {
    getControl: async () => ({
      objectFamily: 'initiative',
      capabilityId: 'atomic-units.compatibility.initiative',
      capabilityVersion: '1.0.0',
      stage,
      decisionId: '22222222-2222-4222-8222-222222222222',
      decisionRevision: '7',
      controlVersion: 2,
    }),
  }
}

describe('PersistentAtomicUnitKnowledgeWriterFence', () => {
  it('treats an unapplied writer-control table as exact default-off', async () => {
    const fenceQuery = {
      innerJoin: vi.fn(),
      select: vi.fn(),
      where: vi.fn(),
      executeTakeFirst: vi.fn().mockResolvedValue(null),
    }
    fenceQuery.innerJoin.mockReturnValue(fenceQuery)
    fenceQuery.select.mockReturnValue(fenceQuery)
    fenceQuery.where.mockReturnValue(fenceQuery)
    const controls = new KyselyAtomicUnitProjectionWriterControlReader({
      selectFrom: vi.fn((table: string) => {
        if (table === 'pg_catalog.pg_proc as fence_function') return fenceQuery
        throw new Error(`Unexpected table when writer control is absent: ${table}`)
      }),
    } as never)

    await expect(controls.getControl(base.tenantId, 'initiative')).resolves.toBeNull()
  })

  it('uses the tenant-scoped security-definer lock function during ownership checks', async () => {
    const fenceQuery = {
      innerJoin: vi.fn(),
      select: vi.fn(),
      where: vi.fn(),
      executeTakeFirst: vi.fn().mockResolvedValue({ oid: 2 }),
    }
    const catalogQuery = {
      innerJoin: vi.fn(),
      select: vi.fn(),
      where: vi.fn(),
      executeTakeFirst: vi.fn().mockResolvedValue({ oid: 1 }),
    }
    fenceQuery.innerJoin.mockReturnValue(fenceQuery)
    fenceQuery.select.mockReturnValue(fenceQuery)
    fenceQuery.where.mockReturnValue(fenceQuery)
    catalogQuery.innerJoin.mockReturnValue(catalogQuery)
    catalogQuery.select.mockReturnValue(catalogQuery)
    catalogQuery.where.mockReturnValue(catalogQuery)
    const query = {
      select: vi.fn(),
      executeTakeFirst: vi.fn().mockResolvedValue({
        object_family: 'initiative',
        capability_id: 'atomic-units.compatibility.initiative',
        capability_version: '1.0.0',
        stage: 'writer_freeze',
        decision_id: '22222222-2222-4222-8222-222222222222',
        decision_revision: '7',
        control_version: 2,
      }),
    }
    query.select.mockReturnValue(query)
    const controls = new KyselyAtomicUnitProjectionWriterControlReader({
      selectFrom: vi.fn((table: unknown) => {
        if (table === 'pg_catalog.pg_proc as fence_function') return fenceQuery
        if (table === 'pg_catalog.pg_class as relation_record') return catalogQuery
        return query
      }),
    } as never)

    await expect(controls.getControl(base.tenantId, 'initiative')).resolves.toMatchObject({
      objectFamily: 'initiative',
      stage: 'writer_freeze',
    })
    expect(query.select).toHaveBeenCalledOnce()
  })

  it('fails closed when the installed fence has no tenant/family control row', async () => {
    const catalogQuery = (result: Record<string, number>) => {
      const query = {
        innerJoin: vi.fn(),
        select: vi.fn(),
        where: vi.fn(),
        executeTakeFirst: vi.fn().mockResolvedValue(result),
      }
      query.innerJoin.mockReturnValue(query)
      query.select.mockReturnValue(query)
      query.where.mockReturnValue(query)
      return query
    }
    const fenceQuery = catalogQuery({ oid: 2 })
    const relationQuery = catalogQuery({ oid: 1 })
    const controlQuery = {
      select: vi.fn(),
      executeTakeFirst: vi.fn().mockResolvedValue(null),
    }
    controlQuery.select.mockReturnValue(controlQuery)
    const controls = new KyselyAtomicUnitProjectionWriterControlReader({
      selectFrom: vi.fn((table: unknown) => {
        if (table === 'pg_catalog.pg_proc as fence_function') return fenceQuery
        if (table === 'pg_catalog.pg_class as relation_record') return relationQuery
        return controlQuery
      }),
    } as never)

    await expect(controls.getControl(base.tenantId, 'initiative')).rejects.toMatchObject({
      code: 'WRITER_CONTROL_UNPROVISIONED',
    })
    expect(controlQuery.select).toHaveBeenCalledOnce()
  })

  it('keeps legacy primary when the writer fence is not installed', async () => {
    for (const controlReader of [
      { getControl: async () => null },
      reader('legacy_primary'),
      reader('shadow'),
    ]) {
      const fence = new PersistentAtomicUnitKnowledgeWriterFence(controlReader)
      await expect(
        fence.assertWriteAllowed({
          ...base,
          writer: { writer: 'legacy_generation' },
        })
      ).resolves.toBeUndefined()
      await expect(
        fence.assertWriteAllowed({
          ...base,
          writer: { writer: 'compatibility_projector' },
        })
      ).rejects.toMatchObject({ code: 'COMPATIBILITY_WRITER_DISABLED' })
    }
  })

  it('allows only the exact compatibility decision after primary or freeze', async () => {
    for (const stage of ['compatibility_primary', 'writer_freeze'] as const) {
      const fence = new PersistentAtomicUnitKnowledgeWriterFence(reader(stage))
      await expect(
        fence.assertWriteAllowed({
          ...base,
          writer: { writer: 'legacy_generation' },
        })
      ).rejects.toMatchObject({ code: 'LEGACY_WRITER_FROZEN' })
      await expect(
        fence.assertWriteAllowed({
          ...base,
          writer: {
            writer: 'compatibility_projector',
            objectFamily: 'initiative',
            capabilityId: 'atomic-units.compatibility.initiative',
            capabilityVersion: '1.0.0',
            expectedDecisionId: '22222222-2222-4222-8222-222222222222',
            expectedDecisionRevision: '7',
          },
        })
      ).resolves.toBeUndefined()
    }
  })

  it('requires the exact registered family and capability on compatibility writes', async () => {
    const fence = new PersistentAtomicUnitKnowledgeWriterFence(reader('compatibility_primary'))

    await expect(
      fence.assertWriteAllowed({
        ...base,
        writer: {
          writer: 'compatibility_projector',
          expectedDecisionId: '22222222-2222-4222-8222-222222222222',
          expectedDecisionRevision: '7',
        },
      })
    ).rejects.toMatchObject({ code: 'WRITER_FAMILY_MISMATCH' })
  })

  it('restores legacy ownership in one control change and rejects stale projectors', async () => {
    let stage: AtomicUnitProjectionWriterControl['stage'] = 'writer_freeze'
    const fence = new PersistentAtomicUnitKnowledgeWriterFence({
      getControl: async () => await reader(stage).getControl(base.tenantId, 'initiative'),
    })
    const projector = {
      ...base,
      writer: {
        writer: 'compatibility_projector' as const,
        objectFamily: 'initiative',
        capabilityId: 'atomic-units.compatibility.initiative',
        capabilityVersion: '1.0.0',
        expectedDecisionId: '22222222-2222-4222-8222-222222222222',
        expectedDecisionRevision: '6',
      },
    }
    await expect(fence.assertWriteAllowed(projector)).rejects.toMatchObject({
      code: 'STALE_WRITER_DECISION',
    })
    stage = 'legacy_primary'
    await expect(
      fence.assertWriteAllowed({
        ...base,
        writer: { writer: 'legacy_generation' },
      })
    ).resolves.toBeUndefined()
  })
})

describe('writer-control catalog probes', () => {
  function catalogQuery(result: Record<string, number> | null) {
    const query = {
      innerJoin: vi.fn(),
      select: vi.fn(),
      where: vi.fn(),
      executeTakeFirst: vi.fn().mockResolvedValue(result),
    }
    query.innerJoin.mockReturnValue(query)
    query.select.mockReturnValue(query)
    query.where.mockReturnValue(query)
    return query
  }

  function provisionedReader() {
    const fenceQuery = catalogQuery({ oid: 2 })
    const relationQuery = catalogQuery({ oid: 1 })
    const controlQuery = {
      select: vi.fn(),
      executeTakeFirst: vi.fn().mockResolvedValue({
        object_family: 'initiative',
        capability_id: 'atomic-units.compatibility.initiative',
        capability_version: '1.0.0',
        stage: 'legacy_primary',
        decision_id: '22222222-2222-4222-8222-222222222222',
        decision_revision: '7',
        control_version: 2,
      }),
    }
    controlQuery.select.mockReturnValue(controlQuery)
    const controls = new KyselyAtomicUnitProjectionWriterControlReader({
      selectFrom: vi.fn((table: unknown) => {
        if (table === 'pg_catalog.pg_proc as fence_function') return fenceQuery
        if (table === 'pg_catalog.pg_class as relation_record') return relationQuery
        return controlQuery
      }),
    } as never)
    return { controls, fenceQuery, relationQuery, controlQuery }
  }

  /**
   * The two existence probes answer a question only a migration can change, so paying for them on
   * every call turned one stage lookup into three round trips on two hot read routes.
   */
  it('asks the catalog once per database handle and the control row every time', async () => {
    const { controls, fenceQuery, relationQuery, controlQuery } = provisionedReader()

    await controls.getControl(base.tenantId, 'initiative')
    await controls.getControl(base.tenantId, 'initiative')
    await controls.getControl(base.tenantId, 'contact')

    expect(fenceQuery.executeTakeFirst).toHaveBeenCalledTimes(1)
    expect(relationQuery.executeTakeFirst).toHaveBeenCalledTimes(1)
    expect(controlQuery.executeTakeFirst).toHaveBeenCalledTimes(3)
  })

  it('does not let one database handle answer the probe for another', async () => {
    const first = provisionedReader()
    const second = provisionedReader()

    await first.controls.getControl(base.tenantId, 'initiative')
    await second.controls.getControl(base.tenantId, 'initiative')

    expect(second.fenceQuery.executeTakeFirst).toHaveBeenCalledTimes(1)
  })

  /**
   * A cached absence would outlive the migration that fixes it, so an absent fence is re-probed
   * on every call and never remembered.
   */
  it('re-probes an absent fence instead of latching it for the life of the process', async () => {
    const fenceQuery = catalogQuery(null)
    const controls = new KyselyAtomicUnitProjectionWriterControlReader({
      selectFrom: vi.fn((table: unknown) => {
        if (table === 'pg_catalog.pg_proc as fence_function') return fenceQuery
        throw new Error(`Unexpected table when the fence is absent: ${String(table)}`)
      }),
    } as never)

    await expect(controls.getControl(base.tenantId, 'initiative')).resolves.toBeNull()
    await expect(controls.getControl(base.tenantId, 'initiative')).resolves.toBeNull()

    expect(fenceQuery.executeTakeFirst).toHaveBeenCalledTimes(2)
  })
})
