import * as emailMessageSync from '../db/repositories/emailMessage'
import { isEmailMessageCorrespondence, effectiveEmailMessageKind } from './MailIdentityService'
import { createHash } from 'crypto'
import type { Kysely } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import { executeEmailSpamScan } from '../heartbeat/executors/emailSpamExecutor'
import { emailGateLaneAService, type EmailGateLaneASettings } from './EmailGateLaneAService'
import { emailGateLaneBService, type EmailGateLaneBSettings } from './EmailGateLaneBService'
import { emailGateLaneDService, type EmailGateLaneDSettings } from './EmailGateLaneDService'
import { preparedObjectRegistrationService } from './prepared-metadata'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { resolveBackgroundProcessingCutoff } from '../workers/processingCutoff'
import { classifyNewInboundMail, emailIndexErrorCode } from './email-index/EmailIndexSweeper'

type ProductionStage = 'spam' | 'lane_a' | 'lane_b' | 'lane_d'

export interface EmailGateProductionProcessSummary {
  tenant_id: string
  user_id: string
  message_id: string
  spam_state: string | null
  lane_a_decision: string | null
  lane_b_status: string | null
  lane_d_status: string | null
  skipped_reason: string | null
  duration_ms: number
}

export interface EmailGateBackfillMessageRow {
  id: string
  tenant_id: string
  user_id: string
  source_account_id: string | null
  source_provider: string | null
  direction: 'inbound' | 'outbound' | null
  subject: string | null
  received_at: Date | null
  sent_at: Date | null
  spam_state: string | null
}

export interface EmailGateBackfillSummary {
  tenant_id: string
  since_iso: string
  inbound_total: number
  outbound_total: number
  by_mailbox: Array<{
    mailbox_id: string | null
    source_provider: string | null
    inbound_total: number
    outbound_total: number
    newest_received_at: string | null
    newest_sent_at: string | null
  }>
}

function isKeepDecision(value: unknown) {
  return ['keep_low', 'keep_normal', 'keep_high'].includes(String(value || ''))
}

function toIso(value: Date | null | undefined) {
  return value instanceof Date ? value.toISOString() : null
}

export { emailGatePreviouslyScreenedPredicate, EMAIL_GATE_LANE_E_RETRY_VERSION, emailGateLaneERetryPredicate } from '../db/repositories/emailMessage'

export class EmailGateProductionService {
  private readonly db: Kysely<Database>
  private readonly processingVersion = 'email_gate_production.v1'

  constructor(db: Kysely<Database> = getDatabase()) {
    this.db = db
  }

  getProcessingVersion() {
    return this.processingVersion
  }

  async hasPreviouslyScreenedMessage(input: { tenantId: string; messageId: string }) {
    const row = await emailMessageSync.readPreviouslyScreenedMessage(input)
    return Boolean(row)
  }

  async hasRetryableLaneEJudgment(input: { tenantId: string; messageId: string }) {
    return Boolean(
      await emailMessageSync.readLaneERetryMessage(input)
    )
  }

  async registerCurrentGateObjects(input: { tenantId: string; userId: string; messageId: string }) {
    const actor = getDatabaseTenantContext()
    if ((actor?.tenantId && actor.tenantId !== input.tenantId) ||
        (actor?.userId && actor.userId !== input.userId)) {
      throw new Error('EMAIL_GATE_ACTOR_MISMATCH')
    }
    const laneA = await this.db
      .selectFrom('email_qualification')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('email_id', '=', input.messageId)
      .orderBy('processed_at', 'desc')
      .orderBy('created_at', 'desc')
      .executeTakeFirst()
    const laneD = await this.db
      .selectFrom('email_lane_d_result')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('email_id', '=', input.messageId)
      .orderBy('processed_at', 'desc')
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst()
    if (laneA && laneD)
      await preparedObjectRegistrationService.registerEmailGateObjectsFromDecision({
        tenantId: input.tenantId,
        messageId: input.messageId,
        laneADecision: laneA.gate_decision,
        laneD: laneD as unknown as Record<string, unknown>,
        ownerUserId: input.userId,
      })
  }

  /** Called after the executor commits gate_processed_at under the existing gate lease. */
  async recordCompletedInboundVerdict(input: { tenantId: string; userId: string; messageId: string }) {
    const actor = getDatabaseTenantContext()
    if (actor?.tenantId !== input.tenantId || actor.isPlatformAdmin ||
        (actor.userId ? actor.userId !== input.userId : actor.tenantRole !== 'worker')) return

    try {
      const cutoff = resolveBackgroundProcessingCutoff({ cutoff: process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC })
      await runWithDatabaseTenantContext({ ...actor, userId: input.userId }, async () => {
        if (await classifyNewInboundMail(this.db, input, input.messageId, cutoff) !== 'classified') return
        try {
          await this.registerCurrentGateObjects(input)
        } catch (error) {
          console.warn('Registration after inbound mail verdict failed', {
            tenant_id: input.tenantId, message_id: input.messageId, code: emailIndexErrorCode(error),
          })
        }
      })
    } catch (error) {
      // The completed gate is independent. The existing sweeper rediscovers the unfinished verdict.
      console.warn('Immediate inbound mail verdict failed', {
        tenant_id: input.tenantId, message_id: input.messageId, code: emailIndexErrorCode(error),
      })
    }
  }

  async getProcessingConfigHash(input: {
    tenantId: string
    userId: string
    laneASettings?: EmailGateLaneASettings
    laneBSettings?: EmailGateLaneBSettings
    laneDSettings?: EmailGateLaneDSettings
  }) {
    const laneASettings =
      input.laneASettings ||
      (await emailGateLaneAService.getSettings({
        tenantId: input.tenantId,
        userId: input.userId,
      }))
    const laneBSettings =
      input.laneBSettings ||
      (await emailGateLaneBService.getSettings({
        tenantId: input.tenantId,
        userId: input.userId,
      }))
    const laneDSettings =
      input.laneDSettings ||
      (await emailGateLaneDService.getSettings({
        tenantId: input.tenantId,
        userId: input.userId,
      }))

    return createHash('sha256')
      .update(
        JSON.stringify({
          production_version: 'email_gate_production.v1',
          lane_a_hash: emailGateLaneAService.getConfigHash(laneASettings),
          lane_b_hash: emailGateLaneBService.getConfigHash(
            emailGateLaneBService.getEffectiveSettings(laneBSettings)
          ),
          lane_d_hash: emailGateLaneDService.getConfigHash(
            emailGateLaneDService.getEffectiveSettings(laneDSettings)
          ),
        })
      )
      .digest('hex')
  }

  async processInboundMessage(input: {
    tenantId: string
    messageId: string
    workerId: string
    laneASettings?: EmailGateLaneASettings
    laneBSettings?: EmailGateLaneBSettings
    laneDSettings?: EmailGateLaneDSettings
    onStage?: (stage: ProductionStage, detail?: string) => void | Promise<void>
  }): Promise<EmailGateProductionProcessSummary> {
    const startedAt = Date.now()

    let message = await emailMessageSync.readProductionMessage(input)

    if (!message) {
      throw new Error(`Email message not found: ${input.messageId}`)
    }

    if (!isEmailMessageCorrespondence(message)) {
      return {
        tenant_id: input.tenantId,
        user_id: message.user_id,
        message_id: message.id,
        spam_state: message.spam_state,
        lane_a_decision: null,
        lane_b_status: null,
        lane_d_status: null,
        skipped_reason: 'not_correspondence',
        duration_ms: Date.now() - startedAt,
      }
    }

    if (effectiveEmailMessageKind(message) !== 'received') {
      return {
        tenant_id: input.tenantId,
        user_id: message.user_id,
        message_id: message.id,
        spam_state: message.spam_state,
        lane_a_decision: null,
        lane_b_status: null,
        lane_d_status: null,
        skipped_reason: 'non_inbound_message',
        duration_ms: Date.now() - startedAt,
      }
    }

    if (message.spam_state !== 'done') {
      await input.onStage?.('spam', 'running spam-check')
      await executeEmailSpamScan({
        data: {
          tenant_id: input.tenantId,
          message_id: message.id,
          worker_id: input.workerId,
        },
      } as any)

      message = await emailMessageSync.readProductionMessageAfterSpam(input)

      if (!message) {
        throw new Error(`Email message disappeared after spam check: ${input.messageId}`)
      }
    }

    if (message.spam_state !== 'done') {
      return {
        tenant_id: input.tenantId,
        user_id: message.user_id,
        message_id: message.id,
        spam_state: message.spam_state,
        lane_a_decision: null,
        lane_b_status: null,
        lane_d_status: null,
        skipped_reason: 'spam_not_done',
        duration_ms: Date.now() - startedAt,
      }
    }

    const laneASettings =
      input.laneASettings ||
      (await emailGateLaneAService.getSettings({
        tenantId: input.tenantId,
        userId: message.user_id,
      }))
    const laneBSettings =
      input.laneBSettings ||
      (await emailGateLaneBService.getSettings({
        tenantId: input.tenantId,
        userId: message.user_id,
      }))
    const laneDSettings =
      input.laneDSettings ||
      (await emailGateLaneDService.getSettings({
        tenantId: input.tenantId,
        userId: message.user_id,
      }))

    await input.onStage?.('lane_a', 'persisting lane a')
    const laneA = await emailGateLaneAService.persistQualification({
      tenantId: input.tenantId,
      userId: message.user_id,
      messageId: message.id,
      settings: laneASettings,
    })

    let laneBStatus: string | null = null
    let laneDStatus: string | null = null
    let skippedReason: string | null = null
    let laneDResult: Record<string, unknown> | null = null

    if (isKeepDecision(laneA.gate_decision)) {
      await input.onStage?.('lane_b', 'persisting lane b')
      const laneB = await emailGateLaneBService.persistSemantic({
        tenantId: input.tenantId,
        userId: message.user_id,
        messageId: message.id,
        settings: laneBSettings,
      })
      laneBStatus = laneB.semantic_status

      await input.onStage?.('lane_d', 'persisting lane d')
      const laneD = await emailGateLaneDService.persistDecision({
        tenantId: input.tenantId,
        userId: message.user_id,
        messageId: message.id,
        settings: laneDSettings,
      })
      laneDResult = laneD as unknown as Record<string, unknown>
      laneDStatus = laneD.decision_status
      if (laneD.decision_status !== 'complete') {
        skippedReason = String(laneD.decision_trace_json?.skip_reason || laneD.decision_status)
      }
    } else {
      skippedReason = `lane_a_${String(laneA.gate_decision || 'unknown')}`
    }

    await preparedObjectRegistrationService.registerEmailGateObjectsFromDecision({
      tenantId: input.tenantId,
      messageId: message.id,
      laneADecision: laneA.gate_decision,
      laneD: laneDResult,
    })

    return {
      tenant_id: input.tenantId,
      user_id: message.user_id,
      message_id: message.id,
      spam_state: message.spam_state,
      lane_a_decision: laneA.gate_decision,
      lane_b_status: laneBStatus,
      lane_d_status: laneDStatus,
      skipped_reason: skippedReason,
      duration_ms: Date.now() - startedAt,
    }
  }

  async listBackfillMessages(input: {
    tenantId: string
    since: Date
    mailboxId?: string | null
    provider?: 'all' | 'google' | 'microsoft'
    direction?: 'all' | 'inbound' | 'outbound'
    limit?: number
    offset?: number
  }): Promise<EmailGateBackfillMessageRow[]> {
    const limit = Math.max(1, Math.min(input.limit ?? 100, 5000))
    let remainingOffset = Math.max(0, input.offset ?? 0)
    const rows: EmailGateBackfillMessageRow[] = []
    let after: string | null = null
    do {
      const page = await emailMessageSync.readGateBackfillMessagesPage(input, after, Math.min(500, remainingOffset + limit - rows.length))
      const skip = Math.min(remainingOffset, page.rows.length)
      remainingOffset -= skip
      rows.push(...page.rows.slice(skip, skip + limit - rows.length))
      after = page.next
    } while (after && rows.length < limit)
    return rows
  }

  async getBackfillSummary(input: {
    tenantId: string
    since: Date
    mailboxId?: string | null
    provider?: 'all' | 'google' | 'microsoft'
  }): Promise<EmailGateBackfillSummary> {
    const rows: Array<Awaited<ReturnType<typeof emailMessageSync.readGateBackfillSummaryPage>>['rows'][number]> = []
    let after: string | null = null
    do {
      const page = await emailMessageSync.readGateBackfillSummaryPage(input, after)
      rows.push(...page.rows)
      after = page.next
    } while (after)

    const byMailbox = rows.map((row) => ({
      mailbox_id: row.source_account_id,
      source_provider: row.source_provider,
      inbound_total: Number(row.inbound_total || 0),
      outbound_total: Number(row.outbound_total || 0),
      newest_received_at: toIso(row.newest_received_at as Date | null),
      newest_sent_at: toIso(row.newest_sent_at as Date | null),
    }))

    return {
      tenant_id: input.tenantId,
      since_iso: input.since.toISOString(),
      inbound_total: byMailbox.reduce((sum, row) => sum + row.inbound_total, 0),
      outbound_total: byMailbox.reduce((sum, row) => sum + row.outbound_total, 0),
      by_mailbox: byMailbox,
    }
  }
}

export const emailGateProductionService = new EmailGateProductionService()
