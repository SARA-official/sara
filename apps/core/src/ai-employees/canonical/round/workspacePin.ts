// Build the capability graph while the first model answer is still being written. This is only
// work done early: every read still checks its own rollout, revision, actor and rights, and joins
// a build in flight only for the same run and revision. A failure here is the read's to report.
import type { Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { withDatabaseConnectionScope, withoutDatabaseConnectionScope } from '../../../config/database-connection-scope'
import { CapabilityGraphSnapshotService } from '../../../toolbroker/capabilities/CapabilityGraphSnapshotService'
import { WORKSPACE_READ_CAPABILITY_ID, WORKSPACE_READ_CAPABILITY_VERSION } from '../../../toolbroker/internal/InternalCapabilityExecutors'
import { ToolBrokerRolloutService } from '../../../toolbroker/rollout/ToolBrokerRolloutService'
import { withoutStepTimings } from '../runtime/stepTimings'

export function prepareWorkspacePin(db: Kysely<Database>, run: {
  tenantId: string; actorId: string; runId: string; turnId: string; loop: object
}): Promise<void> {
  const { tenantId, actorId, runId, turnId, loop } = run
  // Its own checkout. The turn has one write slot, and the first model request needs it.
  return withoutStepTimings(() => withoutDatabaseConnectionScope(() => withDatabaseConnectionScope(async () => {
    const rollout = await new ToolBrokerRolloutService(db).assertExecutionAllowed(
      tenantId, WORKSPACE_READ_CAPABILITY_ID, WORKSPACE_READ_CAPABILITY_VERSION, { executionRole: 'user' })
    await new CapabilityGraphSnapshotService(db).getWorkspaceReadPin(tenantId, rollout, { loop, runId, actorId })
  }, { trafficClass: 'chat', chatTurnId: turnId }))).catch(error => {
    console.warn('[sdk-chat] Early capability graph unavailable', { runId,
      code: (error as { code?: unknown } | null)?.code ?? 'UNKNOWN' })
  })
}
