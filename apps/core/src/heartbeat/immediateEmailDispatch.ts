import { randomUUID } from 'node:crypto'
import type { Kysely } from 'kysely'
import type { Database } from '../config/database'
import { getCapturedRuntimeEnvironmentIfPresent } from '../config/runtimeEnvironment'
import { createHeartbeatConfig, isHeartbeatLaneEnabled } from './config'
import type { LaneModule, LaneModuleOptions } from './lanes/types'

/** An arrival/completion hint into the existing lanes; the tick remains their recovery scheduler. */
export async function dispatchImmediateEmail(input: {
  db: Kysely<Database>
  tenantId: string
  messageId: string
  lane: 'email.spam_scan' | 'email.gate' | 'email.enrich' | 'feed.materialize'
}): Promise<void> {
  const config = createHeartbeatConfig(process.env as any)
  if (
    !getCapturedRuntimeEnvironmentIfPresent() ||
    !config.enabled ||
    !isHeartbeatLaneEnabled(config, input.lane)
  ) return

  // Load lazily: production Gate already imports the spam executor for its inline safety check.
  const { heartbeatEmailCanarySettingsService } =
    await import('../settings/HeartbeatEmailCanarySettingsService')
  const queues = await import('../queues')
  let lane: LaneModule
  let queue: LaneModuleOptions['queue']
  switch (input.lane) {
    case 'email.spam_scan':
      lane = (await import('./lanes/emailSpamLane')).getEmailSpamLane()
      queue = queues.getHeartbeatSpamQueue()
      break
    case 'email.gate':
      lane = (await import('./lanes/emailGateLane')).getEmailGateLane()
      queue = queues.getHeartbeatGateQueue()
      break
    case 'email.enrich':
      lane = (await import('./lanes/emailEnrichLane')).getEmailEnrichLane()
      queue = queues.getHeartbeatEnrichQueue()
      break
    case 'feed.materialize':
      lane = (await import('./lanes/feedMaterializeLane')).getFeedMaterializeLane()
      queue = queues.getHeartbeatFeedQueue()
      break
  }
  const options = {
    db: input.db,
    queue,
    worker_id: `email-handoff-${randomUUID()}`,
    batch_size: 1,
    lease_duration_seconds: config.leaseSeconds,
    email_canary_snapshot: await heartbeatEmailCanarySettingsService.getSnapshot(),
    email_message_scope: { tenant_id: input.tenantId, message_id: input.messageId },
  }
  const discovered = await lane.discover(options)
  for (const item of discovered.items) {
    const claim = await lane.claim(item, options)
    if (!claim.claimed) continue // A tick or another handoff already owns the same mail.
    const result = await lane.dispatch([item], options)
    if (result.errors.length > 0) {
      console.warn('[heartbeat] immediate email dispatch failed; tick will recover', {
        lane: input.lane, message_id: input.messageId,
      })
    }
  }
}
