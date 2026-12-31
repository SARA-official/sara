import { randomUUID } from 'node:crypto'

import { closeDatabase, getDatabase } from '../config/database'
import { verifyToken } from '../middleware/auth'
import {
  enterDatabaseTenantContext,
  runWithDatabaseTenantContext,
} from '../services/DatabaseTenantContext'
import { tenantAccessService } from '../services/TenantAccessService'
import { CapabilityGraphSnapshotService } from '../toolbroker/capabilities/CapabilityGraphSnapshotService'
import { runCanonicalAgentChatHarnessSmoke } from '../toolbroker/harness/CanonicalAgentChatHarnessSmoke'

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} is required.`)
  return value
}

function optionalEnv(name: string): string | undefined {
  const value = process.env[name]?.trim()
  return value || undefined
}

function boundedCount(): number {
  const raw = optionalEnv('TOOL_BROKER_HARNESS_SMOKE_COUNT')
  if (!raw) return 3
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
    throw new Error('TOOL_BROKER_HARNESS_SMOKE_COUNT must be an integer from 1 through 100.')
  }
  return parsed
}

async function resolveAuthorizedOperator() {
  // This must always be an explicit human/operator bearer token. The smoke
  // deliberately does not fall back to service credentials or local runtime
  // secrets because it validates the same tenant-admin boundary as operations.
  const token = requiredEnv('TOOL_BROKER_HARNESS_SMOKE_BEARER_TOKEN')
  const user = await verifyToken(token)
  enterDatabaseTenantContext({
    tenantId: user.tenant_id ?? null,
    userId: user.id,
    tenantRole: 'user',
    isPlatformAdmin: false,
  })
  const tenantContext = await tenantAccessService.resolveTenantContext({
    userId: user.id,
    requestedTenantId: optionalEnv('TOOL_BROKER_HARNESS_SMOKE_TENANT_ID') ?? null,
    fallbackTenantId: user.tenant_id ?? null,
  })
  if (!tenantContext.tenantId) {
    throw new Error('The authenticated operator does not have an active tenant.')
  }
  if (!tenantContext.isPlatformAdmin && tenantContext.tenantRole !== 'admin') {
    throw new Error('The authenticated operator must have tenant-admin permission.')
  }
  return { user, tenantContext }
}

async function main(): Promise<void> {
  const { user, tenantContext } = await resolveAuthorizedOperator()
  const agentId = requiredEnv('TOOL_BROKER_HARNESS_SMOKE_AGENT_ID')
  const capabilityId = requiredEnv('TOOL_BROKER_HARNESS_SMOKE_CAPABILITY_ID')
  const capabilityVersion = requiredEnv('TOOL_BROKER_HARNESS_SMOKE_CAPABILITY_VERSION')
  const entity = requiredEnv('TOOL_BROKER_HARNESS_SMOKE_ENTITY')
  const mode = requiredEnv('TOOL_BROKER_HARNESS_SMOKE_MODE')
  const query = optionalEnv('TOOL_BROKER_HARNESS_SMOKE_QUERY')
  const db = getDatabase() as any

  const result = await runWithDatabaseTenantContext(
    {
      tenantId: tenantContext.tenantId,
      userId: user.id,
      tenantRole: tenantContext.tenantRole ?? 'admin',
      isPlatformAdmin: tenantContext.isPlatformAdmin,
    },
    async () => {
      const agent = await db
        .selectFrom('agent')
        .select(['id'])
        .where('tenant_id', '=', tenantContext.tenantId)
        .where('id', '=', agentId)
        .executeTakeFirst()
      if (!agent) {
        throw new Error('TOOL_BROKER_HARNESS_SMOKE_AGENT_ID is not an agent in the active tenant.')
      }

      const graph = await new CapabilityGraphSnapshotService(db).getCurrentSnapshot(
        tenantContext.tenantId!
      )
      return runCanonicalAgentChatHarnessSmoke({
        tenantId: tenantContext.tenantId!,
        userId: user.id,
        agentId,
        chatThreadId: `ephemeral-smoke-${randomUUID()}`,
        sourceMessageId: `ephemeral-smoke-message-${randomUUID()}`,
        capabilityGraphSnapshotId: graph.reference.id,
        capabilities: graph.snapshot.capabilities,
        modelManifest: graph.manifest,
        capabilityId,
        capabilityVersion,
        entity,
        mode,
        count: boundedCount(),
        query,
      })
    }
  )

  process.stdout.write(
    `${JSON.stringify(
      {
        status: 'passed',
        ...result,
      },
      null,
      2
    )}\n`
  )
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
  .finally(async () => {
    await closeDatabase()
  })
