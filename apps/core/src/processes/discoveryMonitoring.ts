import type { Kysely } from 'kysely'
import type { Database } from '../config/database'
import type { PipelineFinding } from '../services/NotificationService'
import { TENANT_WIDE_SEMANTIC_WORKSPACE_KEY } from '../services/atomic-units/AtomicUnitSourceAdmissionCheckpointContract'
import { createDefaultAtomicUnitSourceDiscoveryAdapters } from '../services/atomic-units/AtomicUnitSourceDiscoveryService'
import { createEmailSemanticSourceProductionAdapters } from '../services/atomic-units/EmailSemanticSourceProductionFactory'
import type { AtomicUnitSourceDiscoveryAdapter } from '../services/atomic-units/AtomicUnitSourceDiscoveryAdapter'

export const DISCOVERY_STALL_SECONDS = 60 * 60
export interface DiscoveryObservation {
  position: string
  waiting_since: string
}
/** Internal monitor snapshot only; never part of the public health response. */
export type DiscoveryObservations = Record<string, DiscoveryObservation>
const labels: Record<string, string> = {
  chat: 'Chats',
  email_message: 'E-Mails',
  email_thread: 'Mailverläufe',
  email_attachment: 'Mailanhänge',
}
const englishLabels: Record<string, string> = {
  chat: 'Chats',
  email_message: 'Emails',
  email_thread: 'Email threads',
  email_attachment: 'Email attachments',
}

/** Observe canonical discovery reads only: never dispatch, create, advance or reset a checkpoint. */
export async function observeDiscoveryProgress(
  db: Kysely<Database>,
  input: {
    tenantId: string
    enabled: boolean
    sourceCutoffAt?: Date
    now: Date
    previous: DiscoveryObservations
    adapters?: readonly AtomicUnitSourceDiscoveryAdapter[]
  }
) {
  const result = {
    observations: {} as DiscoveryObservations,
    findings: [] as PipelineFinding[],
    measuredKeys: [] as string[],
    measuredCodes: [] as string[],
    complete: true,
  }
  if (!input.enabled) {
    result.measuredCodes.push('discovery')
    return result
  }
  const adapters = input.adapters ?? [
    ...createDefaultAtomicUnitSourceDiscoveryAdapters(db),
    ...createEmailSemanticSourceProductionAdapters(db),
  ]
  const checkpoints = await db
    .selectFrom('semantic_source_admission_checkpoint')
    .select([
      'source_family',
      'control_state',
      'cursor_completed_at',
      'cursor_source_id',
      'scan_floor_at',
      'admission_policy_revision',
      'admission_policy_hash',
    ])
    .where('tenant_id', '=', input.tenantId)
    .where('workspace_key', '=', TENANT_WIDE_SEMANTIC_WORKSPACE_KEY)
    .where('scope_kind', '=', 'tenant')
    .where('owner_user_id', 'is', null)
    .where('source_account_id', 'is', null)
    .where('external_container_id', 'is', null)
    .execute()
  // A removed checkpoint or unregistered family is a measured absence, not a retained stall.
  for (const family of Object.keys(input.previous)) {
    if (
      !checkpoints.some((row) => row.source_family === family) ||
      !adapters.some((adapter) => adapter.sourceFamily === family)
    )
      result.measuredKeys.push(`discovery:${family}`)
  }
  for (const row of checkpoints) {
    const family = row.source_family
    const key = `discovery:${family}`
    const adapter = adapters.find((adapter) => adapter.sourceFamily === family)
    if (!adapter || row.control_state !== 'active') {
      result.measuredKeys.push(key)
      continue
    }
    try {
      const policy = adapter.readAdmissionPolicy
        ? await adapter.readAdmissionPolicy({ tenantId: input.tenantId })
        : { revision: adapter.admissionPolicyRevision, hash: adapter.admissionPolicyHash }
      if (!policy) {
        result.measuredKeys.push(key)
        continue
      }
      const scanFloorAt =
        input.sourceCutoffAt && input.sourceCutoffAt > row.scan_floor_at
          ? input.sourceCutoffAt
          : row.scan_floor_at
      // One row proves existence, not a complete count. The adapter owns current include rules,
      // mailbox/source policy and cursor ordering, exactly as in PreparedAdvanceLane.
      const waiting = adapter.readWaiting
        ? await adapter.readWaiting({ tenantId: input.tenantId, sourceCutoffAt: input.sourceCutoffAt })
        : undefined
      const pending = waiting !== undefined ? waiting !== null : (await adapter.readCandidates({
        tenantId: input.tenantId,
        scanFloorAt,
        cursorAt: row.cursor_completed_at,
        cursorSourceId: row.cursor_source_id,
        limit: 1,
      })).length > 0
      result.measuredKeys.push(key)
      if (!pending) continue
      const position = JSON.stringify([
        row.cursor_completed_at?.toISOString() ?? null,
        row.cursor_source_id,
        scanFloorAt.toISOString(),
        row.admission_policy_revision,
        row.admission_policy_hash,
        policy.revision,
        policy.hash,
        // A list has no cursor. It moves on when another source waits longest.
        ...(waiting ? [waiting.sourceId] : []),
      ])
      const previous = input.previous[family]
      const since = previous?.position === position ? Date.parse(previous.waiting_since) : NaN
      const waiting_since =
        Number.isFinite(since) && since <= input.now.getTime()
          ? previous.waiting_since
          : input.now.toISOString()
      result.observations[family] = { position, waiting_since }
      if (input.now.getTime() - Date.parse(waiting_since) > DISCOVERY_STALL_SECONDS * 1000) {
        result.findings.push({
          code: 'discovery',
          key,
          title: 'Übernahme ins Wissen steht',
          body: `${labels[family] ?? family}: Seit mehr als einer Stunde kein Fortschritt, obwohl freigegebene Quellen warten. Details stehen in der Prozessübersicht.`,
          translations: { en: { title: 'Taking sources into knowledge has stalled',
            body: `${englishLabels[family] ?? family}: No progress for more than an hour although released sources are waiting. Details are in the process overview.` } },
        })
      }
    } catch {
      // Unknown cannot prove an empty queue or recovery. Keep the prior observation and warning;
      // do not leak candidate content or an adapter exception into notification metadata/logs.
      result.complete = false
      if (input.previous[family]) result.observations[family] = input.previous[family]
    }
  }
  return result
}
