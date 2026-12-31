import { AI_WORKLOAD_CATALOG, persistentAIWorkloadResolver } from '../ai-runtime/workloads'
import { closeDatabase } from '../config/database'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'

const tenantId = process.env.SARA_SHADOW_TENANT_ID?.trim()
const userId = process.env.SARA_SHADOW_USER_ID?.trim()

if (!tenantId || !userId) {
  throw new Error('SARA_SHADOW_TENANT_ID and SARA_SHADOW_USER_ID are required.')
}

const legacyGlobalWorkloads = new Set([
  'agent.execution',
  'chat.primary',
  'chat.utility',
  'capability.reasoning',
  'email.triage',
  'hat.context_hub',
  'hat.discovery',
  'hat.mail_suggestion',
  'knowledge.generation',
  'notes.ai_action',
  'prepared_metadata.agentic_enrichment',
  'prepared_metadata.object_prompt',
  'prepared_metadata.prompt_runtime',
  'telegram.conversation',
])

async function main(): Promise<void> {
  await runWithDatabaseTenantContext(
    {
      tenantId: tenantId!,
      userId: userId!,
      tenantRole: 'admin',
      isPlatformAdmin: false,
    },
    async () => {
      for (const [workload, definition] of Object.entries(AI_WORKLOAD_CATALOG)) {
        await persistentAIWorkloadResolver.resolve({
          workload: workload as keyof typeof AI_WORKLOAD_CATALOG,
          userId: userId!,
          tenantId: tenantId!,
          legacyRuntimeKey: legacyGlobalWorkloads.has(workload)
            ? 'global.default'
            : definition.runtime_key,
          requestId: 'set-m09-shadow-verification',
        })
      }
    }
  )

  process.stdout.write(
    `${JSON.stringify({
      status: 'shadow-resolution-complete',
      catalog_version: '2026-07-18.v1',
      workloads: Object.keys(AI_WORKLOAD_CATALOG).length,
    })}\n`
  )
}

main()
  .catch((error) => {
    process.stderr.write(
      `${JSON.stringify({
        status: 'shadow-resolution-failed',
        code:
          error && typeof error === 'object' && 'code' in error
            ? String((error as { code?: unknown }).code)
            : 'SHADOW_RESOLUTION_FAILED',
      })}\n`
    )
    process.exitCode = 1
  })
  .finally(async () => {
    await closeDatabase()
  })
