import * as agentSessionRepository from '../db/repositories/agentSession'
import { agentRuntimeAbandonAfterMinutes } from '../config/agentRuntimeLiveness'
import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import { closeAsksOfEndedSessions } from './AgentSessionAskClosure'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { readHeartbeatTenantRolloutGate, resolveHeartbeatTenantGateForRuntime } from '../heartbeat/rollout'
import type { RuntimeEnvironment } from '../config/runtimeEnvironment'

export const AGENT_RUNTIME_ABANDONED_REASON = 'abandoned'

/** Shared by maintenance and B's running-session reader; all observations are run-bound. */
export { agentRunHasLivenessSql } from '../db/repositories/agentSession'

/** Tenant-scoped single writer. Parent then run locks match the runtime's lock order. */
export async function abandonStaleAgentSessions(input: { tenantId: string; db?: Kysely<Database> }) {
  const db = input.db ?? getDatabase()
  const minutes = agentRuntimeAbandonAfterMinutes()
  const execute = async (trx: Kysely<Database>) => {
    const { rows } = await agentSessionRepository.abandonStaleAgentSessionRows(
      agentSessionRepository.agentSessionScope(input.tenantId, trx), minutes)
    const { runs, session_ids: sessionIds } = rows[0]!
    for (const sessionId of sessionIds) {
      await closeAsksOfEndedSessions(trx, {
        tenantId: input.tenantId, sessionId, reason: 'session_abandoned',
      })
    }
    return { runs, sessions: sessionIds.length, deadline_minutes: minutes }
  }
  return db.isTransaction ? execute(db) : db.transaction().execute(execute)
}

/** Reuses the existing automation/maintenance dispatch; Demo keeps its admitted tenant scope. */
export async function maintainAbandonedAgentSessions(input: { runtimeEnvironment: RuntimeEnvironment; db?: Kysely<Database> }) {
  const context = getDatabaseTenantContext()
  if (!context?.isPlatformAdmin || context.tenantRole !== 'platform_worker' || context.tenantId)
    throw new Error('AGENT_ABANDONMENT_PLATFORM_MAINTENANCE_REQUIRED')
  const db = input.db ?? getDatabase()
  const tenants = input.runtimeEnvironment === 'demo'
    ? [...resolveHeartbeatTenantGateForRuntime('demo',readHeartbeatTenantRolloutGate()).tenantAllowlist]
    : await (async () => { const ids: string[] = []; let after: string | null = null; do { const page = await agentSessionRepository.listAgentSessionRecoveryTenantsPage({ after }); ids.push(...page.rows.map(row => row.id)); after = page.next } while (after); return ids })()
  if (input.runtimeEnvironment==='demo' && !tenants.length) throw new Error('AGENT_ABANDONMENT_DEMO_SCOPE_UNAVAILABLE')
  const result = { tenants:tenants.length,runs:0,sessions:0,deadline_minutes:agentRuntimeAbandonAfterMinutes() }
  for (const tenantId of tenants) {
    const changed = await runWithDatabaseTenantContext({tenantId,userId:null,tenantRole:'worker',isPlatformAdmin:false},
      ()=>abandonStaleAgentSessions({tenantId,db}))
    result.runs+=changed.runs;result.sessions+=changed.sessions
  }
  return result
}
