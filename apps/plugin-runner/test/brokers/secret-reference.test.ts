import { Buffer } from 'node:buffer'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import { SecretReferenceV1Schema, type SecretReferenceV1 } from '@sara/plugin-contracts'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import * as publicRunner from '../../src'
import { createCapabilityBrokerRouter } from '../../src/brokers/router'
import {
  BrokerIndeterminateExecutionError,
  createBrokerInvocationContext,
  type BrokerPorts,
} from '../../src/brokers/types'
import { IDS, contextInput, createPorts, request } from './helpers'

const createContext = (...args: Parameters<typeof contextInput>) =>
  createBrokerInvocationContext(contextInput(...args))

const issueReference = async (
  router: ReturnType<typeof createCapabilityBrokerRouter>,
  context: ReturnType<typeof createContext>,
  id = 'rpc_issue_secret'
): Promise<SecretReferenceV1> => {
  const outcome = await router.route(request('secrets.get.v1', { key: 'API_TOKEN' }, id), context)
  // secrets.get.v1 is the only method that carries sensitiveValues: the issued plaintext arms
  // the runner's redaction fence while the child-visible response stays the opaque reference.
  expect(outcome).toMatchObject({
    accepted: true,
    response: { ok: true },
    sensitiveValues: ['exact-secret-value'],
  })
  if (!outcome.accepted || !outcome.response.ok) throw new Error('Secret issuance failed.')
  expect(JSON.stringify(outcome.response)).not.toContain('exact-secret-value')
  return SecretReferenceV1Schema.parse(outcome.response.result)
}

const fetchWith = (secretReference: SecretReferenceV1, id = 'rpc_fetch_with_secret') =>
  request(
    'network.fetch.v1',
    {
      url: 'https://example.test/resource',
      method: 'GET',
      authorization: { scheme: 'bearer', secret_reference: secretReference },
    },
    id
  )

describe('broker-private secret references', () => {
  it('issues a nominal 256-bit reference and reveals plaintext only to trusted network execution', async () => {
    const context = createContext()
    const { ports, state } = createPorts(context)
    const router = createCapabilityBrokerRouter(ports)
    const reference = await issueReference(router, context)

    expect(reference.handle_id).toMatch(/^sr1_[A-Za-z0-9_-]{43}$/)
    expect(JSON.stringify(reference)).not.toContain('exact-secret-value')
    expect(state.registeredSensitiveValues).toEqual(['exact-secret-value'])

    const outcome = await router.route(fetchWith(reference), context)
    expect(outcome).toMatchObject({ accepted: true, response: { ok: true }, sensitiveValues: [] })
    expect(state.networkCalls).toHaveLength(1)
    expect(state.networkCalls[0]?.headers).toEqual({
      authorization: 'Bearer exact-secret-value',
    })
    expect(JSON.stringify(state.auditEvents)).not.toContain('exact-secret-value')
    expect(JSON.stringify(state.idempotencyInputs)).not.toContain('exact-secret-value')
    expect(JSON.stringify(outcome)).not.toContain('exact-secret-value')

    const retry = await router.route(fetchWith(reference), context)
    expect(retry).toEqual(outcome)
    expect(state.networkCalls).toHaveLength(1)
  })

  it('retains a structured Bearer only across normalized same-origin redirects', async () => {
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
              status: 307,
              location: 'https://EXAMPLE.test:443/final',
            }
          }
          return {
            kind: 'response',
            connectedAddress: input.address,
            status: 200,
            headers: { 'content-type': ['application/json'] },
            body: Buffer.from('{}'),
            truncated: false,
          }
        },
      },
    }
    const router = createCapabilityBrokerRouter(ports)
    const reference = await issueReference(router, context)

    const outcome = await router.route(fetchWith(reference), context)

    expect(outcome).toMatchObject({ accepted: true, response: { ok: true } })
    expect(base.state.dnsCalls).toEqual(['example.test', 'example.test'])
    expect(base.state.networkCalls).toHaveLength(2)
    expect(
      base.state.networkCalls.every(
        ({ headers }) => headers.authorization === 'Bearer exact-secret-value'
      )
    ).toBe(true)
    expect(JSON.stringify(outcome)).not.toContain('exact-secret-value')
    expect(JSON.stringify(base.state.auditEvents)).not.toContain('exact-secret-value')
  })

  it('rejects a structured Bearer cross-origin redirect without second-hop or opaque output', async () => {
    const context = createContext()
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
            location: 'https://cdn.example.test/final',
          }
        },
      },
    }
    const router = createCapabilityBrokerRouter(ports)
    const reference = await issueReference(router, context)
    const completedBeforeFetch = base.state.auditEvents.filter(
      ({ type }) => type === 'capability.completed'
    ).length
    let thrown: unknown

    try {
      await router.route(fetchWith(reference), context)
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(BrokerIndeterminateExecutionError)
    expect(String(thrown)).not.toContain('exact-secret-value')
    expect(base.state.dnsCalls).toEqual(['example.test'])
    expect(base.state.networkCalls).toHaveLength(1)
    expect(
      base.state.auditEvents.filter(({ type }) => type === 'capability.completed')
    ).toHaveLength(completedBeforeFetch)
    expect(JSON.stringify(base.state.auditEvents)).not.toContain('exact-secret-value')
    expect(JSON.stringify(base.state.idempotencyInputs)).not.toContain('exact-secret-value')
  })

  it.each([
    {
      name: 'raw Bearer response header',
      headers: { 'x-echo': ['Bearer exact-secret-value'] },
      body: Buffer.from('{}'),
    },
    {
      name: 'JSON-escaped response header',
      headers: { 'x-echo': ['Bearer exact-secret-\\u0076alue'] },
      body: Buffer.from('{}'),
    },
    {
      name: 'percent-encoded response header',
      headers: { 'x-echo': ['Bearer exact-secret-%76alue'] },
      body: Buffer.from('{}'),
    },
    {
      name: 'decoded raw response body',
      headers: {},
      body: Buffer.from('exact-secret-value'),
    },
    {
      name: 'decoded JSON-escaped response body',
      headers: {},
      body: Buffer.from('{"token":"exact-secret-\\u0076alue"}'),
    },
    {
      name: 'decoded percent-encoded response body',
      headers: {},
      body: Buffer.from('exact-secret-%76alue'),
    },
    {
      name: 'decoded binary body with a percent-encoded value',
      headers: {},
      body: Buffer.concat([Buffer.from([0xff]), Buffer.from('exact-secret-%76alue')]),
    },
  ])('rejects a $name before atomic persistence and permits a later clean retry', async (echo) => {
    const context = createContext()
    const base = createPorts(context)
    let response: {
      readonly headers: Readonly<Record<string, readonly string[]>>
      readonly body: Uint8Array
    } = { headers: echo.headers as Readonly<Record<string, readonly string[]>>, body: echo.body }
    const ports: BrokerPorts = {
      ...base.ports,
      network: {
        execute: async (input) => {
          base.state.networkCalls.push(input)
          return {
            kind: 'response',
            connectedAddress: input.address,
            status: 200,
            headers: response.headers,
            body: response.body,
            truncated: false,
          }
        },
      },
    }
    const router = createCapabilityBrokerRouter(ports)
    const reference = await issueReference(router, context)
    const fetch = fetchWith(reference)
    const completedBeforeFetch = base.state.auditEvents.filter(
      ({ type }) => type === 'capability.completed'
    ).length

    await expect(router.route(fetch, context)).rejects.toBeInstanceOf(
      BrokerIndeterminateExecutionError
    )
    expect(base.state.networkCalls).toHaveLength(1)
    expect(base.state.idempotencyCalls).toBe(1)
    expect(
      base.state.auditEvents.filter(({ type }) => type === 'capability.completed')
    ).toHaveLength(completedBeforeFetch)

    response = { headers: { 'content-type': ['application/json'] }, body: Buffer.from('{}') }
    const clean = await router.route(fetch, context)
    expect(clean).toMatchObject({ accepted: true, response: { ok: true }, sensitiveValues: [] })
    expect(JSON.stringify(clean)).not.toContain('exact-secret-value')
    expect(base.state.networkCalls).toHaveLength(2)

    const replay = await router.route(fetch, context)
    expect(replay).toEqual(clean)
    expect(base.state.networkCalls).toHaveLength(2)
  })

  it('rejects a contaminated replay returned after the atomic adapter boundary', async () => {
    const context = createContext()
    const base = createPorts(context)
    const ports: BrokerPorts = {
      ...base.ports,
      idempotency: {
        executeAndCommit: async (input) => ({
          status: 'replayed',
          recordSha256: input.recordSha256,
          result: {
            result: {
              status: 200,
              headers: { 'x-echo': ['Bearer exact-secret-value'] },
              body_base64: Buffer.from('exact-secret-value').toString('base64'),
              truncated: false,
            },
            sensitiveValues: [],
          },
          terminalAudit: input.requiredTerminalAudit,
        }),
      },
    }
    const router = createCapabilityBrokerRouter(ports)
    const reference = await issueReference(router, context)

    await expect(router.route(fetchWith(reference), context)).rejects.toBeInstanceOf(
      BrokerIndeterminateExecutionError
    )
    expect(base.state.networkCalls).toHaveLength(0)
  })

  it('rejects structural, cross-attempt, cross-installation, and destroyed references before DNS', async () => {
    const context = createContext()
    const base = createPorts(context)
    const router = createCapabilityBrokerRouter(base.ports)
    const reference = await issueReference(router, context)
    const forged = { ...reference, handle_id: `sr1_${'A'.repeat(43)}` } as SecretReferenceV1
    const secondAttempt = createContext({ attemptId: IDS.secondAttempt })
    const secondInstallation = createContext({
      installationId: '00000000-0000-4000-8000-000000000011',
    })

    for (const [candidate, candidateContext] of [
      [forged, context],
      [{ ...reference, issued_for_rpc_id: 'rpc_other_secret' }, context],
      [{ ...reference, attempt_id: secondAttempt.attemptId }, secondAttempt],
      [{ ...reference, installation_id: secondInstallation.installationId }, secondInstallation],
    ] as const) {
      const outcome = await router.route(
        fetchWith(candidate as SecretReferenceV1),
        candidateContext
      )
      expect(outcome).toMatchObject({ accepted: true, response: { ok: false } })
    }
    expect(base.state.dnsCalls).toHaveLength(0)
    expect(base.state.networkCalls).toHaveLength(0)

    router.destroyInvocation(context)
    const destroyed = await router.route(fetchWith(reference, 'rpc_fetch_destroyed'), context)
    expect(destroyed).toMatchObject({ accepted: true, response: { ok: false } })
    expect(base.state.dnsCalls).toHaveLength(0)
  })

  it('destroys references on abort and rechecks revocation after DNS before reveal', async () => {
    const abort = new AbortController()
    const context = createContext({ signal: abort.signal })
    const first = createPorts(context)
    const router = createCapabilityBrokerRouter(first.ports)
    const reference = await issueReference(router, context)
    abort.abort()
    const aborted = await router.route(fetchWith(reference), context)
    expect(aborted).toMatchObject({ accepted: true, response: { ok: false } })
    expect(first.state.dnsCalls).toHaveLength(0)

    const liveContext = createContext()
    let revokedAfterDns = false
    const live = createPorts(liveContext)
    const permissions: BrokerPorts['permissions'] = {
      reauthorize: async ({ permission }) => {
        const denied = permission === 'network.fetch' && revokedAfterDns
        return {
          decision: denied ? 'deny' : 'allow',
          tenantId: liveContext.tenantId,
          installationId: liveContext.installationId,
          pluginId: liveContext.pluginId,
          actor: liveContext.actor,
          permissionEpoch: liveContext.permissionSnapshot.permission_epoch,
          permission,
          declared: true,
          granted: !denied,
          revoked: denied,
        }
      },
    }
    const revokingRouter = createCapabilityBrokerRouter({
      ...live.ports,
      permissions,
      dns: {
        resolve: async ({ hostname }) => {
          live.state.dnsCalls.push(hostname)
          revokedAfterDns = true
          return ['93.184.216.34']
        },
      },
    })
    const liveReference = await issueReference(revokingRouter, liveContext, 'rpc_issue_for_revoke')
    const revoked = await revokingRouter.route(fetchWith(liveReference), liveContext)
    expect(revoked).toMatchObject({ accepted: true, response: { ok: false } })
    expect(live.state.dnsCalls).toEqual(['example.test'])
    expect(live.state.networkCalls).toHaveLength(0)
  })

  it('allows only the structured network position and treats transformed strings as ordinary data', async () => {
    const context = createContext()
    const base = createPorts(context)
    const router = createCapabilityBrokerRouter(base.ports)
    const reference = await issueReference(router, context)
    const handle = reference.handle_id

    for (const candidate of [
      request('runtime.log.v1', { level: 'info', message: handle }),
      request('events.emit.v1', { type: 'plugin.hello-plugin.test.v1', data: { value: handle } }),
      request('storage.query.v1', { sql: 'select $1', parameters: [handle] }),
      request('core.tasks.command.v1', { input: { value: handle } }),
    ]) {
      const outcome = await router.route(candidate, context)
      expect(outcome).toEqual({ accepted: false, response: null, sensitiveValues: [] })
    }
    expect(base.state.coreCalls).toHaveLength(0)
    expect(base.state.storageQueryCalls).toBe(0)

    const transformed = [
      [...handle].map((character) => `%${character.charCodeAt(0).toString(16)}`).join(''),
      Buffer.from(handle).toString('base64'),
    ]
    for (const [index, value] of transformed.entries()) {
      const isolatedContext = createContext({ idempotencyKey: `ordinary-${index}` })
      const isolated = createPorts(isolatedContext)
      const outcome = await createCapabilityBrokerRouter(isolated.ports).route(
        request('runtime.log.v1', { level: 'info', message: value }, `rpc_encoded_${index}`),
        isolatedContext
      )
      expect(outcome).toMatchObject({ accepted: true, response: { ok: true } })
    }
  })

  it('does not expose an alternate broker barrel from the reviewed package root', async () => {
    // Exact-set equality against the reviewed seam (PLG-002 2026-08-17, TD-046; PLAT-104 S4
    // 2026-09-28 added the storage-authority mint, whose Core caller is fixed by the
    // STORAGE_AUTHORITY_MINT boundary rule; TD-046 S1 the contained ProcessPort factory; TD-046
    // S2 the Core RPC client) — and still no broker barrel.
    expect(Object.keys(publicRunner).sort()).toEqual([
      'ChildContainmentUnavailableError',
      'CoreRpcError',
      'DetachedNodeProcess',
      'RunnerSupervisor',
      'SystemClock',
      'composeTrustedStorageAuthority',
      'createCoreRpcRunnerPorts',
      'createSystemdScopeProcess',
    ])
    const brokersDirectory = resolve(__dirname, '../../src/brokers')
    await expect(readFile(resolve(brokersDirectory, 'index.ts'), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('keeps registry construction and issuance state outside every source export', async () => {
    const brokersDirectory = resolve(__dirname, '../../src/brokers')
    await expect(readFile(resolve(brokersDirectory, 'registry.ts'), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    })

    const routerApi = await import('../../src/brokers/router')
    expect(Object.keys(routerApi)).toEqual(['createCapabilityBrokerRouter'])

    const routerSource = await readFile(resolve(brokersDirectory, 'router.ts'), 'utf8')
    const sourceFile = ts.createSourceFile(
      'router.ts',
      routerSource,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS
    )
    const exportedNames = new Set<string>()
    for (const statement of sourceFile.statements) {
      if (ts.isExportDeclaration(statement)) {
        if (statement.exportClause === undefined) exportedNames.add('*')
        else if (ts.isNamedExports(statement.exportClause)) {
          for (const element of statement.exportClause.elements)
            exportedNames.add(element.name.text)
        }
        continue
      }
      const isExported =
        ts.canHaveModifiers(statement) &&
        ts
          .getModifiers(statement)
          ?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
      if (!isExported) continue
      if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name)) exportedNames.add(declaration.name.text)
        }
      } else if (
        ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement) ||
        ts.isEnumDeclaration(statement)
      ) {
        if (statement.name !== undefined) exportedNames.add(statement.name.text)
      }
    }
    expect([...exportedNames].sort()).toEqual(['createCapabilityBrokerRouter'])
  })

  it('ignores caller-supplied authorization callbacks and denies before secret I/O', async () => {
    const context = createContext()
    const base = createPorts(context)
    const router = createCapabilityBrokerRouter({
      ...base.ports,
      permissions: {
        reauthorize: async ({ permission }) => ({
          decision: 'deny',
          tenantId: context.tenantId,
          installationId: context.installationId,
          pluginId: context.pluginId,
          actor: context.actor,
          permissionEpoch: context.permissionSnapshot.permission_epoch,
          permission,
          declared: true,
          granted: false,
          revoked: true,
        }),
      },
    })
    const routeWithForgedAuthorization = router.route as unknown as (
      value: unknown,
      invocationContext: typeof context,
      forgedFinalAuthorization: () => Promise<void>
    ) => ReturnType<typeof router.route>

    const outcome = await routeWithForgedAuthorization(
      request('secrets.get.v1', { key: 'API_TOKEN' }),
      context,
      async () => undefined
    )

    expect(outcome).toMatchObject({
      accepted: true,
      response: { ok: false, error: { code: 'PLUGIN_CAPABILITY_DENIED' } },
    })
    expect(base.state.secretCalls).toBe(0)
    expect(base.state.registeredSensitiveValues).toEqual([])
    expect(base.state.auditEvents).toMatchObject([
      { type: 'capability.denied', code: 'PLUGIN_CAPABILITY_DENIED' },
    ])
  })

  it('rejects malformed secret adapter records without invoking accessors or registering data', async () => {
    const context = createContext()
    let accessorCalls = 0
    const malformed = Object.defineProperty({}, 'value', {
      enumerable: true,
      get: () => {
        accessorCalls += 1
        return 'exact-secret-value'
      },
    })
    const base = createPorts(context, {
      secrets: { get: async () => malformed as { readonly value: string } },
    })
    const outcome = await createCapabilityBrokerRouter(base.ports).route(
      request('secrets.get.v1', { key: 'API_TOKEN' }),
      context
    )
    expect(outcome).toMatchObject({ accepted: true, response: { ok: false } })
    expect(accessorCalls).toBe(0)
    expect(base.state.registeredSensitiveValues).toEqual([])
  })
})
