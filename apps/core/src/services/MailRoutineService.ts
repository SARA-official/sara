import { sql, type Kysely } from 'kysely'
import type { Database } from '../config/database'
import { MAIL_ROUTINE_SETTING_KEY, normalizeMailRoutineSettings } from '../routes/settings-mail-routine'
import { SARA_CHIEF_OF_STAFF_AGENT_KEY } from './standardEmployees'

/** The saved typed assessment and mailbox owner are the only trigger authority. */
export async function loadMailRoutineInput(db: Kysely<Database>, input: {
  tenantId: string; messageId: string; userId?: string | null; now?: Date
}) {
  const now = input.now ?? new Date()
  const row = (await sql<{ user_id: string; settings: unknown; agent_id: string; received_at: Date }>`
    SELECT m.user_id, settings.value AS settings, agent.id AS agent_id, m.received_at
    FROM email_message m
    JOIN object_ref o ON o.tenant_id=m.tenant_id AND o.object_type='email_message' AND o.object_id=m.id
    JOIN email_message_assessment assessment ON assessment.tenant_id=m.tenant_id
      AND assessment.email_message_id=m.id AND assessment.user_id=m.user_id AND assessment.source_hash=o.source_hash
    JOIN integration_account account ON account.tenant_id=m.tenant_id AND account.id=m.source_account_id
      AND account.user_id=m.user_id AND account.status='active' AND account.deleted_at IS NULL
    JOIN user_settings settings ON settings.tenant_id=m.tenant_id AND settings.user_id=m.user_id
      AND settings.key=${MAIL_ROUTINE_SETTING_KEY}
    JOIN agent ON agent.tenant_id=m.tenant_id AND agent.agent_key=${SARA_CHIEF_OF_STAFF_AGENT_KEY} AND agent.status='active'
    WHERE m.tenant_id=${input.tenantId}::uuid AND m.id=${input.messageId}::uuid
      AND (${input.userId ?? null}::uuid IS NULL OR m.user_id=${input.userId ?? null}::uuid)
      AND m.direction='inbound' AND m.deleted_at IS NULL AND o.deleted_at IS NULL AND NOT o.no_ai_usage
      AND m.received_at > ${new Date(now.getTime() - 24 * 60 * 60 * 1000)} AND m.received_at <= ${now}
      AND assessment.status='complete' AND assessment.needs_decision IS TRUE
      AND EXISTS (SELECT 1 FROM user_roles r WHERE r.tenant_id=m.tenant_id AND r.user_id=m.user_id)
      AND left((SELECT q.gate_decision FROM email_qualification q
        WHERE q.tenant_id=m.tenant_id AND q.email_id=m.id ORDER BY q.processed_at DESC,q.created_at DESC LIMIT 1),5) = 'keep_'
      AND NOT EXISTS (SELECT 1 FROM object_ref thread_policy WHERE thread_policy.tenant_id=m.tenant_id
        AND thread_policy.object_type='email_thread' AND thread_policy.object_id=m.thread_id
        AND (thread_policy.no_ai_usage OR thread_policy.deleted_at IS NOT NULL))
  `.execute(db)).rows[0]
  const settings = normalizeMailRoutineSettings(row?.settings)
  if (!row || !settings.enabled || !settings.text.trim()) return null
  return { userId: row.user_id, agentId: row.agent_id, text: settings.text, receivedAt: row.received_at }
}

/** Called only after the assessment transaction committed. No replay of the historical inbox. */
export async function enqueueSavedMailRoutine(db: Kysely<Database>, input: {
  tenantId: string; messageId: string
}) {
  if (db.isTransaction) throw new Error('MAIL_ROUTINE_REQUIRES_COMMITTED_ASSESSMENT')
  const eligible = await loadMailRoutineInput(db, input)
  if (!eligible) return
  const prior = await db.selectFrom('agent_session').select('id')
    .where('tenant_id', '=', input.tenantId).where('session_type', '=', 'mail_routine')
    .where('source_entity_type', '=', 'email_message').where('source_entity_id', '=', input.messageId)
    .executeTakeFirst()
  if (prior) return
  const { enqueueAiEmployeeRun } = await import('../ai-employees/agentTrigger')
  await enqueueAiEmployeeRun({
    tenantId: input.tenantId, sessionType: 'mail_routine', sourceType: 'mail_routine',
    sourceEntityType: 'email_message', sourceEntityId: input.messageId,
    agentId: eligible.agentId, versionId: 'canonical', triggerId: input.messageId,
    reason: 'mail_routine', queueJobId: `mail_routine:${input.messageId}`,
    routineText: eligible.text, source: 'system', requestedByUserId: eligible.userId, singleAttempt: true,
  })
}
