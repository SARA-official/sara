import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Kysely, sql } from 'kysely'
import type { Database } from '../config/database'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../tests/heartbeat/test-fixtures'
import {
  CapabilityChatExecutionService,
  type CapabilityChatToolResolveSnapshot,
} from './CapabilityChatExecutionService'
import { CapabilityExecutionError } from './CapabilityExecutionService'

const tenantId = id()
const otherTenantId = id()
const userId = id()
const capabilityId = id()
const capabilityVersionId = id()

let db: Kysely<Database>

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value)}::jsonb`
}

function toolResolve(toolKeys: string[]): CapabilityChatToolResolveSnapshot {
  return {
    injected_tools: toolKeys.map((toolKey) => ({
      tool_key: toolKey,
      display_name: toolKey,
      tier: 'tier2',
      risk_level: 'read_only',
    })),
  }
}

async function cleanupToolRows() {
  await db.deleteFrom('tool_catalog').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('tool_catalog').where('tenant_id', '=', otherTenantId).execute()
}

async function seedToolRow(input?: {
  toolKey?: string
  tenantId?: string | null
  catalogSource?: Database['tool_catalog']['catalog_source']
  status?: Database['tool_catalog']['status']
  riskLevel?: Database['tool_catalog']['risk_level']
  requires?: Record<string, unknown>
  createdFromCapabilityId?: string | null
  createdFromCapabilityVersionId?: string | null
}) {
  const now = new Date('2026-05-11T10:00:00.000Z')
  const toolKey = input?.toolKey ?? `capability.test.${id()}`

  await db
    .insertInto('tool_catalog')
    .values({
      tool_key: toolKey,
      status: input?.status ?? 'active',
      tenant_id: input?.tenantId ?? tenantId,
      catalog_source: input?.catalogSource ?? 'capability',
      owner_scope: 'tenant_private',
      created_from_capability_id: input?.createdFromCapabilityId ?? null,
      created_from_capability_version_id: input?.createdFromCapabilityVersionId ?? null,
      display_name: 'Test Capability',
      description: 'Test promoted capability.',
      category: 'capability',
      tier_default: 'tier2',
      risk_level: input?.riskLevel ?? 'read_only',
      intent_family: 'capability.test',
      schema_json: jsonb({ type: 'object' }),
      schema_hash: `hash-${toolKey}`,
      keywords: ['test'],
      negative_keywords: ['delete'],
      requires: jsonb(
        input?.requires ?? {
          capability_id: capabilityId,
          capability_version_id: capabilityVersionId,
        }
      ),
      created_at: now,
      updated_at: now,
    })
    .execute()

  return toolKey
}

function buildService(input?: { runResult?: Record<string, unknown>; rejectWith?: Error }) {
  const usageId = id()
  const executePrivateReadonly = vi.fn()
  if (input?.rejectWith) {
    executePrivateReadonly.mockRejectedValue(input.rejectWith)
  } else {
    executePrivateReadonly.mockResolvedValue({
      capability_id: capabilityId,
      capability_version_id: capabilityVersionId,
      result: input?.runResult ?? {
        success: true,
        output_json: {
          summary: 'ok',
          source: 'must-not-leak',
          nested: { content_ref: 'artifact://secret', keep: true },
        },
        logs_ref: null,
        duration_ms: 21,
        error: null,
        resource_usage: { cpu_ms: 3, source: 'must-not-leak' },
      },
      usage: { id: usageId },
    })
  }

  return {
    usageId,
    executePrivateReadonly,
    service: new CapabilityChatExecutionService({
      db,
      executionService: { executePrivateReadonly },
    }),
  }
}

describe('CapabilityChatExecutionService', () => {
  beforeAll(async () => {
    db = createTestDb()
    await ensureTenant(db, tenantId)
    await ensureTenant(db, otherTenantId)
  })

  beforeEach(async () => {
    await cleanupToolRows()
  })

  afterAll(async () => {
    await cleanupToolRows()
    await cleanupTenant(db, tenantId)
    await cleanupTenant(db, otherTenantId)
    await db.destroy()
  })

  it('stays disabled until the chat execution flag is enabled', async () => {
    const toolKey = await seedToolRow()
    const { service, executePrivateReadonly } = buildService()

    const result = await service.maybeExecutePromotedReadonly({
      enabled: false,
      tenantId,
      userId,
      userMessage: 'summarize this contact',
      toolResolveResult: toolResolve([toolKey]),
    })

    expect(result).toEqual({ status: 'disabled', reason: 'flag_disabled' })
    expect(executePrivateReadonly).not.toHaveBeenCalled()
  })

  it('executes one injected tenant-scoped capability catalog row', async () => {
    const toolKey = await seedToolRow()
    const { service, executePrivateReadonly, usageId } = buildService()
    const selectedEntity = { id: 'contact-1', type: 'contact' }

    const result = await service.maybeExecutePromotedReadonly({
      enabled: true,
      tenantId,
      userId,
      userMessage: 'summarize this contact',
      selectedEntity,
      toolResolveResult: toolResolve([toolKey]),
    })

    expect(executePrivateReadonly).toHaveBeenCalledWith({
      tenantId,
      userId,
      capabilityId,
      capabilityVersionId,
      inputPayload: {
        raw_request: 'summarize this contact',
        items: [selectedEntity],
      },
    })
    expect(result).toMatchObject({
      status: 'executed',
      event: {
        tool_key: toolKey,
        capability_id: capabilityId,
        capability_version_id: capabilityVersionId,
        usage_id: usageId,
        success: true,
        duration_ms: 21,
      },
    })
    expect(JSON.stringify(result)).not.toContain('content_ref')
    expect(JSON.stringify(result)).not.toContain('must-not-leak')
  })

  it('does not execute Canonical agent runtime code catalog rows', async () => {
    const canonicalAgentToolKey = await seedToolRow({
      catalogSource: 'code',
      requires: { source: ['canonical_agent_code_registry'] },
      createdFromCapabilityId: null,
      createdFromCapabilityVersionId: null,
    })
    const { service, executePrivateReadonly } = buildService()

    const result = await service.maybeExecutePromotedReadonly({
      enabled: true,
      tenantId,
      userId,
      userMessage: 'inspect the thread',
      toolResolveResult: toolResolve([canonicalAgentToolKey]),
    })

    expect(result).toEqual({ status: 'skipped', reason: 'no_matching_capability_tool' })
    expect(executePrivateReadonly).not.toHaveBeenCalled()
  })

  it('skips ambiguous promoted capability injections', async () => {
    const firstToolKey = await seedToolRow()
    const secondToolKey = await seedToolRow({
      toolKey: `capability.test.${id()}`,
      requires: {
        capability_id: id(),
        capability_version_id: id(),
      },
    })
    const { service, executePrivateReadonly } = buildService()

    const result = await service.maybeExecutePromotedReadonly({
      enabled: true,
      tenantId,
      userId,
      userMessage: 'run both',
      toolResolveResult: toolResolve([firstToolKey, secondToolKey]),
    })

    expect(result).toEqual({ status: 'skipped', reason: 'ambiguous_capability_tools' })
    expect(executePrivateReadonly).not.toHaveBeenCalled()
  })

  it('allows precondition failures to fall back to existing chat behavior', async () => {
    const toolKey = await seedToolRow()
    const { service, executePrivateReadonly } = buildService({
      rejectWith: new CapabilityExecutionError(
        'VERSION_NOT_PRIVATE_ACTIVE',
        'Capability version must be private active before execution',
        409
      ),
    })

    const result = await service.maybeExecutePromotedReadonly({
      enabled: true,
      tenantId,
      userId,
      userMessage: 'summarize this contact',
      toolResolveResult: toolResolve([toolKey]),
    })

    expect(result).toEqual({
      status: 'skipped',
      reason: 'precondition_failed',
      error_code: 'VERSION_NOT_PRIVATE_ACTIVE',
    })
    expect(executePrivateReadonly).toHaveBeenCalledOnce()
  })
})
