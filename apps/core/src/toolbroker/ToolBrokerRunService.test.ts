import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { Kysely, PostgresDialect } from 'kysely'

import { publicToolBrokerExecutionSnapshot, ToolBrokerRunService } from './ToolBrokerRunService'
import {
  replayStoredToolBrokerError,
  TOOL_BROKER_ERROR_SCHEMA_V2,
  ToolBrokerError,
} from './errors/ToolBrokerError'

function database(current: Record<string, unknown>, updateResult?: Record<string, unknown> | null) {
  const patches: Record<string, unknown>[] = []
  let lockedForUpdate = false
  const selected: any = {
    selectAll: () => selected,
    where: () => selected,
    forUpdate: () => {
      lockedForUpdate = true
      return selected
    },
    forNoKeyUpdate: () => {
      lockedForUpdate = true
      return selected
    },
    executeTakeFirst: async () => current,
  }
  const updated: any = {
    set: (patch: Record<string, unknown>) => {
      patches.push(patch)
      return updated
    },
    where: () => updated,
    returningAll: () => updated,
    executeTakeFirst: async () =>
      updateResult === undefined ? { ...current, ...patches.at(-1) } : updateResult,
  }
  const db: any = {
    selectFrom: () => selected,
    updateTable: () => updated,
  }
  db.transaction = () => ({ execute: (callback: (executor: any) => unknown) => callback(db) })
  return { db, patches, wasLockedForUpdate: () => lockedForUpdate }
}

const cachedResultBinding = {
  capability_id: 'moco.invoice.semantic',
  capability_version: '2.0.0',
  adapter_key: 'moco.invoice.semantic',
  adapter_version: '2.0.0',
  normalized_schema_version: '2.0.0',
  intent: { operation: 'read', entity: 'invoice', query: 'latest' },
  target: {
    connection_id: 'connection-1',
    resource_id: 'resource-1',
    resource_key: 'invoices',
  },
}

const cachedRunBindingFields = {
  capability_id: cachedResultBinding.capability_id,
  capability_version: cachedResultBinding.capability_version,
  adapter_key: cachedResultBinding.adapter_key,
  adapter_version: cachedResultBinding.adapter_version,
  normalized_schema_version: cachedResultBinding.normalized_schema_version,
  intent_json: cachedResultBinding.intent,
  execution_snapshot_json: {
    target: cachedResultBinding.target,
    source_authorization: {
      schema: 'sara.toolbroker.source-authorization.v1',
      kind: 'connector_resource',
      connection_id: 'connection-1',
      resource_id: 'resource-1',
      resource_key: 'invoices',
    },
  },
}

describe('public Tool Broker execution snapshot', () => {
  it('keeps public execution fields while excluding private source and child bindings', () => {
    expect(
      publicToolBrokerExecutionSnapshot({
        capability_id: 'workspace.evidence-research',
        capability_version: '2.0.0',
        source_authorization: { kind: 'private-source-scope' },
        child_binding: { dispatch_id: 'private-dispatch-id' },
      })
    ).toEqual({
      capability_id: 'workspace.evidence-research',
      capability_version: '2.0.0',
    })
  })
})

describe('ToolBrokerRunService result contract repair', () => {
  it('creates one sanitized v2 envelope with explicit advisory-only recovery', () => {
    const error = new ToolBrokerError({
      code: 'PROVIDER_REQUEST_FAILED',
      message: 'Provider failed with api_key=super-secret-token-value',
      retryable: true,
      provider: 'moco',
      entity: 'invoice',
      safe_details: {
        api_key: 'super-secret-token-value',
        status: 503,
      },
    })

    expect(error.toJSON()).toEqual({
      schema: TOOL_BROKER_ERROR_SCHEMA_V2,
      name: 'ToolBrokerError',
      code: 'PROVIDER_REQUEST_FAILED',
      message: 'Provider failed with api_key=[redacted]',
      error_class: 'PROVIDER_REQUEST_FAILED',
      model_error_code: 'UPSTREAM_ERROR',
      retryable: true,
      runtime_retryable: true,
      planner_retryable: true,
      provider: 'moco',
      entity: 'invoice',
      field: null,
      safe_details: {
        api_key: '[redacted]',
        status: 503,
      },
      recovery: {
        strategy: 'retry_or_use_another_semantic_read',
        automatic: false,
      },
    })
  })

  it('replays v2 exactly and keeps legacy v1 recovery honestly incomplete', () => {
    const envelope = new ToolBrokerError({
      code: 'PROVIDER_AUTH_REJECTED',
      message: 'The provider rejected the credential.',
      retryable: false,
      provider: 'moco',
    }).toJSON()

    const replayedV2 = replayStoredToolBrokerError(envelope)
    expect(replayedV2?.toJSON()).toEqual(envelope)
    expect(replayedV2).toMatchObject({
      recovery: { strategy: 'refresh_connection_credential', automatic: false },
      runtime_retryable: false,
      planner_retryable: false,
    })

    const legacy = {
      code: 'PROVIDER_REQUEST_FAILED',
      message: 'Legacy provider failure.',
      retryable: true,
      provider: 'moco',
    }
    const replayedLegacy = replayStoredToolBrokerError(legacy)
    expect(replayedLegacy?.toJSON()).toMatchObject(legacy)
    expect(replayedLegacy).toMatchObject({
      error_schema: null,
      recovery: null,
      runtime_retryable: true,
      planner_retryable: false,
    })
    expect(replayedLegacy?.toJSON()).not.toHaveProperty('schema')

    expect(
      replayStoredToolBrokerError({
        ...envelope,
        recovery: { strategy: 'wait_for_active_run', automatic: false },
      })
    ).toBeNull()
  })

  it('inherits release provenance from the originating agent run', async () => {
    const insertedValues: Record<string, unknown>[] = []
    const selected: any = {
      select: () => selected,
      where: () => selected,
      forUpdate: () => selected,
      forNoKeyUpdate: () => selected,
      executeTakeFirst: async () => ({
        id: 'session-1',
        session_id: 'session-1',
        ingress_environment: 'dev',
        ingress_release_sha: 'a'.repeat(40),
        last_worker_environment: 'dev',
        last_worker_release_sha: 'b'.repeat(40),
      }),
    }
    const inserted: any = {
      values: (values: Record<string, unknown>) => {
        insertedValues.push(values)
        return inserted
      },
      onConflict: (callback: (builder: any) => unknown) => {
        const builder: any = {
          columns: () => builder,
          doNothing: () => builder,
        }
        callback(builder)
        return inserted
      },
      returningAll: () => inserted,
      executeTakeFirst: async () => ({ id: 'broker-run-1' }),
    }
    const service = new ToolBrokerRunService({
      isTransaction: true,
      selectFrom: () => selected,
      insertInto: () => inserted,
    } as any)

    await service.create({
      tenantId: 'tenant-1',
      agentSessionRunId: 'agent-run-1',
      toolBrokerSessionId: 'broker-session-1',
      idempotencyKey: 'broker-key-1',
      surface: 'chat',
      capabilityId: 'workspace.evidence-research',
      capabilityVersion: '2.0.0',
      normalizedSchemaVersion: 'evidence-research.v2',
      intent: { operation: 'evidence_research' },
    })

    expect(insertedValues).toHaveLength(1)
    expect(insertedValues[0]).toMatchObject({
      agent_session_run_id: 'agent-run-1',
      tool_broker_session_id: 'broker-session-1',
      ingress_environment: 'dev',
      ingress_release_sha: 'a'.repeat(40),
      last_worker_environment: 'dev',
      last_worker_release_sha: 'b'.repeat(40),
    })
  })

  it('normalizes a legacy scalar result while requesting cancellation', async () => {
    const current: Record<string, any> = {
      ...cachedRunBindingFields,
      id: 'run-1',
      tenant_id: 'tenant-1',
      status: 'executing',
      result_json: null,
    }
    const fixture = database(current)
    const service = new ToolBrokerRunService(fixture.db as any)

    await service.requestCancellation('tenant-1', 'run-1')

    expect(fixture.wasLockedForUpdate()).toBe(true)
    expect(fixture.patches).toHaveLength(1)
    expect(fixture.patches[0]).toMatchObject({
      status: 'cancel_requested',
      status_message: 'Cancellation requested.',
    })
    expect(fixture.patches[0]).toHaveProperty('result_json')
  })

  it('preserves a terminal broker winner without issuing a cancellation update', async () => {
    const fixture = database({
      id: 'run-1',
      tenant_id: 'tenant-1',
      status: 'completed',
      result_json: { value: 'winner' },
    })
    const service = new ToolBrokerRunService(fixture.db as any)

    const result = await service.requestCancellation('tenant-1', 'run-1')

    expect(fixture.wasLockedForUpdate()).toBe(true)
    expect(fixture.patches).toEqual([])
    expect(result.status).toBe('completed')
    expect(result.result_json).toEqual({ value: 'winner' })
  })

  it('throws when the locked broker cancellation compare-and-swap returns no row', async () => {
    const current = {
      id: 'run-1',
      tenant_id: 'tenant-1',
      status: 'executing',
      result_json: null,
    }
    const fixture = database(current, null)
    const service = new ToolBrokerRunService(fixture.db as any)

    await expect(service.requestCancellation('tenant-1', 'run-1')).rejects.toThrow(
      'Tool Broker cancellation lost its locked run compare-and-swap.'
    )
    expect(fixture.patches).toHaveLength(1)
    expect(fixture.wasLockedForUpdate()).toBe(true)
  })

  it('stores SQL null instead of JSON null for an explicit empty terminal result', async () => {
    const fixture = database({
      id: 'run-1',
      tenant_id: 'tenant-1',
      status: 'executing',
      result_json: { prior: true },
    })
    const service = new ToolBrokerRunService(fixture.db as any)

    await service.transition({
      tenantId: 'tenant-1',
      runId: 'run-1',
      from: ['executing'],
      to: 'cancelled',
      result: null,
    })

    expect(fixture.patches).toHaveLength(1)
    expect(fixture.patches[0]).toMatchObject({
      status: 'cancelled',
      result_json: null,
    })
  })

  it('atomically attaches one canonical immutable source set during terminalization', async () => {
    const fixture = database({
      id: 'run-1',
      tenant_id: 'tenant-1',
      status: 'executing',
      execution_snapshot_json: {},
      result_json: null,
    })
    const service = new ToolBrokerRunService(fixture.db as any)

    await service.transition({
      tenantId: 'tenant-1',
      runId: 'run-1',
      from: ['executing'],
      to: 'completed',
      result: { records: [] },
      sourceAuthorization: {
        schema: 'sara.toolbroker.source-authorization.v1',
        kind: 'source_set',
        email_scopes: [{ mailbox_id: 'mailbox-1', source_account_id: 'account-1' }],
        connector_targets: [
          { connection_id: 'connection-1', resource_id: 'resource-1', resource_key: 'invoices' },
        ],
      },
    })

    expect(fixture.patches).toHaveLength(1)
    expect(fixture.patches[0]).toMatchObject({ status: 'completed' })
    expect(
      JSON.stringify(
        (
          fixture.patches[0]!.execution_snapshot_json as { toOperationNode(): unknown }
        ).toOperationNode()
      )
    ).toContain('source_authorization')
  })

  it('rejects malformed or oversized source sets before a terminal write', async () => {
    const fixture = database({
      id: 'run-1',
      tenant_id: 'tenant-1',
      status: 'executing',
      execution_snapshot_json: {},
      result_json: null,
    })
    const service = new ToolBrokerRunService(fixture.db as any)

    for (const sourceAuthorization of [
      {
        schema: 'sara.toolbroker.source-authorization.v1' as const,
        kind: 'source_set',
        email_scopes: [],
        connector_targets: [],
      },
      {
        schema: 'sara.toolbroker.source-authorization.v1' as const,
        kind: 'source_set',
        email_scopes: [{ mailbox_id: 'z' }, { mailbox_id: 'a' }],
        connector_targets: [],
      },
      {
        schema: 'sara.toolbroker.source-authorization.v1' as const,
        kind: 'source_set',
        email_scopes: [{ mailbox_id: 'x'.repeat(70_000) }],
        connector_targets: [],
      },
    ]) {
      await expect(
        service.transition({
          tenantId: 'tenant-1',
          runId: 'run-1',
          from: ['executing'],
          to: 'completed',
          result: { records: [] },
          sourceAuthorization,
        })
      ).rejects.toThrow(/source authorization/i)
    }
    expect(fixture.patches).toHaveLength(0)
  })

  it('rejects a source set when the combined execution snapshot exceeds its budget', async () => {
    const fixture = database({
      id: 'run-1',
      tenant_id: 'tenant-1',
      status: 'executing',
      execution_snapshot_json: { pinned_context: 'x'.repeat(32 * 1024) },
      result_json: null,
    })
    const service = new ToolBrokerRunService(fixture.db as any)

    await expect(
      service.transition({
        tenantId: 'tenant-1',
        runId: 'run-1',
        from: ['executing'],
        to: 'completed',
        result: { records: [] },
        sourceAuthorization: {
          schema: 'sara.toolbroker.source-authorization.v1',
          kind: 'source_set',
          email_scopes: [{ mailbox_id: 'mailbox-1' }],
          connector_targets: [],
        },
      })
    ).rejects.toThrow(/combined Tool Broker execution snapshot exceeds/i)
    expect(fixture.patches).toHaveLength(0)
  })

  it('never overwrites an existing terminal source authorization descriptor', async () => {
    const fixture = database({
      id: 'run-1',
      tenant_id: 'tenant-1',
      status: 'executing',
      execution_snapshot_json: {
        source_authorization: {
          schema: 'sara.toolbroker.source-authorization.v1',
          kind: 'source_set',
          email_scopes: [{ mailbox_id: 'mailbox-1' }],
          connector_targets: [],
        },
      },
      result_json: null,
    })
    const service = new ToolBrokerRunService(fixture.db as any)

    await expect(
      service.transition({
        tenantId: 'tenant-1',
        runId: 'run-1',
        from: ['executing'],
        to: 'completed',
        result: { records: [] },
        sourceAuthorization: {
          schema: 'sara.toolbroker.source-authorization.v1',
          kind: 'source_set',
          email_scopes: [{ mailbox_id: 'mailbox-2' }],
          connector_targets: [],
        },
      })
    ).rejects.toThrow(/source authorization is immutable/i)
    expect(fixture.patches).toHaveLength(0)
  })

  it('persists exact oversized bytes before storing an asset-version reference envelope', async () => {
    const now = new Date('2026-09-28T00:00:00.000Z')
    const fixture = database({
      id: 'run-1',
      tenant_id: 'tenant-1',
      requested_by: 'user-1',
      status: 'executing',
      result_json: null,
    })
    const cleanup = vi.fn().mockResolvedValue({ inspected: 0, removed: 0 })
    const persist = vi.fn().mockImplementation(async (input: any) => ({
      assetId: 'asset-1',
      assetVersionId: 'asset-version-1',
      sha256: input.sha256,
      sizeBytes: input.bytes.byteLength,
      expiresAt: input.expiresAt,
      retentionPolicy: input.retentionPolicy,
    }))
    const backingStore = {
      cleanupInternalToolBrokerResults: cleanup,
      persistInternalToolBrokerResult: persist,
      revokeInternalToolBrokerResult: vi.fn().mockResolvedValue(true),
      lockInternalToolBrokerResultForPublish: vi.fn().mockResolvedValue(true),
      readInternalToolBrokerResult: vi.fn(),
    }
    const service = new ToolBrokerRunService(fixture.db as any, backingStore, () => now)

    await service.transition({
      tenantId: 'tenant-1',
      runId: 'run-1',
      from: ['executing'],
      to: 'completed',
      result: {
        records: 'exact-result'.repeat(10_000),
        authorization: 'Bearer secret-that-must-not-persist',
      },
    })

    expect(cleanup).toHaveBeenCalledWith({ tenantId: 'tenant-1', now, limit: 25 })
    const persistedInput = persist.mock.calls[0]?.[0]
    expect(JSON.parse(persistedInput.bytes.toString('utf8'))).toEqual({
      records: 'exact-result'.repeat(10_000),
      authorization: '[redacted]',
    })
    expect(persistedInput).toMatchObject({
      tenantId: 'tenant-1',
      principal: { kind: 'user', userId: 'user-1' },
      brokerRunId: 'run-1',
      expiresAt: new Date('2026-10-28T00:00:00.000Z'),
    })
    const resultNode = (
      fixture.patches[0]?.result_json as { toOperationNode(): unknown }
    ).toOperationNode()
    expect(JSON.stringify(resultNode)).toContain('asset-version-1')
    expect(JSON.stringify(resultNode)).not.toContain('secret-that-must-not-persist')
    expect(backingStore.lockInternalToolBrokerResultForPublish).toHaveBeenCalledWith({
      executor: fixture.db,
      tenantId: 'tenant-1',
      assetVersionId: 'asset-version-1',
      expectedBrokerRunId: 'run-1',
      expectedSha256: persistedInput.sha256,
      expectedPrincipal: { kind: 'user', userId: 'user-1' },
      now,
    })
  })

  it('keeps an oversized SDK receipt inline without calling the backing store', async () => {
    const fixture = database({
      id: 'run-1', tenant_id: 'tenant-1', requested_by: 'user-1', status: 'executing', result_json: null,
    })
    const backingStore = {
      cleanupInternalToolBrokerResults: vi.fn(),
      persistInternalToolBrokerResult: vi.fn(),
      revokeInternalToolBrokerResult: vi.fn(),
      lockInternalToolBrokerResultForPublish: vi.fn(),
      readInternalToolBrokerResult: vi.fn(),
    }
    const service = new ToolBrokerRunService(fixture.db as any, backingStore)
    await service.transition({
      tenantId: 'tenant-1', runId: 'run-1', from: ['executing'], to: 'completed', inlineResultOnly: true,
      result: { result: { records: [{ ref: 'task:one', title: 'a'.repeat(80_000) }],
        continuation: { token: 'signed-task-page-two', supported: true }, coverage: { has_more: true } } },
    })

    const node = (fixture.patches[0]?.result_json as { toOperationNode(): unknown }).toOperationNode()
    const receipt = JSON.stringify(node)
    expect(receipt).toContain('sara.toolbroker.persistence-partial.v1')
    expect(receipt).toContain('signed-task-page-two')
    expect(receipt).not.toContain('result-backing-reference')
    for (const storageOperation of Object.values(backingStore)) expect(storageOperation).not.toHaveBeenCalled()
  })

  it('fails closed and revokes bytes when the publication lock no longer validates', async () => {
    const fixture = database({
      id: 'run-1',
      tenant_id: 'tenant-1',
      requested_by: 'user-1',
      status: 'executing',
      result_json: null,
    })
    const revoke = vi.fn().mockResolvedValue(true)
    const backingStore = {
      cleanupInternalToolBrokerResults: vi
        .fn()
        .mockResolvedValue({ inspected: 0, removed: 0, failed: 0 }),
      persistInternalToolBrokerResult: vi.fn(async (input: any) => ({
        assetId: 'asset-1',
        assetVersionId: 'asset-version-1',
        sha256: input.sha256,
        sizeBytes: input.bytes.byteLength,
        expiresAt: input.expiresAt,
        retentionPolicy: input.retentionPolicy,
      })),
      revokeInternalToolBrokerResult: revoke,
      lockInternalToolBrokerResultForPublish: vi.fn().mockResolvedValue(false),
      readInternalToolBrokerResult: vi.fn(),
    }
    const service = new ToolBrokerRunService(fixture.db as any, backingStore)

    await expect(
      service.transition({
        tenantId: 'tenant-1',
        runId: 'run-1',
        from: ['executing'],
        to: 'completed',
        result: { records: 'x'.repeat(100_000) },
      })
    ).rejects.toThrow('no longer publishable')
    expect(fixture.patches).toHaveLength(0)
    expect(revoke).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      assetVersionId: 'asset-version-1',
    })
  })

  it('backs an oversized headless run with the exact run principal', async () => {
    const fixture = database({
      id: 'run-1',
      tenant_id: 'tenant-1',
      requested_by: null,
      status: 'executing',
      result_json: null,
    })
    const persist = vi.fn(async (input: any) => ({
      assetId: 'asset-1',
      assetVersionId: 'asset-version-1',
      sha256: input.sha256,
      sizeBytes: input.bytes.byteLength,
      expiresAt: input.expiresAt,
      retentionPolicy: input.retentionPolicy,
    }))
    const backingStore = {
      cleanupInternalToolBrokerResults: vi.fn().mockResolvedValue({ inspected: 0, removed: 0 }),
      persistInternalToolBrokerResult: persist,
      revokeInternalToolBrokerResult: vi.fn().mockResolvedValue(true),
      lockInternalToolBrokerResultForPublish: vi.fn().mockResolvedValue(true),
      readInternalToolBrokerResult: vi.fn(),
    }
    const service = new ToolBrokerRunService(fixture.db as any, backingStore)

    await service.transition({
      tenantId: 'tenant-1',
      runId: 'run-1',
      from: ['executing'],
      to: 'completed',
      result: { records: 'x'.repeat(100_000) },
    })
    expect(persist).toHaveBeenCalledWith(
      expect.objectContaining({ principal: { kind: 'run', brokerRunId: 'run-1' } })
    )
    expect(backingStore.lockInternalToolBrokerResultForPublish).toHaveBeenCalledWith(
      expect.objectContaining({ expectedPrincipal: { kind: 'run', brokerRunId: 'run-1' } })
    )
  })

  it('rehydrates exact bytes only for the original requester and a live bound backing', async () => {
    const now = new Date('2026-09-28T00:00:00.000Z')
    const exact = Buffer.from(JSON.stringify({ broker_run_id: 'run-1', records: ['exact'] }))
    const sha256 = createHash('sha256').update(exact).digest('hex')
    const expiresAt = new Date('2026-10-28T00:00:00.000Z')
    const current: Record<string, any> = {
      ...cachedRunBindingFields,
      id: 'run-1',
      tenant_id: 'tenant-1',
      requested_by: 'user-1',
      status: 'completed',
      result_json: {
        schema: 'sara.toolbroker.persistence-partial.v1',
        partial: true,
        status: 'partial',
        backing: {
          schema: 'sara.toolbroker.result-backing-reference.v1',
          asset_version_id: '00000000-0000-4000-8000-000000000001',
          sha256,
          size_bytes: exact.byteLength,
          expires_at: expiresAt.toISOString(),
          retention_policy: 'tool-broker-result-30d-v1',
        },
      },
    }
    const fixture = database(current)
    const read = vi.fn().mockResolvedValue({ bytes: exact, sha256, expiresAt })
    const backingStore = {
      cleanupInternalToolBrokerResults: vi.fn(),
      persistInternalToolBrokerResult: vi.fn(),
      revokeInternalToolBrokerResult: vi.fn(),
      readInternalToolBrokerResult: read,
    }
    const service = new ToolBrokerRunService(fixture.db as any, backingStore, () => now)

    await expect(
      service.resolvePersistedResult({
        tenantId: 'tenant-1',
        runId: 'run-1',
        requestedBy: 'user-1',
        authorizeBeforeBackingRead: async () => true,
        binding: cachedResultBinding,
      })
    ).resolves.toEqual({ broker_run_id: 'run-1', records: ['exact'] })
    expect(read).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      assetVersionId: '00000000-0000-4000-8000-000000000001',
      expectedBrokerRunId: 'run-1',
      expectedSha256: sha256,
      expectedPrincipal: { kind: 'user', userId: 'user-1' },
      now,
    })

    read.mockClear()
    await expect(
      service.resolvePersistedResult({
        tenantId: 'tenant-1',
        runId: 'run-1',
        requestedBy: 'user-2',
        binding: cachedResultBinding,
      })
    ).resolves.toBeNull()
    expect(read).not.toHaveBeenCalled()

    current.execution_snapshot_json = { target: cachedResultBinding.target }
    await expect(
      service.resolvePersistedResult({
        tenantId: 'tenant-1',
        runId: 'run-1',
        requestedBy: 'user-1',
        authorizeBeforeBackingRead: async () => true,
        binding: cachedResultBinding,
      })
    ).resolves.toBeNull()
    expect(read).not.toHaveBeenCalled()
  })

  it('rehydrates a run-owned backing only for the exact stored server lineage', async () => {
    const now = new Date('2026-09-28T00:00:00.000Z')
    const exact = Buffer.from(JSON.stringify({ broker_run_id: 'run-1', records: ['exact'] }))
    const sha256 = createHash('sha256').update(exact).digest('hex')
    const expiresAt = new Date('2026-10-28T00:00:00.000Z')
    const fixture = database({
      ...cachedRunBindingFields,
      id: 'run-1',
      tenant_id: 'tenant-1',
      requested_by: null,
      status: 'completed',
      execution_snapshot_json: {
        target: cachedResultBinding.target,
        server_run_lineage: {
          schema: 'sara.toolbroker.server-run-lineage.v1',
          kind: 'workplanner_run',
          run_id: 'planner-run-1',
        },
        source_authorization: {
          schema: 'sara.toolbroker.source-authorization.v1',
          kind: 'workplanner_source_set',
        },
      },
      result_json: {
        schema: 'sara.toolbroker.persistence-partial.v1',
        partial: true,
        status: 'partial',
        backing: {
          schema: 'sara.toolbroker.result-backing-reference.v1',
          asset_version_id: '00000000-0000-4000-8000-000000000001',
          sha256,
          size_bytes: exact.byteLength,
          expires_at: expiresAt.toISOString(),
          retention_policy: 'tool-broker-result-30d-v1',
        },
      },
    })
    const read = vi.fn().mockResolvedValue({ bytes: exact, sha256, expiresAt })
    const service = new ToolBrokerRunService(
      fixture.db as any,
      {
        cleanupInternalToolBrokerResults: vi.fn(),
        persistInternalToolBrokerResult: vi.fn(),
        revokeInternalToolBrokerResult: vi.fn(),
        readInternalToolBrokerResult: read,
      },
      () => now
    )

    await expect(
      service.resolvePersistedResult({
        tenantId: 'tenant-1',
        runId: 'run-1',
        requestedBy: null,
        serverRunLineage: { kind: 'workplanner_run', runId: 'planner-run-1' },
        authorizeBeforeBackingRead: async () => true,
        binding: cachedResultBinding,
      })
    ).resolves.toEqual({ broker_run_id: 'run-1', records: ['exact'] })
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedPrincipal: { kind: 'run', brokerRunId: 'run-1' },
      })
    )

    read.mockClear()
    await expect(
      service.resolvePersistedResult({
        tenantId: 'tenant-1',
        runId: 'run-1',
        requestedBy: null,
        serverRunLineage: { kind: 'workplanner_run', runId: 'planner-run-1' },
        authorizeBeforeBackingRead: async () => false,
        binding: cachedResultBinding,
      })
    ).resolves.toBeNull()
    expect(read).not.toHaveBeenCalled()

    for (const serverRunLineage of [
      null,
      { kind: 'workplanner_run' as const, runId: 'planner-run-2' },
      { kind: 'evaluation_run' as const, runId: 'planner-run-1' },
    ]) {
      await expect(
        service.resolvePersistedResult({
          tenantId: 'tenant-1',
          runId: 'run-1',
          requestedBy: null,
          serverRunLineage,
          binding: cachedResultBinding,
        })
      ).resolves.toBeNull()
    }
    expect(read).not.toHaveBeenCalled()
  })

  it('fails an internal backed replay before storage when exact source authorization is absent', async () => {
    const exact = Buffer.from('{"broker_run_id":"run-1"}')
    const sha256 = createHash('sha256').update(exact).digest('hex')
    const read = vi.fn()
    const authorizeBeforeBackingRead = vi.fn(async () => true)
    const service = new ToolBrokerRunService(
      database({
        id: 'run-1',
        tenant_id: 'tenant-1',
        requested_by: 'user-1',
        status: 'completed',
        capability_id: 'sara.email.retrieval',
        capability_version: '1.0.0',
        adapter_key: 'sara.internal',
        adapter_version: '1.0.0',
        normalized_schema_version: 'sara.toolbroker.internal-preview.v1',
        intent_json: { operation: 'read', entity: 'email_message' },
        execution_snapshot_json: {},
        result_json: {
          schema: 'sara.toolbroker.persistence-partial.v1',
          partial: true,
          status: 'partial',
          backing: {
            schema: 'sara.toolbroker.result-backing-reference.v1',
            asset_version_id: '00000000-0000-4000-8000-000000000001',
            sha256,
            size_bytes: exact.byteLength,
            expires_at: '2026-10-28T00:00:00.000Z',
            retention_policy: 'tool-broker-result-30d-v1',
          },
        },
      }).db as any,
      {
        cleanupInternalToolBrokerResults: vi.fn(),
        persistInternalToolBrokerResult: vi.fn(),
        revokeInternalToolBrokerResult: vi.fn(),
        readInternalToolBrokerResult: read,
      },
      () => new Date('2026-09-28T00:00:00.000Z')
    )

    await expect(
      service.resolvePersistedResult({
        tenantId: 'tenant-1',
        runId: 'run-1',
        requestedBy: 'user-1',
        authorizeBeforeBackingRead,
        binding: {
          capability_id: 'sara.email.retrieval',
          capability_version: '1.0.0',
          adapter_key: 'sara.internal',
          adapter_version: '1.0.0',
          normalized_schema_version: 'sara.toolbroker.internal-preview.v1',
          intent: { operation: 'read', entity: 'email_message' },
        },
      })
    ).resolves.toBeNull()
    expect(authorizeBeforeBackingRead).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
  })

  it('rejects same-requester cache collisions when current intent or target differs', async () => {
    const fixture = database({
      ...cachedRunBindingFields,
      id: 'run-1',
      tenant_id: 'tenant-1',
      requested_by: 'user-1',
      status: 'completed',
      result_json: { broker_run_id: 'run-1', result: { records: ['historical'] } },
    })
    const service = new ToolBrokerRunService(fixture.db as any, {
      cleanupInternalToolBrokerResults: vi.fn(),
      persistInternalToolBrokerResult: vi.fn(),
      revokeInternalToolBrokerResult: vi.fn(),
      readInternalToolBrokerResult: vi.fn(),
    })

    for (const binding of [
      {
        ...cachedResultBinding,
        intent: { ...cachedResultBinding.intent, query: 'unrelated' },
      },
      {
        ...cachedResultBinding,
        target: { ...cachedResultBinding.target, resource_id: 'resource-other' },
      },
    ]) {
      await expect(
        service.resolvePersistedResult({
          tenantId: 'tenant-1',
          runId: 'run-1',
          requestedBy: 'user-1',
          binding,
        })
      ).resolves.toBeNull()
    }
  })

  it('fails closed before storage access when a backed result is expired', async () => {
    const exact = Buffer.from('{}')
    const sha256 = createHash('sha256').update(exact).digest('hex')
    const fixture = database({
      ...cachedRunBindingFields,
      id: 'run-1',
      tenant_id: 'tenant-1',
      requested_by: 'user-1',
      status: 'completed',
      result_json: {
        schema: 'sara.toolbroker.persistence-partial.v1',
        partial: true,
        status: 'partial',
        backing: {
          schema: 'sara.toolbroker.result-backing-reference.v1',
          asset_version_id: '00000000-0000-4000-8000-000000000001',
          sha256,
          size_bytes: exact.byteLength,
          expires_at: '2026-09-27T00:00:00.000Z',
          retention_policy: 'tool-broker-result-30d-v1',
        },
      },
    })
    const read = vi.fn().mockResolvedValue(null)
    const service = new ToolBrokerRunService(
      fixture.db as any,
      {
        cleanupInternalToolBrokerResults: vi.fn(),
        persistInternalToolBrokerResult: vi.fn(),
        revokeInternalToolBrokerResult: vi.fn(),
        readInternalToolBrokerResult: read,
      },
      () => new Date('2026-09-28T00:00:00.000Z')
    )

    await expect(
      service.resolvePersistedResult({
        tenantId: 'tenant-1',
        runId: 'run-1',
        requestedBy: 'user-1',
        binding: cachedResultBinding,
      })
    ).resolves.toBeNull()
    expect(read).not.toHaveBeenCalled()
  })

  it('binds inline replay to the requester and current exact source before exposing results', async () => {
    const current: Record<string, any> = {
      ...cachedRunBindingFields,
      id: 'run-1',
      tenant_id: 'tenant-1',
      requested_by: 'user-1',
      status: 'completed',
      result_json: { broker_run_id: 'run-1', result: { records: [] } },
    }
    const inline = database(current)
    const backingStore = {
      cleanupInternalToolBrokerResults: vi.fn(),
      persistInternalToolBrokerResult: vi.fn(),
      revokeInternalToolBrokerResult: vi.fn(),
      readInternalToolBrokerResult: vi.fn(),
    }
    const inlineService = new ToolBrokerRunService(inline.db as any, backingStore)
    const authorizeSource = vi.fn(async () => true)

    await expect(
      inlineService.resolvePersistedResult({
        tenantId: 'tenant-1',
        runId: 'run-1',
        requestedBy: 'user-1',
        binding: cachedResultBinding,
        authorizeBeforeBackingRead: authorizeSource,
      })
    ).resolves.toEqual({ broker_run_id: 'run-1', result: { records: [] } })
    expect(authorizeSource).toHaveBeenCalledWith(
      cachedRunBindingFields.execution_snapshot_json.source_authorization
    )

    await expect(
      inlineService.resolvePersistedResult({
        tenantId: 'tenant-1',
        runId: 'run-1',
        requestedBy: 'user-1',
        binding: cachedResultBinding,
      })
    ).resolves.toBeNull()
    const denySource = vi.fn(async () => false)
    const inspectResult = vi.fn(async () => true)
    await expect(
      inlineService.resolvePersistedResult({
        tenantId: 'tenant-1',
        runId: 'run-1',
        requestedBy: 'user-1',
        binding: cachedResultBinding,
        authorizeBeforeBackingRead: denySource,
        authorize: inspectResult,
      })
    ).resolves.toBeNull()
    expect(denySource).toHaveBeenCalledOnce()
    expect(inspectResult).not.toHaveBeenCalled()
    await expect(
      inlineService.resolvePersistedResult({
        tenantId: 'tenant-1',
        runId: 'run-1',
        requestedBy: 'user-1',
        binding: cachedResultBinding,
        authorizeBeforeBackingRead: async () => {
          throw new Error('source revoked')
        },
      })
    ).resolves.toBeNull()

    const rejectInline = vi.fn(async () => false)
    await expect(
      inlineService.resolvePersistedResult({
        tenantId: 'tenant-1',
        runId: 'run-1',
        requestedBy: 'user-1',
        binding: cachedResultBinding,
        authorizeBeforeBackingRead: authorizeSource,
        authorize: rejectInline,
      })
    ).resolves.toBeNull()
    expect(rejectInline).toHaveBeenCalledWith({
      broker_run_id: 'run-1',
      result: { records: [] },
    })
    expect(authorizeSource).toHaveBeenCalledTimes(2)
    await expect(
      inlineService.resolvePersistedResult({
        tenantId: 'tenant-1',
        runId: 'run-1',
        requestedBy: 'user-2',
        binding: cachedResultBinding,
      })
    ).resolves.toBeNull()

    current.execution_snapshot_json = { target: cachedResultBinding.target }
    await expect(
      inlineService.resolvePersistedResult({
        tenantId: 'tenant-1',
        runId: 'run-1',
        requestedBy: 'user-1',
        binding: cachedResultBinding,
        authorizeBeforeBackingRead: authorizeSource,
      })
    ).resolves.toBeNull()
    expect(authorizeSource).toHaveBeenCalledTimes(2)
    expect(backingStore.readInternalToolBrokerResult).not.toHaveBeenCalled()

    const partial = database({
      ...cachedRunBindingFields,
      id: 'run-1',
      tenant_id: 'tenant-1',
      requested_by: 'user-1',
      status: 'partial',
      result_json: {
        schema: 'sara.toolbroker.persistence-partial.v1',
        partial: true,
        status: 'partial',
      },
    })
    await expect(
      new ToolBrokerRunService(partial.db as any, backingStore).resolvePersistedResult({
        tenantId: 'tenant-1',
        runId: 'run-1',
        requestedBy: 'user-1',
        binding: cachedResultBinding,
      })
    ).resolves.toBeNull()
  })
})


describe('productive Broker read measurements', () => {
  function measuredDatabase(row: Record<string, unknown> | undefined = { id: 'run-1', status: 'executing' }) {
    const statements: Array<{ text: string; parameters: unknown[] }> = []
    const release = vi.fn()
    const query = vi.fn(async (text: string, parameters: unknown[] = []) => {
      statements.push({ text, parameters })
      return { command: text.startsWith('select') ? 'SELECT' : 'UPDATE', rowCount: row ? 1 : 0, rows: row ? [row] : [] }
    })
    const connect = vi.fn(async () => ({ query, release }))
    const db = new Kysely<any>({ dialect: new PostgresDialect({ pool: { connect, end: async () => {} } as any }) })
    const metrics = () => statements.filter(s => s.text.startsWith('update')).map(s => {
      const encoded = s.parameters.find(p => typeof p === 'string' && p.startsWith('{'))
      return encoded ? JSON.parse(encoded as string) : {}
    })
    return { db, statements, release, query, connect, metrics }
  }

  it.each([undefined, 'search', 'composer'] as const)(
    'keeps the failed-search repeat limit except for composer request scope (%s)', async requestScope => {
      const f = measuredDatabase()
      const failedRuns = [
        { id: 'failed-run-1', reason_code: null },
        { id: 'failed-run-2', reason_code: null },
      ]
      f.query.mockImplementation(async (text: string, parameters: unknown[] = []) => {
        f.statements.push({ text, parameters })
        const rows = text.includes('SELECT previous.id') ? failedRuns
          : text.startsWith('insert into') ? [{ id: 'next-broker-run' }]
          : [{ id: 'session-1', session_id: 'session-1' }]
        return { command: 'SELECT', rowCount: rows.length, rows }
      })
      const service = new ToolBrokerRunService(f.db)
      const create = (attempt: number) => service.createOrReplay({
        tenantId: 'tenant-1', requestedBy: 'user-1', agentSessionId: 'session-1',
        agentSessionRunId: 'agent-run-1', idempotencyKey: `draft-attempt-${attempt}`,
        surface: 'api', capabilityId: 'workspace.read', capabilityVersion: '1',
        normalizedSchemaVersion: '1',
        intent: { workspace: { domain: 'email', answer_contract: 'list', count: 1 }, count: 1 },
        ...(requestScope ? { plan: { request_scope: requestScope } } : {}),
      })
      try {
        if (requestScope === 'composer') {
          for (const attempt of [3, 4]) {
            await expect(create(attempt)).resolves.toMatchObject({ fresh: true, run: { id: 'next-broker-run' } })
          }
          expect(f.statements.filter(s => s.text.startsWith('insert into'))).toHaveLength(2)
          expect(f.statements.some(s => s.text.includes('SELECT previous.id'))).toBe(false)
        } else {
          await expect(create(3)).rejects.toMatchObject({
            code: 'PARTIAL_RESULT', message: expect.stringContaining('READ_SEARCH_REPEAT_LIMIT'),
          })
          expect(f.statements.some(s => s.text.startsWith('insert into'))).toBe(false)
        }
      } finally {
        await f.db.destroy()
      }
    }
  )

  it('persists a folded semantic pulse inside the existing create and status-CAS statements', async () => {
    const created = measuredDatabase({ id: 'run-1', status: 'planning' })
    const createdAt = new Date('2026-10-29T05:40:00Z')
    await new ToolBrokerRunService(created.db).createOrReplay({ tenantId: 'tenant-1',
      idempotencyKey: 'folded-internal-read', surface: 'chat', capabilityId: 'sara.workspace.read',
      capabilityVersion: '1', normalizedSchemaVersion: '1', intent: {}, initialStatus: 'planning',
      semanticProgressAt: createdAt })
    expect(created.statements).toHaveLength(1)
    expect(created.statements[0]!.text).toMatch(/^insert into "tool_broker_run"/u)
    expect(created.statements[0]!.text).toContain('"semantic_progress_at"')
    expect(created.statements[0]!.parameters).toContain(createdAt)
    const waiting = measuredDatabase({ id: 'run-1', status: 'waiting_for_provider' })
    const readAt = new Date('2026-10-29T05:40:01Z')
    await new ToolBrokerRunService(waiting.db).transition({ tenantId: 'tenant-1', runId: 'run-1',
      from: ['planning'], to: 'waiting_for_provider', semanticProgressAt: readAt })
    expect(waiting.statements).toHaveLength(1)
    expect(waiting.statements[0]!.text).toMatch(/^update "tool_broker_run"/u)
    expect(waiting.statements[0]!.text).toContain('"semantic_progress_at" = GREATEST(semantic_progress_at,')
    expect(waiting.statements[0]!.text).toContain('"status" in')
    expect(waiting.statements[0]!.parameters).toEqual(expect.arrayContaining(['tenant-1', 'run-1', 'planning', readAt]))
  })

  it('uses one productive checkout, SELECT * with original tenant/run predicates, and release', async () => {
    const f = measuredDatabase()
    const service = new ToolBrokerRunService(f.db)
    const row = await service.withReadMeasurements(() => service.get('tenant-1', 'run-1'))
    expect(row).toEqual({ id: 'run-1', status: 'executing' })
    expect(f.connect).toHaveBeenCalledTimes(1)
    expect(f.release).toHaveBeenCalledTimes(1)
    expect(f.statements).toEqual([{ text: 'select * from "tool_broker_run" where "tenant_id" = $1 and "id" = $2', parameters: ['tenant-1', 'run-1'] }])
  })

  it.each(['semantic_progress', 'terminal'] as const)('writes %s with one checkout and preserves its returned event', async category => {
    const event = { id: 'event-1', status: 'completed', safe_detail_json: { preserved: true } }
    const f = measuredDatabase(event)
    expect(await new ToolBrokerRunService(f.db).appendEvent({
      tenantId: 'tenant-1', runId: 'run-1', category, eventType: 'broker.read.completed',
      status: 'completed', safeDetail: { preserved: true },
    })).toEqual(event)
    expect(f.connect).toHaveBeenCalledTimes(1)
    expect(f.release).toHaveBeenCalledTimes(1)
    expect(f.statements).toHaveLength(1)
    const statement = f.statements[0]!
    if (category === 'semantic_progress') {
      expect(statement.text).toContain('with "progress_event" as (insert into "tool_broker_progress_event"')
      expect(statement.text).toContain('update "tool_broker_run" set "semantic_progress_at"')
      expect(statement.text).toContain('where "tenant_id" = $')
      expect(statement.text).toContain('and "id" = $')
      expect(statement.text).toContain('exists (select 1 from progress_event)')
      expect(statement.text).toContain('select * from "progress_event"')
    } else {
      expect(statement.text).toMatch(/^insert into "tool_broker_progress_event"/)
      expect(statement.text).not.toContain('update ')
    }
    expect(statement.parameters).toEqual(expect.arrayContaining(['tenant-1', 'run-1', category, 'broker.read.completed']))
  })

  it('keeps a caller-pinned connection on its existing checkout without claiming pure pool wait', async () => {
    const f = measuredDatabase()
    await f.db.connection().execute(async pinned => {
      const service = new ToolBrokerRunService(pinned)
      await service.withReadMeasurements(async () => {
        await service.get('tenant-1', 'run-1')
        await service.transition({ tenantId: 'tenant-1', runId: 'run-1', from: ['executing'], to: 'completed', metrics: {} })
      })
    })
    expect(f.connect).toHaveBeenCalledTimes(1)
    expect(f.release).toHaveBeenCalledTimes(1)
    expect(f.metrics()[0].broker_run_get_connection_reservation_wall_count).toBe(1)
    expect(Object.keys(f.metrics()[0]).some(key => key.includes('pool_wait'))).toBe(false)
  })

  it('preserves query errors without retry and releases the acquired connection', async () => {
    const f = measuredDatabase(), error = new Error('RLS read denied')
    f.query.mockRejectedValueOnce(error)
    const service = new ToolBrokerRunService(f.db)
    await expect(service.withReadMeasurements(() => service.get('tenant-1', 'run-1'))).rejects.toBe(error)
    expect(f.connect).toHaveBeenCalledTimes(1)
    expect(f.query).toHaveBeenCalledTimes(1)
    expect(f.release).toHaveBeenCalledTimes(1)
  })

  it('does not retry an acquisition failure or fabricate a query result', async () => {
    const f = measuredDatabase(), error = new Error('checkout failed')
    f.connect.mockRejectedValueOnce(error)
    const service = new ToolBrokerRunService(f.db)
    await expect(service.withReadMeasurements(() => service.get('tenant-1', 'run-1'))).rejects.toBe(error)
    expect(f.query).not.toHaveBeenCalled()
    expect(f.release).not.toHaveBeenCalled()
  })

  it('preserves caller-owned Transaction and missing-row cancellation behavior', async () => {
    const f = measuredDatabase(undefined)
    // Explicitly return no row (the helper default otherwise supplies one).
    f.query.mockImplementation(async (text, parameters = []) => {
      f.statements.push({ text, parameters })
      return { command: 'SELECT', rowCount: 0, rows: [] }
    })
    await f.db.transaction().execute(async trx => {
      const connection = vi.spyOn(trx, 'connection')
      const service = new ToolBrokerRunService(trx)
      expect(await service.withReadMeasurements(() => service.isCancellationRequested('other-tenant', 'run-1'))).toBe(false)
      expect(connection).not.toHaveBeenCalled()
    })
    expect(f.connect).toHaveBeenCalledTimes(1)
    expect(f.release).toHaveBeenCalledTimes(1)
    expect(f.statements.filter(s => s.text.startsWith('select'))).toEqual([{ text: 'select * from "tool_broker_run" where "tenant_id" = $1 and "id" = $2', parameters: ['other-tenant', 'run-1'] }])
  })

  it.each(['cancel_requested', 'cancelled', 'completed'])('keeps cancellation meaning for %s', async status => {
    const f = measuredDatabase({ id: 'run-1', status })
    const service = new ToolBrokerRunService(f.db)
    expect(await service.withReadMeasurements(() => service.isCancellationRequested('tenant-1', 'run-1'))).toBe(status !== 'completed')
    expect(f.statements).toHaveLength(1)
  })

  it('piggybacks finite get/cancel aggregates on the existing terminal write and retains domain metrics', async () => {
    const f = measuredDatabase(), service = new ToolBrokerRunService(f.db)
    await service.withReadMeasurements(async () => {
      await service.get('tenant-1', 'run-1')
      await Promise.all([service.isCancellationRequested('tenant-1', 'run-1'), service.isCancellationRequested('tenant-1', 'run-1')])
      await service.transition({ tenantId: 'tenant-1', runId: 'run-1', from: ['executing'], to: 'completed', metrics: { provider_latency_ms: 123, existing_domain_key: 7 } })
    })
    expect(f.statements).toHaveLength(4)
    expect(f.statements[3].text).not.toContain("COALESCE(metrics_json")
    const [metrics] = f.metrics()
    expect(metrics).toMatchObject({ provider_latency_ms: 123, existing_domain_key: 7,
      broker_run_get_connection_reservation_wall_count: 1, broker_run_get_productive_query_wall_count: 1,
      broker_run_cancel_connection_reservation_wall_count: 2, broker_run_cancel_productive_query_wall_count: 2 })
    expect(Object.values(metrics).every(v => typeof v === 'number' && Number.isFinite(v) && v >= 0)).toBe(true)
  })

  it('preserves near-budget domain metrics without compaction or an oversized diagnostic merge', async () => {
    const f = measuredDatabase(), service = new ToolBrokerRunService(f.db)
    const original = { domain_detail: 'x'.repeat(32 * 1024 - 128), provider_latency_ms: 123 }
    // Original fits; adding the measurement families crosses the existing 32KiB budget.
    expect(Buffer.byteLength(JSON.stringify(original))).toBeLessThanOrEqual(32 * 1024)
    await service.withReadMeasurements(async () => {
      await service.get('tenant-1', 'run-1')
      await service.transition({ tenantId: 'tenant-1', runId: 'run-1', from: ['executing'], to: 'completed', metrics: original })
    })
    expect(f.metrics()[0]).toEqual(original)
    expect(Buffer.byteLength(JSON.stringify(f.metrics()[0]))).toBeLessThanOrEqual(32 * 1024)
    expect(f.statements).toHaveLength(2)
  })

  it('does not replace existing metrics on a terminal path with no metrics input', async () => {
    const f = measuredDatabase(), service = new ToolBrokerRunService(f.db)
    await service.withReadMeasurements(async () => {
      await service.get('tenant-1', 'run-1')
      await service.transition({ tenantId: 'tenant-1', runId: 'run-1', from: ['executing'], to: 'completed' })
    })
    expect(f.statements[1].text).not.toContain('metrics_json')
  })

  it('isolates concurrent invocation metrics even for the same tenant/run', async () => {
    const f = measuredDatabase(), service = new ToolBrokerRunService(f.db)
    await Promise.all([1, 2].map(() => service.withReadMeasurements(async () => {
      await service.get('tenant-1', 'run-1')
      await service.transition({ tenantId: 'tenant-1', runId: 'run-1', from: ['executing'], to: 'completed', metrics: {} })
    })))
    expect(f.metrics()).toHaveLength(2)
    for (const metrics of f.metrics()) expect(metrics.broker_run_get_productive_query_wall_count).toBe(1)
  })

  it('falls back to original fake/throwing connection path without a measured checkout', async () => {
    const f = database({ id: 'run-1', status: 'executing' })
    f.db.connection = () => { throw new Error('Transaction connection is not supported') }
    const service = new ToolBrokerRunService(f.db)
    await service.withReadMeasurements(async () => {
      expect(await service.get('tenant-1', 'run-1')).toEqual({ id: 'run-1', status: 'executing' })
      await service.transition({ tenantId: 'tenant-1', runId: 'run-1', from: ['executing'], to: 'completed', metrics: {} })
    })
    const node = JSON.stringify((f.patches[0].metrics_json as any).toOperationNode())
    expect(node).toContain('broker_run_get_unseparated_read_wall_count')
    expect(node).not.toContain('connection_reservation_wall')
  })
})

const progressSqlUrl = process.env.SARA_BROKER_PROGRESS_SQL_URL
it.skipIf(!progressSqlUrl)('executes folded semantic creation and CAS pulses in isolated PostgreSQL without regression or foreign-tenant writes', async () => {
  const url = new URL(progressSqlUrl!)
  expect(url.hostname).toBe('127.0.0.1')
  expect(url.port).toBe('25432')
  expect(url.pathname).toMatch(/^\/sara_test_/)
  const { Pool } = await import('pg')
  const pool = new Pool({ connectionString: progressSqlUrl, max: 1 })
  const client = await pool.connect()
  const db = new Kysely<any>({ dialect: new PostgresDialect({ pool: {
    connect: async () => ({ query: client.query.bind(client), release() {} }), end: async () => {},
  } as any }) })
  const tenantId = '00000000-0000-4000-8000-000000002201'
  const otherTenantId = '00000000-0000-4000-8000-000000002202'
  try {
    await client.query(`CREATE TEMP TABLE tool_broker_run (LIKE public.tool_broker_run INCLUDING DEFAULTS);
      ALTER TABLE tool_broker_run ADD UNIQUE (tenant_id,idempotency_key)`)
    const service = new ToolBrokerRunService(db)
    const captured = new Date('2026-10-29T01:00:00Z')
    const { run, fresh } = await service.createOrReplay({ tenantId, idempotencyKey: 'folded-sql-proof',
      surface: 'chat', capabilityId: 'sara.workspace.read', capabilityVersion: '1',
      normalizedSchemaVersion: '1', intent: {}, initialStatus: 'planning', semanticProgressAt: captured,
      serverRunLineage: { kind: 'evaluation_run', runId: 'pulse-sql-proof' } })
    expect(fresh).toBe(true)
    expect(run.semantic_progress_at).toBeInstanceOf(Date)
    expect(run.semantic_progress_at.getTime()).toBeGreaterThan(captured.getTime())
    const updated = await service.transition({ tenantId, runId: run.id, from: ['planning'],
      to: 'waiting_for_provider', semanticProgressAt: captured })
    expect(updated.semantic_progress_at).toEqual(run.semantic_progress_at)
    await expect(service.transition({ tenantId: otherTenantId, runId: run.id, from: ['waiting_for_provider'],
      to: 'completed', semanticProgressAt: new Date() })).rejects.toThrow('Tool Broker run not found')
    const replay = await service.createOrReplay({ tenantId, idempotencyKey: 'folded-sql-proof',
      surface: 'chat', capabilityId: 'sara.workspace.read', capabilityVersion: '1',
      normalizedSchemaVersion: '1', intent: {}, semanticProgressAt: new Date(),
      serverRunLineage: { kind: 'evaluation_run', runId: 'pulse-sql-proof' } })
    expect(replay.fresh).toBe(false)
    expect(replay.run.semantic_progress_at).toEqual(run.semantic_progress_at)
  } finally {
    await client.query('DROP TABLE IF EXISTS pg_temp.tool_broker_run')
    await db.destroy()
    client.release()
    await pool.end()
  }
})

it.skipIf(!progressSqlUrl)('executes progress CTE with isolated SQL scoping, missing-run compatibility and atomic rollback', async () => {
  const url = new URL(progressSqlUrl!)
  expect(url.hostname).toBe('127.0.0.1')
  expect(url.port).toBe('25432')
  expect(url.pathname).toMatch(/^\/sara_test_/)
  const { Pool } = await import('pg')
  const pool = new Pool({ connectionString: progressSqlUrl, max: 1 })
  const client = await pool.connect()
  const db = new Kysely<any>({ dialect: new PostgresDialect({ pool: {
    connect: async () => ({ query: client.query.bind(client), release() {} }), end: async () => {},
  } as any }) })
  const service = new ToolBrokerRunService(db)
  const input = { tenantId: 'tenant-1', runId: 'run-1', category: 'semantic_progress' as const,
    eventType: 'provider.read.started', status: 'executing', safeDetail: { retained: true } }
  try {
    await client.query(`CREATE TEMP TABLE tool_broker_run (
      id text, tenant_id text, semantic_progress_at timestamptz,
      PRIMARY KEY (tenant_id,id));
      CREATE TEMP TABLE tool_broker_progress_event (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, broker_run_id text NOT NULL,
      category text NOT NULL,event_type text NOT NULL,phase text,status text,
      safe_detail_json jsonb,coverage_json jsonb,created_at timestamptz DEFAULT now());
      INSERT INTO tool_broker_run(id,tenant_id) VALUES ('run-1','tenant-1'),('run-1','tenant-2')`)
    const event = await service.appendEvent(input)
    expect(event).toMatchObject({ tenant_id: 'tenant-1', broker_run_id: 'run-1',
      safe_detail_json: { retained: true }, event_type: input.eventType })
    const rows = await client.query('SELECT * FROM tool_broker_run ORDER BY tenant_id')
    expect(rows.rows[0].semantic_progress_at).toBeInstanceOf(Date)
    expect(rows.rows[1].semantic_progress_at).toBeNull()
    // As before, UPDATE 0 does not invent a run or hide a successfully inserted frame.
    expect(await service.appendEvent({ ...input, runId: 'missing' })).toMatchObject({ broker_run_id: 'missing' })
    expect(Number((await client.query('SELECT count(*) AS n FROM tool_broker_run')).rows[0].n)).toBe(2)
    const terminal = await service.appendEvent({ ...input, category: 'terminal', eventType: 'broker.read.completed' })
    expect(terminal.category).toBe('terminal')
    const count = async () => Number((await client.query('SELECT count(*) AS n FROM tool_broker_progress_event')).rows[0].n)
    expect(await count()).toBe(3)
    await client.query("UPDATE tool_broker_run SET semantic_progress_at=NULL WHERE tenant_id='tenant-1'")
    await client.query(`ALTER TABLE tool_broker_run ADD CONSTRAINT reject_progress_timestamp
      CHECK (semantic_progress_at IS NULL) NOT VALID`)
    await expect(service.appendEvent(input)).rejects.toThrow()
    expect(await count()).toBe(3)
    expect((await client.query("SELECT semantic_progress_at FROM tool_broker_run WHERE tenant_id='tenant-1'")).rows[0].semantic_progress_at).toBeNull()
  } finally {
    await client.query('DROP TABLE IF EXISTS pg_temp.tool_broker_progress_event,pg_temp.tool_broker_run')
    await db.destroy()
    client.release()
    await pool.end()
  }
})
