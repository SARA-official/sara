import { sql, type Kysely } from 'kysely'

import type { Database } from '../../config/database'
import { executeReadOnlyDatabaseQuery } from '../../config/database-query-access'
import { EMAIL_GATE_LANE_A_SETTINGS_KEY } from '../../config/emailLaneRepositoryConstants'
import { mailAdmitted, storedMailAdmission } from '../email-index/EmailVerdict'
import { emailSpamPlacementOrRejection } from '../email-index/EmailIndexSource'

/** Operational gate facts for labels and callers outside mail knowledge and assessment. */
export type EmailInboundGateVerdict =
  /** Not inbound mail: the gate does not judge it. */
  | 'not_applicable'
  /** Inbound, gate not finished or no qualification row yet: not admitted YET. */
  | 'pending'
  | 'drop'
  | 'quarantine'
  | 'review_fallback'
  /** A KEEP decision on machine mail (`bulk_band = 'bulk'`). */
  | 'bulk'
  /** Explicit canonical KEEP, not bulk-banded: the only admitting verdict for inbound mail. */
  | 'keep'

export type MailLabel = 'spam' | 'drop' | 'quarantine'

export const EMAIL_KNOWLEDGE_NOT_PRECHECKED = 'EMAIL_MESSAGE_NOT_PRECHECKED' as const

/** Same set as `ENRICHMENT_KEEP_GATE_DECISIONS` of the enrichment lane; a test pins the equality. */
export const EMAIL_INBOUND_GATE_KEEP_DECISIONS = ['keep_low', 'keep_normal', 'keep_high'] as const

export interface EmailInboundGateFacts {
  /** `email_message.direction` */
  readonly direction: string | null
  /** `email_message.gate_state` */
  readonly gateState: string | null
  /** Latest `email_qualification.gate_decision` (MAX(processed_at)), null when there is no row. */
  readonly gateDecision: string | null
  /** Latest `email_qualification.mailbox_context_json ->> 'bulk_band'`. */
  readonly bulkBand: string | null
}

export function classifyEmailInboundGateVerdict(
  facts: EmailInboundGateFacts
): EmailInboundGateVerdict {
  if (facts.direction !== 'inbound') return 'not_applicable'
  // `gate_state = 'done'` alone is insufficient (D4 invariant 1), and a decision on a mail whose
  // gate is being re-run is not final either.
  if (facts.gateState !== 'done' || !facts.gateDecision) return 'pending'
  if (facts.gateDecision === 'drop') return 'drop'
  if (facts.gateDecision === 'quarantine') return 'quarantine'
  if (!(EMAIL_INBOUND_GATE_KEEP_DECISIONS as readonly string[]).includes(facts.gateDecision)) {
    // `review_fallback`, and any decision this code does not know: never an admission.
    return 'review_fallback'
  }
  return facts.bulkBand === 'bulk' ? 'bulk' : 'keep'
}

export function emailInboundGateAdmits(verdict: EmailInboundGateVerdict): boolean {
  return verdict === 'keep' || verdict === 'not_applicable'
}

interface EmailMessageProviderAdmissionFacts {
  direction: string | null
  gate_decision: string | null
  triage_route: string | null
  spam?: boolean
  original_mail_at: Date | null
  gate_lookback_start: Date | null
}

const latestEmailQualification = sql`LEFT JOIN LATERAL (
  SELECT gate_decision, mailbox_context_json
  FROM email_qualification
  WHERE tenant_id = m.tenant_id AND email_id = m.id
  ORDER BY processed_at DESC, created_at DESC LIMIT 1
) q ON true`

/** Reads the stored verdict for one message; `undefined` when the message does not exist. */
export class KyselyEmailInboundGateVerdictReader {
  constructor(private readonly db: Kysely<Database>) {}

  /** Reads labels for IDs already admitted by the caller's source authorization. */
  async readMailLabels(input: {
    tenantId: string
    authorizedMessageIds: readonly string[]
  }): Promise<Map<string, MailLabel[]>> {
    if (!input.authorizedMessageIds.length) return new Map()
    const query = sql<{
      id: string
      folder_role: string | null
      triage_route: string | null
      rspamd_action: string | null
      gate_state: string | null
      gate_decision: string | null
    }>`
      SELECT m.id, m.folder_role, m.flags #>> '{triage_step_a,route}' AS triage_route,
             m.rspamd_action, m.gate_state, q.gate_decision
      FROM email_message m
      ${latestEmailQualification}
      WHERE m.tenant_id = ${input.tenantId}::uuid
        AND m.id = ANY(${input.authorizedMessageIds}::uuid[])
        AND m.deleted_at IS NULL
    `
    const { rows } = await executeReadOnlyDatabaseQuery(this.db, query.compile(this.db))
    return new Map(rows.map(row => {
      const labels: MailLabel[] = []
      if (row.folder_role === 'spam' || row.triage_route === 'spam' ||
          row.rspamd_action === 'reject' || row.rspamd_action === 'discard') {
        labels.push('spam')
      }
      if (row.gate_state === 'done' &&
          (row.gate_decision === 'drop' || row.gate_decision === 'quarantine')) {
        labels.push(row.gate_decision)
      }
      return [row.id, labels]
    }))
  }

  private async readMailAdmission(input: { tenantId: string; messageId: string }): Promise<string | null | undefined> {
    const row = (await sql<{ admission: string | null }>`
      SELECT ${storedMailAdmission('m')} AS admission
      FROM email_message m
      WHERE m.tenant_id = ${input.tenantId}::uuid AND m.id = ${input.messageId}::uuid
        AND m.deleted_at IS NULL
    `.execute(this.db)).rows[0]
    return row?.admission
  }

  /** Null means the mail is still waiting for its current verdict. */
  async readKnowledgePrecheck(input: { tenantId: string; messageId: string }): Promise<boolean | null> {
    const admission = await this.readMailAdmission(input)
    return admission === null ? null : mailAdmitted(admission)
  }

  async readProviderAdmissionFacts(input: {
    tenantId: string
    messageId: string
    sourceAccountId: string
  }): Promise<EmailMessageProviderAdmissionFacts | undefined> {
    const result = await sql<EmailMessageProviderAdmissionFacts>`
      SELECT m.direction, q.gate_decision, m.flags->'triage_step_a'->>'route' AS triage_route,
             (${emailSpamPlacementOrRejection('m')}) AS spam,
             COALESCE(m.received_at, m.sent_at) AS original_mail_at,
             CASE WHEN (settings.value->>'processing_lookback_days') ~ '^[1-9][0-9]*$'
               THEN now() - ((settings.value->>'processing_lookback_days')::int * interval '1 day')
             END AS gate_lookback_start
      FROM email_message m
      ${latestEmailQualification}
      LEFT JOIN user_settings settings
        ON settings.tenant_id = m.tenant_id AND settings.user_id = m.user_id
        AND settings.key = ${EMAIL_GATE_LANE_A_SETTINGS_KEY}
      WHERE m.tenant_id = ${input.tenantId}::uuid AND m.id = ${input.messageId}::uuid
        AND m.source_account_id = ${input.sourceAccountId}::uuid AND m.deleted_at IS NULL
    `.execute(this.db)
    return result.rows[0]
  }

  read(input: {
    tenantId: string
    messageId: string
    purpose: 'assessment'
  }): Promise<'keep' | 'pending' | 'noise' | undefined>
  read(input: {
    tenantId: string
    messageId: string
    purpose?: never
  }): Promise<EmailInboundGateVerdict | undefined>
  async read(input: {
    tenantId: string
    messageId: string
    purpose?: 'assessment'
  }): Promise<EmailInboundGateVerdict | 'noise' | undefined> {
    if (input.purpose === 'assessment') {
      const admission = await this.readMailAdmission(input)
      if (admission === undefined) return undefined
      if (admission === null) return 'pending'
      return mailAdmitted(admission) ? 'keep' : 'noise'
    }
    const result = await sql<{
      direction: string | null
      gate_state: string | null
      gate_decision: string | null
      bulk_band: string | null
    }>`
      SELECT message.direction, message.gate_state, verdict.gate_decision, verdict.bulk_band
        FROM email_message AS message
        LEFT JOIN LATERAL (
          SELECT qualification.gate_decision,
                 qualification.mailbox_context_json ->> 'bulk_band' AS bulk_band
            FROM email_qualification AS qualification
           WHERE qualification.tenant_id = message.tenant_id
             AND qualification.email_id = message.id
           ORDER BY qualification.processed_at DESC
           LIMIT 1
        ) AS verdict ON TRUE
       WHERE message.tenant_id = ${input.tenantId}::uuid
         AND message.id = ${input.messageId}::uuid
    `.execute(this.db)
    const row = result.rows[0]
    if (!row) return undefined
    return classifyEmailInboundGateVerdict({
      direction: row.direction,
      gateState: row.gate_state,
      gateDecision: row.gate_decision,
      bulkBand: row.bulk_band,
    })
  }
}

export type EmailInboundGateVerdictCounts = Readonly<Record<EmailInboundGateVerdict, number>>

/**
 * How the tenant's mail since `since` falls under the verdict, per verdict -- what admission lets
 * through (`keep`, `not_applicable`) and what it holds back, so nothing is excluded silently.
 * One pass over the tenant's mail of that period; for a report or a settings read, not for a tick.
 */
export async function readEmailInboundGateVerdictCounts(
  db: Kysely<Database>,
  input: { tenantId: string; since: Date }
): Promise<EmailInboundGateVerdictCounts> {
  const result = await sql<{
    direction: string | null
    gate_state: string | null
    gate_decision: string | null
    bulk_band: string | null
    n: number
  }>`
    SELECT message.direction, message.gate_state, verdict.gate_decision, verdict.bulk_band,
           count(*)::int AS n
      FROM email_message AS message
      LEFT JOIN LATERAL (
        SELECT qualification.gate_decision,
               qualification.mailbox_context_json ->> 'bulk_band' AS bulk_band
          FROM email_qualification AS qualification
         WHERE qualification.tenant_id = message.tenant_id
           AND qualification.email_id = message.id
         ORDER BY qualification.processed_at DESC
         LIMIT 1
      ) AS verdict ON TRUE
     WHERE message.tenant_id = ${input.tenantId}::uuid
       AND message.deleted_at IS NULL
       AND COALESCE(message.received_at, message.sent_at, message.ingested_at) >= ${input.since}
     GROUP BY 1, 2, 3, 4
  `.execute(db)
  const counts: Record<EmailInboundGateVerdict, number> = {
    not_applicable: 0,
    pending: 0,
    drop: 0,
    quarantine: 0,
    review_fallback: 0,
    bulk: 0,
    keep: 0,
  }
  for (const row of result.rows) {
    const verdict = classifyEmailInboundGateVerdict({
      direction: row.direction,
      gateState: row.gate_state,
      gateDecision: row.gate_decision,
      bulkBand: row.bulk_band,
    })
    counts[verdict] += Number(row.n)
  }
  return counts
}
