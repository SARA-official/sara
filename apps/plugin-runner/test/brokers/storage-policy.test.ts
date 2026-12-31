import { describe, expect, it } from 'vitest'

import {
  composeTrustedStorageAuthority,
  executeStorageQuery,
  type ResolvedStorageScope,
} from '../../src/brokers/storage-policy'
import { createCapabilityBrokerRouter } from '../../src/brokers/router'
import {
  createBrokerInvocationContext,
  type BrokerPorts,
  type StorageScope,
} from '../../src/brokers/types'
import { IDS, contextInput, createPorts, request } from './helpers'

const createContext = (...args: Parameters<typeof contextInput>) =>
  createBrokerInvocationContext(contextInput(...args))

describe('broker storage policy', () => {
  it('fails closed before a structurally injected eligibility port can mint or swap authority', async () => {
    const context = createContext()
    const base = createPorts(context)
    let resolverCalls = 0
    const structurallyForgedScope = {
      scopeId: IDS.scope,
      authorityRevision: 'forged-revision',
    } as StorageScope
    const ports: BrokerPorts = {
      ...base.ports,
      storageScopes: {
        resolveEligibleScope: async () => {
          resolverCalls += 1
          return structurallyForgedScope
        },
      },
    }

    const outcome = await createCapabilityBrokerRouter(ports).route(
      request('storage.query.v1', { sql: 'select secret from state' }),
      context
    )
    expect(outcome).toMatchObject({
      response: { ok: false, error: { code: 'PLUGIN_SECURITY_VIOLATION' } },
    })
    expect(resolverCalls).toBe(0)
    expect(base.state.storageQueryCalls).toBe(0)
  })

  it('rejects child-selected storage scope fields before any authority or storage port', async () => {
    const context = createContext()
    const base = createPorts(context)
    const outcome = await createCapabilityBrokerRouter(base.ports).route(
      request('storage.query.v1', {
        sql: 'select value from state',
        schema: 'public',
        role: 'postgres',
        tenant_id: 'attacker',
      }),
      context
    )
    expect(outcome).toEqual({ accepted: false, response: null, sensitiveValues: [] })
    expect(base.state.storageScopeCalls).toBe(0)
    expect(base.state.storageQueryCalls).toBe(0)
  })

  it('rejects a structurally forged prepared resolution at the execution helper boundary', async () => {
    const context = createContext()
    const base = createPorts(context)
    const forgedResolution = {
      scope: { scopeId: IDS.scope, authorityRevision: 'forged' } as StorageScope,
      subject: {},
      policyAuthority: { kind: 'storage_scope' },
    } as unknown as ResolvedStorageScope
    await expect(
      executeStorageQuery(
        request('storage.query.v1', { sql: 'select 1' }),
        context,
        { execution: base.ports.storage },
        async () => undefined,
        forgedResolution
      )
    ).rejects.toThrow('Storage resolution authority is invalid.')
    expect(base.state.storageQueryCalls).toBe(0)
  })

  it.each([
    request('storage.query.v1', { sql: 'select 1' }),
    request('storage.transaction.v1', { statements: [{ sql: 'update state set value = 1' }] }),
  ])('keeps $method unavailable until the nominal PLAT-104 authority is composed', async (rpc) => {
    const context = createContext()
    const base = createPorts(context)
    const outcome = await createCapabilityBrokerRouter(base.ports).route(rpc, context)
    expect(outcome).toMatchObject({
      response: { ok: false, error: { code: 'PLUGIN_SECURITY_VIOLATION' } },
    })
    expect(base.state.storageScopeCalls).toBe(0)
    expect(base.state.storageQueryCalls).toBe(0)
    expect(base.state.storageTransactionCalls).toBe(0)
    expect(base.state.idempotencyCalls).toBe(0)
  })

  describe('the PLAT-104 mint (composeTrustedStorageAuthority)', () => {
    const minted = (base: ReturnType<typeof createPorts>) => {
      const authority = composeTrustedStorageAuthority({
        eligibility: {
          resolveEligibleScope: async (input) =>
            base.ports.storageScopes.resolveEligibleScope(input),
        },
        execution: {
          query: async (input) => base.ports.storage.query(input),
          transaction: async (input) => base.ports.storage.transaction(input),
        },
      })
      return { ...base.ports, ...authority }
    }

    it('accepts a minted pair for query and transaction', async () => {
      const context = createContext()
      const base = createPorts(context)
      const router = createCapabilityBrokerRouter(minted(base))
      const query = await router.route(request('storage.query.v1', { sql: 'select 1' }), context)
      expect(query).toMatchObject({ response: { ok: true } })
      const transaction = await router.route(
        request('storage.transaction.v1', { statements: [{ sql: 'update state set value = 1' }] }),
        context
      )
      expect(transaction).toMatchObject({ response: { ok: true } })
      expect(base.state.storageScopeCalls).toBe(2)
      expect(base.state.storageQueryCalls).toBe(1)
      expect(base.state.storageTransactionCalls).toBe(1)
    })

    it('still rejects a structural execution port beside a minted eligibility port', async () => {
      const context = createContext()
      const base = createPorts(context)
      const ports = { ...minted(base), storage: base.ports.storage }
      const outcome = await createCapabilityBrokerRouter(ports).route(
        request('storage.query.v1', { sql: 'select 1' }),
        context
      )
      expect(outcome).toMatchObject({
        response: { ok: false, error: { code: 'PLUGIN_SECURITY_VIOLATION' } },
      })
      expect(base.state.storageQueryCalls).toBe(0)
    })

    it('still rejects a structural eligibility port beside a minted execution port', async () => {
      const context = createContext()
      const base = createPorts(context)
      const ports = { ...minted(base), storageScopes: base.ports.storageScopes }
      const outcome = await createCapabilityBrokerRouter(ports).route(
        request('storage.query.v1', { sql: 'select 1' }),
        context
      )
      expect(outcome).toMatchObject({
        response: { ok: false, error: { code: 'PLUGIN_SECURITY_VIOLATION' } },
      })
      expect(base.state.storageScopeCalls).toBe(0)
      expect(base.state.storageQueryCalls).toBe(0)
    })

    it('freezes minted ports so a method cannot be swapped after the mint', () => {
      const base = createPorts(createContext())
      const authority = minted(base)
      expect(() => {
        ;(authority.storage as { query: unknown }).query = async () => ({ rows: [] })
      }).toThrow(TypeError)
      expect(Object.isFrozen(authority.storageScopes)).toBe(true)
    })

    it('refuses a malformed or shared port object', () => {
      const shared = {
        resolveEligibleScope: async () => null,
        query: async () => null,
        transaction: async () => null,
      }
      expect(() =>
        composeTrustedStorageAuthority({ eligibility: shared, execution: shared })
      ).toThrow('distinct')
      expect(() =>
        composeTrustedStorageAuthority({
          eligibility: {} as never,
          execution: { query: async () => null, transaction: async () => null },
        })
      ).toThrow('resolveEligibleScope')
    })

    it('passes the child operation tag to the execution port', async () => {
      const context = createContext()
      const base = createPorts(context)
      const seen: Array<number | undefined> = []
      const authority = composeTrustedStorageAuthority({
        eligibility: {
          resolveEligibleScope: async (input) =>
            base.ports.storageScopes.resolveEligibleScope(input),
        },
        execution: {
          query: async (input) => base.ports.storage.query(input),
          transaction: async (input) => {
            seen.push(input.operationSequence)
            return base.ports.storage.transaction(input)
          },
        },
      })
      const router = createCapabilityBrokerRouter({ ...base.ports, ...authority })
      await router.route(
        {
          ...request('storage.transaction.v1', { statements: [{ sql: 'select 1' }] }),
          operation_sequence: 3,
        },
        context
      )
      expect(seen).toEqual([3])
    })
  })
})
