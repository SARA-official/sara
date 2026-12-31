import { describe, expect, it } from 'vitest'

import { CapabilityRpcRequestV1Schema } from '@sara/plugin-contracts'

import {
  BrokerNetworkPolicyError,
  MAX_NETWORK_REDIRECTS,
  executeNetworkFetch,
  isPublicNetworkAddress,
} from '../../src/brokers/network-policy'
import { createCapabilityBrokerRouter } from '../../src/brokers/router'
import {
  BrokerIndeterminateExecutionError,
  createBrokerInvocationContext,
  type BrokerPorts,
} from '../../src/brokers/types'
import { contextInput, createPorts, request } from './helpers'

const createContext = (...args: Parameters<typeof contextInput>) =>
  createBrokerInvocationContext(contextInput(...args))

const fetchRequest = (overrides: Record<string, unknown> = {}) =>
  request('network.fetch.v1', {
    url: 'https://example.test/resource',
    method: 'GET',
    max_response_bytes: 1024,
    ...overrides,
  })

describe('broker network policy', () => {
  it('rejects unsafe URLs, authority/proxy headers, and header controls before DNS or execution', async () => {
    const context = createContext()
    const candidates = [
      fetchRequest({ url: 'http://example.test/resource' }),
      fetchRequest({ url: 'https://user:pass@example.test/resource' }),
      fetchRequest({ url: 'https://127.0.0.1/resource' }),
      fetchRequest({ url: 'https://[::1]/resource' }),
      fetchRequest({ url: 'https://localhost/resource' }),
      fetchRequest({ url: 'https://service.internal/resource' }),
      fetchRequest({ url: 'https://service.internal./resource' }),
      fetchRequest({ url: 'https://metadata.google.internal/resource' }),
      fetchRequest({ url: 'https://example.test:444/resource' }),
      fetchRequest({ headers: { authorization: 'Bearer child-token' } }),
      fetchRequest({ headers: { 'content-length': '0' } }),
      fetchRequest({ headers: { cookie: 'session=ambient' } }),
      fetchRequest({ headers: { 'x-forwarded-for': '10.0.0.1' } }),
      fetchRequest({ headers: { 'proxy-authorization': 'secret' } }),
      fetchRequest({ headers: { 'x-safe': 'ok\r\nHost:169.254.169.254' } }),
      fetchRequest({ headers: { 'x-safe': 'ok\nInjected: true' } }),
      fetchRequest({ headers: { 'x-safe': 'ok\u0000suffix' } }),
      fetchRequest({ headers: { 'x-safe': 'ok\u001fsuffix' } }),
      fetchRequest({ headers: { 'x-safe': 'ok\u007fsuffix' } }),
      fetchRequest({
        headers: Object.fromEntries(
          Array.from({ length: 101 }, (_, index) => [`x-header-${index}`, 'ok'])
        ),
      }),
      fetchRequest({
        headers: Object.fromEntries(
          Array.from({ length: 9 }, (_, index) => [`x-large-${index}`, 'a'.repeat(8192)])
        ),
      }),
      fetchRequest({ url: 'http+unix://%2Fvar%2Frun%2Fdocker.sock/info' }),
    ]
    for (const candidate of candidates) {
      const { ports, state } = createPorts(context)
      const outcome = await createCapabilityBrokerRouter(ports).route(candidate, context)
      expect(outcome.response === null || outcome.response.ok === false).toBe(true)
      expect(state.dnsCalls).toHaveLength(0)
      expect(state.networkCalls).toHaveLength(0)
    }
  })

  it('reserves request-header capacity before revealing a structured bearer credential', async () => {
    const context = createContext()
    const base = createPorts(context)
    const parsed = CapabilityRpcRequestV1Schema.parse(
      fetchRequest({
        headers: Object.fromEntries(
          Array.from({ length: 100 }, (_, index) => [`x-header-${index}`, 'ok'])
        ),
      })
    )
    if (parsed.method !== 'network.fetch.v1') throw new Error('Unexpected request method.')
    let authorizationCalls = 0
    let revealCalls = 0

    await expect(
      executeNetworkFetch(
        parsed,
        context,
        base.ports,
        async () => {
          authorizationCalls += 1
        },
        () => {
          revealCalls += 1
          return 'exact-secret-value'
        }
      )
    ).rejects.toBeInstanceOf(BrokerNetworkPolicyError)

    expect(authorizationCalls).toBe(0)
    expect(revealCalls).toBe(0)
    expect(base.state.dnsCalls).toHaveLength(0)
    expect(base.state.networkCalls).toHaveLength(0)
  })

  it('rejects the bare internal host in direct and trailing-dot URLs before DNS', async () => {
    const context = createContext()
    for (const url of ['https://internal/resource', 'https://internal./resource']) {
      const { ports, state } = createPorts(context)
      const outcome = await createCapabilityBrokerRouter(ports).route(
        fetchRequest({ url }),
        context
      )
      expect(outcome).toMatchObject({ response: { ok: false } })
      expect(state.dnsCalls).toHaveLength(0)
      expect(state.networkCalls).toHaveLength(0)
    }
  })

  it('rejects internal redirect targets while preserving public and suffixed-host controls', async () => {
    const context = createContext()
    for (const redirectLocation of ['https://internal/final', 'https://internal./final']) {
      const base = createPorts(context)
      const ports: BrokerPorts = {
        ...base.ports,
        network: {
          execute: async (input) => {
            base.state.networkCalls.push(input)
            return {
              kind: 'redirect',
              connectedAddress: input.address,
              status: 302,
              location: redirectLocation,
            }
          },
        },
      }
      let thrown: unknown
      try {
        await createCapabilityBrokerRouter(ports).route(fetchRequest(), context)
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(BrokerIndeterminateExecutionError)
      expect(base.state.dnsCalls).toEqual(['example.test'])
      expect(base.state.networkCalls).toHaveLength(1)
    }

    const publicBase = createPorts(context)
    const publicOutcome = await createCapabilityBrokerRouter(publicBase.ports).route(
      fetchRequest({ url: 'https://internal.example.test/resource' }),
      context
    )
    expect(publicOutcome).toMatchObject({ response: { ok: true } })
    expect(publicBase.state.dnsCalls).toEqual(['internal.example.test'])
    expect(publicBase.state.networkCalls).toHaveLength(1)

    for (const url of ['https://service.internal/resource', 'https://service.internal./resource']) {
      const suffixBase = createPorts(context)
      const suffixOutcome = await createCapabilityBrokerRouter(suffixBase.ports).route(
        fetchRequest({ url }),
        context
      )
      expect(suffixOutcome).toMatchObject({ response: { ok: false } })
      expect(suffixBase.state.dnsCalls).toHaveLength(0)
      expect(suffixBase.state.networkCalls).toHaveLength(0)
    }
  })

  it('classifies loopback, private, link-local, metadata, documentation, and transition IPs as non-public', () => {
    for (const address of [
      '0.0.0.0',
      '10.0.0.1',
      '100.64.0.1',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '192.168.0.1',
      '192.0.2.1',
      '198.18.0.1',
      '198.51.100.1',
      '203.0.113.1',
      '224.0.0.1',
      '::',
      '::1',
      'fc00::1',
      'fe80::1',
      'ff02::1',
      '2001:db8::1',
      '2002:0a00:0001::1',
      '3fff::1',
    ]) {
      expect(isPublicNetworkAddress(address), address).toBe(false)
    }
    expect(isPublicNetworkAddress('93.184.216.34')).toBe(true)
    expect(isPublicNetworkAddress('2606:4700:4700::1111')).toBe(true)
  })

  it('rejects empty, private, or mixed DNS answers without executing a request', async () => {
    const context = createContext()
    for (const addresses of [
      [],
      ['127.0.0.1'],
      ['169.254.169.254'],
      ['::1'],
      ['93.184.216.34', '10.0.0.1'],
      Array.from({ length: 17 }, (_, index) => `8.8.8.${index + 1}`),
    ]) {
      const base = createPorts(context)
      const ports: BrokerPorts = { ...base.ports, dns: { resolve: async () => addresses } }
      const outcome = await createCapabilityBrokerRouter(ports).route(fetchRequest(), context)
      expect(outcome).toMatchObject({ response: { ok: false } })
      expect(base.state.networkCalls).toHaveLength(0)
    }
  })

  it('reauthorizes after DNS, re-resolves redirects, and pins each connection to a public answer', async () => {
    const context = createContext()
    const base = createPorts(context)
    let executions = 0
    const ports: BrokerPorts = {
      ...base.ports,
      network: {
        execute: async (input) => {
          base.state.networkCalls.push(input)
          executions += 1
          if (executions === 1) {
            return {
              kind: 'redirect',
              connectedAddress: input.address,
              status: 302,
              location: 'https://cdn.example.test/final',
            }
          }
          return {
            kind: 'response',
            connectedAddress: input.address,
            status: 200,
            headers: { 'content-type': ['text/plain'] },
            body: Buffer.from('ok'),
            truncated: false,
          }
        },
      },
    }
    const outcome = await createCapabilityBrokerRouter(ports).route(fetchRequest(), context)
    expect(outcome).toMatchObject({
      response: {
        ok: true,
        result: { status: 200, body_base64: Buffer.from('ok').toString('base64') },
      },
    })
    expect(base.state.authorizationCalls).toBe(5)
    expect(base.state.dnsCalls).toEqual(['example.test', 'cdn.example.test'])
    expect(base.state.networkCalls).toHaveLength(2)
    expect(base.state.networkCalls.every(({ address }) => address === '93.184.216.34')).toBe(true)
    expect(
      base.state.networkCalls.every(
        ({ idempotencyKey }) => idempotencyKey === 'canonical-invocation-key'
      )
    ).toBe(true)
  })

  it('performs no second-hop work when a secret Bearer redirect changes normalized origin', async () => {
    const context = createContext()
    const base = createPorts(context)
    const parsed = CapabilityRpcRequestV1Schema.parse(fetchRequest())
    if (parsed.method !== 'network.fetch.v1') throw new Error('Unexpected request method.')
    let authorizationCalls = 0
    let revealCalls = 0
    let thrown: unknown

    try {
      await executeNetworkFetch(
        parsed,
        context,
        {
          dns: base.ports.dns,
          network: {
            execute: async (input) => {
              base.state.networkCalls.push(input)
              return {
                kind: 'redirect',
                connectedAddress: input.address,
                status: 302,
                location: 'https://cdn.example.test/final',
              }
            },
          },
        },
        async () => {
          authorizationCalls += 1
        },
        () => {
          revealCalls += 1
          return 'exact-secret-value'
        }
      )
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(BrokerIndeterminateExecutionError)
    expect(String(thrown)).not.toContain('exact-secret-value')
    expect(authorizationCalls).toBe(1)
    expect(revealCalls).toBe(1)
    expect(base.state.dnsCalls).toEqual(['example.test'])
    expect(base.state.networkCalls).toHaveLength(1)
    expect(base.state.networkCalls[0]?.headers).toEqual({
      authorization: 'Bearer exact-secret-value',
    })
  })

  it('stops revocation or abort introduced during DNS immediately before connect', async () => {
    for (const mode of ['revoke', 'abort'] as const) {
      const controller = new AbortController()
      const context = createContext({ signal: controller.signal })
      let revoked = false
      const base = createPorts(context)
      const ports: BrokerPorts = {
        ...base.ports,
        permissions: {
          reauthorize: async ({ permission }) => ({
            decision: revoked ? 'deny' : 'allow',
            tenantId: context.tenantId,
            installationId: context.installationId,
            pluginId: context.pluginId,
            actor: context.actor,
            permissionEpoch: context.permissionSnapshot.permission_epoch,
            permission,
            declared: true,
            granted: true,
            revoked,
          }),
        },
        dns: {
          resolve: async (input) => {
            const addresses = await base.ports.dns.resolve(input)
            if (mode === 'revoke') revoked = true
            else controller.abort()
            return addresses
          },
        },
      }
      const outcome = await createCapabilityBrokerRouter(ports).route(fetchRequest(), context)
      expect(outcome).toMatchObject({
        response: { ok: false, error: { code: 'PLUGIN_CAPABILITY_DENIED' } },
      })
      expect(base.state.dnsCalls).toEqual(['example.test'])
      expect(base.state.networkCalls).toHaveLength(0)
    }
  })

  it('reauthorizes after every redirect DNS lookup and denies a later hop before connect', async () => {
    const context = createContext()
    const base = createPorts(context)
    let authorizations = 0
    const ports: BrokerPorts = {
      ...base.ports,
      permissions: {
        reauthorize: async ({ permission }) => {
          authorizations += 1
          const revoked = authorizations >= 4
          return {
            decision: revoked ? 'deny' : 'allow',
            tenantId: context.tenantId,
            installationId: context.installationId,
            pluginId: context.pluginId,
            actor: context.actor,
            permissionEpoch: context.permissionSnapshot.permission_epoch,
            permission,
            declared: true,
            granted: true,
            revoked,
          }
        },
      },
      network: {
        execute: async (input) => {
          base.state.networkCalls.push(input)
          return {
            kind: 'redirect',
            connectedAddress: input.address,
            status: 307,
            location: 'https://redirect.example.test/final',
          }
        },
      },
    }
    const outcome = await createCapabilityBrokerRouter(ports).route(fetchRequest(), context)
    expect(outcome).toMatchObject({
      response: { ok: false, error: { code: 'PLUGIN_CAPABILITY_DENIED' } },
    })
    expect(authorizations).toBe(4)
    expect(base.state.dnsCalls).toEqual(['example.test', 'redirect.example.test'])
    expect(base.state.networkCalls).toHaveLength(1)
  })

  it('treats rebinding evidence and malformed or oversized trusted responses as indeterminate', async () => {
    const context = createContext()
    const variants: BrokerPorts['network'][] = [
      {
        execute: async () => ({
          kind: 'response',
          connectedAddress: '10.0.0.1',
          status: 200,
          headers: {},
          body: Buffer.from('ok'),
          truncated: false,
        }),
      },
      {
        execute: async (input) => ({
          kind: 'response',
          connectedAddress: input.address,
          status: 200,
          headers: {},
          body: Buffer.alloc(1025),
          truncated: false,
        }),
      },
      {
        execute: async (input) => ({
          kind: 'response',
          connectedAddress: input.address,
          status: 200,
          headers: { 'x-value': ['safe\r\ninjected: true'] },
          body: Buffer.from('ok'),
          truncated: false,
        }),
      },
    ]
    for (const network of variants) {
      const base = createPorts(context, { network })
      await expect(
        createCapabilityBrokerRouter(base.ports).route(fetchRequest(), context)
      ).rejects.toBeInstanceOf(BrokerIndeterminateExecutionError)
    }
  })

  it('enforces the redirect bound without automatic follow behavior', async () => {
    const context = createContext()
    const base = createPorts(context)
    let calls = 0
    const ports: BrokerPorts = {
      ...base.ports,
      network: {
        execute: async (input) => {
          calls += 1
          return {
            kind: 'redirect',
            connectedAddress: input.address,
            status: 308,
            location: `/hop-${calls}`,
          }
        },
      },
    }
    await expect(
      createCapabilityBrokerRouter(ports).route(fetchRequest(), context)
    ).rejects.toBeInstanceOf(BrokerIndeterminateExecutionError)
    expect(calls).toBe(MAX_NETWORK_REDIRECTS + 1)
    expect(base.state.authorizationCalls).toBe(MAX_NETWORK_REDIRECTS + 3)
    expect(base.state.dnsCalls).toHaveLength(MAX_NETWORK_REDIRECTS + 1)
  })
})
