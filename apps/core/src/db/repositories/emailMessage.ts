import { mailPopulationAccess, rankedMessageImportCoverageQuery } from './emailImportCoverage'
export { rankedMessageImportCoverageQuery }
import { imapActionEvidence, mailActionCapabilities, type ImapActionEvidence } from '../../services/mail/mailActionCapabilities'
import type { SenderLearningScope, SenderSignal } from '../../services/BSenderLearningService'
import { emailReplyCandidateProjectionSql, emailReplyEvidenceSql, type EmailReplyEvidence } from '../../services/EmailReplyEvidence'
import type {
  EmailSpeakerOriginalLookup,
  EmailSpeakerOriginalTarget,
  EmailSpeakerScope,
} from '../../services/EmailMessageSpeakerViewService'
import {
  type Expression,
  type SqlBool,
  type SelectQueryBuilder,
  sql,
  type Kysely,
  type Transaction,
  type RawBuilder,
  type UpdateObjectExpression,
  type ExpressionBuilder,
  type Selectable,
} from 'kysely'
import {
  resolveMailboxReadScope,
  emailMessageAiUsablePredicate,
  mailboxReadPredicate,
  emailMessageCorrespondencePredicate,
  emailMessageDirectionSql,
  emailMessageOwnedReplySenderPredicate,
  type MailboxReadScope,
  emailMessageKindSql,
  emailMessageProviderFlagsSql,
  emailMessageProviderStateSql,
  emailMessageAiAllowedPredicate,
} from '../../services/MailIdentityService'
import {
  emailSearchCandidates,
  emailSearchCoverage,
  emailSearchHitCounts,
} from '../../services/EmailWorkspaceSearch'
import { isStatementTimeoutError } from '../../toolbroker/errors/DriverErrorTranslation'
import {
  type AssetSearchContext,
  type AssetDocumentSearchPayload,
} from '../../ai-employees/canonical/tools/executor/sourceDetailTools'
import { internalToolBrokerResultExclusionPredicate } from '../../toolbroker/ToolBrokerPersistenceBudget'
import { artifactRenderBackingExclusionPredicate } from '../../artifacts/assetBackingScope'
import {
  mailAttachmentAssetAccessPredicate,
  preparedObjectMailboxAccessPredicate,
  mailAttachmentAssetFlag,
  type PreparedObjectMailboxAccess,
} from '../../services/prepared-metadata/PreparedObjectReadService'
import { type Database } from '../../config/database'
import { resolveTenantConnection } from '../connection'
import { chatFileAccessPredicate } from './asset'
import { keysetPage } from '../paging'
import { readerMailPredicate, type CommunicationReader } from './communicationRead'
import { mailAccountContentRetainedPredicate, mailboxReadAccountPredicate, mailboxReadSourcePredicate, mailboxProcessingAccountPredicate, mailboxProcessingSourcePredicate } from '../../services/MailboxReadAccess'
import { type AdmittedMailSource } from '../../ai-employees/canonical/sources/mail-compose/participants'
import {
  type SparseCandidateRef,
  type SenderRecencyRow,
  type EmailSenderRecencyInput,
  type EmailIdentityResolution,
  type ResolvedMailboxScope,
  type EmailCandidateRow,
  type EmailMailboxWindowSearchInput,
  type EmailMailboxWindowSearchRow,
  type EmailListPreview,
} from '../../services/retrieval/EmailRetrievalGatewayService'
import { EMAIL_COVERAGE_MATCH_CEILING } from '../../config/emailRetrievalLimits'
import { type EmailReplyState } from '../../services/prepared-metadata/PreparedEmailIntelligenceService'
import { normalizeContactEmailAddress as normalizeEmailAddress } from '../../services/retrieval/contactAddresses'
import {
  calendarStoredEventActiveSql,
} from '../../services/CalendarOwnerSettings'
import { connectorContactAiVisibilityPredicate } from '../../connectors/ConnectorSourceAuthorization'
import {
  knowledgeCalendarEventSql,
  mailDerivedAssetIdsSql,
  tenantVisibleKnowledgeRecordSql,
} from '../../services/KnowledgeMailScope'
import { type TenantScope, tenantSelect, tenantUpdate, defineColumns } from '../base'
import { emailMessageRawSql, hydrateEmailMessageRaw } from '../../services/EmailMessageRawService'
import { listAgentSessionRecoveryTenantsPage } from './agentSession'
import { type LaneModuleOptions } from '../../heartbeat/lanes/types'
import { originalMailArrivedAfter } from '../../services/prepared-work/originalMailArrivedAfter'
import { preparedSourceArrival } from '../../services/prepared-work/PreparedWorkAdmissionService'

import {
  heartbeatEmailCanaryDiscoveryPredicate,
  readHeartbeatTenantRolloutGate,
  resolveHeartbeatEmailCanaryLaneDiscoveryScope,
  type HeartbeatEmailCanaryDiscoveryScope,
} from '../../heartbeat/rollout'
import { emailM7DiscoveryPredicate } from '../../services/emailTriageM7'
import { ENRICHMENT_KEEP_GATE_DECISIONS } from '../../config/emailLaneRepositoryConstants'
import {
  EMAIL_GATE_LANE_A_SETTINGS_KEY,
  DEFAULT_ABANDONED_LEASE_RECOVERY_DAYS,
} from '../../config/emailLaneRepositoryConstants'
import { SEMANTIC_FAILURE_STATUSES } from '../../config/emailLaneRepositoryConstants'
import { pipelineRunHotAndArchiveSql } from '../../heartbeat/pipelineRunReadSource'
import {
  DEFAULT_ABANDONED_SPAM_LEASE_RECOVERY_DAYS,
  ABANDONED_SPAM_LEASE_GRACE_MULTIPLIER,
} from '../../config/emailLaneRepositoryConstants'
import { ABANDONED_GATE_LEASE_GRACE_MULTIPLIER } from '../../config/emailLaneRepositoryConstants'
import { type LaneERetryCandidate } from '../../heartbeat/lanes/emailGateLane'
import { providerEmailFlags } from '../../services/externalSyncChanges'
import { randomUUID } from 'node:crypto'
import {
  emailIsReadSql,
  emailFolderRoleSql,
  emailUnreadSql,
  emailInboxSql,
  emailHasPendingRestoreSql,
} from '../../services/EmailReadState'
import { transientProviderNextRetryAt } from '../../heartbeat/backoff'
import {
  emailSpeakerSourceHashSql,
  emailSpeakerViewInsertSql,
  emailSpeakerSegmentsInsertSql,
} from '../../services/EmailMessageSpeakerViewService'
import {
  type EmailGateEmailsQuery,
  type EmailWorkspaceSortPreset,
  type EmailWorkspaceTimeframe,
} from '../../services/EmailGateEmailsService'
import { MAIL_SOURCE_PROVIDERS } from '../../services/contacts/read/scope/AuthorizedContactScope'
import { timeCandidatePhase } from '../../config/candidate-phase-timings'
import { readDraftProvenance } from '../../services/outbound/drafts/draftProvenance'
import { executeReadOnlyDatabaseTransaction } from '../../config/database-query-access'
import { sanitizeEmailHtml } from '../../services/outbound/emailHtml'
import {
  openReadCursor,
  sealReadCursor,
  readCursorBinding,
} from '../../services/read-adapters/ReadAdapter'
import { mailVerdictIntentSql, mailVerdictIsOffer, mailVerdictMatchesCurrentRevision, type MailVerdictIntent } from '../../services/email-index/EmailVerdict'
import {
  normalizeProcessingState,
  labelForSkipReason,
  type EmailProcessingState,
} from '../../services/emailProcessingState'
import { OperationError } from '../../utils/errors'
import { emailReplyJudgmentSourceHashSql } from '../../services/EmailReplyJudgmentService'
import { env } from '../../config/env'

export interface EmailMessageScope {
  tenantId: string
  trx?: Kysely<Database>
}

/** Lock the exact native message before registering its observed semantic source. */
export function lockSemanticSourceMessage(scope: EmailMessageScope & { trx: Kysely<Database> }, messageId: string) {
  return scope.trx
    .selectFrom('email_message')
    .select('updated_at')
    .where('tenant_id', '=', scope.tenantId)
    .where('id', '=', messageId)
    .forShare()
    .executeTakeFirst()
}

export function findPinnedResearchEmailMessage(
  scope: EmailMessageScope,
  messageId: string,
  mailboxAccess: PreparedObjectMailboxAccess,
) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('email_message as message')
    .innerJoin('object_ref as message_ref', (join: any) =>
      join
        .onRef('message_ref.tenant_id', '=', 'message.tenant_id')
        .on('message_ref.object_type', '=', 'email_message')
        .onRef('message_ref.object_id', '=', 'message.id')
    )
    .select([
      'message.id', 'message.body_clean_text', 'message.body_text', 'message.body_hash',
      'message.updated_at', 'message.deleted_at', 'message.source_provider',
      'message.source_account_id', 'message.source_object_id',
    ])
    .where('message.tenant_id', '=', scope.tenantId)
    .where('message.id', '=', messageId)
    .where('message_ref.deleted_at', 'is', null)
    .where('message_ref.no_ai_usage', '=', false)
    .where(emailMessageAiUsablePredicate('message'))
    .where(preparedObjectMailboxAccessPredicate({
      tenantId: 'message_ref.tenant_id',
      objectType: 'message_ref.object_type',
      objectId: 'message_ref.object_id',
    }, mailboxAccess))
    .executeTakeFirst()
}

export function readGateRegistrationVerdict(
  scope: EmailMessageScope, input: { userId: string; messageId: string },
) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
      .selectFrom('email_message as message')
      .where('message.tenant_id', '=', scope.tenantId)
      .where(emailMessageCorrespondencePredicate('message'))
      .select(sql<MailVerdictIntent | null>`(
        SELECT ${mailVerdictIntentSql('verdict')} FROM public.email_index_classification verdict
        WHERE ${mailVerdictMatchesCurrentRevision('verdict', 'message')}
      )`.as('verdict'))
      .where('message.user_id', '=', input.userId)
      .where('message.id', '=', input.messageId)
      .where('message.deleted_at', 'is', null)
      .where('message.direction', '=', 'inbound')
      .where(
        sql<boolean>`EXISTS (SELECT 1 FROM user_profiles actor
        WHERE actor.tenant_id=message.tenant_id AND actor.user_id=message.user_id)`
      )
      .where(
        mailboxProcessingSourcePredicate(
          {
            tenantId: 'message.tenant_id',
            ownerUserId: 'message.user_id',
            sourceAccountId: 'message.source_account_id',
          },
          input.userId, false)
      ).where(sql<boolean>`NOT EXISTS (SELECT 1 FROM object_ref blocked
        WHERE blocked.tenant_id=message.tenant_id
          AND ((blocked.object_type='email_message' AND blocked.object_id=message.id)
            OR (blocked.object_type='email_thread' AND blocked.object_id=message.thread_id))
          AND (blocked.no_ai_usage OR blocked.deleted_at IS NOT NULL))`)
      .executeTakeFirst()
}

/** Whether all these mails are still there, and neither a mail nor its thread was closed to AI. */
export async function areMailsOpenToAi(scope: EmailMessageScope, messageIds: readonly string[]): Promise<boolean> {
  const ids = [...new Set(messageIds)]
  return !ids.length || ids.length === (await (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('email_message as message').select('message.id')
    .where('message.tenant_id', '=', scope.tenantId).where('message.id', 'in', ids).where('message.deleted_at', 'is', null)
    .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM object_ref blocked
      WHERE blocked.tenant_id=message.tenant_id
        AND ((blocked.object_type='email_message' AND blocked.object_id=message.id)
          OR (blocked.object_type='email_thread' AND blocked.object_id=message.thread_id))
        AND (blocked.no_ai_usage OR blocked.deleted_at IS NOT NULL))`).execute()).length
}

export function findPreparedIntelligenceMessage(scope: EmailMessageScope, messageId: string, mailboxOwnerUserId?: string) {
  let query = (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .where(emailMessageCorrespondencePredicate('email_message'))
    .selectAll().where('id', '=', messageId).where('deleted_at', 'is', null)
  if (mailboxOwnerUserId !== undefined) query = query.where('user_id', '=', mailboxOwnerUserId)
  return query.executeTakeFirst()
}

export function findEmailSummarySource(scope: EmailMessageScope, userId: string, messageId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('email_message as m')
    .innerJoin('integration_account as a', join => join.onRef('a.id', '=', 'm.source_account_id').onRef('a.tenant_id', '=', 'm.tenant_id').onRef('a.user_id', '=', 'm.user_id'))
    .selectAll('m').select(emailMessageAiAllowedPredicate('m').as('ai_allowed'))
    .where('m.tenant_id', '=', scope.tenantId).where('m.user_id', '=', userId).where('m.id', '=', messageId)
    .where(mailboxProcessingAccountPredicate('a', userId, false)).where(emailMessageCorrespondencePredicate('m')).executeTakeFirst()
}

export function lockEmailSummaryClaim(scope: {tenantId: string; trx: Transaction<Database>}, userId: string, messageId: string) {
  return scope.trx.selectFrom('email_message')
    .select(['ai_summary', 'flags'])
    .select(emailReplyJudgmentSourceHashSql('email_message').as('source_hash'))
    .select(emailMessageAiAllowedPredicate('email_message').as('ai_allowed'))
    .where('tenant_id', '=', scope.tenantId).where('user_id', '=', userId).where('id', '=', messageId)
    .where(emailMessageCorrespondencePredicate('email_message')).forUpdate().executeTakeFirst()
}

export function lockEmailSummaryForWrite(scope: {tenantId: string; trx: Transaction<Database>}, userId: string, messageId: string, sourceHash: string) {
  return scope.trx.selectFrom('email_message')
    .select(['ai_summary', 'flags'])
    .where('tenant_id', '=', scope.tenantId).where('user_id', '=', userId).where('id', '=', messageId)
    .where(emailMessageCorrespondencePredicate('email_message'))
    .where(emailMessageAiAllowedPredicate('email_message'))
    .where(emailReplyJudgmentSourceHashSql('email_message'), '=', sourceHash).forUpdate().executeTakeFirst()
}

export function getLaneBOwnedMessage(scope: EmailMessageScope, userId: string, messageId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .selectAll()
    .where('user_id', '=', userId)
    .where('id', '=', messageId)
    .executeTakeFirst()
}

export function findEarliestEmailIngestion(scope: EmailMessageScope, options?: { excludeDeleted?: boolean }) {
  let query = (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .select(sql<Date | null>`min(ingested_at)`.as('at'))
  if (options?.excludeDeleted) query = query.where('deleted_at', 'is', null)
  return query.executeTakeFirst()
}

export function countMessagesForInboundRulesRerating(scope: EmailMessageScope, userId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .select((eb) => eb.fn.countAll<string>().as('count'))
    .where('user_id', '=', userId)
    .where('deleted_at', 'is', null)
    .where('sync_state', '=', 'active')
    .where('direction', '=', 'inbound')
    .where('spam_state', '=', 'done')
    .where('gate_config_hash', 'is not', null)
    .executeTakeFirst()
}

export function findExactMicrosoftSyncMessage(
  scope: EmailMessageScope, input: { messageId: string; userId: string; accountId: string }
) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('email_message as em')
    .where('em.tenant_id', '=', scope.tenantId)
    .select(['em.id', 'em.source_object_id'])
    .where('em.id', '=', input.messageId)
    .where('em.user_id', '=', input.userId)
    .where('em.source_account_id', '=', input.accountId)
    .where('em.source_provider', '=', 'microsoft')
    .where('em.sync_state', '=', 'active')
    .where('em.deleted_at', 'is', null)
    .where(sql<boolean>`NOT EXISTS (
      SELECT 1 FROM public.object_ref mr
      WHERE mr.tenant_id = em.tenant_id AND mr.object_type = 'email_message'
        AND mr.object_id = em.id AND (mr.no_ai_usage = TRUE OR mr.deleted_at IS NOT NULL)
    )`)
    .executeTakeFirst()
}

export function countContactImportEmails(scope: EmailMessageScope) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .select(({ fn }) => fn.count<string>('id').as('count'))
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
}

export function countContactImportThreatSignals(scope: EmailMessageScope) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .select([
      sql<string>`count(*) filter (where rspamd_scanned_at is not null)`.as('scanned'),
      sql<string>`count(*) filter (
        where rspamd_action in ('reject', 'add header')
           or (rspamd_score is not null and rspamd_required_score is not null and rspamd_score >= rspamd_required_score)
      )`.as('risky'),
    ])
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
}

export function findContactEnrichmentMailbox(
  scope: EmailMessageScope, messageId: string, sourceAccountId: string | null,
) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('email_message as message')
    .innerJoin('integration_account as account', join => join.onRef('account.tenant_id', '=', 'message.tenant_id')
      .onRef('account.id', '=', 'message.source_account_id').onRef('account.user_id', '=', 'message.user_id'))
    .select('message.user_id').where('message.tenant_id', '=', scope.tenantId)
    .where('message.id', '=', messageId).where('message.source_account_id', '=', sourceAccountId)
    .where('message.deleted_at', 'is', null).where('account.status', '=', 'active').executeTakeFirst()
}

function rebuildMessages(scope: EmailMessageScope & { userId: string }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .where('user_id', '=', scope.userId)
    .where('thread_id', 'is not', null)
    .where('deleted_at', 'is', null)
    .where(mailboxReadSourcePredicate({
      tenantId: 'email_message.tenant_id', ownerUserId: 'email_message.user_id',
      sourceAccountId: 'email_message.source_account_id',
    }, scope.userId, false))
    .where(sql<boolean>`EXISTS (
      SELECT 1 FROM email_thread thread
      WHERE thread.id = email_message.thread_id AND thread.tenant_id = email_message.tenant_id
        AND thread.user_id = email_message.user_id AND thread.source_account_id = email_message.source_account_id
        AND thread.deleted_at IS NULL
    )`)
}

export function countRebuildThreads(scope: EmailMessageScope & { userId: string }) {
  return rebuildMessages(scope)
    .select(({ fn }) => fn.count<string>(sql`distinct thread_id`).as('count'))
    .executeTakeFirst()
}

export async function selectRebuildThreads(
  scope: EmailMessageScope & { userId: string },
  input: { offset: number; limit: number; previous: string[]; processed: number },
) {
  const base = rebuildMessages(scope).select('thread_id').groupBy('thread_id')
  if (input.previous.length) {
    // Recheck stored checkpoints, including ones created before rebuilds became personal.
    const rows = await base.where('thread_id', 'in', input.previous).execute()
    const allowed = new Set(rows.map(row => row.thread_id))
    if (input.previous.every(id => allowed.has(id))) {
      return { ids: input.previous, processed: input.processed }
    }
    // A changed scope invalidates both the offset and the checkpoint into that page.
    input = { ...input, offset: 0, processed: 0 }
  }
  const rows = await base.orderBy(eb => eb.fn.max('updated_at'), 'desc').orderBy('thread_id')
    .offset(input.offset).limit(input.limit).execute()
  return { ids: rows.map(row => row.thread_id).filter((id): id is string => !!id),
    processed: input.processed, offset: input.offset }
}

function emailMessageConnection(scope: EmailMessageScope) {
  const db = resolveTenantConnection(scope.tenantId)
  return scope.trx?.isTransaction ? scope.trx : db
}

export async function getProactiveMessageTimestamp(db: Kysely<Database>, tenantId: string, id: string) {
  const connection = db.isTransaction ? db : resolveTenantConnection(tenantId)
  const result = await sql<{ changed_at: string }>`SELECT
    to_char(GREATEST(source_last_modified_at,received_at,sent_at,ingested_at) AT TIME ZONE 'UTC',
      'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS changed_at
    FROM email_message WHERE tenant_id=${tenantId}::uuid AND id=${id}::uuid AND deleted_at IS NULL`.execute(connection)
  return result.rows[0]?.changed_at
}

export function workbenchMailReadable(userId?: string | null, isPlatformAdmin?: boolean) {
  if (isPlatformAdmin) return sql<boolean>`true`
  if (!userId) return sql<boolean>`false`
  return mailboxReadSourcePredicate({
    tenantId: 'email_message.tenant_id',
    ownerUserId: 'email_message.user_id',
    sourceAccountId: 'email_message.source_account_id',
  }, userId)
}

export function currentWorkbenchMail() {
  return sql<boolean>`email_message.deleted_at IS NULL AND email_message.superseded_by_message_id IS NULL
    AND ${emailMessageProviderStateSql('email_message')} <> 'deleted'
    AND ${emailMessageAiAllowedPredicate('email_message')}`
}

export function getWorkbenchEmailRecords(
  scope: EmailMessageScope, ids: string[], userId?: string | null, isPlatformAdmin?: boolean
) {
  return emailMessageConnection(scope)
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .selectAll()
    .select(workbenchMailReadable(userId, isPlatformAdmin).as('workbench_readable'))
    .$if(!isPlatformAdmin, qb => qb.where(currentWorkbenchMail()))
    .where('id', 'in', ids)
    .execute()
}

export function getOwnedEmailReplyContext(
  scope: EmailMessageScope,
  userId: string,
  messageId: string
) {
  return emailMessageConnection(scope)
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .select(['thread_id', 'source_account_id'])
    .where('id', '=', messageId)
    .where('user_id', '=', userId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
}

export function getMailboxReadableEmailIdentity(
  scope: EmailMessageScope,
  mailbox: MailboxReadScope,
  messageId: string
) {
  return emailMessageConnection(scope)
    .selectFrom('email_message as em')
    .where('em.tenant_id', '=', scope.tenantId)
    .select('em.id')
    .where('em.id', '=', messageId)
    .where('em.deleted_at', 'is', null)
    .where(mailboxReadPredicate(mailbox, 'em'))
    .executeTakeFirst()
}

export function lockOwnedInboundEmailIdentity(
  scope: EmailMessageScope,
  userId: string,
  messageId: string
) {
  return emailMessageConnection(scope)
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .select('id')
    .where('user_id', '=', userId)
    .where('id', '=', messageId)
    .where('direction', '=', 'inbound')
    .where('deleted_at', 'is', null)
    .forShare()
    .executeTakeFirst()
}

export async function getAdmittedMailSourceDetails(
  scope: EmailMessageScope,
  userId: string,
  ids: readonly string[]
): Promise<AdmittedMailSource[]> {
  if (!ids.length) return []
  const result = await sql<AdmittedMailSource>`
    SELECT em.id, em.source_account_id, em.thread_id, em.from_email_norm, em.from_name, ${emailMessageDirectionSql('em')} AS direction, em.sent_at,
      em.body_html, em.body_text, em.message_id_header, em.in_reply_to, em."references"
    FROM public.email_message em
    JOIN public.integration_account source_mailbox ON source_mailbox.id = em.source_account_id
      AND source_mailbox.tenant_id = em.tenant_id AND source_mailbox.user_id = em.user_id
      AND source_mailbox.deleted_at IS NULL
    WHERE em.tenant_id = ${scope.tenantId}::uuid AND em.user_id = ${userId}::uuid
      AND em.id IN (${sql.join(ids.map((id) => sql`${id}::uuid`))})
      AND ${emailMessageCorrespondencePredicate('em')}
      AND ${mailboxReadSourcePredicate({ tenantId: 'em.tenant_id', ownerUserId: 'em.user_id', sourceAccountId: 'em.source_account_id' }, userId, false)}
      AND NOT EXISTS (SELECT 1 FROM public.object_ref mr
        WHERE mr.tenant_id = em.tenant_id AND mr.object_type = 'email_message' AND mr.object_id = em.id
          AND (mr.no_ai_usage = TRUE OR mr.deleted_at IS NOT NULL))
  `.execute(emailMessageConnection(scope))
  return result.rows
}

export function getLatestEmailThreadExcerpt(scope: EmailMessageScope, threadId: string) {
  return emailMessageConnection(scope)
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .select(['subject', 'sent_at', 'received_at', 'snippet', 'body_text'])
    .where('thread_id', '=', threadId)
    .where('deleted_at', 'is', null)
    .orderBy('received_at', 'desc')
    .orderBy('sent_at', 'desc')
    .limit(1)
    .executeTakeFirst()
}

export function getEmailThreadSubjectDetails(
  scope: EmailMessageScope,
  userId: string,
  threadIds: readonly string[]
) {
  return sql<{ thread_id: string; subject: string | null }>`
                select distinct on (thread_id) thread_id, subject
                from email_message
                where tenant_id = ${scope.tenantId}
                  and user_id = ${userId}
                  and deleted_at is null
                  and thread_id in (${sql.join(threadIds.map((id) => sql`${id}`))})
                order by
                  thread_id,
                  coalesce(received_at, sent_at, updated_at) desc nulls last,
                  updated_at desc
              `.execute(emailMessageConnection(scope))
}

export function getDocumentParentMailDisclosure(
  scope: EmailMessageScope,
  assetId: string,
  parentColumn: RawBuilder<unknown>,
  parentPredicate: RawBuilder<boolean>,
  assetPredicate: RawBuilder<boolean>
) {
  return sql<{ parent_mails: unknown[]; parent_updated_at: Date | null }>`SELECT a.id
      ${parentColumn},
      (SELECT MAX(m.updated_at) FROM public.email_message m WHERE m.tenant_id = ${scope.tenantId}::uuid AND ${parentPredicate}) AS parent_updated_at
      FROM public.assets a WHERE a.tenant_id = ${scope.tenantId}::uuid AND a.id = ${assetId}::uuid
        AND a.deleted_at IS NULL AND a.status <> 'deleted' AND a.no_ai_usage = false
        AND ${assetPredicate}`.execute(emailMessageConnection(scope))
}

export async function countCapabilityEmailRows(
  scope: EmailMessageScope,
  input: { ownerUserId: string; predicate?: RawBuilder<boolean> | null }
) {
  let query = emailMessageConnection(scope)
    .selectFrom('email_message')
    .select(({ fn }) => fn.countAll<string>().as('count'))
    .where('tenant_id', '=', scope.tenantId)
    .where('deleted_at', 'is', null)
    .where('from_email_norm', 'is not', null)
    .where('user_id', '=', input.ownerUserId)
  if (input.predicate) {
    query = query.where(input.predicate)
  }
  const row = await query.executeTakeFirst()
  return Number(row?.count ?? 0) || 0
}

export async function listCapabilityEmailPage(
  scope: EmailMessageScope,
  input: {
    ownerUserId: string
    predicate: RawBuilder<boolean>
    after?: string | null
    size: number
  }
) {
  const db = emailMessageConnection(scope)
  const query = db
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .select(['id', 'received_at'])
    .where('deleted_at', 'is', null)
    .where('from_email_norm', 'is not', null)
    .where('user_id', '=', input.ownerUserId)
    .where(input.predicate)
  const page = await keysetPage({
    query: db.selectFrom(query.as('candidate')).selectAll(),
    key: [{ column: 'received_at', direction: 'desc', nulls: 'first' }, 'id'],
    after: input.after,
    size: input.size,
  })
  if (!page.rows.length) return { rows: [], next: page.next }
  const details = await db
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .where('user_id', '=', input.ownerUserId)
    .where('deleted_at', 'is', null)
    .where(
      'id',
      'in',
      page.rows.map((row) => row.id)
    )
    .select([
      'id',
      'thread_id',
      'source_provider',
      'source_account_id',
      'source_object_id',
      'provider_message_id',
      'provider_thread_id',
      'internet_message_id',
      'message_id_header',
      'from_addr',
      'from_email_norm',
      'from_name',
      'subject',
      'subject_raw',
      'subject_normalized',
      'snippet',
      'body_text',
      'body_clean_text',
      'sent_at',
      'received_at',
      'direction',
      'raw_headers',
    ])
    .execute()
  const byId = new Map(details.map((row) => [row.id, row]))
  return {
    rows: page.rows.flatMap((row) => {
      const detail = byId.get(row.id)
      return detail ? [detail] : []
    }),
    next: page.next,
  }
}

export async function listSentEmailOnboardingPage(
  scope: EmailMessageScope,
  input: {
    userId: string
    sentMailSince: Date | null
    effectiveSyncAccountIds: string[]
    senderFilters: string[]
    senderExcludeFilters: string[]
    receiverIncludeFilters: string[]
    receiverExcludeFilters: string[]
    subjectIncludeFilters: string[]
    subjectExcludeFilters: string[]
    contentIncludeFilters: string[]
    contentExcludeFilters: string[]
    after?: string | null
    size: number
  }
) {
  const db = emailMessageConnection(scope)
  const {
    userId,
    sentMailSince,
    effectiveSyncAccountIds,
    senderFilters,
    senderExcludeFilters,
    receiverIncludeFilters,
    receiverExcludeFilters,
    subjectIncludeFilters,
    subjectExcludeFilters,
    contentIncludeFilters,
    contentExcludeFilters,
  } = input
  let baseQuery = db
    .selectFrom('email_message as em')
    .select(['em.id'])
    .select(
      sql<Date>`COALESCE(em.sent_at, em.received_at, em.ingested_at, em.updated_at)`.as(
        'occurred_at'
      )
    )
    .where('em.tenant_id', '=', scope.tenantId)
    .where('em.user_id', '=', userId)
    .where('em.deleted_at', 'is', null)

  if (effectiveSyncAccountIds.length > 0) {
    baseQuery = baseQuery.where('em.source_account_id', 'in', effectiveSyncAccountIds)
  }

  if (sentMailSince) {
    baseQuery = baseQuery.where(
      sql<boolean>`COALESCE(em.sent_at, em.received_at, em.ingested_at, em.updated_at) >= ${sentMailSince}`
    )
  }

  let filteredQuery = baseQuery
  if (senderFilters.length > 0) {
    filteredQuery = filteredQuery.where(
      sql<boolean>`COALESCE(em.from_email_norm, '') IN (${sql.join(senderFilters)})`
    )
  } else {
    filteredQuery = filteredQuery.where('em.direction', '=', 'outbound')
  }
  if (senderExcludeFilters.length > 0) {
    filteredQuery = filteredQuery.where(
      sql<boolean>`COALESCE(em.from_email_norm, '') NOT IN (${sql.join(senderExcludeFilters)})`
    )
  }
  if (receiverIncludeFilters.length > 0) {
    const includeClauses = receiverIncludeFilters.map((value) => {
      const receiverLike = `%${value}%`
      return sql<boolean>`(
                  CAST(COALESCE(em.to_addrs, '[]'::jsonb) AS TEXT) ILIKE ${receiverLike}
                  OR CAST(COALESCE(em.cc_addrs, '[]'::jsonb) AS TEXT) ILIKE ${receiverLike}
                  OR CAST(COALESCE(em.bcc_addrs, '[]'::jsonb) AS TEXT) ILIKE ${receiverLike}
                )`
    })
    filteredQuery = filteredQuery.where(
      includeClauses.length === 1
        ? includeClauses[0]
        : sql<boolean>`(${sql.join(includeClauses, sql` OR `)})`
    )
  }
  if (receiverExcludeFilters.length > 0) {
    for (const value of receiverExcludeFilters) {
      const receiverLike = `%${value}%`
      filteredQuery = filteredQuery.where(
        sql<boolean>`NOT (
                    CAST(COALESCE(em.to_addrs, '[]'::jsonb) AS TEXT) ILIKE ${receiverLike}
                    OR CAST(COALESCE(em.cc_addrs, '[]'::jsonb) AS TEXT) ILIKE ${receiverLike}
                    OR CAST(COALESCE(em.bcc_addrs, '[]'::jsonb) AS TEXT) ILIKE ${receiverLike}
                  )`
      )
    }
  }
  if (subjectIncludeFilters.length > 0) {
    const includeClauses = subjectIncludeFilters.map((value) => {
      const subjectLike = `%${value}%`
      return sql<boolean>`COALESCE(em.subject, '') ILIKE ${subjectLike}`
    })
    filteredQuery = filteredQuery.where(
      includeClauses.length === 1
        ? includeClauses[0]
        : sql<boolean>`(${sql.join(includeClauses, sql` OR `)})`
    )
  }
  if (subjectExcludeFilters.length > 0) {
    for (const value of subjectExcludeFilters) {
      const subjectLike = `%${value}%`
      filteredQuery = filteredQuery.where(
        sql<boolean>`COALESCE(em.subject, '') NOT ILIKE ${subjectLike}`
      )
    }
  }
  if (contentIncludeFilters.length > 0) {
    const includeClauses = contentIncludeFilters.map((value) => {
      const contentLike = `%${value}%`
      return sql<boolean>`(
                  COALESCE(em.snippet, '') ILIKE ${contentLike}
                  OR COALESCE(em.body_text, '') ILIKE ${contentLike}
                )`
    })
    filteredQuery = filteredQuery.where(
      includeClauses.length === 1
        ? includeClauses[0]
        : sql<boolean>`(${sql.join(includeClauses, sql` OR `)})`
    )
  }
  if (contentExcludeFilters.length > 0) {
    for (const value of contentExcludeFilters) {
      const contentLike = `%${value}%`
      filteredQuery = filteredQuery.where(
        sql<boolean>`NOT (
                    COALESCE(em.snippet, '') ILIKE ${contentLike}
                    OR COALESCE(em.body_text, '') ILIKE ${contentLike}
                  )`
      )
    }
  }

  const page = await keysetPage({
    query: db.selectFrom(filteredQuery.as('candidate')).selectAll(),
    key: [{ column: 'occurred_at', direction: 'desc' }, 'id'],
    after: input.after,
    size: input.size,
  })
  if (!page.rows.length) return { rows: [], next: page.next }
  const details = await db
    .selectFrom('email_message as em')
    .where('em.tenant_id', '=', scope.tenantId)
    .where('em.user_id', '=', userId)
    .where('em.deleted_at', 'is', null)
    .where(
      'em.id',
      'in',
      page.rows.map((row) => row.id)
    )
    .select([
      'em.id',
      'em.subject',
      'em.snippet',
      'em.body_text',
      'em.sent_at',
      'em.received_at',
      'em.from_addr',
      'em.to_addrs',
      'em.cc_addrs',
      'em.bcc_addrs',
    ])
    .execute()
  const byId = new Map(details.map((row) => [row.id, row]))
  return {
    rows: page.rows.flatMap((row) => {
      const detail = byId.get(row.id)
      return detail ? [detail] : []
    }),
    next: page.next,
  }
}
export function assetAccessFilter(tableAlias: string, access: PreparedObjectMailboxAccess) {
  // Work-capture assets stay private even after owner processing consent. That consent is also
  // available to userless `sara_app` processing through RLS, so model-facing readers must bind the
  // capture owner explicitly rather than relying on that broader processing policy.
  return sql<boolean>`(
    (${sql.ref(`${tableAlias}.work_capture_id`)} IS NULL OR
      ${sql.ref(`${tableAlias}.owner_id`)} = ${access.mailboxOwnerUserId}::uuid)
    AND ${chatFileAccessPredicate(tableAlias, access.tenantId, access.mailboxOwnerUserId)}
    AND ${mailAttachmentAssetAccessPredicate(
      { tenantId: `${tableAlias}.tenant_id`, assetId: `${tableAlias}.id` },
      access
    )}
  )`
}

export function applyAssetDocumentFilters<Q extends SelectQueryBuilder<any, any, any>>(
  query: Q,
  payload: AssetDocumentSearchPayload,
  access: PreparedObjectMailboxAccess,
  companySetupScope?: AssetSearchContext['companySetupScope']
): Q {
  const documentType = payload.document_type ?? 'pdf'
  let filtered: any = query
    .where(internalToolBrokerResultExclusionPredicate('a.id'))
    .where(artifactRenderBackingExclusionPredicate('a.id'))
    .where(assetAccessFilter('a', access))

  if (companySetupScope) {
    filtered = filtered.where(
      assetCompanyScopePredicate('a.id', access.tenantId, companySetupScope.companyId)
    )
  }

  if (companySetupScope?.lookbackStart) {
    const owner = access.mailboxOwnerUserId
    const parentOccurrenceInLookback = owner
      ? sql<boolean>`EXISTS (
            SELECT 1 FROM (
              SELECT COALESCE(parent.sent_at, parent.received_at) AS occurred_at
              FROM public.email_attachment attachment
              JOIN public.email_message parent ON parent.id = attachment.email_message_id
              JOIN public.integration_account mailbox
                ON mailbox.id = parent.source_account_id
               AND mailbox.tenant_id = parent.tenant_id
               AND mailbox.user_id = parent.user_id
              WHERE attachment.tenant_id = ${access.tenantId}::uuid
                AND attachment.asset_id = a.id
                AND attachment.deleted_at IS NULL
                AND parent.tenant_id = ${access.tenantId}::uuid
                AND parent.user_id = ${owner}::uuid
                AND parent.deleted_at IS NULL
                AND ${mailboxReadAccountPredicate('mailbox', owner, false)}
              UNION
              SELECT COALESCE(parent.sent_at, parent.received_at) AS occurred_at
              FROM public.asset_sources source
              JOIN public.email_message parent ON parent.id = source.source_parent_id
              JOIN public.integration_account mailbox
                ON mailbox.id = parent.source_account_id
               AND mailbox.tenant_id = parent.tenant_id
               AND mailbox.user_id = parent.user_id
              WHERE source.asset_id = a.id
                AND source.source_parent_type = 'email_message'
                AND parent.tenant_id = ${access.tenantId}::uuid
                AND parent.user_id = ${owner}::uuid
                AND parent.deleted_at IS NULL
                AND ${mailboxReadAccountPredicate('mailbox', owner, false)}
              UNION
              SELECT COALESCE(parent.sent_at, parent.received_at) AS occurred_at
              FROM public.asset_sources source
              JOIN public.email_attachment parent_attachment
                ON parent_attachment.id = source.source_parent_id
              JOIN public.email_message parent ON parent.id = parent_attachment.email_message_id
              JOIN public.integration_account mailbox
                ON mailbox.id = parent.source_account_id
               AND mailbox.tenant_id = parent.tenant_id
               AND mailbox.user_id = parent.user_id
              WHERE source.asset_id = a.id
                AND source.source_parent_type = 'email_attachment'
                AND parent_attachment.tenant_id = ${access.tenantId}::uuid
                AND parent_attachment.deleted_at IS NULL
                AND parent.tenant_id = ${access.tenantId}::uuid
                AND parent.user_id = ${owner}::uuid
                AND parent.deleted_at IS NULL
                AND ${mailboxReadAccountPredicate('mailbox', owner, false)}
            ) setup_occurrence
            WHERE setup_occurrence.occurred_at >= ${companySetupScope.lookbackStart}::timestamptz
          )`
      : sql<boolean>`false`

    filtered = filtered.where(
      sql<boolean>`(
          (NOT ${mailAttachmentAssetFlag('a.id', access.tenantId)}
            AND a.created_at >= ${companySetupScope.lookbackStart}::timestamptz)
          OR ${parentOccurrenceInLookback}
        )`
    )
  }

  if (documentType === 'pdf') {
    filtered = filtered.where('a.mime', '=', 'application/pdf')
  } else if (documentType === 'document') {
    filtered = filtered.where((eb: any) =>
      eb.or([
        eb('a.mime', '=', 'application/pdf'),
        eb('a.mime', 'like', 'text/%'),
        eb('a.mime', 'like', '%officedocument%'),
        eb('a.mime', 'like', '%msword%'),
        eb('a.mime', 'like', '%spreadsheet%'),
        eb('a.mime', 'like', '%presentation%'),
      ])
    )
  }

  if (payload.date_range?.from) {
    filtered = filtered.where('a.created_at', '>=', new Date(payload.date_range.from))
  }
  if (payload.date_range?.to) {
    filtered = filtered.where('a.created_at', '<=', new Date(payload.date_range.to))
  }

  return filtered
}

export function assetCompanyScopePredicate(
  assetIdRef: string,
  tenantId: string,
  companyId: string
) {
  const assetId = sql.ref(assetIdRef)
  return sql<boolean>`(
    EXISTS (
      SELECT 1
      FROM public.asset_entity_links company_link
      WHERE company_link.asset_id = ${assetId}
        AND company_link.entity_type = 'company'
        AND company_link.entity_id = ${companyId}::uuid
    )
    OR EXISTS (
      SELECT 1
      FROM public.contact_company company_contact
      JOIN public.contact company_person
        ON company_person.id = company_contact.contact_id
       AND company_person.tenant_id = company_contact.tenant_id
      WHERE company_contact.tenant_id = ${tenantId}::uuid
        AND company_contact.company_id = ${companyId}::uuid
        AND company_contact.is_current = true
        AND (
          EXISTS (
            SELECT 1
            FROM public.asset_entity_links person_link
            WHERE person_link.asset_id = ${assetId}
              AND person_link.entity_type IN ('contact', 'person', 'crm_contact')
              AND person_link.entity_id = company_contact.contact_id
          )
          OR EXISTS (
            SELECT 1
            FROM public.email_contact_link contact_email
            JOIN public.email_attachment contact_attachment
              ON contact_attachment.email_message_id = contact_email.email_message_id
            WHERE contact_email.tenant_id = ${tenantId}::uuid
              AND contact_email.contact_id = company_contact.contact_id
              AND contact_attachment.tenant_id = ${tenantId}::uuid
              AND contact_attachment.asset_id = ${assetId}
              AND contact_attachment.deleted_at IS NULL
          )
          OR EXISTS (
            SELECT 1
            FROM public.email_attachment participant_attachment
            JOIN public.email_message participant_message
              ON participant_message.id = participant_attachment.email_message_id
            CROSS JOIN LATERAL (
              SELECT company_contact.email AS value
              UNION ALL SELECT company_person.contacts->>'email'
              UNION ALL SELECT company_person.contacts->>'work_email'
              UNION ALL SELECT company_person.contacts->>'personal_email'
              UNION ALL
              SELECT CASE jsonb_typeof(contact_email_value)
                WHEN 'string' THEN trim(both '"' from contact_email_value::text)
                WHEN 'object' THEN coalesce(contact_email_value->>'value', contact_email_value->>'email')
                ELSE NULL
              END
              FROM jsonb_array_elements(
                CASE
                  WHEN jsonb_typeof(company_person.contacts->'emails') = 'array'
                    THEN company_person.contacts->'emails'
                  ELSE '[]'::jsonb
                END
              ) contact_email_value
            ) company_email(value)
            WHERE participant_attachment.tenant_id = ${tenantId}::uuid
              AND participant_attachment.asset_id = ${assetId}
              AND participant_attachment.deleted_at IS NULL
              AND participant_message.tenant_id = ${tenantId}::uuid
              AND participant_message.deleted_at IS NULL
              AND company_email.value IS NOT NULL
              AND (
                participant_message.from_addr::text ILIKE '%' || lower(trim(company_email.value)) || '%'
                OR participant_message.to_addrs::text ILIKE '%' || lower(trim(company_email.value)) || '%'
                OR participant_message.cc_addrs::text ILIKE '%' || lower(trim(company_email.value)) || '%'
                OR participant_message.bcc_addrs::text ILIKE '%' || lower(trim(company_email.value)) || '%'
                OR participant_message.reply_to_addrs::text ILIKE '%' || lower(trim(company_email.value)) || '%'
              )
          )
        )
    )
  )`
}

export async function listAttachmentMessagesPage(
  ctx: Pick<AssetSearchContext, 'db' | 'input' | 'assetAccess' | 'companySetupScope'>,
  payload: AssetDocumentSearchPayload,
  messageIds: string[],
  after?: string | null
) {
  let attachmentQuery = emailMessageConnection({ tenantId: ctx.input.tenantId, trx: ctx.db })
    .selectFrom('email_attachment as ea')
    .where('ea.tenant_id', '=', ctx.input.tenantId)
    .innerJoin('assets as a', 'a.id', 'ea.asset_id')
    .leftJoin('email_message as em', (join) =>
      join.onRef('em.id', '=', 'ea.email_message_id').onRef('em.tenant_id', '=', 'ea.tenant_id')
    )
    .select([
      'a.id as asset_id',
      'ea.id as email_attachment_id',
      'ea.email_message_id',
      'ea.filename',
      'em.thread_id as email_thread_id',
      'em.subject as email_subject',
    ])
    .where('ea.tenant_id', '=', ctx.input.tenantId)
    .where('ea.email_message_id', 'in', messageIds)
    .where('ea.asset_id', 'is not', null)
    .where('ea.deleted_at', 'is', null)
    .where('a.deleted_at', 'is', null)

  attachmentQuery = applyAssetDocumentFilters(
    attachmentQuery,
    payload,
    ctx.assetAccess,
    ctx.companySetupScope
  )

  return keysetPage({
    query: emailMessageConnection({ tenantId: ctx.input.tenantId, trx: ctx.db })
      .selectFrom(attachmentQuery.as('candidate'))
      .selectAll(),
    key: ['email_attachment_id'],
    after,
    size: 100,
  })
}

export async function listAttachmentThreadsPage(
  ctx: Pick<AssetSearchContext, 'db' | 'input' | 'assetAccess' | 'companySetupScope'>,
  payload: AssetDocumentSearchPayload,
  threadIds: string[],
  after?: string | null
) {
  let attachmentQuery = emailMessageConnection({ tenantId: ctx.input.tenantId, trx: ctx.db })
    .selectFrom('email_attachment as ea')
    .where('ea.tenant_id', '=', ctx.input.tenantId)
    .innerJoin('email_message as em', (join) =>
      join.onRef('em.id', '=', 'ea.email_message_id').onRef('em.tenant_id', '=', 'ea.tenant_id')
    )
    .innerJoin('assets as a', 'a.id', 'ea.asset_id')
    .select([
      'a.id as asset_id',
      'ea.id as email_attachment_id',
      'ea.email_message_id',
      'ea.filename',
      'em.thread_id as email_thread_id',
      'em.subject as email_subject',
    ])
    .where('ea.tenant_id', '=', ctx.input.tenantId)
    .where('em.tenant_id', '=', ctx.input.tenantId)
    .where('em.thread_id', 'in', threadIds)
    .where('ea.asset_id', 'is not', null)
    .where('ea.deleted_at', 'is', null)
    .where('em.deleted_at', 'is', null)
    .where('a.deleted_at', 'is', null)

  attachmentQuery = applyAssetDocumentFilters(
    attachmentQuery,
    payload,
    ctx.assetAccess,
    ctx.companySetupScope
  )

  return keysetPage({
    query: emailMessageConnection({ tenantId: ctx.input.tenantId, trx: ctx.db })
      .selectFrom(attachmentQuery.as('candidate'))
      .selectAll(),
    key: ['email_attachment_id'],
    after,
    size: 100,
  })
}

export async function listAttachmentAddressPage(
  ctx: Pick<AssetSearchContext, 'db' | 'input' | 'assetAccess' | 'companySetupScope'>,
  payload: AssetDocumentSearchPayload,
  email: string,
  after?: string | null
) {
  let query = emailMessageConnection({ tenantId: ctx.input.tenantId, trx: ctx.db })
    .selectFrom('email_attachment as ea')
    .where('ea.tenant_id', '=', ctx.input.tenantId)
    .innerJoin('email_message as em', (join) =>
      join.onRef('em.id', '=', 'ea.email_message_id').onRef('em.tenant_id', '=', 'ea.tenant_id')
    )
    .innerJoin('assets as a', 'a.id', 'ea.asset_id')
    .select([
      'a.id as asset_id',
      'em.received_at as email_received_at',
      'ea.id as email_attachment_id',
      'ea.email_message_id',
      'ea.filename',
      'em.thread_id as email_thread_id',
      'em.subject as email_subject',
    ])
    .where('ea.tenant_id', '=', ctx.input.tenantId)
    .where('em.tenant_id', '=', ctx.input.tenantId)
    .where('ea.asset_id', 'is not', null)
    .where('ea.deleted_at', 'is', null)
    .where('em.deleted_at', 'is', null)
    .where('a.deleted_at', 'is', null)
    .where(
      sql<boolean>`(em.from_addr::text ilike ${'%' + email + '%'}
          or em.to_addrs::text ilike ${'%' + email + '%'}
          or em.cc_addrs::text ilike ${'%' + email + '%'}
          or em.bcc_addrs::text ilike ${'%' + email + '%'}
          or em.reply_to_addrs::text ilike ${'%' + email + '%'})`
    )

  query = applyAssetDocumentFilters(query, payload, ctx.assetAccess, ctx.companySetupScope)

  return keysetPage({
    query: emailMessageConnection({ tenantId: ctx.input.tenantId, trx: ctx.db })
      .selectFrom(query.as('candidate'))
      .selectAll(),
    key: [
      { column: 'email_received_at', direction: 'desc', nulls: 'first' },
      'email_attachment_id',
    ],
    after,
    size: 50,
  })
}

export async function listAttachmentContactsPage(
  ctx: Pick<AssetSearchContext, 'db' | 'input' | 'assetAccess' | 'companySetupScope'>,
  payload: AssetDocumentSearchPayload,
  contactIds: string[],
  after?: string | null
) {
  let query = emailMessageConnection({ tenantId: ctx.input.tenantId, trx: ctx.db })
    .selectFrom('email_contact_link as ecl')
    .where('ecl.tenant_id', '=', ctx.input.tenantId)
    .innerJoin('email_attachment as ea', 'ea.email_message_id', 'ecl.email_message_id')
    .innerJoin('assets as a', 'a.id', 'ea.asset_id')
    .leftJoin('email_message as em', (join) =>
      join.onRef('em.id', '=', 'ea.email_message_id').onRef('em.tenant_id', '=', 'ea.tenant_id')
    )
    .select([
      'a.id as asset_id',
      'ecl.contact_id',
      'ecl.email_message_id',
      'ecl.link_role',
      'ea.id as email_attachment_id',
      'ea.filename',
      'em.thread_id as email_thread_id',
    ])
    .where('ecl.tenant_id', '=', ctx.input.tenantId)
    .where('ea.tenant_id', '=', ctx.input.tenantId)
    .where('ecl.contact_id', 'in', contactIds)
    .where('ea.asset_id', 'is not', null)
    .where('ea.deleted_at', 'is', null)
    .where('a.deleted_at', 'is', null)

  query = applyAssetDocumentFilters(query, payload, ctx.assetAccess, ctx.companySetupScope)

  return keysetPage({
    query: emailMessageConnection({ tenantId: ctx.input.tenantId, trx: ctx.db })
      .selectFrom(query.as('candidate'))
      .selectAll(),
    key: ['email_attachment_id', 'contact_id', 'link_role'],
    after,
    size: 100,
  })
}

export async function listAttachmentCompanyContactsPage(
  ctx: Pick<AssetSearchContext, 'db' | 'input' | 'assetAccess' | 'companySetupScope'>,
  payload: AssetDocumentSearchPayload,
  contactIds: string[],
  after?: string | null
) {
  let query = emailMessageConnection({ tenantId: ctx.input.tenantId, trx: ctx.db })
    .selectFrom('email_contact_link as ecl')
    .where('ecl.tenant_id', '=', ctx.input.tenantId)
    .innerJoin('email_attachment as ea', 'ea.email_message_id', 'ecl.email_message_id')
    .innerJoin('assets as a', 'a.id', 'ea.asset_id')
    .leftJoin('email_message as em', (join) =>
      join.onRef('em.id', '=', 'ea.email_message_id').onRef('em.tenant_id', '=', 'ea.tenant_id')
    )
    .select([
      'a.id as asset_id',
      'ecl.contact_id',
      'ecl.link_role',
      'ecl.email_message_id',
      'ea.id as email_attachment_id',
      'ea.filename',
      'em.thread_id as email_thread_id',
    ])
    .where('ecl.tenant_id', '=', ctx.input.tenantId)
    .where('ea.tenant_id', '=', ctx.input.tenantId)
    .where('ecl.contact_id', 'in', contactIds)
    .where('ea.asset_id', 'is not', null)
    .where('ea.deleted_at', 'is', null)
    .where('a.deleted_at', 'is', null)

  query = applyAssetDocumentFilters(query, payload, ctx.assetAccess, ctx.companySetupScope)

  return keysetPage({
    query: emailMessageConnection({ tenantId: ctx.input.tenantId, trx: ctx.db })
      .selectFrom(query.as('candidate'))
      .selectAll(),
    key: ['email_attachment_id', 'contact_id', 'link_role'],
    after,
    size: 100,
  })
}

export function listAssetEmailAttachmentsPage(
  scope: EmailMessageScope,
  assetId: string,
  after?: string | null
) {
  const query = emailMessageConnection(scope)
    .selectFrom('email_attachment as ea')
    .leftJoin('email_message as em', (join) =>
      join.onRef('em.id', '=', 'ea.email_message_id').onRef('em.tenant_id', '=', 'ea.tenant_id')
    )
    .leftJoin('email_thread as et', 'et.id', 'em.thread_id')
    .select([
      'ea.id as email_attachment_id',
      'ea.created_at',
      'ea.email_message_id',
      'ea.asset_version_id',
      'ea.filename',
      'ea.mime_type',
      'ea.dam_ingest_status',
      'em.subject as email_subject',
      'em.thread_id as email_thread_id',
      'em.received_at as email_received_at',
      'em.sent_at as email_sent_at',
      'et.subject_norm as email_thread_subject',
    ])
    .where('ea.tenant_id', '=', scope.tenantId)
    .where('ea.asset_id', '=', assetId)
    .where('ea.deleted_at', 'is', null)

  return keysetPage({
    query: emailMessageConnection(scope).selectFrom(query.as('candidate')).selectAll(),
    key: [{ column: 'created_at', direction: 'desc' }, 'email_attachment_id'],
    after,
    size: 20,
  })
}

export function emailThreadMessageSearchPredicate(
  tenantId: string,
  literal: string,
  candidates: RawBuilder<unknown>
) {
  return sql<boolean>`(
        et.subject_norm ILIKE ${`%${literal}%`}
        OR et.subject_canonical ILIKE ${`%${literal}%`}
        OR EXISTS (
        SELECT 1 FROM public.email_message thread_message
        JOIN (${candidates}) thread_search ON thread_search.id=thread_message.id
        WHERE thread_message.tenant_id=${tenantId}::uuid AND thread_message.tenant_id=et.tenant_id AND thread_message.thread_id=et.id
          AND thread_message.user_id=et.user_id AND thread_message.source_account_id=et.source_account_id
          AND thread_message.deleted_at IS NULL
      ))`
}

export type ToolEmailCursor = { ts: string; id: string; rank?: number }
export type ToolEmailOrder = 'newest_first' | 'oldest_first' | 'relevance'
type ToolEmailPage<Row> = {
  rows: Row[] | null
  scope: MailboxReadScope | null
  next: string | null
  searchHitCoverage?: ReturnType<typeof emailSearchCoverage>
}

export async function readToolEmailDetail(
  scope: EmailMessageScope,
  userId: string,
  messageId: string
) {
  const db = emailMessageConnection(scope)
  const read = async (trx: Kysely<Database>) => {
    const mailbox = await resolveMailboxReadScope(trx, { tenantId: scope.tenantId, userId })
    if (!mailbox.readable) return { rows: [], scope: mailbox }
    const row = await trx
      .selectFrom('email_message as em')
      .where('em.tenant_id', '=', scope.tenantId)
      .select([
        'em.id',
        'em.thread_id',
        'em.direction',
        'em.from_name',
        'em.from_email_norm',
        'em.to_addrs',
        'em.cc_addrs',
        'em.bcc_addrs',
        'em.reply_to_addrs',
        'em.subject',
        'em.subject_raw',
        'em.subject_normalized',
        'em.body_text',
        'em.body_clean_text',
        'em.body_html',
        'em.raw_headers',
        'em.sent_at',
        'em.received_at',
        'em.ingested_at',
      ])
      .where('em.id', '=', messageId)
      .where('em.deleted_at', 'is', null)
      .where(mailboxReadPredicate(mailbox, 'em'))
      .where(emailMessageAiUsablePredicate('em'))
      .executeTakeFirst()
    return { rows: row ? [row] : [], scope: mailbox }
  }
  return db.isTransaction ? read(db) : db.transaction().execute(read)
}

export async function readToolEmailThreadPage<Row>(
  scope: EmailMessageScope,
  input: {
    userId: string
    threadId: string
    cursor: ToolEmailCursor | null
    size: number
  }
): Promise<ToolEmailPage<Row>> {
  const db = emailMessageConnection(scope)
  const read = async (trx: Kysely<Database>): Promise<ToolEmailPage<Row>> => {
    const mailbox = await resolveMailboxReadScope(trx, {
      tenantId: scope.tenantId,
      userId: input.userId,
    })
    if (!mailbox.readable) return { rows: [], scope: mailbox, next: null }
    const timestamp = sql<Date>`coalesce(em.sent_at, em.received_at, em.ingested_at)`
    let query = trx
      .selectFrom('email_message as em')
      .where('em.tenant_id', '=', scope.tenantId)
      .select(['em.id'])
      .select(timestamp.as('occurred_at'))
      .where('em.thread_id', '=', input.threadId)
      .where('em.deleted_at', 'is', null)
      .where(mailboxReadPredicate(mailbox, 'em'))
      .where(emailMessageAiUsablePredicate('em'))
    if (input.cursor) {
      const at = new Date(input.cursor.ts)
      query = query.where(
        sql<boolean>`(${timestamp} > ${at} or (${timestamp} = ${at} and em.id > ${input.cursor.id}))`
      )
    }
    const page = await keysetPage({
      query: trx.selectFrom(query.as('candidate')).selectAll(),
      key: ['occurred_at', 'id'],
      size: input.size,
    })
    if (!page.rows.length) return { rows: [], scope: mailbox, next: page.next }
    const details = await trx
      .selectFrom('email_message as em')
      .where('em.tenant_id', '=', scope.tenantId)
      .where(
        'em.id',
        'in',
        page.rows.map((row) => row.id)
      )
      .where('em.deleted_at', 'is', null)
      .where(mailboxReadPredicate(mailbox, 'em'))
      .where(emailMessageAiUsablePredicate('em'))
      .select([
        'em.id',
        'em.thread_id',
        'em.from_name',
        'em.from_email_norm',
        'em.subject',
        'em.body_clean_text',
        'em.body_text',
        'em.body_html',
        'em.sent_at',
        'em.received_at',
        'em.ingested_at',
      ])
      .execute()
    const byId = new Map(details.map((row) => [row.id, row]))
    return {
      rows: page.rows.flatMap((row) => {
        const detail = byId.get(row.id)
        return detail ? [detail] : []
      }) as Row[],
      scope: mailbox,
      next: page.next,
    }
  }
  return db.isTransaction ? read(db) : db.transaction().execute(read)
}

export async function readToolEmailSearchPage<Row>(
  scope: EmailMessageScope,
  input: {
    userId: string
    predicates: Expression<SqlBool>[]
    orderBy: ToolEmailOrder
    cursor: ToolEmailCursor | null
    size: number
    statementTimeoutMs?: number
    search?: {
      literal: string
      requiredLiterals?: string[]
      from?: Date | null
      toExclusive?: Date | null
      limit: number
    }
  }
): Promise<ToolEmailPage<Row>> {
  const db = emailMessageConnection(scope)
  const read = async (trx: Kysely<Database>): Promise<ToolEmailPage<Row>> => {
    if (input.statementTimeoutMs !== undefined) {
      await sql`select set_config('statement_timeout', ${String(input.statementTimeoutMs)}, true)`.execute(
        trx
      )
    }
    const mailbox = await resolveMailboxReadScope(trx, {
      tenantId: scope.tenantId,
      userId: input.userId,
    })
    if (!mailbox.readable) return { rows: [], scope: mailbox, next: null }
    let base = trx
      .selectFrom('email_message as em')
      .where('em.tenant_id', '=', scope.tenantId)
      .select([
        'em.id',
        'em.thread_id',
        'em.direction',
        'em.from_name',
        'em.from_email_norm',
        'em.subject',
        'em.snippet',
        'em.sent_at',
        'em.received_at',
        'em.ingested_at',
      ])
      .select(sql<Date>`coalesce(em.sent_at, em.received_at, em.ingested_at)`.as('search_sort_at'))
      .where('em.deleted_at', 'is', null)
      .where(mailboxReadPredicate(mailbox, 'em'))
      .where(emailMessageAiUsablePredicate('em'))
    for (const predicate of input.predicates) base = base.where(predicate)
    const direction = input.orderBy === 'oldest_first' ? 'asc' : 'desc'
    const cursor = input.cursor
    const chronologicalCursor = cursor
      ? direction === 'asc'
        ? sql<boolean>`(q.search_sort_at > ${cursor.ts}::timestamptz OR (q.search_sort_at = ${cursor.ts}::timestamptz AND q.id > ${cursor.id}::uuid))`
        : sql<boolean>`(q.search_sort_at < ${cursor.ts}::timestamptz OR (q.search_sort_at = ${cursor.ts}::timestamptz AND q.id < ${cursor.id}::uuid))`
      : sql<boolean>`true`
    if (!input.search) {
      const query = trx.selectFrom(base.as('q')).selectAll().where(chronologicalCursor)
      const page = await keysetPage({
        query,
        key: [
          { column: 'search_sort_at', direction },
          { column: 'id', direction },
        ],
        size: input.size,
      })
      return { rows: page.rows as Row[], scope: mailbox, next: page.next }
    }
    const search = input.search
    const candidates = await emailSearchCandidates(
      input.orderBy === 'relevance' ? 'relevant' : 'complete',
      {
        executor: trx,
        tenantId: mailbox.tenantId,
        userId: mailbox.userId,
        literal: search.literal,
        accounts: mailbox.sourceAccountIds,
        from: search.from,
        toExclusive: search.toExclusive,
      }
    )
    let matched = base
      .innerJoin(
        sql<{ id: string; hit_kinds: string[]; sparse_score: number }>`(${candidates})`.as(
          'mail_search_candidate'
        ),
        'mail_search_candidate.id',
        'em.id'
      )
      .select([
        sql<string[]>`mail_search_candidate.hit_kinds`.as('hit_kinds'),
        sql<number>`mail_search_candidate.sparse_score`.as('search_rank'),
        sql<string>`coalesce(em.sent_at,em.received_at,em.ingested_at)::text`.as(
          'search_cursor_ts'
        ),
      ])
    for (const literal of search.requiredLiterals ?? []) {
      const required = await emailSearchCandidates('complete', {
        executor: trx,
        tenantId: mailbox.tenantId,
        userId: mailbox.userId,
        literal,
        accounts: mailbox.sourceAccountIds,
        from: search.from,
        toExclusive: search.toExclusive,
      })
      matched = matched.where(
        'em.id',
        'in',
        sql<string>`(SELECT id FROM (${required}) required_mail_search)`
      )
    }
    const cursorPredicate =
      cursor && input.orderBy === 'relevance'
        ? sql<boolean>`(q.search_rank < ${cursor.rank ?? 0} OR (q.search_rank = ${cursor.rank ?? 0} AND ${chronologicalCursor}))`
        : chronologicalCursor
    type Counts = { total: number; word: number; substring_only: number; recipient: number }
    const counts = sql<Counts>`(SELECT json_build_object('total',count(*),
      'word',count(*) FILTER(WHERE 'word'=ANY(hit_kinds)),
      'substring_only',count(*) FILTER(WHERE 'substring'=ANY(hit_kinds) AND NOT ('word'=ANY(hit_kinds))),
      'recipient',count(*) FILTER(WHERE 'recipient'=ANY(hit_kinds))) FROM matched)`
    const matchedCte = trx.with(
      (cte) => cte('matched').materialized(),
      () => matched
    )
    const query = matchedCte
      .selectFrom('matched as q')
      .selectAll('q')
      .select(counts.as('__counts'))
      .where(cursorPredicate)
    const page = await keysetPage({
      query,
      key: [
        ...(input.orderBy === 'relevance'
          ? [{ column: 'search_rank' as const, direction: 'desc' as const }]
          : []),
        { column: 'search_sort_at', direction },
        { column: 'id', direction },
      ],
      size: search.limit,
    })
    // An exhausted public continuation still reports the complete match counts.
    const totals =
      page.rows[0]?.__counts ??
      (await matchedCte.selectNoFrom(counts.as('counts')).executeTakeFirstOrThrow()).counts
    const rows = page.rows.map(({ __counts, ...row }) => row)
    return {
      rows: rows as Row[],
      scope: mailbox,
      next: page.next,
      searchHitCoverage: emailSearchCoverage(
        totals,
        emailSearchHitCounts(rows.slice(0, search.limit))
      ),
    }
  }
  try {
    return await (db.isTransaction ? read(db) : db.transaction().execute(read))
  } catch (error) {
    if (input.statementTimeoutMs !== undefined && isStatementTimeoutError(error))
      return { rows: null, scope: null, next: null }
    throw error
  }
}

type MailActor = { tenantId: string; userId: string }

export async function findOpenReplyDraft(scope: TenantScope, actor: MailActor, threadId: string) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return sql<{ id: string }>`SELECT draft.id FROM public.outbound_draft draft
      WHERE draft.tenant_id=${actor.tenantId}::uuid AND draft.user_id=${actor.userId}::uuid AND draft.state='draft'
        AND (draft.thread_id=${threadId}::text OR (draft.thread_id IS NULL AND EXISTS (
          SELECT 1 FROM public.email_message original WHERE original.tenant_id=draft.tenant_id
            AND original.user_id=draft.user_id AND original.id::text=draft.reply_message_id AND original.thread_id=${threadId}::uuid)))
      ORDER BY draft.created_at,draft.id LIMIT 1`.execute(db)
}

export async function readComposerSourceMessage(
  scope: TenantScope,
  actor: MailActor,
  messageId: string
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .select([
      'id',
      'thread_id',
      'source_account_id',
      'from_addr',
      'reply_to_addrs',
      'to_addrs',
      'cc_addrs',
      'subject',
      'sent_at',
      'received_at',
      'body_html',
      'body_text',
    ])
    .where('id', '=', messageId)
    .where('user_id', '=', actor.userId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
}

export async function readForwardSourceEnvelope(
  scope: TenantScope,
  actor: MailActor,
  messageId: string
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .select(['source_account_id', 'source_provider', 'provider_message_id', 'provider_state'])
    .where('id', '=', messageId)
    .where('user_id', '=', actor.userId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
}

export async function readReplySourceAccount(
  scope: TenantScope,
  actor: MailActor,
  messageId: string
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .select('source_account_id')
    .where('id', '=', messageId)
    .where('user_id', '=', actor.userId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
}

export async function readReplyThreadAccount(
  scope: TenantScope,
  actor: MailActor,
  messageId: string
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .select(['thread_id', 'source_account_id'])
    .where('user_id', '=', actor.userId)
    .where('id', '=', messageId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
}

export async function readMailboxDraftReplySource(
  scope: TenantScope,
  actor: MailActor,
  messageId: string
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .select([
      'id',
      'thread_id',
      'source_account_id',
      'from_addr',
      'from_email_norm',
      'from_name',
      'subject',
    ])
    .where('id', '=', messageId)

    .where('user_id', '=', actor.userId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
}

export async function readComposerReplyDefaults(
  scope: TenantScope,
  actor: MailActor,
  messageId: string
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .selectFrom('email_message as source')
    .where('source.tenant_id', '=', scope.tenantId)
    .innerJoin('integration_account as account', (join) =>
      join
        .onRef('account.id', '=', 'source.source_account_id')
        .onRef('account.tenant_id', '=', 'source.tenant_id')
        .onRef('account.user_id', '=', 'source.user_id')
    )
    .select([
      'source.from_addr',
      'source.reply_to_addrs',
      'source.to_addrs',
      'source.cc_addrs',
      'source.subject',
      'account.account_email',
    ])
    .where('source.id', '=', messageId)
    .where('source.user_id', '=', actor.userId)
    .where('source.deleted_at', 'is', null)
    .where('account.deleted_at', 'is', null)
    .executeTakeFirst()
}

export async function readSendReplyTarget(
  scope: TenantScope,
  actor: MailActor,
  messageId: string,
  threadId: string,
  accountId: string
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .select('id')
    .where('id', '=', messageId)
    .where('thread_id', '=', threadId)

    .where('user_id', '=', actor.userId)
    .where('source_account_id', '=', accountId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
}

export function currentFeedMailPredicate(alias: string) {
  return sql<boolean>`(${sql.ref(`${alias}.source_type`)} <> 'email_message' OR EXISTS (
    SELECT 1 FROM public.email_message message
    WHERE message.tenant_id=${sql.ref(`${alias}.tenant_id`)}
      AND message.user_id=${sql.ref(`${alias}.user_id`)} AND message.id=${sql.ref(`${alias}.source_id`)}
      AND ${emailMessageCorrespondencePredicate('message')}))
    AND (${sql.ref(`${alias}.source_type`)} <> 'calendar_event' OR ${calendarStoredEventActiveSql(alias, 'source_id')})`
}

export async function readPreparedBriefSourcesPage(
  scope: TenantScope,
  input: { userId: string; limit: number; after?: string | null }
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const candidates = db
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .where(emailMessageCorrespondencePredicate('email_message'))
    .select(['id', 'received_at', 'sent_at'])
    .where('user_id', '=', input.userId)
    .where('deleted_at', 'is', null)
    .where((eb) => eb.or([eb('received_at', 'is not', null), eb('sent_at', 'is not', null)]))
  const page = await keysetPage({
    query: db.selectFrom(candidates.as('brief_source_candidates')).selectAll(),
    key: [
      { column: 'received_at', direction: 'desc', nulls: 'first' },
      { column: 'sent_at', direction: 'desc', nulls: 'first' },
      'id',
    ],
    size: input.limit,
    after: input.after,
  })
  if (!page.rows.length) return { rows: [], next: page.next }
  const details = await db
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .select([
      'id',
      'thread_id',
      'subject',
      'snippet',
      'received_at',
      'sent_at',
      'source_provider',
      'source_account_id',
      'flags',
    ])
    .where('user_id', '=', input.userId)
    .where('deleted_at', 'is', null)
    .where(
      'id',
      'in',
      page.rows.map((row) => row.id)
    )
    .execute()
  const byId = new Map(details.map((row) => [row.id, row]))
  return {
    rows: page.rows.flatMap((row) => {
      const detail = byId.get(row.id)
      return detail ? [detail] : []
    }),
    next: page.next,
  }
}

export async function readPreparedBriefCandidatesPage(
  scope: TenantScope,
  input: { userId: string; hatId: string; limit: number; after?: string | null }
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const candidates = db
    .selectFrom('prepared_email_brief as b')
    .where('b.tenant_id', '=', scope.tenantId)
    .innerJoin('email_message as m', (join) =>
      join
        .onRef('m.tenant_id', '=', 'b.tenant_id')
        .onRef('m.user_id', '=', 'b.user_id')
        .onRef('m.id', '=', 'b.email_message_id')
    )
    .leftJoin('prepared_item_user_state as us', (join) =>
      join
        .onRef('us.tenant_id', '=', 'b.tenant_id')
        .onRef('us.user_id', '=', 'b.user_id')
        .on('us.hat_id', '=', input.hatId)
        .on('us.source_type', '=', 'email_message')
        .onRef('us.source_id', '=', 'b.email_message_id')
    )
    .select(['b.email_message_id as id', 'b.received_at'])
    .where('b.user_id', '=', input.userId)
    .where(emailMessageCorrespondencePredicate('m'))
    .where((eb) =>
      eb.or([eb('us.state', 'is', null), eb('us.state', 'not in', ['done', 'ignored'])])
    )
  const page = await keysetPage({
    query: db.selectFrom(candidates.as('brief_candidates')).selectAll(),
    key: [{ column: 'received_at', direction: 'desc', nulls: 'first' }, 'id'],
    size: input.limit,
    after: input.after,
  })
  if (!page.rows.length) return { rows: [], next: page.next }
  const details = await db
    .selectFrom('prepared_email_brief as b')
    .where('b.tenant_id', '=', scope.tenantId)
    .innerJoin('email_message as m', (join) =>
      join
        .onRef('m.tenant_id', '=', 'b.tenant_id')
        .onRef('m.user_id', '=', 'b.user_id')
        .onRef('m.id', '=', 'b.email_message_id')
    )
    .selectAll('b')
    .select(['m.flags as message_flags', 'm.ai_summary as ai_summary'])
    .where('b.user_id', '=', input.userId)
    .where(
      'b.email_message_id',
      'in',
      page.rows.map((row) => row.id)
    )
    .where(emailMessageCorrespondencePredicate('m'))
    .execute()
  const byId = new Map(details.map((row) => [row.email_message_id, row]))
  return {
    rows: page.rows.flatMap((row) => {
      const detail = byId.get(row.id)
      return detail ? [detail] : []
    }),
    next: page.next,
  }
}

export async function readPreparedFeedMessageHeaders(scope: TenantScope, ids: string[]) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  if (!ids.length) return []
  const rows = []
  let after: string | null = null
  do {
    const page = await keysetPage({
      query: db
        .selectFrom('email_message')
        .where('tenant_id', '=', scope.tenantId)
        .where(emailMessageCorrespondencePredicate('email_message'))
        .select(['id', 'subject', 'from_addr', 'snippet', 'received_at'])
        .where('id', 'in', ids),
      key: 'id',
      after,
      size: 500,
    })
    rows.push(...page.rows)
    after = page.next
  } while (after)
  return rows
}

export async function countPageEmailsByContact(
  tenantId: string,
  contacts: Array<{ contactId: string; emails: string[] }>
): Promise<{ inbound: Map<string, number>; outbound: Map<string, number> }> {
  const db = resolveTenantConnection(tenantId)
  const inbound = new Map<string, number>()
  const outbound = new Map<string, number>()

  const contactIds: string[] = []
  const emails: string[] = []
  for (const contact of contacts) {
    for (const email of contact.emails) {
      contactIds.push(contact.contactId)
      emails.push(email)
    }
  }
  if (contactIds.length === 0) {
    return { inbound, outbound }
  }

  const pairs = sql`
      select * from unnest(${sql.val(contactIds)}::text[], ${sql.val(emails)}::text[])
        as pair(contact_id, email)
    `
  // `jsonb_array_elements*` rejects a non-array input, so every column is type-guarded before
  // it is expanded. Concatenating the three address columns keeps the expansion to two function
  // scans per message rather than six.
  const jsonbArray = (column: string) =>
    sql`(case when jsonb_typeof(${sql.ref(column)}) = 'array' then ${sql.ref(column)} else '[]'::jsonb end)`

  const [inboundResult, outboundResult] = await Promise.all([
    sql<{ contact_id: string; count: string }>`
        with pairs(contact_id, email) as (${pairs})
        select pairs.contact_id, count(distinct m.id)::text as count
        from pairs
        join email_message m on m.from_email_norm = pairs.email
        where m.tenant_id = ${tenantId}
          and m.deleted_at is null
        group by pairs.contact_id
      `.execute(db),
    sql<{ contact_id: string; count: string }>`
        with pairs(contact_id, email) as (${pairs}),
        targets as (select distinct email from pairs),
        matched as (
          select m.id, recipient.email
          from email_message m
          cross join lateral (
            select lower(entry.value) as email
            from jsonb_array_elements_text(
              ${jsonbArray('m.to_emails_norm')}
              || ${jsonbArray('m.cc_emails_norm')}
              || ${jsonbArray('m.bcc_emails_norm')}
            ) as entry(value)
            union all
            select lower(coalesce(entry.value->>'email', '')) as email
            from jsonb_array_elements(
              ${jsonbArray('m.to_addrs')}
              || ${jsonbArray('m.cc_addrs')}
              || ${jsonbArray('m.bcc_addrs')}
            ) as entry(value)
          ) as recipient
          where m.tenant_id = ${tenantId}
            and m.deleted_at is null
            and recipient.email in (select email from targets)
        )
        select pairs.contact_id, count(distinct matched.id)::text as count
        from pairs
        join matched on matched.email = pairs.email
        group by pairs.contact_id
      `.execute(db),
  ])

  for (const row of inboundResult.rows) {
    inbound.set(row.contact_id, Number(row.count || 0))
  }
  for (const row of outboundResult.rows) {
    outbound.set(row.contact_id, Number(row.count || 0))
  }
  return { inbound, outbound }
}

interface ContactMailFilter {
  contactEmails?: string[]
  threadIds?: string[]
  dateFrom?: string | null
  dateTo?: string | null
}

function contactMailPredicates(input: ContactMailFilter) {
  const addresses = sql.join((input.contactEmails ?? []).map((email) => sql`${email}`))
  const emailMatch = (column: string) => sql<boolean>`exists (
    select 1 from jsonb_array_elements_text(coalesce(${sql.ref(column)}, '[]'::jsonb)) elem(value)
    where lower(elem.value) in (${addresses}))`
  const addrMatch = (column: string) => sql<boolean>`exists (
    select 1 from jsonb_array_elements(coalesce(${sql.ref(column)}, '[]'::jsonb)) elem(value)
    where lower(coalesce(elem.value->>'email', '')) in (${addresses}))`
  const recipients = sql<boolean>`(${sql.join(
    [
      emailMatch('to_emails_norm'),
      emailMatch('cc_emails_norm'),
      emailMatch('bcc_emails_norm'),
      addrMatch('to_addrs'),
      addrMatch('cc_addrs'),
      addrMatch('bcc_addrs'),
    ],
    sql` OR `
  )})`
  const dateConditions: RawBuilder<boolean>[] = []
  if (input.dateFrom)
    dateConditions.push(sql<boolean>`coalesce(sent_at, received_at) >= ${new Date(input.dateFrom)}`)
  if (input.dateTo)
    dateConditions.push(sql<boolean>`coalesce(sent_at, received_at) <= ${new Date(input.dateTo)}`)
  const date = dateConditions.length
    ? sql<boolean>`(${sql.join(dateConditions, sql` AND `)})`
    : sql<boolean>`true`
  return { recipients, date }
}

export async function readContactMailThreadIds(scope: TenantScope, input: ContactMailFilter) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const { recipients, date } = contactMailPredicates(input)
  const query = db
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .select('thread_id')
    .where('deleted_at', 'is', null)
    .where('thread_id', 'is not', null)
    .where((eb) => eb.or([eb('from_email_norm', 'in', input.contactEmails!), recipients]))
    .where(date)
    .groupBy('thread_id')
  const rows = []
  let after: string | null = null
  do {
    const page = await keysetPage({ query, key: 'thread_id', after, size: 500 })
    rows.push(...page.rows)
    after = page.next
  } while (after)
  return rows
}

export async function countContactMail(
  scope: TenantScope,
  input: ContactMailFilter & { direction: 'from' | 'to' }
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const { recipients, date } = contactMailPredicates(input)
  let query = db
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .select(({ fn }) => fn.count<string>('id').as('count'))
    .where('deleted_at', 'is', null)
    .where(date)
  query =
    input.direction === 'from'
      ? query.where('from_email_norm', 'in', input.contactEmails!)
      : query.where(recipients)
  return query.executeTakeFirst()
}

export async function readContactRecentMailPage(
  scope: TenantScope,
  input: ContactMailFilter & { limit: number; after?: string | null }
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const { recipients, date } = contactMailPredicates(input)
  let query = db
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .select([
      'id',
      'thread_id',
      'direction',
      'from_email_norm',
      'from_name',
      'subject_raw',
      'subject_normalized',
      'snippet',
      'sent_at',
      'received_at',
    ])
    .select(sql<Date | null>`coalesce(sent_at, received_at)`.as('effective_at'))
    .where('deleted_at', 'is', null)
  if (input.contactEmails?.length)
    query = query
      .where((eb) => eb.or([eb('from_email_norm', 'in', input.contactEmails!), recipients]))
      .where(date)
  else query = query.where('thread_id', 'in', input.threadIds ?? [])
  const candidates = db.selectFrom(query.as('contact_mail')).selectAll()
  const key = [{ column: 'effective_at', direction: 'desc', nulls: 'first' }, 'id'] as const
  const rows = []
  let after = input.after ?? null
  do {
    if (rows.length >= input.limit) break
    const page = await keysetPage({
      query: candidates,
      key,
      size: Math.min(500, input.limit - rows.length),
      after,
    })
    rows.push(...page.rows)
    after = page.next
  } while (after)
  const page = { rows, next: after }
  if (!page.rows.length) return { rows: [], next: page.next }
  const details = await db
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .select(['id', 'body_clean_text'])
    .where(
      'id',
      'in',
      page.rows.map((row) => row.id)
    )
    .where('deleted_at', 'is', null)
    .execute()
  const byId = new Map(details.map((row) => [row.id, row.body_clean_text]))
  return {
    rows: page.rows.map(({ effective_at: _effectiveAt, ...row }) => ({
      ...row,
      body_clean_text: byId.get(row.id) ?? null,
    })),
    next: page.next,
  }
}

interface HistoricalKnowledgeInput {
  tenantId: string
  userId: string
  query: string
  subject?: { entityType: string; entityId: string }
  offset?: number
  limit?: number
  signal?: AbortSignal
}
export function historicalDisclosureAuthority(input: { tenantId: string; userId: string }) {
  const readableMail = (alias: string) =>
    mailboxReadSourcePredicate(
      {
        tenantId: `${alias}.tenant_id`,
        ownerUserId: `${alias}.user_id`,
        sourceAccountId: `${alias}.source_account_id`,
      },
      input.userId
    )
  // UUID::text is lowercase canonical form. Reject every other spelling before casting,
  // preserving the original text-equality scope while allowing existing UUID indexes.
  const canonicalUuid = (column: string) => sql<string>`case
      when ${sql.ref(column)} collate "C" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then ${sql.ref(column)}::uuid else null end`
  const sourceUuid = canonicalUuid('sources.entity_id')
  const threadUuid = canonicalUuid('tid.id')
  // Retain every referenced thread/message. Statement-local barriers keep PostgreSQL
  // from preparing authorization for unrelated tenant threads or mail before identity lookup.
  const readableThread = sql<boolean>`t.deleted_at IS NULL AND ${readableMail('t')}
      AND NOT EXISTS (
        SELECT 1 FROM object_ref policy WHERE policy.tenant_id = t.tenant_id
          AND policy.object_type = 'email_thread' AND policy.object_id = t.id
          AND (policy.no_ai_usage = true OR policy.deleted_at IS NOT NULL)
      )
      AND NOT EXISTS (
        WITH thread_messages AS MATERIALIZED (
          SELECT m.* FROM email_message m WHERE m.tenant_id = t.tenant_id AND m.thread_id = t.id
        )
        SELECT 1 FROM thread_messages m
        WHERE (m.deleted_at IS NOT NULL OR NOT ${readableMail('m')} OR EXISTS (
            SELECT 1 FROM object_ref policy WHERE policy.tenant_id = m.tenant_id
              AND policy.object_type = 'email_message' AND policy.object_id = m.id
              AND (policy.no_ai_usage = true OR policy.deleted_at IS NOT NULL)
          ))
      )`
  const sourceAllowed = sql<boolean>`
      NOT EXISTS (
        SELECT 1 FROM object_ref policy
        WHERE policy.tenant_id = r.tenant_id
          AND policy.object_type = sources.entity_type
          AND policy.object_id = ${sourceUuid}
          AND (policy.no_ai_usage = true OR policy.deleted_at IS NOT NULL)
      ) AND CASE sources.entity_type
        WHEN 'email_message' THEN EXISTS (
          SELECT 1 FROM email_message m WHERE m.tenant_id = r.tenant_id
            AND m.id = ${sourceUuid} AND m.deleted_at IS NULL AND ${readableMail('m')}
        )
        WHEN 'email_thread' THEN EXISTS (
          SELECT 1 FROM email_thread t WHERE t.tenant_id = r.tenant_id
            AND t.id = ${sourceUuid} AND ${readableThread}
          OFFSET 0
        )
        WHEN 'communication_workstream' THEN EXISTS (
          SELECT 1 FROM communication_workstream w WHERE w.tenant_id = r.tenant_id
            AND w.id = ${sourceUuid} AND jsonb_array_length(w.thread_ids) > 0
            AND NOT EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(w.thread_ids) tid(id)
              WHERE NOT EXISTS (
                SELECT 1 FROM email_thread t WHERE t.tenant_id = w.tenant_id AND t.id = ${threadUuid}
                  AND ${readableThread}
                OFFSET 0
              )
            )
        )
        WHEN 'communication_cohort' THEN EXISTS (
          SELECT 1 FROM communication_cohort c WHERE c.tenant_id = r.tenant_id
            AND c.id = ${sourceUuid} AND jsonb_array_length(c.thread_ids) > 0
            AND NOT EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(c.thread_ids) tid(id)
              WHERE NOT EXISTS (
                SELECT 1 FROM email_thread t WHERE t.tenant_id = c.tenant_id AND t.id = ${threadUuid}
                  AND ${readableThread}
                OFFSET 0
              )
            )
        )
        WHEN 'contact' THEN EXISTS (
          SELECT 1 FROM contact p WHERE p.tenant_id = r.tenant_id AND p.id = ${sourceUuid}
            AND ${connectorContactAiVisibilityPredicate({ tenantIdColumn: 'p.tenant_id', contactIdColumn: 'p.id' })}
        )
        WHEN 'external_contact' THEN EXISTS (
          SELECT 1 FROM external_contact ec WHERE ec.tenant_id = r.tenant_id AND ec.id = ${sourceUuid}
            AND ec.deleted_at IS NULL AND ${readableMail('ec')}
        )
        WHEN 'calendar_event' THEN EXISTS (
          SELECT 1 FROM calendar_event ce WHERE ce.tenant_id = r.tenant_id AND ce.id = ${sourceUuid}
            AND ${knowledgeCalendarEventSql('ce', input.tenantId, input.userId)}
        )
        WHEN 'asset' THEN EXISTS (
          SELECT 1 FROM assets a WHERE a.tenant_id = r.tenant_id AND a.id = ${sourceUuid}
            AND a.deleted_at IS NULL AND a.status <> 'deleted'
            AND a.id::text NOT IN (${mailDerivedAssetIdsSql(input.tenantId)})
          OFFSET 0
        )
        ELSE sources.entity_type IN ('company', 'task', 'note', 'initiative', 'project', 'knowledge_fragment')
      END`
  // One source graph owns both the all-reference policy check and source-header lookup.
  // Metadata IDs and text mentions never grant access to an additional message.
  const sourceReferences = sql`
      SELECT e.source_entity_type AS entity_type, e.source_entity_id AS entity_id
      FROM ai_knowledge_evidence e WHERE e.tenant_id = r.tenant_id AND e.knowledge_record_id = r.id
      UNION
      SELECT l.entity_type, l.entity_id FROM ai_knowledge_link l
      WHERE l.tenant_id = r.tenant_id AND l.knowledge_record_id = r.id
      UNION SELECT r.primary_entity_type, r.primary_entity_id
      WHERE r.primary_entity_type IS NOT NULL AND r.primary_entity_id IS NOT NULL`
  const sourceMessageAllowed = sql<boolean>`m.deleted_at IS NULL AND ${readableMail('m')}
      AND NOT EXISTS (SELECT 1 FROM object_ref policy WHERE policy.tenant_id = m.tenant_id
        AND policy.object_type = 'email_message' AND policy.object_id = m.id
        AND (policy.no_ai_usage = true OR policy.deleted_at IS NOT NULL))`
  const recordVisible = sql<boolean>`CASE WHEN (
            r.record_type IN ('contact_rollup', 'contact_latest_status', 'email_summary', 'thread_summary', 'cohort_summary', 'workstream_summary')
            AND (r.primary_entity_type IN ('email_message', 'email_thread', 'communication_workstream', 'communication_cohort')
              OR EXISTS (SELECT 1 FROM ai_knowledge_evidence e WHERE e.tenant_id = r.tenant_id
              AND e.knowledge_record_id = r.id AND e.source_entity_type IN ('email_message', 'email_thread')))
          ) THEN true ELSE ${tenantVisibleKnowledgeRecordSql('r', input.tenantId, input.userId)} END`
  return {
    sourceUuid,
    sourceAllowed,
    sourceReferences,
    sourceMessageAllowed,
    recordVisible,
    canonicalUuid,
  }
}

/** Same statement-local graph revision for the issuing page and exact-record verifier. */
export function historicalDisclosureProjection(
  input: { tenantId: string; userId: string },
  batch = false
) {
  const { sourceUuid, sourceReferences, canonicalUuid } = historicalDisclosureAuthority(input)
  // These are revision projections only. Authorization remains the SAME sourceAllowed
  // expression used by the historical reader, including every nested mailbox source.
  const tables = {
    email_message: 'email_message',
    email_thread: 'email_thread',
    communication_workstream: 'communication_workstream',
    communication_cohort: 'communication_cohort',
    contact: 'contact',
    external_contact: 'external_contact',
    calendar_event: 'calendar_event',
    asset: 'assets',
    company: 'company',
    task: 'task',
    note: 'notes',
    initiative: 'initiative',
    project: 'project',
    knowledge_fragment: 'knowledge_fragment',
  }
  const sourceRow = sql`CASE sources.entity_type ${sql.join(
    Object.entries(tables).map(
      ([type, table]) =>
        sql`WHEN ${type} THEN (SELECT to_jsonb(item) FROM ${sql.table(table)} item
        WHERE item.tenant_id = r.tenant_id AND item.id = ${sourceUuid})`
    ),
    sql` `
  )} ELSE null::jsonb END`
  // Batch identities are record-local; shared source revisions are read once in this statement.
  // Keep revisions' four-column shape unchanged because to_jsonb(v) is part of the issued hash.
  const revisionsForRecord = sql`FROM revisions v${
    batch
      ? sql` WHERE EXISTS (
      SELECT 1 FROM expanded x WHERE x.record_id = r.id
        AND x.entity_type IS NOT DISTINCT FROM v.entity_type AND x.entity_id IS NOT DISTINCT FROM v.entity_id)`
      : sql``
  }`
  return sql`      , graph AS MATERIALIZED (
        ${
          batch
            ? sql`SELECT sources.record_id, sources.entity_type, sources.entity_id
          FROM policy_graph sources JOIN r ON r.id = sources.record_id`
            : sql`SELECT sources.* FROM r CROSS JOIN LATERAL (${sourceReferences}) sources`
        }
      ), referenced_threads AS (
        SELECT ${batch ? sql`record_id,` : sql``} entity_id FROM graph WHERE entity_type = 'email_thread'
        UNION SELECT ${batch ? sql`r.id,` : sql``} tid.id FROM r ${batch ? sql`JOIN graph sources ON sources.record_id = r.id` : sql`CROSS JOIN graph sources`}
          CROSS JOIN LATERAL (
            SELECT w.thread_ids FROM communication_workstream w WHERE w.tenant_id = r.tenant_id
              AND sources.entity_type = 'communication_workstream' AND w.id = ${sourceUuid}
            UNION ALL SELECT c.thread_ids FROM communication_cohort c WHERE c.tenant_id = r.tenant_id
              AND sources.entity_type = 'communication_cohort' AND c.id = ${sourceUuid}
          ) memberships CROSS JOIN LATERAL jsonb_array_elements_text(memberships.thread_ids) tid(id)
      ), referenced_thread_lookups AS MATERIALIZED (
        -- Parse before crossing email_message RLS. Keep the lookup-only UUID out of
        -- graph/revisions: their original text identities and row shapes own the hash.
        SELECT ${batch ? sql`record_id,` : sql``} entity_id,
          ${canonicalUuid('entity_id')} AS thread_uuid FROM referenced_threads
      ), expanded AS (
        SELECT * FROM graph
        UNION SELECT ${batch ? sql`record_id,` : sql``} 'email_thread', entity_id FROM referenced_threads
        UNION SELECT ${batch ? sql`r.id,` : sql``} 'email_message', m.id::text FROM r JOIN email_message m ON m.tenant_id = r.tenant_id
          JOIN referenced_thread_lookups t ON m.thread_id = t.thread_uuid${batch ? sql` AND t.record_id = r.id` : sql``}
      ), revisions AS ${batch ? sql`MATERIALIZED` : sql``} (
        SELECT sources.entity_type, sources.entity_id, ${sourceRow} AS source_row,
          coalesce((SELECT jsonb_agg(to_jsonb(policy) ORDER BY policy.id) FROM object_ref policy
            WHERE policy.tenant_id = r.tenant_id AND policy.object_type = sources.entity_type
              AND policy.object_id = ${sourceUuid}), '[]'::jsonb) AS policies
        FROM ${
          batch
            ? sql`(SELECT ${input.tenantId}::uuid AS tenant_id) r
          CROSS JOIN (SELECT DISTINCT entity_type, entity_id FROM expanded) sources`
            : sql`r CROSS JOIN expanded sources`
        }
      )
      SELECT to_jsonb(r) - 'historical_search_vector' AS record,
        md5((SELECT (to_jsonb(original) - 'historical_search_vector')::text FROM ai_knowledge_record original
          WHERE original.tenant_id = r.tenant_id AND original.id = r.id)) AS record_revision,
        md5(jsonb_build_array(
          (SELECT coalesce(jsonb_agg(to_jsonb(e) ORDER BY e.id), '[]'::jsonb)
            FROM ai_knowledge_evidence e WHERE e.tenant_id = r.tenant_id AND e.knowledge_record_id = r.id),
          (SELECT coalesce(jsonb_agg(to_jsonb(l) ORDER BY l.id), '[]'::jsonb)
            FROM ai_knowledge_link l WHERE l.tenant_id = r.tenant_id AND l.knowledge_record_id = r.id),
          (SELECT coalesce(jsonb_agg(to_jsonb(v) ORDER BY v.entity_type, v.entity_id), '[]'::jsonb) ${revisionsForRecord})
        )::text) AS graph_revision,
        (SELECT max(stamp::timestamptz)::text FROM (
          SELECT r.updated_at::text AS stamp
          UNION ALL SELECT source_row->>'updated_at' ${revisionsForRecord}
          UNION ALL SELECT policy->>'updated_at' FROM revisions v CROSS JOIN LATERAL jsonb_array_elements(policies) policy${batch ? sql` WHERE EXISTS (SELECT 1 FROM expanded x WHERE x.record_id = r.id AND x.entity_type IS NOT DISTINCT FROM v.entity_type AND x.entity_id IS NOT DISTINCT FROM v.entity_id)` : sql``}
          UNION ALL SELECT coalesce(to_jsonb(e)->>'updated_at', to_jsonb(e)->>'created_at')
            FROM ai_knowledge_evidence e WHERE e.tenant_id = r.tenant_id AND e.knowledge_record_id = r.id
          UNION ALL SELECT coalesce(to_jsonb(l)->>'updated_at', to_jsonb(l)->>'created_at')
            FROM ai_knowledge_link l WHERE l.tenant_id = r.tenant_id AND l.knowledge_record_id = r.id
        ) timestamps) AS updated_at,
        ARRAY(SELECT entity_type || ':' || entity_id FROM expanded${batch ? sql` WHERE record_id = r.id` : sql``} ORDER BY entity_type, entity_id) AS source_refs
      FROM r

    `
}

export function historicalKnowledgeStatement(
  input: HistoricalKnowledgeInput,
  retainedTerms?: string[]
) {
  const { sourceUuid, sourceAllowed, sourceReferences, sourceMessageAllowed, recordVisible } =
    historicalDisclosureAuthority(input)
  const subjectMatch = input.subject
    ? sql<boolean>`coalesce((
      (r.primary_entity_type = ${input.subject.entityType} AND r.primary_entity_id = ${input.subject.entityId})
      OR EXISTS (SELECT 1 FROM ai_knowledge_link subject_link
        WHERE subject_link.tenant_id = r.tenant_id AND subject_link.knowledge_record_id = r.id
          AND subject_link.entity_type = ${input.subject.entityType} AND subject_link.entity_id = ${input.subject.entityId})
    ), false)`
    : sql<boolean>`false`
  const exactSubjectMatch = input.subject
    ? sql<boolean>`coalesce((
      (r.primary_entity_type = ${input.subject.entityType} AND r.primary_entity_id = ${input.subject.entityId})
      OR EXISTS (SELECT 1 FROM ai_knowledge_link subject_link
        WHERE subject_link.tenant_id = r.tenant_id AND subject_link.knowledge_record_id = r.id
          AND subject_link.entity_type = ${input.subject.entityType} AND subject_link.entity_id = ${input.subject.entityId}
          AND (subject_link.is_primary = true OR subject_link.relation_type = 'primary_scope'))
      OR (${input.subject.entityType} = 'contact' AND EXISTS (
        WITH source_identities AS MATERIALIZED (
          SELECT sources.entity_type, identity.* FROM (${sourceReferences}) sources
          CROSS JOIN LATERAL (
            SELECT t.id AS thread_id, null::text AS from_email_norm, null::jsonb AS to_emails_norm
            FROM email_thread t WHERE t.tenant_id = r.tenant_id
              AND sources.entity_type = 'email_thread' AND t.id = ${sourceUuid}
            UNION ALL
            SELECT m.thread_id, m.from_email_norm, m.to_emails_norm
            FROM email_message m WHERE m.tenant_id = r.tenant_id
              AND sources.entity_type = 'email_message' AND m.id = ${sourceUuid}
            OFFSET 0
          ) identity
        )
        SELECT 1 FROM source_identities identity
        JOIN thread_participant participant ON participant.thread_id = identity.thread_id
        JOIN email_thread participant_thread ON participant_thread.id = participant.thread_id
          AND participant_thread.tenant_id = r.tenant_id
        WHERE participant.contact_id = ${input.subject.entityId}::uuid
          AND participant.join_type IN ('direct', 'added_later')
          AND participant.role IN ('sender', 'direct_recipient', 'cc')
          AND (identity.entity_type = 'email_thread'
            OR participant.email_norm = identity.from_email_norm
            OR coalesce(identity.to_emails_norm, '[]'::jsonb) ? participant.email_norm)
      ))
    ), false)`
    : sql<boolean>`false`
  // Reuse the stored contact address shapes used by contact reads. No active-user identity,
  // display-name inference, CC or BCC can establish a direct source-header match.
  const subjectAddresses =
    input.subject?.entityType === 'contact'
      ? sql`
      SELECT DISTINCT address.value AS email FROM contact p
      CROSS JOIN LATERAL (
        SELECT lower(nullif(btrim(coalesce(email.value->>'email', email.value->>'address',
          email.value->>'value', email.value #>> '{}')), '')) AS value
        FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(p.contacts->'emails') = 'array' THEN p.contacts->'emails' ELSE '[]'::jsonb END
          || jsonb_build_array(to_jsonb(p.contacts->>'email'))) email(value)
        UNION ALL
        SELECT lower(nullif(btrim(point.value_norm), '')) FROM contact_channel_link link
        JOIN contact_point point ON point.tenant_id = link.tenant_id AND point.id = link.contact_point_id
        WHERE link.tenant_id = p.tenant_id AND link.person_id = p.id
          AND link.type = 'email' AND point.type = 'email' AND link.ambiguous = false
      ) address
      WHERE p.tenant_id = ${input.tenantId}::uuid AND p.id = ${input.subject.entityId}::uuid
        AND p.deleted_at IS NULL AND address.value IS NOT NULL
        AND ${connectorContactAiVisibilityPredicate({ tenantIdColumn: 'p.tenant_id', contactIdColumn: 'p.id' })}
        AND NOT EXISTS (SELECT 1 FROM object_ref policy WHERE policy.tenant_id = p.tenant_id
          AND policy.object_type = 'contact' AND policy.object_id = p.id
          AND (policy.no_ai_usage = true OR policy.deleted_at IS NOT NULL))`
      : sql`SELECT null::text AS email WHERE false`
  // Mirror attributeHistoricalExcerpts: only a unique exact stored-message opening is
  // attributed. A different participant elsewhere in a thread cannot promote the record.
  const openingMatches = (messageAlias: string) => sql<boolean>`EXISTS (
      SELECT 1 FROM unnest(ARRAY[${sql.ref(messageAlias)}->>'body_clean_text',
        ${sql.ref(messageAlias)}->>'body_text', ${sql.ref(messageAlias)}->>'snippet']) body(value)
      WHERE left(regexp_replace(body.value, '^[[:space:]]+|[[:space:]]+$', '', 'g'), length(opening.text)) = opening.text
    )`
  return sql<{
    record: Record<string, unknown>
    source_messages: Array<Record<string, unknown>>
    disclosure_receipt: Record<string, unknown>
    total: string
    revision: string
  }>`
      WITH subject_addresses AS (${subjectAddresses}), terms AS (
        SELECT ${
          retainedTerms
            ? sql`string_agg(quote_literal(term.lexeme), ' | ')::tsquery`
            : sql`to_tsquery('simple', string_agg(quote_literal(term.lexeme), ${input.subject ? ' & ' : ' | '}))`
        } AS query
        FROM ${
          retainedTerms
            ? sql`unnest(${retainedTerms}::text[]) term(lexeme)`
            : sql`unnest(to_tsvector('simple', ${input.query})) term`
        }
      ), lexical_matches AS MATERIALIZED (
        -- Statement-local boundary: authorize every literal match, without evaluating the
        -- correlated source predicates for unrelated tenant records. No candidate cap.
        SELECT r.* FROM ai_knowledge_record r CROSS JOIN terms
        WHERE r.tenant_id = ${input.tenantId}::uuid AND r.is_current = true AND r.invalidated_at IS NULL
          AND (${subjectMatch} OR r.historical_search_vector
            @@ terms.query)
      ), policy_graph AS MATERIALIZED (
        SELECT r.tenant_id, r.id AS record_id, sources.entity_type, sources.entity_id
        FROM lexical_matches r CROSS JOIN LATERAL (${sourceReferences}) sources
      ), policy_sources AS MATERIALIZED (
        SELECT DISTINCT tenant_id, entity_type, entity_id FROM policy_graph
      ), source_policies AS MATERIALIZED (
        -- Shared sources retain the same all-reference policy, evaluated once per identity.
        SELECT sources.*, (${sourceAllowed}) AS allowed
        FROM policy_sources sources CROSS JOIN LATERAL (SELECT sources.tenant_id) r
      ), record_policies AS MATERIALIZED (
        SELECT sources.tenant_id, sources.record_id, bool_and(coalesce(policy.allowed, false)) AS allowed
        FROM policy_graph sources LEFT JOIN source_policies policy
          ON policy.tenant_id = sources.tenant_id
          -- Hashable equality retains IS NOT DISTINCT FROM semantics, including null vs empty.
          AND coalesce(policy.entity_type, '') = coalesce(sources.entity_type, '')
          AND (policy.entity_type IS NULL) = (sources.entity_type IS NULL)
          AND coalesce(policy.entity_id, '') = coalesce(sources.entity_id, '')
          AND (policy.entity_id IS NULL) = (sources.entity_id IS NULL)
        GROUP BY sources.tenant_id, sources.record_id
      ), readable_records AS MATERIALIZED (
        SELECT r.*,
          CASE WHEN ${exactSubjectMatch} THEN 2 WHEN ${subjectMatch} THEN 1 ELSE 0 END AS base_match_strength,
          coalesce(ts_rank(r.historical_search_vector, terms.query), 0) AS rank
        FROM lexical_matches r LEFT JOIN record_policies policy
          ON policy.tenant_id = r.tenant_id AND policy.record_id = r.id
        CROSS JOIN terms
        WHERE r.tenant_id = ${input.tenantId}::uuid AND r.is_current = true AND r.invalidated_at IS NULL
          AND ${recordVisible}
          -- No graph row means the original NOT EXISTS over an empty reference set is true.
          AND coalesce(policy.allowed, true)
      ), message_sources AS MATERIALIZED (
        -- Reuse the same record-local source graph expression after authorization. Rejoining
        -- the materialized whole-population graph here can turn a one-row estimate into an
        -- all-records x all-sources nested scan; indexed evidence/link lookups stay record-local.
        SELECT r.tenant_id, sources.entity_type, sources.entity_id,
          array_agg(DISTINCT r.id) AS record_ids
        FROM readable_records r CROSS JOIN LATERAL (${sourceReferences}) sources
        WHERE r.record_type IN ('email_summary', 'thread_summary')
          AND sources.entity_type IN ('email_message', 'email_thread')
        GROUP BY r.tenant_id, sources.entity_type, sources.entity_id
      ), source_message_ids AS MATERIALIZED (
        -- Resolve each referenced identity once. Keep the separate indexed message/thread arms
        -- and their RLS boundary; a shared source never widens an individual record's graph.
        SELECT sources.*, m.id AS message_id FROM message_sources sources
        CROSS JOIN LATERAL (
          SELECT m.id FROM email_message m WHERE m.tenant_id = sources.tenant_id
            AND sources.entity_type = 'email_message' AND m.id = ${sourceUuid}
          UNION ALL
          SELECT m.id FROM email_message m WHERE m.tenant_id = sources.tenant_id
            AND sources.entity_type = 'email_thread' AND m.thread_id = ${sourceUuid}
          OFFSET 0
        ) m
      ), message_records AS MATERIALIZED (
        -- A message referenced both directly and through its thread still belongs only once to
        -- each record. Carry that exact incidence forward instead of joining large CTEs whose
        -- LATERAL/RLS estimates can collapse to one row and select quadratic nested loops.
        SELECT source.tenant_id, source.message_id, array_agg(DISTINCT record.id) AS record_ids
        FROM source_message_ids source CROSS JOIN LATERAL unnest(source.record_ids) record(id)
        GROUP BY source.tenant_id, source.message_id
      ), source_message_values AS MATERIALIZED (
        -- Source-sensitive ranking and the exact existing cursor hash need all readable source
        -- values. Hydrate and authorize each distinct message once, rather than per record.
        SELECT ids.record_ids, m.id, to_jsonb(m) AS value
        FROM message_records ids
        CROSS JOIN LATERAL (
          SELECT m.id, m.thread_id, m.from_addr, m.from_email_norm, m.from_name,
            m.to_addrs, m.to_emails_norm, m.sent_at, m.subject,
            m.body_clean_text, m.body_text, m.snippet
          FROM email_message m WHERE m.tenant_id = ids.tenant_id AND m.id = ids.message_id
            AND ${sourceMessageAllowed}
          OFFSET 0
        ) m
      ), record_messages AS MATERIALIZED (
        SELECT record.id AS record_id, jsonb_agg(message.value ORDER BY message.id) AS source_messages
        FROM source_message_values message CROSS JOIN LATERAL unnest(message.record_ids) record(id)
        GROUP BY record.id
      ), evidence_revisions AS MATERIALIZED (
        SELECT e.knowledge_record_id AS record_id,
          md5(jsonb_agg(to_jsonb(e) ORDER BY e.id)::text) AS revision
        FROM ai_knowledge_evidence e JOIN readable_records r
          ON r.tenant_id = e.tenant_id AND r.id = e.knowledge_record_id
        WHERE e.tenant_id = ${input.tenantId}::uuid GROUP BY e.knowledge_record_id
      ), link_revisions AS MATERIALIZED (
        SELECT l.knowledge_record_id AS record_id,
          md5(jsonb_agg(to_jsonb(l) ORDER BY l.id)::text) AS revision
        FROM ai_knowledge_link l JOIN readable_records r
          ON r.tenant_id = l.tenant_id AND r.id = l.knowledge_record_id
        WHERE l.tenant_id = ${input.tenantId}::uuid GROUP BY l.knowledge_record_id
      ), readable AS MATERIALIZED (
        SELECT r.*, coalesce(e.revision, md5('')) AS evidence_revision,
          coalesce(l.revision, md5('')) AS links_revision,
          coalesce(messages.source_messages, '[]'::jsonb) AS source_messages
        FROM readable_records r
        LEFT JOIN evidence_revisions e ON e.record_id = r.id
        LEFT JOIN link_revisions l ON l.record_id = r.id
        LEFT JOIN record_messages messages ON messages.record_id = r.id
      ), ranked AS (
        SELECT r.*, CASE WHEN EXISTS (
          SELECT 1 FROM jsonb_array_elements(r.source_messages) message(value)
          WHERE EXISTS (SELECT 1 FROM subject_addresses subject
            WHERE subject.email = lower(btrim(message.value->>'from_email_norm'))
              OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(
                CASE WHEN jsonb_typeof(message.value->'to_emails_norm') = 'array'
                  THEN message.value->'to_emails_norm' ELSE '[]'::jsonb END) recipient(email)
                WHERE subject.email = lower(btrim(recipient.email))))
            AND ((r.primary_entity_type = 'email_message' AND r.primary_entity_id = message.value->>'id'
              AND NOT coalesce((r.record_type = 'thread_summary' AND r.summary_long LIKE 'Thread subject: %'
                AND strpos(r.summary_long, E'\nRelevant excerpts: ') > 0), false))
            OR (r.record_type = 'thread_summary' AND r.summary_long LIKE 'Thread subject: %'
              AND strpos(r.summary_long, E'\nRelevant excerpts: ') > 0 AND EXISTS (
                SELECT 1 FROM unnest(string_to_array(substr(r.summary_long,
                  strpos(r.summary_long, E'\nRelevant excerpts: ') + length(E'\nRelevant excerpts: ')), E'\n---\n')) excerpt(value)
                CROSS JOIN LATERAL (SELECT (regexp_split_to_array(
                  regexp_replace(excerpt.value, '^[[:space:]]+|[[:space:]]+$', '', 'g'), '\\r?\\n[[:space:]]*\\r?\\n'))[1] AS text) opening
                WHERE opening.text <> '' AND ${openingMatches('message.value')}
                  AND (SELECT count(*) FROM jsonb_array_elements(r.source_messages) other(value)
                    WHERE ${openingMatches('other.value')}) = 1
              )))
        ) THEN 3 ELSE r.base_match_strength END AS match_strength FROM readable r
      ), page AS (
        SELECT r.* FROM ranked r ORDER BY r.match_strength DESC, r.rank DESC, r.generated_at DESC, r.id DESC
        OFFSET ${input.offset ?? 0}
        ${input.limit === undefined ? sql`` : sql`LIMIT ${Math.max(1, input.limit)}`}
      ), page_disclosures AS MATERIALIZED (
        WITH r AS (SELECT p.* FROM page p) ${historicalDisclosureProjection(input, true)}
      )
      SELECT jsonb_build_object(
        'ref', 'knowledge_record:' || p.id, 'record_type', p.record_type,
        'title', p.title, 'summary_short', p.summary_short, 'summary_long', p.summary_long,
        'facts', p.facts_json, 'decisions', p.decisions_json, 'action_items', p.action_items_json,
        'risks', p.risks_json, 'opportunities', p.opportunities_json, 'status_text', p.status_text,
        'generated_at', p.generated_at, 'as_of', p.generated_at,
        'stand', CASE WHEN p.generated_at IS NULL THEN 'Stand unknown' ELSE 'Stand ' || p.generated_at::date::text END,
        'source', 'ai_knowledge_record', 'metadata', p.metadata_json,
        'match_strength', CASE p.match_strength WHEN 3 THEN 'source_message_from_or_to_subject'
          WHEN 2 THEN 'exact_subject_or_participant'
          WHEN 1 THEN 'stored_subject_link' ELSE 'lexical' END,
        'time_range_start', p.time_range_start, 'time_range_end', p.time_range_end,
        'language', p.language, 'entity_refs', p.entity_refs_json, 'source_count', p.source_count,
        'links', coalesce((SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id) FROM ai_knowledge_link l
          WHERE l.tenant_id = p.tenant_id AND l.knowledge_record_id = p.id), '[]'::jsonb),
        'stale_after', p.stale_after, 'primary_entity_type', p.primary_entity_type,
        'primary_entity_id', p.primary_entity_id,
        'evidence', coalesce((SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) FROM ai_knowledge_evidence e
          WHERE e.tenant_id = p.tenant_id AND e.knowledge_record_id = p.id), '[]'::jsonb)
      ) AS record, p.source_messages,
        jsonb_build_object('record_ref', 'knowledge_record:' || p.id,
          'record_revision', disclosure.record_revision, 'graph_revision', disclosure.graph_revision) AS disclosure_receipt,
        (SELECT count(*)::text FROM readable) AS total,
        -- Preserve the pre-column cursor revision; this generated execution field is not a fact.
        (SELECT md5(string_agg(md5((to_jsonb(r) - 'historical_search_vector')::text), ',' ORDER BY r.match_strength DESC, r.rank DESC, r.generated_at DESC, r.id DESC)) FROM ranked r) AS revision
      FROM page p JOIN page_disclosures disclosure ON disclosure.record->>'id' = p.id::text
      ORDER BY p.match_strength DESC, p.rank DESC, p.generated_at DESC, p.id DESC
    `
}

export class EmailMailboxScopeError extends Error {
  readonly name = 'EmailMailboxScopeError'
}
const MAX_CANDIDATE_POOL = 500
const MAX_RESOLVED_ADDRESSES_PER_PERSON = 16
export function chunksOf<T>(values: T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let offset = 0; offset < values.length; offset += size) {
    chunks.push(values.slice(offset, offset + size))
  }
  return chunks
}

type MessageOwner = { userId: string; accountIds: string[] | RawBuilder<string[]> }

export function messageOwnerPredicate(owner: MessageOwner) {
  return sql<boolean>`em.source_account_id = ANY(${owner.accountIds}::uuid[])
        AND ${mailboxReadSourcePredicate(
          {
            tenantId: 'em.tenant_id',
            ownerUserId: 'em.user_id',
            sourceAccountId: 'em.source_account_id',
          },
          owner.userId
        )}`
}

export function readableAttachmentPredicate(tenantId: string, userId: string): RawBuilder<boolean> {
  return sql<boolean>`ea.tenant_id = ${tenantId}::uuid
    AND ${mailboxReadSourcePredicate(
      {
        tenantId: 'ea.tenant_id',
        ownerUserId: 'ea.user_id',
        sourceAccountId: 'ea.source_account_id',
      },
      userId
    )}
    AND ea.deleted_at IS NULL
    AND ea.superseded_by_attachment_id IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.object_ref ar
      WHERE ar.tenant_id = ea.tenant_id AND ar.object_type = 'email_attachment'
        AND (ar.object_id = ea.id OR ar.object_id IN (
          SELECT alias.id FROM public.email_attachment alias
          WHERE alias.tenant_id = ea.tenant_id AND alias.user_id = ea.user_id
            AND alias.email_message_id = ea.email_message_id AND alias.superseded_by_attachment_id = ea.id
        ))
        AND (ar.no_ai_usage = TRUE OR ar.deleted_at IS NOT NULL)
    )`
}

export function messageAttachmentPresence(tenantId: string, userId: string): RawBuilder<boolean> {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM public.email_attachment ea
    WHERE ea.email_message_id = em.id AND ${readableAttachmentPredicate(tenantId, userId)}
  )`
}

export function emailListPreviewProjection(
  alias: string,
  metadata?: { kind: RawBuilder<unknown>; providerState: RawBuilder<unknown> }
): RawBuilder<unknown> {
  const c = (column: string) => sql.ref(`${alias}.${column}`)
  const body = sql`COALESCE(NULLIF(${c('body_clean_text')},''),NULLIF(${c('body_text')},''))`
  // A short mail is shown whole. A cut that saves a few words only costs another read.
  const literal = sql`CASE WHEN length(${body}) <= 400 THEN ${body} ELSE COALESCE(NULLIF(${c('snippet')},''),left(${body},160)) END`
  // Historical enrichment copied beginnings into ai_summary. Only the actual writer's
  // explicit provenance can attest that the stored value is SARA's own summary.
  const summary = sql`NULLIF(btrim(${c('ai_summary')}),'')`
  const provenance = sql`${c('flags')}->'mail_content_preview'`
  const genuine = sql`(${summary} IS NOT NULL AND ${provenance}->>'source'='summary'
    AND ${provenance}->>'source_hash'=md5(COALESCE(NULLIF(${c('body_clean_text')},''),${c('body_text')},'')
      || chr(10) || COALESCE(${c('subject')},'')))`
  const preview = sql`CASE WHEN ${genuine} THEN ${summary} ELSE ${literal} END`
  const bodyLength = sql`CASE WHEN ${c('body_clean_text')} ~ '[^[:space:]]' THEN length(${c('body_clean_text')})
    WHEN ${c('body_text')} ~ '[^[:space:]]' THEN length(${c('body_text')}) END`
  return sql`${preview} AS preview,
    ${bodyLength} AS preview_of,
    COALESCE(${bodyLength} > COALESCE(length(${preview}), 0), FALSE) AS preview_cut,
    CASE WHEN ${genuine} THEN jsonb_build_object('input_chars',${provenance}->'input_chars',
      'total_chars',${provenance}->'total_chars','truncated',${provenance}->'truncated') END AS preview_input_coverage,
    CASE WHEN ${genuine} THEN 'summary' WHEN ${literal} IS NOT NULL THEN 'literal_beginning' ELSE 'none' END AS preview_src,
    CASE WHEN ${genuine} THEN NULL WHEN ${literal} IS NOT NULL THEN 'provider_or_stored_literal_beginning'
      ELSE 'no_stored_text_or_summary' END AS preview_reason,
    ${c('source_provider')} AS source_provider,
    ${metadata?.kind ?? emailMessageKindSql(alias)} AS message_kind,${metadata?.providerState ?? emailMessageProviderStateSql(alias)} AS provider_state,
    CASE WHEN ${metadata?.kind ?? emailMessageKindSql(alias)}='sent' AND ${c('sent_at')} IS NOT NULL THEN 'sent'
      WHEN ${c('received_at')} IS NOT NULL THEN 'received' WHEN ${c('sent_at')} IS NOT NULL THEN 'sent'
      ELSE 'ingested' END AS time_kind`
}

export function readEmailListPageHtml(
  db: Kysely<Database>,
  input: { tenantId: string; owner: NonNullable<ResolvedMailboxScope['owner']>; messageIds: string[]; draftView?: boolean }
) {
  return authorizedMessageRead<{ id: string; body_html: string | null }>(
    input,
    sql`em.id, em.body_html`
  ).execute(db)
}

export function textArray(values: string[]) {
  return values.length > 0
    ? sql`ARRAY[${sql.join(values.map((value) => sql`${value}`))}]::text[]`
    : sql`'{}'::text[]`
}

export function uuidArray(values: string[]) {
  return values.length > 0
    ? sql`ARRAY[${sql.join(values.map((value) => sql`${value}`))}]::uuid[]`
    : sql`'{}'::uuid[]`
}

export function buildWindowedCandidateQuery(
  input: EmailMailboxWindowSearchInput,
  candidates: RawBuilder<unknown>
): RawBuilder<EmailMailboxWindowSearchRow & { __candidate_at: Date | null }> {
  const sourceAccountIds = [...new Set(input.sourceAccountIds.filter(Boolean))]
  if (sourceAccountIds.length === 0) {
    throw new EmailMailboxScopeError(
      'Declared newest-message windows require at least one authorized mailbox; no email was read.'
    )
  }
  const sourceAccountIdsArray = sql`ARRAY[${sql.join(
    sourceAccountIds.map((id) => sql`${id}`)
  )}]::uuid[]`
  const senderAddresses = [...new Set((input.senderAddresses ?? []).filter(Boolean))]
  const senderAddressesArray =
    senderAddresses.length > 0
      ? sql`ARRAY[${sql.join(senderAddresses.map((address) => sql`${address}`))}]::text[]`
      : sql`NULL::text[]`

  return sql<EmailMailboxWindowSearchRow & { __candidate_at: Date | null }>`
        WITH requested_mailboxes AS MATERIALIZED (
          SELECT UNNEST(${sourceAccountIdsArray}) AS source_account_id
        ),
        mailbox_window_ids AS MATERIALIZED (
          SELECT
            requested.source_account_id,
            recent.message_id,
            recent.direction,
            recent.from_email_norm,
            recent.is_auto_generated,
            recent.effective_message_at
          FROM requested_mailboxes AS requested
          CROSS JOIN LATERAL (
            SELECT
              em.id AS message_id,
              ${emailMessageDirectionSql('em')} AS direction,
              em.from_email_norm,
              em.is_auto_generated,
              COALESCE(em.received_at, em.sent_at, em.ingested_at) AS effective_message_at
            FROM public.email_message AS em
            WHERE em.tenant_id = ${input.tenantId}::uuid
              AND ${mailboxReadSourcePredicate(
                {
                  tenantId: 'em.tenant_id',
                  ownerUserId: 'em.user_id',
                  sourceAccountId: 'em.source_account_id',
                },
                input.mailboxUserId
              )}
              AND em.source_account_id = requested.source_account_id
              AND ${emailMessageCorrespondencePredicate('em')}
              AND NOT EXISTS (
                SELECT 1
                FROM public.object_ref AS policy_ref
                WHERE policy_ref.tenant_id = ${input.tenantId}::uuid
                  AND policy_ref.object_type = 'email_message'
                  AND policy_ref.object_id = em.id
                  AND (policy_ref.no_ai_usage = TRUE OR policy_ref.deleted_at IS NOT NULL)
              )
            ORDER BY COALESCE(em.received_at, em.sent_at, em.ingested_at) DESC, em.id DESC
            LIMIT ${input.newestMessagesPerMailbox}
          ) AS recent
        ),
        mailbox_window AS MATERIALIZED (
          SELECT
            ids.*,
            ROW_NUMBER() OVER (
              PARTITION BY ids.source_account_id
              ORDER BY ids.effective_message_at DESC, ids.message_id DESC
            ) AS mailbox_position
          FROM mailbox_window_ids AS ids
          INNER JOIN public.email_message AS window_message
            ON window_message.tenant_id = ${input.tenantId}::uuid
            AND ${mailboxReadSourcePredicate(
              {
                tenantId: 'window_message.tenant_id',
                ownerUserId: 'window_message.user_id',
                sourceAccountId: 'window_message.source_account_id',
              },
              input.mailboxUserId
            )}
            AND window_message.source_account_id = ids.source_account_id
            AND window_message.id = ids.message_id
            AND window_message.deleted_at IS NULL
        ),
        matching_window AS MATERIALIZED (
          SELECT
            mailbox_window.message_id,
            source_account_id,
            mailbox_position,
            effective_message_at,
            candidate.sparse_score,candidate.hit_kinds
          FROM mailbox_window
          JOIN (${candidates}) candidate ON candidate.message_id=mailbox_window.message_id
          WHERE (${input.direction ?? 'all'} = 'all' OR direction = ${input.direction ?? 'all'})
            AND (NOT ${input.excludeAutoGenerated ?? false} OR is_auto_generated = FALSE)
            AND (
              ${senderAddressesArray} IS NULL
              OR cardinality(${senderAddressesArray}) = 0
              OR from_email_norm = ANY(${senderAddressesArray})
            )
        ),
        window_summary AS (
          SELECT
            ${sourceAccountIds.length}::INTEGER AS mailbox_count,
            COUNT(*)::INTEGER AS examined_message_count,
            MIN(effective_message_at) AS oldest_message_at,
            MAX(effective_message_at) AS newest_message_at,
            MD5(COALESCE(STRING_AGG(
              message_id::text,
              ',' ORDER BY source_account_id, mailbox_position
            ), '')) AS membership_digest
          FROM mailbox_window
        ),
        matching_summary AS (
          SELECT
            COUNT(*)::INTEGER AS matching_message_count,
            MD5(COALESCE(STRING_AGG(
              message_id::text,
              ',' ORDER BY sparse_score DESC, effective_message_at DESC, message_id DESC
            ), '')) AS matching_digest
          FROM matching_window
        ),
        candidate_page AS (
          SELECT message_id, sparse_score,hit_kinds, effective_message_at
          FROM matching_window
          ORDER BY sparse_score DESC, effective_message_at DESC, message_id DESC
        )
        SELECT
          candidate_page.message_id,
          candidate_page.effective_message_at AS __candidate_at,
          candidate_page.sparse_score,candidate_page.hit_kinds,
          window_summary.mailbox_count,
          window_summary.examined_message_count,
          matching_summary.matching_message_count,
          window_summary.oldest_message_at,
          window_summary.newest_message_at,
          window_summary.membership_digest,
          matching_summary.matching_digest
        FROM window_summary
        CROSS JOIN matching_summary
        LEFT JOIN candidate_page ON TRUE
        ORDER BY
          candidate_page.sparse_score DESC NULLS LAST,
          candidate_page.effective_message_at DESC NULLS LAST,
          candidate_page.message_id DESC NULLS LAST
      `
}

export async function loadCandidateRows(
  tenantId: string,
  candidates: SparseCandidateRef[],
  owner: ResolvedMailboxScope['owner'],
  hasAttachments?: boolean,
  requirePerson?: boolean,
  direction?: 'inbound' | 'outbound' | 'all',
  excludeAutoGenerated?: boolean
): Promise<EmailCandidateRow[]> {
  const messageIds = [...new Set(candidates.map((candidate) => candidate.message_id))]
  if (messageIds.length === 0) return []
  const rows: EmailCandidateRow[] = []
  for (const batchIds of chunksOf(messageIds, MAX_CANDIDATE_POOL)) {
    let query = resolveTenantConnection(tenantId)
      .selectFrom('email_message as em')
      .leftJoin('integration_account as ia', 'ia.id', 'em.source_account_id')
      .select([
        'em.id',
        'em.thread_id',
        'em.source_provider',
        'em.source_account_id',
        'ia.account_email',
        'em.from_email_norm',
        'em.from_name',
        'em.subject',
        'em.has_attachments',
        'em.is_auto_generated',
        'em.spam_state',
        'em.rspamd_score',
        'em.rspamd_required_score',
        'em.rspamd_action',
        'em.rspamd_scanned_at',
        'em.sent_at',
        'em.received_at',
        'em.ingested_at',
        'em.updated_at',
      ])
      .select(emailMessageDirectionSql('em').as('direction'))
      .select(
        sql<EmailListPreview>`(SELECT row_to_json(preview_row) FROM (SELECT ${emailListPreviewProjection('em')}) AS preview_row)`.as(
          'content_preview'
        )
      )
      .where('em.tenant_id', '=', tenantId)
      .where('em.id', 'in', batchIds)
      .where(emailMessageCorrespondencePredicate('em'))
    if (direction && direction !== 'all')
      query = query.where(sql<boolean>`${emailMessageDirectionSql('em')}=${direction}`)
    // Recheck current mailbox owner, status and grant when hydrating candidate rows.
    // A captured account id alone must never preserve a revoked entitlement.
    if (owner) {
      query = query.where(messageOwnerPredicate(owner))
      if (hasAttachments !== undefined) {
        const presence = messageAttachmentPresence(tenantId, owner.userId)
        query = query.where(hasAttachments ? presence : sql<boolean>`NOT (${presence})`)
      }
    }
    if (excludeAutoGenerated) query = query.where('em.is_auto_generated', '=', false)
    if (requirePerson) {
      query = query.where(sql<boolean>`(
          EXISTS (SELECT 1 FROM public.email_contact_link link JOIN public.contact person
            ON person.id=link.contact_id AND person.tenant_id=link.tenant_id AND person.deleted_at IS NULL
            WHERE link.tenant_id=em.tenant_id AND link.email_message_id=em.id
              AND link.link_role=CASE WHEN ${emailMessageDirectionSql('em')}='outbound' THEN 'to' ELSE 'from' END
              AND NOT EXISTS (SELECT 1 FROM public.object_ref person_ref
                WHERE person_ref.tenant_id=person.tenant_id AND person_ref.object_type='contact'
                  AND person_ref.object_id=person.id AND (person_ref.no_ai_usage OR person_ref.deleted_at IS NOT NULL))
              AND ${connectorContactAiVisibilityPredicate({ tenantIdColumn: 'person.tenant_id', contactIdColumn: 'person.id' })})
          OR EXISTS (SELECT 1 FROM public.email_lane_d_result lane WHERE lane.tenant_id=em.tenant_id
            AND lane.email_id=em.id AND lane.decision_status='complete' AND lane.processed_at>=em.updated_at
            AND jsonb_typeof(lane.relationship_signals_json->'relationship_score')='number'
            AND (lane.relationship_signals_json->>'relationship_score')::numeric>0)
        )`)
    }
    rows.push(...((await query.execute()) as EmailCandidateRow[]))
  }
  return rows
}

export async function loadRawHeaders(
  tenantId: string,
  messageIds: string[]
): Promise<Map<string, unknown>> {
  const uniqueMessageIds = [...new Set(messageIds)]
  if (uniqueMessageIds.length === 0) return new Map()
  const rows = []
  for (const batchIds of chunksOf(uniqueMessageIds, MAX_CANDIDATE_POOL)) {
    rows.push(
      ...(await resolveTenantConnection(tenantId)
        .selectFrom('email_message')
        .where('tenant_id', '=', tenantId)
        .where(emailMessageCorrespondencePredicate('email_message'))
        .select(['id', 'raw_headers'])
        .where('id', 'in', batchIds)
        .where('deleted_at', 'is', null)
        .execute())
    )
  }
  return new Map(rows.map((row) => [row.id, row.raw_headers]))
}

export async function loadContactLinkAddresses(
  trx: Transaction<Database>,
  tenantId: string,
  contactId: string,
  owner: ResolvedMailboxScope['owner']
): Promise<string[]> {
  const candidates = sql<{ from_email_norm: string }>`(
      SELECT DISTINCT em.from_email_norm
      FROM public.email_contact_link ecl
      JOIN public.email_message em
        ON em.id = ecl.email_message_id AND em.tenant_id = ecl.tenant_id
      WHERE ecl.tenant_id = ${tenantId}::uuid
        AND ecl.contact_id = ANY(${uuidArray([contactId])})
        AND ecl.link_role = 'from'
        AND ${emailMessageCorrespondencePredicate('em')}
        AND NOT EXISTS(SELECT 1 FROM public.object_ref ref
          WHERE ref.tenant_id=em.tenant_id AND ref.object_type='email_message' AND ref.object_id=em.id
            AND(ref.no_ai_usage OR ref.deleted_at IS NOT NULL))
        AND em.from_email_norm IS NOT NULL
        ${owner ? sql`AND ${messageOwnerPredicate(owner)}` : sql``}
    )`
  const query = trx.selectFrom(candidates.as('contact_addresses')).selectAll()
  const rows: Array<{ from_email_norm: string }> = []
  let after: string | null = null
  do {
    const page = await keysetPage({ query, key: 'from_email_norm', after, size: 500 })
    rows.push(...page.rows)
    after = page.next
  } while (after)
  return rows
    .map((row) => normalizeEmailAddress(row.from_email_norm))
    .filter((address): address is string => Boolean(address))
}

export function authorizedMessageRead<Row>(
  input: {
    tenantId: string
    messageId?: string | RawBuilder<string>
    messageIds?: string[] | RawBuilder<string[]>
    /** Ids, or a query for them when the caller knows how to name the threads. */
    threadIds?: string[] | RawBuilder<string[]>
    owner: MessageOwner
    draftView?: boolean
    /** Whole imported-window scan: evaluate unchanged mailbox and AI policy sets once. */
    populationScan?: boolean
  },
  projection: RawBuilder<unknown>
): RawBuilder<Row> {
  // A correlated PK must be resolved before correspondence/policy predicates. Otherwise
  // the planner can choose the tenant-only coverage index once for every selected id.
  const source =
    input.messageId && typeof input.messageId !== 'string'
      ? sql`(SELECT point_mail.* FROM public.email_message point_mail
        WHERE point_mail.tenant_id=${input.tenantId}::uuid AND point_mail.id=${input.messageId}::uuid LIMIT 1)`
      : sql`public.email_message`
  const population = input.populationScan ? mailPopulationAccess(input.tenantId, input.owner) : null
  return sql<Row>`${population ? sql`WITH ${population.sets}` : sql``}
      SELECT ${projection}
      FROM ${source} em
      WHERE em.tenant_id = ${input.tenantId}::uuid
        AND ${
          input.messageId
            ? sql`em.id = ${input.messageId}::uuid`
            : input.messageIds !== undefined || input.threadIds !== undefined
              // Name only the selectors that were given. An empty one in the OR hides the index of
              // the other, and the whole mailbox is read for a few threads.
              ? sql`(${sql.join([
                ...(input.messageIds !== undefined ? [sql`em.id = ANY(${input.messageIds}::uuid[])`] : []),
                ...(input.threadIds !== undefined ? [sql`em.thread_id = ANY(${input.threadIds}::uuid[])`] : []),
              ], sql` OR `)})`
              : sql`TRUE`
        }
        AND ${
          population
            ? population.mailbox
            : messageOwnerPredicate(input.owner)
        }
        AND ${input.draftView ? sql`em.deleted_at IS NULL AND em.superseded_by_message_id IS NULL AND ${emailMessageProviderStateSql('em')} IS DISTINCT FROM 'deleted' AND ${emailMessageKindSql('em')} IN ('draft','sara_draft')` : population?.correspondence ?? emailMessageCorrespondencePredicate('em')}
        AND ${
          input.populationScan
            ? sql`TRUE`
            : sql`EXISTS (
          SELECT 1 FROM public.integration_account ia
          WHERE ia.id = em.source_account_id AND ia.tenant_id = em.tenant_id
            AND ia.user_id = em.user_id AND ${mailboxReadAccountPredicate('ia', input.owner.userId)}
        )`
        }
        AND ${
          population
            ? population.allowed
            : sql`NOT EXISTS (
          SELECT 1 FROM public.object_ref mr
          WHERE mr.tenant_id = em.tenant_id AND mr.object_type = 'email_message'
            AND mr.object_id = em.id
            AND (mr.no_ai_usage = TRUE OR mr.deleted_at IS NOT NULL)
        )`
        }
      ${input.messageId ? sql`LIMIT 1` : sql``}
    `
}
export function sparseCandidatePageQuery(
  input: { tenantId: string; excludeAutoGenerated?: boolean },
  relation: RawBuilder<unknown>
) {
  return sql<SparseCandidateRef & { __candidate_at: Date | null }>`
        SELECT candidate.message_id,candidate.sparse_score,candidate.hit_kinds,candidate.matched_terms,
          coalesce(em.received_at,em.sent_at,em.ingested_at) AS __candidate_at
        FROM (${relation}) candidate
        JOIN public.email_message em ON em.tenant_id=${input.tenantId}::uuid AND em.id=candidate.message_id
        WHERE em.tenant_id=${input.tenantId}::uuid
          AND (NOT ${input.excludeAutoGenerated ?? false} OR em.is_auto_generated=false)
      `
}

export function recencySenderIdsQuery(
  input: { tenantId: string },
  resolution: EmailIdentityResolution
) {
  return sql`recency_sender_ids AS MATERIALIZED (
            SELECT sender.id FROM public.email_message sender
            WHERE sender.tenant_id=${input.tenantId}::uuid AND sender.deleted_at IS NULL
              AND sender.from_email_norm=ANY(${textArray(resolution.addresses)})
            ${
              resolvedContactIds(resolution).length
                ? sql`UNION
            SELECT linked.email_message_id AS id FROM public.email_contact_link linked
            WHERE linked.tenant_id=${input.tenantId}::uuid
              AND linked.contact_id=ANY(${uuidArray(resolvedContactIds(resolution))})
              AND linked.link_role='from'`
                : sql``
            }
          )`
}

/** The mails that name one of these people in their header or are linked to their contact. A trigger writes every address of a
 * header to the correspondents. The participants of the threads name nothing more here: reading them under row security takes
 * every thread of the tenant from the disk, 16 s for one person after a pause. */
export function participantMessageIdsQuery(
  input: { tenantId: string },
  people: { addresses: string[]; contactIds: string[]; accountIds: string[] }
) {
  return sql`SELECT correspondent.message_id FROM public.email_message_correspondent_v1 correspondent
                WHERE correspondent.tenant_id=${input.tenantId}::uuid AND correspondent.address=ANY(${textArray(people.addresses)})
                  AND correspondent.user_id=ANY(ARRAY(SELECT mailbox.user_id FROM public.integration_account mailbox
                    WHERE mailbox.tenant_id=${input.tenantId}::uuid AND mailbox.id=ANY(${uuidArray(people.accountIds)})))
                ${people.contactIds.length ? sql`UNION SELECT linked.email_message_id FROM public.email_contact_link linked
                WHERE linked.tenant_id=${input.tenantId}::uuid AND linked.contact_id=ANY(${uuidArray(people.contactIds)})` : sql``}`
}

export function recencyParticipantIdsQuery(
  input: { tenantId: string },
  participantPredicate: RawBuilder<unknown>,
  /** Every address and contact the predicate asks for, and the mailboxes it may read. */
  people: { addresses: string[]; contactIds: string[]; accountIds: string[] }
) {
  return sql`recency_participant_ids AS MATERIALIZED (
            SELECT em.id FROM public.email_message em
            WHERE em.tenant_id=${input.tenantId}::uuid AND em.deleted_at IS NULL
              AND em.id = ANY(ARRAY(${participantMessageIdsQuery(input, people)}
                UNION SELECT recipient.message_id FROM public.email_message_recipient_v1 recipient
                WHERE recipient.tenant_id=${input.tenantId}::uuid AND recipient.address=ANY(${textArray(people.addresses)})
                -- This read also compares the raw header. An import of March 2026 left its normalized recipients empty.
                UNION SELECT threaded.id FROM public.thread_participant person
                JOIN public.email_message threaded ON threaded.thread_id=person.thread_id AND threaded.tenant_id=${input.tenantId}::uuid
                WHERE person.email_norm=ANY(${textArray(people.addresses)})))
              AND ${participantPredicate}
          )`
}

export function recencyPointSourceQuery(
  input: { tenantId: string },
  populationName: RawBuilder<unknown>,
  normalizedPageMetadata: boolean
) {
  return sql`${populationName} selected CROSS JOIN LATERAL (
            SELECT point_mail.* ${
              normalizedPageMetadata
                ? sql`,${emailMessageKindSql('point_mail')} AS read_kind,
              ${emailMessageProviderStateSql('point_mail')} AS read_provider_state`
                : sql``
            } FROM public.email_message point_mail
            WHERE point_mail.tenant_id=${input.tenantId}::uuid AND point_mail.id=selected.id LIMIT 1
          ) em`
}

export function recencyMessageSourceQuery() {
  return sql`public.email_message em`
}

export function recencyMessagePageQuery(parts: {
  input: Pick<EmailSenderRecencyInput, 'tenantId' | 'draftView' | 'orderBy' | 'dateBasis'>
  userId: string
  count: number
  pageCte: RawBuilder<unknown>
  sharedParticipantPopulation: RawBuilder<unknown> | boolean | null
  compactReplyThreads: boolean
  effectiveAt: RawBuilder<unknown>
  replyState: RawBuilder<unknown>
  pageDirection: RawBuilder<unknown>
  normalizedPageMetadata: boolean
  pageKind: RawBuilder<unknown>
  pageState: RawBuilder<unknown>
  contactSentRecipients: readonly string[] | undefined
  correspondence: RawBuilder<unknown>
  pageBeforeEvidence: boolean
  messageSource: RawBuilder<unknown>
  evidenceRead: RawBuilder<unknown>
  where: RawBuilder<unknown>
  order: RawBuilder<unknown>
}) {
  const {
    input,
    userId,
    count,
    pageCte,
    sharedParticipantPopulation,
    compactReplyThreads,
    effectiveAt,
    replyState,
    pageDirection,
    normalizedPageMetadata,
    pageKind,
    pageState,
    contactSentRecipients,
    correspondence,
    pageBeforeEvidence,
    messageSource,
    evidenceRead,
    where,
    order,
  } = parts
  return sql<
    SenderRecencyRow & {
      matched_total?: number
      assessed_reply_state?: EmailReplyState
      from_name?: string | null
      from_email_norm?: string | null
      direction?: 'inbound' | 'outbound' | null
      open_snippet?: string | null
      important?: boolean | null
      urgent?: boolean | null
      needs_decision?: boolean | null
      assessment_reason?: string | null
      assessment_due_at?: Date | string | null
      assessment_status?: 'complete' | 'unavailable' | null
    }
  >`
        ${pageCte}
        SELECT ${
          sharedParticipantPopulation
            ? sql`(SELECT count(*)::int FROM (
          SELECT 1 FROM recency_participant_population LIMIT ${EMAIL_COVERAGE_MATCH_CEILING}
        ) counted) AS matched_total,`
            : sql``
        } em.id, em.thread_id, em.subject,
        ${
          compactReplyThreads
            ? sql`${effectiveAt} AS effective_at, ${replyState} AS assessed_reply_state,
          em.source_provider,em.from_name,em.from_email_norm,${pageDirection} AS direction,
          left(COALESCE(NULLIF(em.snippet,''),NULLIF(em.ai_summary,''),NULLIF(em.body_clean_text,''),NULLIF(em.body_text,''),''),120) AS open_snippet,
          open_assessment.important,open_assessment.urgent,open_assessment.needs_decision,
          open_assessment.assessment_reason,open_assessment.assessment_due_at,open_assessment.assessment_status`
            : sql`em.from_email_norm, em.from_name, ${pageDirection} AS direction,
               em.sent_at,em.received_at,em.source_last_modified_at AS draft_saved_at,${emailListPreviewProjection('em', normalizedPageMetadata ? { kind: pageKind, providerState: pageState } : undefined)},
               ${messageAttachmentPresence(input.tenantId, userId)} AS has_attachments,
               ${input.dateBasis === 'ingested_at' ? sql`
                 to_char(em.ingested_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ingested_cursor_at,` : sql``}
               ${effectiveAt} AS effective_at, ${contactSentRecipients || input.draftView ? sql`NULL` : correspondence} AS correspondence,
               CASE WHEN em.raw->>'@odata.type' IN ('#microsoft.graph.eventMessage','#microsoft.graph.eventMessageRequest','#microsoft.graph.eventMessageResponse','#microsoft.graph.eventMessageCancellation')
                 OR em.raw ? 'meetingMessageType' THEN coalesce(em.raw->>'iCalUId',em.raw->'event'->>'iCalUId') END AS meeting_ical_uid`
        }
        FROM ${pageBeforeEvidence ? sql`recency_page em` : messageSource}
        ${
          compactReplyThreads
            ? sql`LEFT JOIN LATERAL (
          SELECT assessment.important,assessment.urgent,assessment.needs_decision,
            assessment.reason AS assessment_reason,assessment.due_at AS assessment_due_at,assessment.status AS assessment_status
          FROM public.object_ref current_ref
          JOIN public.email_message_assessment assessment
            ON assessment.tenant_id=current_ref.tenant_id AND assessment.email_message_id=em.id
              AND assessment.user_id=em.user_id AND assessment.source_hash=current_ref.source_hash
          WHERE current_ref.tenant_id=em.tenant_id AND current_ref.object_type='email_message'
            AND current_ref.object_id=em.id
          ORDER BY assessment.assessed_at DESC LIMIT 1
        ) open_assessment ON TRUE`
            : sql``
        }
        LEFT JOIN LATERAL (SELECT ${input.draftView ? sql`NULL::jsonb` : evidenceRead} AS value OFFSET 0) reply_evidence ON TRUE
        WHERE ${pageBeforeEvidence ? sql`TRUE` : where}
        ${order}
        LIMIT ${count + 1}
      `
}

export function matchedMessagePopulationQuery(where: RawBuilder<unknown>) {
  return sql`SELECT 1 FROM public.email_message em WHERE ${where}`
}

export function eligibleRankedMessagesQuery(
  effectiveAt: RawBuilder<unknown>,
  where: RawBuilder<unknown>
) {
  return sql`SELECT em.id AS source_id,'email_message'::text AS object_type,
      0::float8 AS lexical_score,${effectiveAt} AS occurred_at
      FROM public.email_message em WHERE ${where}`
}

export function lexicalMessageSourcesQuery(
  input: { tenantId: string },
  candidates: SparseCandidateRef[],
  exactQuery: RawBuilder<unknown>,
  owner: { userId: string; accountIds: string[] },
  /** Computes the score here, for a page whose candidates were found without loading any vector. */
  rankQuery?: RawBuilder<unknown>
) {
  const score = rankQuery ? sql`ts_rank_cd(em.search_vector,${rankQuery})::double precision` : sql`candidate.sparse_score`
  return sql`WITH word_candidates AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(candidates)}::jsonb)
        AS candidate(message_id uuid,sparse_score float8))
      SELECT candidate.message_id AS source_id,'email_message'::text AS object_type,
        ((CASE WHEN em.search_vector @@ ${exactQuery} THEN 2 ELSE 0 END)
          + GREATEST(${score},0)/(1+GREATEST(${score},0)))::float8 AS lexical_score
      FROM word_candidates candidate CROSS JOIN LATERAL (
        SELECT point_mail.* FROM public.email_message point_mail
        WHERE point_mail.tenant_id=${input.tenantId}::uuid AND point_mail.id=candidate.message_id LIMIT 1
      ) em
      WHERE ${emailMessageCorrespondencePredicate('em')} AND em.source_account_id=ANY(${uuidArray(owner.accountIds)})
`
}

export function rankedMessageHydrationQuery(parts: {
  input: { tenantId: string }
  owner: { userId: string; accountIds: string[] }
  where: RawBuilder<unknown>
  /** The mails of this page. Without them the whole mailbox is checked for eligibility. */
  selectedIds?: string[] | null
  hydrationIds: RawBuilder<unknown>
  effectiveAt: RawBuilder<unknown>
  replyState: RawBuilder<unknown>
  replyEvidence: RawBuilder<unknown>
  preparedNoiseLevel: RawBuilder<unknown>
  userId: string
  matchProjection: RawBuilder<unknown>
}) {
  const {
    input,
    owner,
    where,
    selectedIds,
    hydrationIds,
    effectiveAt,
    replyState,
    replyEvidence,
    preparedNoiseLevel,
    userId,
    matchProjection,
  } = parts
  return sql<Record<string, any>>`WITH eligible_ids AS MATERIALIZED (
        SELECT em.id FROM public.email_message em
        WHERE ${selectedIds ? sql`em.id = ANY(${selectedIds}::uuid[]) AND (${where})` : where}
      ), narrowed AS MATERIALIZED (${hydrationIds})
        SELECT native.* FROM narrowed selected CROSS JOIN LATERAL (SELECT native.* FROM (
        ${authorizedMessageRead(
          { tenantId: input.tenantId, owner: owner, messageId: sql<string>`selected.id` },
          sql`em.id,em.thread_id,em.subject,em.from_email_norm,em.from_name,${emailMessageDirectionSql('em')} AS direction,${emailListPreviewProjection('em')},
            em.sent_at,em.received_at,em.updated_at,em.body_hash,${effectiveAt} AS effective_at,
            em.is_auto_generated,
            em.spam_state,em.rspamd_score,em.rspamd_required_score,
            em.rspamd_action,em.rspamd_scanned_at,${replyState} AS reply_state,${replyEvidence} AS reply_evidence,${preparedNoiseLevel} AS prepared_noise_level,
            ${messageAttachmentPresence(input.tenantId, userId)} AS has_attachments${matchProjection}`
        )}
        ) native WHERE native.id=selected.id
        OFFSET 0) native
      `
}

export async function countRetrievableMessages(scope: TenantScope) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .where(emailMessageCorrespondencePredicate('email_message'))
    .select(({ fn }) => fn.countAll<string>().as('message_count'))
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
}

function resolvedContactIds(resolution: EmailIdentityResolution): string[] {
  return [
    ...new Set(
      resolution.per_selector.flatMap((selector) =>
        selector.person_ref ? [selector.person_ref.slice('person:'.length)] : []
      )
    ),
  ]
}

export function executeAuthorizedMessageRead<Row>(
  scope: TenantScope,
  input: Parameters<typeof authorizedMessageRead<Row>>[0],
  projection: RawBuilder<unknown>
) {
  return authorizedMessageRead<Row>(input, projection).execute(
    scope.trx ?? resolveTenantConnection(scope.tenantId)
  )
}

export function executeRankedMessageImportCoverageQuery(
  scope: TenantScope,
  ...args: Parameters<typeof rankedMessageImportCoverageQuery>
) {
  return rankedMessageImportCoverageQuery(...args).execute(
    scope.trx ?? resolveTenantConnection(scope.tenantId)
  )
}

export async function executeRankedMessageHydrationQuery(
  scope: TenantScope,
  ...args: Parameters<typeof rankedMessageHydrationQuery>
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const result = await rankedMessageHydrationQuery(...args).execute(db)
  // Noise classification is unchanged. Only already admitted outbound IDs load the
  // retained provider headers; population/list projections never contain them.
  const outboundIds = result.rows
    .filter((row) => row.direction === 'outbound')
    .map((row) => String(row.id))
  const headers = new Map<string, unknown>()
  for (const ids of chunksOf(outboundIds, 500)) {
    const details = await db
      .selectFrom('email_message')
      .where('tenant_id', '=', scope.tenantId)
      .select(['id', 'raw_headers'])
      .where('id', 'in', ids)
      .where(emailMessageCorrespondencePredicate('email_message'))
      .execute()
    for (const detail of details) headers.set(detail.id, detail.raw_headers)
  }
  return {
    ...result,
    rows: result.rows.map((row): Record<string, any> => ({
      ...row,
      noise_raw_headers:
        row.direction === 'outbound' ? (headers.get(String(row.id)) ?? null) : null,
    })),
  }
}

/** Preserve the public timestamp/id cursor and its probe row while using physical keyset pages. */
export async function executeRecencyMessagePageQuery(
  scope: TenantScope,
  parts: Parameters<typeof recencyMessagePageQuery>[0]
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const query = db.selectFrom(sql`(${recencyMessagePageQuery(parts)})`.as('recency_result')).selectAll()
  const direction = parts.input.orderBy === 'oldest_first' ? 'asc' : 'desc'
  const rows: Awaited<ReturnType<typeof query.execute>> = []
  let after: string | null = null
  do {
    const page = await keysetPage({
      query,
      key: [
        { column: 'effective_at', direction, nulls: direction === 'desc' ? 'first' : 'last' },
        { column: 'id', direction },
      ],
      after,
      size: Math.min(500, parts.count + 1 - rows.length),
    })
    rows.push(...page.rows)
    after = page.next
  } while (after && rows.length < parts.count + 1)
  return { rows, next: after }
}

/** A declared newest-N window remains the same population; exhaust every physical result page. */
export async function executeBuildWindowedCandidateQuery(
  scope: TenantScope,
  ...args: Parameters<typeof buildWindowedCandidateQuery>
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const query = db
    .selectFrom(sql`(${buildWindowedCandidateQuery(...args)})`.as('window_candidates'))
    .selectAll()
  const rows: EmailMailboxWindowSearchRow[] = []
  let after: string | null = null
  do {
    const page = await keysetPage({
      query,
      key: [
        { column: 'sparse_score', direction: 'desc' },
        { column: '__candidate_at', direction: 'desc' },
        { column: 'message_id', direction: 'desc' },
      ],
      after,
      size: 500,
    })
    rows.push(...page.rows.map(({ __candidate_at: _candidateAt, ...row }) => row))
    after = page.next
  } while (after)
  return { rows, next: after }
}

export async function executeSparseCandidatePageQuery(
  scope: TenantScope,
  input: {
    tenantId: string
    excludeAutoGenerated?: boolean
    candidateAfter?: string | null
    /** null reads the whole relation once; every page would run the complete search again. */
    candidateLimit: number | null
  },
  relation: RawBuilder<unknown>
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const query = db
    .selectFrom(sql<SparseCandidateRef & { __candidate_at: Date | null }>`(${sparseCandidatePageQuery(input, relation)})`.as('sparse_candidates'))
    .selectAll()
  if (input.candidateLimit === null) {
    const rows = await query
      .orderBy('sparse_score', order => order.desc().nullsFirst())
      .orderBy('__candidate_at', order => order.desc().nullsFirst())
      .orderBy('message_id', 'desc')
      .execute()
    return { rows: rows.map(({ __candidate_at: _candidateAt, ...row }) => row), next: null }
  }
  const page = await keysetPage({
    query,
    key: [
      { column: 'sparse_score', direction: 'desc', nulls: 'first' },
      { column: '__candidate_at', direction: 'desc', nulls: 'first' },
      { column: 'message_id', direction: 'desc' },
    ],
    after: input.candidateAfter,
    size: input.candidateLimit,
  })
  return { rows: page.rows.map(({ __candidate_at: _candidateAt, ...row }) => row), next: page.next }
}

export function executeHistoricalKnowledge(
  scope: TenantScope,
  input: HistoricalKnowledgeInput,
  retainedTerms?: string[]
) {
  return historicalKnowledgeStatement(input, retainedTerms).execute(
    scope.trx ?? resolveTenantConnection(scope.tenantId)
  )
}

/** Preserve an existing transaction; ordinary connections come from the tenant resolver. */
export function heartbeatEmailScope(tenantId: string, db: Kysely<Database>): TenantScope {
  return { tenantId, ...(db.isTransaction ? { trx: db as Transaction<Database> } : {}) }
}

export function readHeartbeatEmailMessage(scope: TenantScope, messageId: string) {
  return tenantSelect(scope, 'email_message')
    .selectAll()
    .where('id', '=', messageId)
    .executeTakeFirst()
}

export function readEnrichmentEmailMessage(scope: TenantScope, messageId: string) {
  return tenantSelect(scope, 'email_message')
    .selectAll()
    .select(emailMessageAiAllowedPredicate('email_message').as('ai_allowed'))
    .where('id', '=', messageId)
    .executeTakeFirst()
}

export function readSpamEmailMessage(scope: TenantScope, messageId: string) {
  return tenantSelect(scope, 'email_message')
    .selectAll()
    .select(emailMessageRawSql('email_message').as('raw'))
    .where('id', '=', messageId)
    .executeTakeFirst()
}

export function updateHeartbeatCorrespondence(
  scope: TenantScope,
  messageId: string,
  values: UpdateObjectExpression<Database, 'email_message'>,
  userId?: string
) {
  let query = tenantUpdate(scope, 'email_message')
    .set(values)
    .where(emailMessageCorrespondencePredicate('email_message'))
    .where('id', '=', messageId)
  if (userId !== undefined) query = query.where('user_id', '=', userId)
  return query.execute()
}

export async function claimSpamLeaseRepository(
  db: Kysely<Database>,
  tenantId: string,
  messageId: string,
  options: LeaseClaimOptions
): Promise<LeaseClaimResult> {
  db = db.isTransaction ? db : resolveTenantConnection(tenantId)
  const result = await sql<
    LeaseClaimSQLResult & {
      result: { claimed: boolean; lease_until: string | null; reason?: string }
    }
  >`
    SELECT heartbeat_claim_spam_lease(
      ${tenantId}::uuid,
      ${messageId}::uuid,
      ${options.worker_id},
      ${options.lease_duration_seconds}
    ) as result
    WHERE EXISTS (SELECT 1 FROM public.email_message message
      WHERE message.tenant_id=${tenantId}::uuid AND message.id=${messageId}::uuid
        AND ${emailMessageCorrespondencePredicate('message')})
    `.execute(db)

  const data = result.rows[0]?.result
  if (!data) {
    return { claimed: false, lease_until: null, reason: 'no_result' }
  }

  return {
    claimed: data.claimed,
    lease_until: data.lease_until ? new Date(data.lease_until) : null,
    reason: data.reason,
  }
}

export async function claimEnrichLeaseRepository(
  db: Kysely<Database>,
  tenantId: string,
  messageId: string,
  options: LeaseClaimOptions
): Promise<LeaseClaimResult> {
  db = db.isTransaction ? db : resolveTenantConnection(tenantId)
  const result = await sql<
    LeaseClaimSQLResult & {
      result: {
        claimed: boolean
        lease_until: string | null
        reason?: string
      }
    }
  >`
    SELECT heartbeat_claim_enrich_lease(
      ${tenantId}::uuid,
      ${messageId}::uuid,
      ${options.worker_id},
      ${options.lease_duration_seconds}
    ) as result
    WHERE EXISTS (SELECT 1 FROM public.email_message message
      WHERE message.tenant_id=${tenantId}::uuid AND message.id=${messageId}::uuid
        AND ${emailMessageCorrespondencePredicate('message')}
        AND ${emailMessageAiAllowedPredicate('message')})
    `.execute(db)

  const data = result.rows[0]?.result
  if (!data) {
    return { claimed: false, lease_until: null, reason: 'no_result' }
  }

  return {
    claimed: data.claimed,
    lease_until: data.lease_until ? new Date(data.lease_until) : null,
    reason: data.reason,
  }
}

export async function claimGateLeaseRepository(
  db: Kysely<Database>,
  tenantId: string,
  messageId: string,
  configHash: string,
  configVersion: string,
  options: LeaseClaimOptions
): Promise<LeaseClaimResult> {
  db = db.isTransaction ? db : resolveTenantConnection(tenantId)
  const result = await sql<
    LeaseClaimSQLResult & {
      result: { claimed: boolean; lease_until: string | null; reason?: string }
    }
  >`
    SELECT heartbeat_claim_gate_lease(
      ${tenantId}::uuid,
      ${messageId}::uuid,
      ${options.worker_id},
      ${configHash},
      ${configVersion},
      ${options.lease_duration_seconds}
    ) as result
    WHERE EXISTS (SELECT 1 FROM public.email_message message
      WHERE message.tenant_id=${tenantId}::uuid AND message.id=${messageId}::uuid
        AND ${emailMessageCorrespondencePredicate('message')})
  `.execute(db)

  const data = result.rows[0]?.result
  if (!data) {
    return { claimed: false, lease_until: null, reason: 'no_result' }
  }

  return {
    claimed: data.claimed,
    lease_until: data.lease_until ? new Date(data.lease_until) : null,
    reason: data.reason,
  }
}

export async function claimFeedLeaseRepository(
  db: Kysely<Database>,
  tenantId: string,
  messageId: string,
  options: LeaseClaimOptions
): Promise<LeaseClaimResult> {
  db = db.isTransaction ? db : resolveTenantConnection(tenantId)
  const result = await sql<
    LeaseClaimSQLResult & {
      result: { claimed: boolean; lease_until: string | null; reason?: string }
    }
  >`
    SELECT heartbeat_claim_feed_lease(
      ${tenantId}::uuid,
      ${messageId}::uuid,
      ${options.worker_id},
      ${options.lease_duration_seconds}
    ) as result
    WHERE EXISTS (SELECT 1 FROM public.email_message message
      WHERE message.tenant_id=${tenantId}::uuid AND message.id=${messageId}::uuid
        AND ${emailMessageCorrespondencePredicate('message')})
    `.execute(db)

  const data = result.rows[0]?.result
  if (!data) {
    return { claimed: false, lease_until: null, reason: 'no_result' }
  }

  return {
    claimed: data.claimed,
    lease_until: data.lease_until ? new Date(data.lease_until) : null,
    reason: data.reason,
  }
}

export async function clearUnstartedEmailLaneLeaseRepository(
  db: Kysely<Database>,
  tenantId: string,
  messageId: string,
  workerId: string,
  lane: 'spam' | 'gate' | 'enrich' | 'feed'
): Promise<void> {
  db = db.isTransaction ? db : resolveTenantConnection(tenantId)
  const state = lane === 'enrich' ? 'ai_processing_state' : `${lane}_state`
  await sql`UPDATE public.email_message SET
    ${sql.ref(`${lane}_lease_until`)} = NULL, ${sql.ref(`${lane}_lease_owner`)} = NULL,
    ${sql.ref(state)} = CASE WHEN ${sql.ref(state)}='processing' THEN 'pending' ELSE ${sql.ref(state)} END
    WHERE tenant_id=${tenantId}::uuid AND id=${messageId}::uuid
      AND ${sql.ref(`${lane}_lease_owner`)}=${workerId}`.execute(db)
}

interface LeaseClaimOptions {
  worker_id: string
  lease_duration_seconds: number
}
interface LeaseClaimResult {
  claimed: boolean
  lease_until: Date | null
  reason?: string
}
interface LeaseClaimSQLResult {
  heartbeat_claim_integration_lease: Record<string, unknown>
  heartbeat_claim_spam_lease: Record<string, unknown>
  heartbeat_claim_gate_lease: Record<string, unknown>
  heartbeat_claim_enrich_lease: Record<string, unknown>
  heartbeat_claim_feed_lease: Record<string, unknown>
}

type HeartbeatEmailOptions = LaneModuleOptions & { email_repository_tenant_id?: string }
interface RepositoryEmailDiscoveryContext {
  now: Date
  tenantGate: ReturnType<typeof readHeartbeatTenantRolloutGate>
  demoOwnerTenantId: string | null
  sourceCutoff: Date | undefined
  emailCanaryScope: ReturnType<typeof resolveHeartbeatEmailCanaryLaneDiscoveryScope>
  denied: boolean
}

export async function readHeartbeatEmailTenantIds(): Promise<string[]> {
  const ids: string[] = []
  let after: string | null = null
  do {
    const page = await listAgentSessionRecoveryTenantsPage({ after })
    ids.push(...page.rows.map((row) => row.id))
    after = page.next
  } while (after)
  return ids
}

function discoveryTenant(
  options: HeartbeatEmailOptions,
  context: RepositoryEmailDiscoveryContext
): string {
  const tenantId =
    options.email_repository_tenant_id ??
    options.email_message_scope?.tenant_id ??
    context.demoOwnerTenantId
  if (!tenantId) throw new Error('Email discovery requires an explicit tenant')
  return tenantId
}

export function buildEmailSpamDiscoveryQueryRepository(
  options: HeartbeatEmailOptions,
  context: RepositoryEmailDiscoveryContext
) {
  if (context.denied) return null
  const tenantId = discoveryTenant(options, context)
  const db = resolveTenantConnection(tenantId)
  const query = db
    .selectFrom('email_message')
    .where('tenant_id', '=', tenantId)
    .where(emailMessageCorrespondencePredicate('email_message'))
    .select(['tenant_id', 'id'])
    .where('deleted_at', 'is', null)
    .where('sync_state', '=', 'active')
    .where((eb) =>
      eb.or([
        eb('spam_state', '=', 'pending'),
        eb.and([eb('spam_state', '=', 'error'), eb('spam_next_retry_at', '<=', context.now)]),
      ])
    )
    .where((eb) =>
      eb.or([eb('spam_lease_until', 'is', null), eb('spam_lease_until', '<', context.now)])
    )
    .where((eb) =>
      heartbeatEmailCanaryDiscoveryPredicate(eb, context.tenantGate, context.emailCanaryScope)
    )
  const ownerScopedQuery = context.demoOwnerTenantId
    ? query.where('tenant_id', '=', context.demoOwnerTenantId)
    : query
  const cutoffScopedQuery = context.sourceCutoff
    ? ownerScopedQuery.where(originalMailArrivedAfter(context.sourceCutoff, 'email_message'))
    : ownerScopedQuery
  return options.email_message_scope
    ? cutoffScopedQuery
        .where('tenant_id', '=', options.email_message_scope.tenant_id)
        .where('id', '=', options.email_message_scope.message_id)
    : cutoffScopedQuery
}

export function buildEmailEnrichDiscoveryQueryRepository(
  options: HeartbeatEmailOptions,
  context: RepositoryEmailDiscoveryContext
) {
  if (context.denied) return null
  const tenantId = discoveryTenant(options, context)
  const db = resolveTenantConnection(tenantId)
  const query = db
    .selectFrom('email_message')
    .where('tenant_id', '=', tenantId)
    .where(emailMessageCorrespondencePredicate('email_message'))
    .select(['tenant_id', 'id'])
    .where('deleted_at', 'is', null)
    .where('sync_state', '=', 'active')
    .where('spam_state', '=', 'done')
    .where('gate_state', '=', 'done')
    .where(emailM7DiscoveryPredicate('email_message'))
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('email_qualification as eq')
          .select('eq.id')
          .whereRef('eq.tenant_id', '=', 'email_message.tenant_id')
          .whereRef('eq.email_id', '=', 'email_message.id')
          .where('eq.gate_decision', 'in', [...ENRICHMENT_KEEP_GATE_DECISIONS])
          .where(
            'eq.processed_at',
            '=',
            sql<Date>`(
          SELECT MAX(eq2.processed_at)
          FROM email_qualification eq2
          WHERE eq2.tenant_id = eq.tenant_id AND eq2.email_id = eq.email_id
        )`
          )
      )
    )
    .where((eb) =>
      eb.or([
        eb('ai_processing_state', '=', 'pending'),
        eb.and([
          eb('ai_processing_state', '=', 'failed'),
          eb('enrich_next_retry_at', '<=', context.now),
        ]),
      ])
    )
    .where((eb) =>
      eb.or([eb('enrich_lease_until', 'is', null), eb('enrich_lease_until', '<', context.now)])
    )
    .where((eb) =>
      heartbeatEmailCanaryDiscoveryPredicate(eb, context.tenantGate, context.emailCanaryScope)
    )
  const ownerScopedQuery = context.demoOwnerTenantId
    ? query.where('tenant_id', '=', context.demoOwnerTenantId)
    : query
  const cutoffScopedQuery = context.sourceCutoff
    ? ownerScopedQuery.where(originalMailArrivedAfter(context.sourceCutoff, 'email_message'))
    : ownerScopedQuery
  return options.email_message_scope
    ? cutoffScopedQuery
        .where('tenant_id', '=', options.email_message_scope.tenant_id)
        .where('id', '=', options.email_message_scope.message_id)
    : cutoffScopedQuery
}

function feedAdmissionPredicate(
  eb: ExpressionBuilder<Database, 'email_message'>,
  options: HeartbeatEmailOptions,
  context: RepositoryEmailDiscoveryContext
) {
  return eb.and([
    emailMessageCorrespondencePredicate('email_message'),
    eb('deleted_at', 'is', null),
    eb('sync_state', '=', sql.lit('active' as const)),
    eb('ai_processing_state', '=', sql.lit('completed' as const)),
    heartbeatEmailCanaryDiscoveryPredicate(eb, context.tenantGate, context.emailCanaryScope),
    ...(context.demoOwnerTenantId ? [eb('tenant_id', '=', context.demoOwnerTenantId)] : []),
    ...(context.sourceCutoff
      ? [originalMailArrivedAfter(context.sourceCutoff, 'email_message')]
      : []),
    ...(options.email_message_scope
      ? [
          eb('tenant_id', '=', options.email_message_scope.tenant_id),
          eb('id', '=', options.email_message_scope.message_id),
        ]
      : []),
  ])
}

export function buildFeedMaterializeDiscoveryQueryRepository(
  options: HeartbeatEmailOptions,
  context: RepositoryEmailDiscoveryContext
) {
  if (context.denied) return null
  const { now } = context
  const tenantId = discoveryTenant(options, context)
  return resolveTenantConnection(tenantId)
    .selectFrom('email_message')
    .where('tenant_id', '=', tenantId)
    .select(['tenant_id', 'id'])
    .where((eb) => feedAdmissionPredicate(eb, options, context))
    .where('feed_state', 'in', ['pending', 'error'])
    .where((eb) => eb.or([eb('feed_state', '<>', 'error'), eb('feed_next_retry_at', '<=', now)]))
    .where((eb) => eb.or([eb('feed_lease_until', 'is', null), eb('feed_lease_until', '<', now)]))
}

export function spamWithinAbandonedLeaseRecoveryWindowRepository() {
  return sql<boolean>`email_message.spam_lease_until >= COALESCE(
        now() - (
          NULLIF(
            COALESCE(
              (
                SELECT CASE
                  WHEN (recovery_window.value ->> 'abandoned_lease_recovery_days') ~ '^[0-9]+$'
                  THEN (recovery_window.value ->> 'abandoned_lease_recovery_days')::int
                END
                FROM user_settings AS recovery_window
                WHERE recovery_window.tenant_id = email_message.tenant_id
                  AND recovery_window.user_id = email_message.user_id
                  AND recovery_window.key = ${EMAIL_GATE_LANE_A_SETTINGS_KEY}
              ),
              ${DEFAULT_ABANDONED_SPAM_LEASE_RECOVERY_DAYS}
            ),
            0
          ) * interval '1 day'
        ),
        '-infinity'::timestamptz
      )`
}

export async function spamRequeueAbandonedProcessingMessagesRepository(
  options: HeartbeatEmailOptions,
  tenantGate: ReturnType<typeof readHeartbeatTenantRolloutGate>,
  emailCanaryScope: HeartbeatEmailCanaryDiscoveryScope,
  now: Date,
  demoOwnerTenantId: string | null,
  sourceCutoff: Date | undefined
): Promise<void> {
  const { batch_size, lease_duration_seconds } = options
  const tenantId =
    options.email_repository_tenant_id ??
    options.email_message_scope?.tenant_id ??
    demoOwnerTenantId
  if (!tenantId) throw new Error('Email recovery requires an explicit tenant')
  const db = resolveTenantConnection(tenantId)

  const abandonedBefore = new Date(
    now.getTime() - lease_duration_seconds * ABANDONED_SPAM_LEASE_GRACE_MULTIPLIER * 1000
  )

  const candidateQuery = db
    .selectFrom('email_message')
    .where('tenant_id', '=', tenantId)
    .where(emailMessageCorrespondencePredicate('email_message'))
    .select(['tenant_id', 'id'])
    .where('deleted_at', 'is', null)
    // Keep fixed recovery states visible at plan time. Binding them makes generic plans
    // scan the tenant's mailbox instead of using the discovery indexes.
    .where('sync_state', '=', sql.lit('active' as const))
    .where('spam_state', '=', sql.lit('processing' as const))
    // A NULL lease on a processing row is not evidence of abandonment — it is a row whose lease
    // was never stamped, and reclaiming it could race a live worker. `NULL < x` is NULL, so the
    // comparison already excludes it; this note exists so the exclusion is not later "fixed" by
    // someone reading it as an omission.
    .where('spam_lease_until', '<', abandonedBefore)
    .where(spamWithinAbandonedLeaseRecoveryWindowRepository())
    .where((eb) => heartbeatEmailCanaryDiscoveryPredicate(eb, tenantGate, emailCanaryScope))
    .orderBy('spam_lease_until', (ob) => ob.asc().nullsFirst())
  const ownerScopedCandidateQuery = demoOwnerTenantId
    ? candidateQuery.where('tenant_id', '=', demoOwnerTenantId)
    : candidateQuery
  const cutoffScopedCandidateQuery = sourceCutoff
    ? ownerScopedCandidateQuery.where(originalMailArrivedAfter(sourceCutoff, 'email_message'))
    : ownerScopedCandidateQuery
  const recoveryPage = await keysetPage({
    marker: 'email_heartbeat_spam_requeue_v1',
    query: db
      .selectFrom(
        cutoffScopedCandidateQuery.clearOrderBy().select('spam_lease_until').as('candidate')
      )
      .selectAll(),
    key: [{ column: 'spam_lease_until', nulls: 'first' }, 'id'],
    size: Math.min(500, batch_size),
  })
  const candidates = recoveryPage.rows

  if (candidates.length === 0) {
    return
  }

  const idsByTenant = new Map<string, string[]>()
  for (const row of candidates) {
    idsByTenant.set(row.tenant_id, [...(idsByTenant.get(row.tenant_id) ?? []), row.id])
  }

  for (const [tenantId, ids] of idsByTenant) {
    const updateQuery = db
      .updateTable('email_message')
      .where('tenant_id', '=', tenantId)
      .where(emailMessageCorrespondencePredicate('email_message'))
      .set({ spam_state: 'pending' })
      .where('id', 'in', ids)
      // Re-assert the full predicate inside the UPDATE. Between the SELECT and here a worker may
      // have taken the row; under READ COMMITTED this re-evaluates against the committed row and
      // matches nothing, so the sweep cannot steal a freshly-claimed message.
      .where('spam_state', '=', 'processing')
      .where('spam_lease_until', '<', abandonedBefore)
    const cutoffScopedUpdateQuery = sourceCutoff
      ? updateQuery.where(originalMailArrivedAfter(sourceCutoff, 'email_message'))
      : updateQuery
    await cutoffScopedUpdateQuery.execute()
  }
}

export async function feedRequeueAbandonedProcessingMessagesRepository(
  options: HeartbeatEmailOptions,
  context: RepositoryEmailDiscoveryContext
): Promise<void> {
  const { batch_size, lease_duration_seconds } = options
  const tenantId = discoveryTenant(options, context)
  if (!tenantId) throw new Error('Email recovery requires an explicit tenant')
  const db = resolveTenantConnection(tenantId)
  const abandonedBefore = new Date(context.now.getTime() - 3 * lease_duration_seconds * 1000)
  // No lookback fence: the measured backlog includes leases abandoned weeks ago.
  // Strict comparison excludes NULL and still-live leases.
  const abandoned = (eb: ExpressionBuilder<Database, 'email_message'>) =>
    eb.and([
      feedAdmissionPredicate(eb, options, context),
      eb('feed_state', '=', sql.lit('processing' as const)),
      eb('feed_lease_until', '<', abandonedBefore),
    ])
  const recoveryQuery = db
    .selectFrom('email_message')
    .where('tenant_id', '=', tenantId)
    .select(['tenant_id', 'id'])
    .where(abandoned)
    .orderBy('feed_lease_until', 'asc')

  const recoveryPage = await keysetPage({
    marker: 'email_heartbeat_feed_requeue_v1',
    query: db
      .selectFrom(recoveryQuery.clearOrderBy().select('feed_lease_until').as('candidate'))
      .selectAll(),
    key: [{ column: 'feed_lease_until', nulls: 'last' }, 'id'],
    size: Math.min(500, batch_size),
  })
  const candidates = recoveryPage.rows

  const idsByTenant = new Map<string, string[]>()
  for (const row of candidates) {
    idsByTenant.set(row.tenant_id, [...(idsByTenant.get(row.tenant_id) ?? []), row.id])
  }
  for (const [tenantId, ids] of idsByTenant) {
    await db
      .updateTable('email_message')
      .where('tenant_id', '=', tenantId)
      .set({ feed_state: 'pending' })
      .where('id', 'in', ids)
      // Recheck the full admission and stale lease after any concurrent claim.
      .where(abandoned)
      .execute()
  }
}

export function gateNotExcludedByProcessingLookbackRepository(
  eb: ExpressionBuilder<Database, 'email_message'>
) {
  return eb.or([
    sql<boolean>`EXISTS (
        SELECT 1 FROM public.email_index_release AS gate_release
        WHERE gate_release.tenant_id = email_message.tenant_id
          AND gate_release.user_id = email_message.user_id
          AND gate_release.email_message_id = email_message.id
      )`,
    eb.not(
      eb.exists(
        eb
          .selectFrom('user_settings as gate_lookback')
          .select('gate_lookback.id')
          .whereRef('gate_lookback.tenant_id', '=', 'email_message.tenant_id')
          .whereRef('gate_lookback.user_id', '=', 'email_message.user_id')
          .where('gate_lookback.key', '=', EMAIL_GATE_LANE_A_SETTINGS_KEY)
          .where(
            sql<boolean>`(gate_lookback.value ->> 'processing_lookback_days') ~ '^[1-9][0-9]*$'`
          )
          .where(
            sql<boolean>`email_message.received_at < now() - ((gate_lookback.value ->> 'processing_lookback_days')::int * interval '1 day')`
          )
      )
    ),
  ])
}

export function gateWithinAbandonedLeaseRecoveryWindowRepository() {
  return sql<boolean>`email_message.gate_lease_until >= COALESCE(
        now() - (
          NULLIF(
            COALESCE(
              (
                SELECT CASE
                  WHEN (recovery_window.value ->> 'abandoned_lease_recovery_days') ~ '^[0-9]+$'
                  THEN (recovery_window.value ->> 'abandoned_lease_recovery_days')::int
                END
                FROM user_settings AS recovery_window
                WHERE recovery_window.tenant_id = email_message.tenant_id
                  AND recovery_window.user_id = email_message.user_id
                  AND recovery_window.key = ${EMAIL_GATE_LANE_A_SETTINGS_KEY}
              ),
              ${DEFAULT_ABANDONED_LEASE_RECOVERY_DAYS}
            ),
            0
          ) * interval '1 day'
        ),
        '-infinity'::timestamptz
      )`
}

export function gateBuildDiscoveryQueryRepository(
  options: HeartbeatEmailOptions,
  retryLaneE: boolean,
  scope: RepositoryEmailDiscoveryContext,
  retryCandidates?: readonly LaneERetryCandidate[]
) {
  if (scope.denied) return null
  const tenantId = discoveryTenant(options, scope)
  const db = resolveTenantConnection(tenantId)
  const { now, tenantGate, demoOwnerTenantId, sourceCutoff, emailCanaryScope } = scope
  const query = db
    .selectFrom('email_message')
    .where('tenant_id', '=', tenantId)
    .where(emailMessageCorrespondencePredicate('email_message'))
    .select(['tenant_id', 'id'])
    .where('deleted_at', 'is', null)
    .where('sync_state', '=', 'active')
    .where(sql<boolean>`${emailMessageDirectionSql('email_message')}='inbound'`)
    .where('spam_state', '=', 'done')
    .where(
      retryLaneE
        ? emailGateLaneERetryPredicate('email_message')
        : sql<boolean>`NOT ${emailGatePreviouslyScreenedPredicate('email_message')}`
    )
    .$if(retryLaneE && !retryCandidates, (query) =>
      query.where(sql<boolean>`
        (email_message.tenant_id, email_message.id) IN (
          SELECT candidate_run.tenant_id, candidate_run.object_id
          FROM pipeline_run candidate_run
          WHERE candidate_run.tenant_id = ${tenantId}::uuid
            AND candidate_run.lane = 'email.gate'
            AND candidate_run.step_version = ${EMAIL_GATE_LANE_E_RETRY_VERSION}
            AND candidate_run.status IN ('running', 'error')
        )
      `)
    )
    .$if(retryLaneE && !!retryCandidates, (query) =>
      retryCandidates && retryCandidates.length > 0
        ? query
            .where('tenant_id', 'in', [...new Set(retryCandidates.map((c) => c.tenant_id))])
            .where('id', 'in', [...new Set(retryCandidates.map((c) => c.email_id))])
        : query.where(sql<boolean>`false`)
    )
    .where((eb) => eb.or([eb('gate_state', '!=', 'processing'), eb('gate_state', 'is', null)]))
    .where((eb) => eb.or([eb('gate_lease_until', 'is', null), eb('gate_lease_until', '<', now)]))
    .where((eb) => gateNotExcludedByProcessingLookbackRepository(eb))
    .where((eb) => heartbeatEmailCanaryDiscoveryPredicate(eb, tenantGate, emailCanaryScope))
  const ownerScopedQuery = demoOwnerTenantId
    ? query.where('tenant_id', '=', demoOwnerTenantId)
    : query
  const cutoffScopedQuery = sourceCutoff
    ? ownerScopedQuery.where(originalMailArrivedAfter(sourceCutoff, 'email_message'))
    : ownerScopedQuery
  return options.email_message_scope
    ? cutoffScopedQuery
        .where('tenant_id', '=', options.email_message_scope.tenant_id)
        .where('id', '=', options.email_message_scope.message_id)
    : cutoffScopedQuery
}

export async function listGateSemanticFailureCandidatesPage(
  options: HeartbeatEmailOptions,
  tenantGate: ReturnType<typeof readHeartbeatTenantRolloutGate>,
  emailCanaryScope: HeartbeatEmailCanaryDiscoveryScope,
  now: Date,
  demoOwnerTenantId: string | null,
  sourceCutoff: Date | undefined
) {
  const { batch_size } = options
  const tenantId =
    options.email_repository_tenant_id ??
    options.email_message_scope?.tenant_id ??
    demoOwnerTenantId
  if (!tenantId) throw new Error('Email recovery requires an explicit tenant')
  const db = resolveTenantConnection(tenantId)

  const candidateQuery = db
    .selectFrom('email_message')
    .where('tenant_id', '=', tenantId)
    .where(emailMessageCorrespondencePredicate('email_message'))
    .select(['tenant_id', 'id', 'user_id'])
    .where('deleted_at', 'is', null)
    .where('sync_state', '=', 'active')
    .where(sql<boolean>`${emailMessageDirectionSql('email_message')}='inbound'`)
    .where('spam_state', '=', 'done')
    // Only settled rows: pending/error rows are already re-walkable through the normal claim
    // branches, and rows under an active lease belong to their current worker.
    .where('gate_state', '=', 'done')
    .where(sql<boolean>`NOT ${emailGatePreviouslyScreenedPredicate('email_message')}`)
    .where((eb) => eb.or([eb('gate_lease_until', 'is', null), eb('gate_lease_until', '<', now)]))
    // The message's LATEST semantic row (Lane B upserts one row per lane_version; latest by
    // processed_at, same idiom as EmailGateLaneBService.getLatestSemanticRows) is a failure.
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('email_semantic as sem_retry')
          .select('sem_retry.id')
          .whereRef('sem_retry.tenant_id', '=', 'email_message.tenant_id')
          .whereRef('sem_retry.email_id', '=', 'email_message.id')
          .where(
            'sem_retry.semantic_status',
            'in',
            SEMANTIC_FAILURE_STATUSES.map((status) => sql.lit(status))
          )
          .where(
            sql<boolean>`sem_retry.processed_at = (
                SELECT MAX(sem_latest.processed_at)
                FROM email_semantic sem_latest
                WHERE sem_latest.tenant_id = sem_retry.tenant_id
                  AND sem_latest.email_id = sem_retry.email_id
              )`
          )
      )
    )
    .where((eb) => gateNotExcludedByProcessingLookbackRepository(eb))
    .where((eb) => heartbeatEmailCanaryDiscoveryPredicate(eb, tenantGate, emailCanaryScope))
    // Oldest-walked first: the drain works through the backlog gradually, and a row that just
    // failed again (fresh gate_processed_at) rotates to the back instead of monopolizing it.
    .orderBy('gate_processed_at', (ob) => ob.asc().nullsFirst())
  const ownerScopedCandidateQuery = demoOwnerTenantId
    ? // Recovery uses the same cohort OR branch, so retain the Demo owner fence here too.
      candidateQuery.where('tenant_id', '=', demoOwnerTenantId)
    : candidateQuery
  const cutoffScopedCandidateQuery = sourceCutoff
    ? ownerScopedCandidateQuery.where(originalMailArrivedAfter(sourceCutoff, 'email_message'))
    : ownerScopedCandidateQuery

  const recoveryPage = await keysetPage({
    marker: 'email_heartbeat_gate_semantic_failure_v1',
    query: db
      .selectFrom(
        cutoffScopedCandidateQuery.clearOrderBy().select('gate_processed_at').as('candidate')
      )
      .selectAll(),
    key: [{ column: 'gate_processed_at', nulls: 'first' }, 'id'],
    size: Math.min(500, batch_size),
  })
  return recoveryPage
}

export function reopenSemanticFailureGateMessages(
  scope: TenantScope,
  ids: string[],
  now: Date,
  sourceCutoff?: Date
) {
  let query = tenantUpdate(scope, 'email_message')
    .where(emailMessageCorrespondencePredicate('email_message'))
    .set({ gate_state: 'pending' })
    .where('id', 'in', ids)
    .where('gate_state', '=', 'done')
    .where((eb) => eb.or([eb('gate_lease_until', 'is', null), eb('gate_lease_until', '<', now)]))
  if (sourceCutoff) query = query.where(originalMailArrivedAfter(sourceCutoff, 'email_message'))
  return query.execute()
}

export async function gateRequeueAbandonedProcessingMessagesRepository(
  options: HeartbeatEmailOptions,
  tenantGate: ReturnType<typeof readHeartbeatTenantRolloutGate>,
  emailCanaryScope: HeartbeatEmailCanaryDiscoveryScope,
  now: Date,
  demoOwnerTenantId: string | null,
  sourceCutoff: Date | undefined,
  processingVersion: string
): Promise<void> {
  const { batch_size, lease_duration_seconds } = options
  const tenantId =
    options.email_repository_tenant_id ??
    options.email_message_scope?.tenant_id ??
    demoOwnerTenantId
  if (!tenantId) throw new Error('Email recovery requires an explicit tenant')
  const db = resolveTenantConnection(tenantId)

  // Only leases stale by several lease-lengths. `abandonedBefore` is computed from the same
  // clock as the rest of discovery so the sweep and the claim path cannot disagree about now.
  const abandonedBefore = new Date(
    now.getTime() - lease_duration_seconds * ABANDONED_GATE_LEASE_GRACE_MULTIPLIER * 1000
  )

  // A completed production run is a receipt for the whole workflow, including prepared-object
  // registration. A historical A/B result or processed timestamp alone is not sufficient.
  // Never settle over a later attempt: its unfinished work must remain visible.
  const completedAt = sql<Date | null>`(
      SELECT completed_gate.last_finished_at
      FROM ${pipelineRunHotAndArchiveSql()} completed_gate
      WHERE completed_gate.tenant_id = email_message.tenant_id
        AND completed_gate.object_id = email_message.id
        AND completed_gate.object_type = 'email_message'
        AND completed_gate.lane = 'email.gate'
        AND completed_gate.step_name = 'gate'
        AND completed_gate.step_version = ${processingVersion}
        AND completed_gate.status = 'success'
        AND completed_gate.last_finished_at IS NOT NULL
        AND NULLIF(completed_gate.metadata ->> 'config_hash', '') IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM ${pipelineRunHotAndArchiveSql()} newer_gate
          WHERE newer_gate.tenant_id = completed_gate.tenant_id
            AND newer_gate.object_id = completed_gate.object_id
            AND newer_gate.object_type = 'email_message'
            AND newer_gate.lane = 'email.gate'
            AND newer_gate.last_started_at > completed_gate.last_finished_at
        )
      ORDER BY completed_gate.last_finished_at DESC, completed_gate.id DESC
      LIMIT 1
    )`
  const recoverable = sql<boolean>`(
      NOT ${emailGatePreviouslyScreenedPredicate('email_message')}
      OR ${emailGateLaneERetryPredicate('email_message')}
      OR ${completedAt} IS NOT NULL
    )`

  const candidateQuery = db
    .selectFrom('email_message')
    .where('tenant_id', '=', tenantId)
    .where(emailMessageCorrespondencePredicate('email_message'))
    .select(['tenant_id', 'id'])
    .where('deleted_at', 'is', null)
    .where('sync_state', '=', 'active')
    .where(sql<boolean>`${emailMessageDirectionSql('email_message')}='inbound'`)
    .where('spam_state', '=', 'done')
    .where('gate_state', '=', sql.lit('processing' as const))
    .where(recoverable)
    // A NULL lease on a processing row is not evidence of abandonment — it is a row whose
    // lease was never stamped, and reclaiming it could race a live worker. Left alone
    // deliberately: `NULL < x` is NULL, so the comparison already excludes it, and this
    // comment exists so the exclusion is not "fixed" later by someone reading it as an omission.
    .where('gate_lease_until', '<', abandonedBefore)
    .where(gateWithinAbandonedLeaseRecoveryWindowRepository())
    .where((eb) => gateNotExcludedByProcessingLookbackRepository(eb))
    .where((eb) => heartbeatEmailCanaryDiscoveryPredicate(eb, tenantGate, emailCanaryScope))
    .orderBy('gate_processed_at', (ob) => ob.asc().nullsFirst())
  const ownerScopedCandidateQuery = demoOwnerTenantId
    ? // Recovery uses the same cohort OR branch, so retain the Demo owner fence here too.
      candidateQuery.where('tenant_id', '=', demoOwnerTenantId)
    : candidateQuery
  const cutoffScopedCandidateQuery = sourceCutoff
    ? ownerScopedCandidateQuery.where(originalMailArrivedAfter(sourceCutoff, 'email_message'))
    : ownerScopedCandidateQuery

  const recoveryPage = await keysetPage({
    marker: 'email_heartbeat_gate_requeue_v1',
    query: db
      .selectFrom(
        cutoffScopedCandidateQuery.clearOrderBy().select('gate_processed_at').as('candidate')
      )
      .selectAll(),
    key: [{ column: 'gate_processed_at', nulls: 'first' }, 'id'],
    size: Math.min(500, batch_size),
  })
  const candidates = recoveryPage.rows
  if (candidates.length === 0) {
    return
  }

  const idsByTenant = new Map<string, string[]>()
  for (const row of candidates) {
    idsByTenant.set(row.tenant_id, [...(idsByTenant.get(row.tenant_id) ?? []), row.id])
  }

  for (const [tenantId, ids] of idsByTenant) {
    const updateQuery = db
      .updateTable('email_message')
      .where('tenant_id', '=', tenantId)
      .where(emailMessageCorrespondencePredicate('email_message'))
      // Receipt settlement performs no screening or downstream effect again. Preserve the
      // actual completion time rather than claiming a fresh assessment happened now.
      .set({
        gate_state: sql<
          'done' | 'pending'
        >`CASE WHEN ${completedAt} IS NOT NULL THEN 'done' ELSE 'pending' END`,
        gate_processed_at: sql<Date | null>`COALESCE(email_message.gate_processed_at, ${completedAt})`,
        gate_lease_owner: null,
        gate_lease_until: null,
      })
      .where('id', 'in', ids)
      // Re-assert the full predicate inside the UPDATE. Between the SELECT and here a worker
      // may have taken the row; under READ COMMITTED this re-evaluates against the committed
      // row and matches nothing, so the sweep cannot steal a freshly-claimed message.
      .where('gate_state', '=', 'processing')
      .where(recoverable)
      .where('gate_lease_until', '<', abandonedBefore)
    const cutoffScopedUpdateQuery = sourceCutoff
      ? updateQuery.where(originalMailArrivedAfter(sourceCutoff, 'email_message'))
      : updateQuery
    await cutoffScopedUpdateQuery.execute()
  }
}

export function readTriageEmailDetail(scope: TenantScope, userId: string, messageId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .selectAll()

    .where('user_id', '=', userId)
    .where('id', '=', messageId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
}

export function readTriagePreviewEmail(scope: TenantScope, userId: string, messageId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .selectAll()

    .where('user_id', '=', userId)
    .where(emailMessageAiUsablePredicate('email_message'))
    .where(
      mailboxProcessingSourcePredicate({
          tenantId: 'email_message.tenant_id',
          ownerUserId: 'email_message.user_id',
          sourceAccountId: 'email_message.source_account_id',
        }, userId, true)
    )
    .where('id', '=', messageId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
}

export function writeTriagePreviewFlags(
  scope: TenantScope,
  userId: string,
  messageId: string,
  nextFlags: Record<string, unknown>
) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .updateTable('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .set({
      flags: nextFlags,
    })

    .where('user_id', '=', userId)
    .where('id', '=', messageId)
    .execute()
}

export async function listTriagePreviewEmailsPage(
  scope: TenantScope,
  userId: string,
  limit: number,
  after?: string | null
) {
  const query = (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .select([
      'id',
      'tenant_id',
      'user_id',
      'subject',
      'snippet',
      'body_text',
      'from_addr',
      'to_addrs',
      'cc_addrs',
      'flags',
      'spam_state',
      'rspamd_score',
      'rspamd_required_score',
      'rspamd_action',
      'rspamd_scanned_at',
      'ai_processing_state',
      'ai_summary',
      'ai_action_items',
      'received_at',
      'sent_at',
      'direction',
    ])

    .where('user_id', '=', userId)
    .where(emailMessageAiUsablePredicate('email_message'))
    .where(
      mailboxProcessingSourcePredicate({
          tenantId: 'email_message.tenant_id',
          ownerUserId: 'email_message.user_id',
          sourceAccountId: 'email_message.source_account_id',
        }, userId, true)
    )
    .where('deleted_at', 'is', null)
    .orderBy('received_at', 'desc')
    .orderBy('sent_at', 'desc')

  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const candidates = query.clearSelect().clearOrderBy().select(['id', 'received_at', 'sent_at'])
  const page = await keysetPage({
    query: db.selectFrom(candidates.as('candidate')).selectAll(),
    key: [
      { column: 'received_at', direction: 'desc', nulls: 'first' },
      { column: 'sent_at', direction: 'desc', nulls: 'first' },
      'id',
    ],
    size: limit,
    after,
  })
  const ids = page.rows.map((row) => row.id)
  const details = ids.length ? await query.clearOrderBy().where('id', 'in', ids).execute() : []
  const byId = new Map(details.map((row) => [row.id, row]))
  return { rows: ids.map((id) => byId.get(id)!).filter(Boolean), next: page.next }
}

export async function listCommunicationThreadEmailsPage(
  scope: TenantScope,
  reader: CommunicationReader,
  threadId: string,
  after?: string | null
) {
  const query = (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .select([
      'id',
      'direction',
      'subject_raw',
      'subject_normalized',
      'from_name',
      'from_email_norm',
      'body_clean_text',
      'sent_at',
      'received_at',
    ])

    .where('thread_id', '=', threadId)
    .where(readerMailPredicate(reader, 'email_message'))
    .where('deleted_at', 'is', null)
    .orderBy('sent_at', 'desc')
    .orderBy('received_at', 'desc')

  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const candidates = query.clearSelect().clearOrderBy().select(['id', 'sent_at', 'received_at'])
  const page = await keysetPage({
    query: db.selectFrom(candidates.as('candidate')).selectAll(),
    key: [
      { column: 'sent_at', direction: 'desc', nulls: 'first' },
      { column: 'received_at', direction: 'desc', nulls: 'first' },
      'id',
    ],
    size: 20,
    after,
  })
  const ids = page.rows.map((row) => row.id)
  const details = ids.length ? await query.clearOrderBy().where('id', 'in', ids).execute() : []
  const byId = new Map(details.map((row) => [row.id, row]))
  return { rows: ids.map((id) => byId.get(id)!).filter(Boolean), next: page.next }
}

export function countCommunicationEmails(scope: TenantScope, reader: CommunicationReader) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .select(({ fn }) => fn.count<string>('id').as('count'))
    .where(readerMailPredicate(reader, 'email_message'))
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
}

export function emailMessageContainerTenantPredicate(tenantId: string) {
  return sql`
    EXISTS (
      SELECT 1 FROM public.email_message em
      WHERE em.tenant_id::text = ${tenantId} AND em.id = t.email_message_id
    )
  `
}

export async function listDebugEmailRowsPage(
  scope: TenantScope,
  input: {
    userId: string
    includeDeleted: boolean
    includeBody: boolean
    includeRaw: boolean
    q: string | null
    offset: number
    size: number
    after?: string | null
  }
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const tenantId = scope.tenantId
  const { includeDeleted, includeBody, includeRaw, q } = input
  // The debug route carries the same mailbox boundary as the regular mail read path.
  // A scope that covers no mailbox reads nothing; the predicate refuses to build in that case.
  const mailbox = await resolveMailboxReadScope(db, { tenantId, userId: input.userId })
  const mailboxPredicate = mailbox.readable
    ? mailboxReadPredicate(mailbox, 'em')
    : sql<boolean>`FALSE`
  let countQuery = db
    .selectFrom('email_message as em')
    .where('em.tenant_id', '=', tenantId)
    .where(mailboxPredicate)
    .select(sql<number>`count(*)`.as('count'))

  let rowsQuery = db
    .selectFrom('email_message as em')
    .where('em.tenant_id', '=', tenantId)
    .where(mailboxPredicate)
    .leftJoin('email_thread as et', 'et.id', 'em.thread_id')
    .leftJoin('integration_account as ia', 'ia.id', 'em.source_account_id')
    .leftJoin('prepared_email_brief as peb', (join) =>
      join
        .onRef('peb.email_message_id', '=', 'em.id')
        .onRef('peb.tenant_id', '=', 'em.tenant_id')
        .onRef('peb.user_id', '=', 'em.user_id')
    )
    .leftJoin('prepared_feed_item as pfi', (join) =>
      join
        .onRef('pfi.source_id', '=', 'em.id')
        .onRef('pfi.tenant_id', '=', 'em.tenant_id')
        .onRef('pfi.user_id', '=', 'em.user_id')
        .on('pfi.source_type', '=', 'email_message')
    )
    .select([
      'em.id',
      'em.user_id',
      'em.thread_id',
      'em.source_provider',
      'em.source_account_id',
      'ia.account_email',
      'ia.account_label',
      'em.source_object_id',
      'em.message_id_header',
      'em.in_reply_to',
      'em.references',
      'em.from_addr',
      'em.to_addrs',
      'em.cc_addrs',
      'em.bcc_addrs',
      'em.reply_to_addrs',
      'em.subject',
      'em.snippet',
      'em.direction',
      'em.sent_at',
      'em.received_at',
      'em.ingested_at',
      'em.updated_at',
      'em.deleted_at',
      'em.sync_state',
      'em.ai_processing_state',
      'em.ai_summary',
      'em.ai_action_items',
      'em.ai_last_processed_at',
      'em.ai_error',
      'em.spam_state',
      'em.spam_lease_until',
      'em.spam_lease_owner',
      'em.spam_attempts',
      'em.spam_next_retry_at',
      'em.spam_error',
      'em.rspamd_score',
      'em.rspamd_required_score',
      'em.rspamd_action',
      'em.rspamd_symbols',
      'em.rspamd_scanned_at',
      'em.enrich_lease_until',
      'em.enrich_lease_owner',
      'em.enrich_attempts',
      'em.enrich_next_retry_at',
      'em.feed_state',
      'em.feed_materialized_at',
      'em.feed_lease_until',
      'em.feed_lease_owner',
      'em.feed_attempts',
      'em.feed_next_retry_at',
      'em.feed_error',
      'et.subject_norm as thread_subject_norm',
      'et.last_message_at as thread_last_message_at',
      'peb.priority_score as prepared_priority_score',
      'peb.priority_reasons as prepared_priority_reasons',
      'pfi.rank_score as prepared_rank_score',
      'pfi.urgency_score as prepared_urgency_score',
      'pfi.importance_score as prepared_importance_score',
      'pfi.trust_score as prepared_trust_score',
      'pfi.state as prepared_state',
      'pfi.prepared_at',
      'pfi.expires_at as prepared_expires_at',
      'pfi.reasons as prepared_reasons',
      'pfi.suggested_actions as prepared_suggested_actions',
    ])

  if (!includeDeleted) {
    countQuery = countQuery.where('em.deleted_at', 'is', null)
    rowsQuery = rowsQuery.where('em.deleted_at', 'is', null)
  }

  if (q) {
    const pattern = `%${q}%`
    countQuery = countQuery.where((eb) =>
      eb.or([
        eb('em.subject', 'ilike', pattern),
        eb('em.snippet', 'ilike', pattern),
        sql<boolean>`CAST(em.from_addr AS TEXT) ILIKE ${pattern}`,
        sql<boolean>`CAST(em.to_addrs AS TEXT) ILIKE ${pattern}`,
        sql<boolean>`CAST(em.flags AS TEXT) ILIKE ${pattern}`,
      ])
    )
    rowsQuery = rowsQuery.where((eb) =>
      eb.or([
        eb('em.subject', 'ilike', pattern),
        eb('em.snippet', 'ilike', pattern),
        sql<boolean>`CAST(em.from_addr AS TEXT) ILIKE ${pattern}`,
        sql<boolean>`CAST(em.to_addrs AS TEXT) ILIKE ${pattern}`,
        sql<boolean>`CAST(em.flags AS TEXT) ILIKE ${pattern}`,
      ])
    )
  }

  const candidateQuery = rowsQuery
    .orderBy('em.received_at', 'desc')
    .orderBy('em.ingested_at', 'desc')
    .orderBy('em.id')
    .offset(input.offset)
  const page = await keysetPage({
    query: db.selectFrom(candidateQuery.as('candidate')).selectAll(),
    key: [
      { column: 'received_at', direction: 'desc', nulls: 'first' },
      { column: 'ingested_at', direction: 'desc', nulls: 'first' },
      'id',
    ],
    size: input.size,
    after: input.after,
  })
  const ids = page.rows.map((row) => row.id)
  const payloads = ids.length
    ? await tenantSelect(scope, 'email_message')
        .select(['id', 'flags', 'raw_headers'])
        .select([
          sql<string>`LEFT(COALESCE(body_text, ''), 500)`.as('body_text_preview'),
          sql<number>`COALESCE(length(body_text), 0)`.as('body_text_length'),
          sql<number>`COALESCE(length(body_html), 0)`.as('body_html_length'),
        ])
        .$if(includeBody, (query) => query.select(['body_text', 'body_html']))
        .$if(includeRaw, (query) => query.select('raw'))
        .where('id', 'in', ids)
        .execute()
    : []
  const byId = new Map(payloads.map((row) => [row.id, row]))
  const rows = page.rows.map((row) => ({ ...row, ...byId.get(row.id) }))
  return { rows, next: page.next, count: await countQuery.executeTakeFirst() }
}

export function emailCoverageEligibleSql(tenantId: string, cutoff: string | null) {
  return sql`      SELECT m.id, ref.id AS object_ref_id, ref.source_hash, COALESCE(ref.owner_user_id,ref.creator_user_id) AS owner_user_id, COALESCE(m.body_hash,'legacy:' || m.updated_at::text) AS source_identity
      FROM email_message m LEFT JOIN object_ref ref ON ref.tenant_id=m.tenant_id
        AND ref.object_type='email_message' AND ref.object_id=m.id AND ref.deleted_at IS NULL
      LEFT JOIN LATERAL (SELECT p.action FROM email_sender_policy p
        WHERE p.tenant_id=m.tenant_id AND p.user_id=m.user_id AND p.sender_email_norm=m.from_email_norm AND p.is_active LIMIT 1) sender ON true
      LEFT JOIN LATERAL (SELECT p.action FROM email_sender_domain_policy p
        WHERE p.tenant_id=m.tenant_id AND p.user_id=m.user_id AND p.domain_norm=split_part(m.from_email_norm,'@',2) AND p.is_active LIMIT 1) domain ON true
      LEFT JOIN LATERAL (SELECT q.gate_decision FROM email_qualification q WHERE q.tenant_id=m.tenant_id AND q.email_id=m.id
        ORDER BY q.processed_at DESC,q.id DESC LIMIT 1) qualification ON true
      WHERE m.tenant_id=${tenantId}::uuid AND m.deleted_at IS NULL AND m.direction='inbound'
        AND m.received_at >= now() - interval '7 days'
        AND (${cutoff}::timestamptz IS NULL OR m.ingested_at > ${cutoff}::timestamptz)
        AND COALESCE(ref.no_ai_usage,false)=false
        AND COALESCE(sender.action,domain.action,'allow') <> 'deny'
        AND COALESCE(qualification.gate_decision,'keep_normal') NOT IN('drop','quarantine')
        AND COALESCE(m.rspamd_action,'') NOT IN ('reject','discard','soft reject','add header','rewrite subject')
        AND NOT (m.rspamd_score IS NOT NULL AND m.rspamd_required_score IS NOT NULL AND m.rspamd_score>=m.rspamd_required_score)
  `
}

export async function readEmailLaneRate(
  scope: TenantScope,
  lane: string,
  after: Date,
  sourceScope: import('kysely').RawBuilder<unknown>
) {
  return (
    await sql<{ arrivals: string | number; completed: string | number }>`SELECT
          (SELECT count(*) FROM pipeline_run p
            JOIN email_message ON email_message.tenant_id=p.tenant_id AND email_message.id=p.object_id
            WHERE p.tenant_id=${scope.tenantId}::uuid AND p.lane=${lane}
              AND p.created_at >= ${after} AND ${sourceScope}) AS arrivals,
          (SELECT count(*) FROM pipeline_run p
            JOIN email_message ON email_message.tenant_id=p.tenant_id AND email_message.id=p.object_id
            WHERE p.tenant_id=${scope.tenantId}::uuid AND p.lane=${lane}
              AND p.status='success' AND p.last_finished_at >= ${after}
              AND ${sourceScope}) AS completed`.execute(
      scope.trx ?? resolveTenantConnection(scope.tenantId)
    )
  ).rows[0]
}

export async function countStaleHeartbeatEmailLeases(
  scope: TenantScope,
  lane: 'spam' | 'gate' | 'enrich' | 'feed',
  staleBefore: Date,
  sourceCutoff?: Date | null
) {
  const state = lane === 'enrich' ? 'ai_processing_state' : (`${lane}_state` as const)
  return tenantSelect(scope, 'email_message')
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where('deleted_at', 'is', null)
    .where('sync_state', '=', 'active')
    .where(sql<boolean>`${sql.ref(state)} = 'processing'`)
    .where(sql<boolean>`${sql.ref(`${lane}_lease_until`)} is not null`)
    .where(sql<boolean>`${sql.ref(`${lane}_lease_until`)} < ${staleBefore}`)
    .$if(!!sourceCutoff, (query) => query.where('ingested_at', '>', sourceCutoff!))
    .executeTakeFirst()
}

export async function countStaleHeartbeatEmailLeasesForTenants(
  lane: 'spam' | 'gate' | 'enrich' | 'feed',
  staleBefore: Date,
  options: { sourceCutoff?: Date | null; tenantIds?: string[] }
) {
  let count = 0
  for (const tenantId of options.tenantIds ?? (await readHeartbeatEmailTenantIds())) {
    const row = await countStaleHeartbeatEmailLeases(
      { tenantId },
      lane,
      staleBefore,
      options.sourceCutoff
    )
    count += Number(row?.count ?? 0)
  }
  return { count }
}

export async function closePreCutoffGateCandidates(
  options: HeartbeatEmailOptions,
  scope: RepositoryEmailDiscoveryContext
) {
  const { demoOwnerTenantId, sourceCutoff, tenantGate, emailCanaryScope } = scope
  const owner = '00000000-0000-4000-8000-000000000001'
  if (!sourceCutoff || demoOwnerTenantId !== owner || discoveryTenant(options, scope) !== owner) return
  const db = resolveTenantConnection(owner)
  const beforeCutoff = sql<boolean>`COALESCE(email_message.received_at, email_message.sent_at) < ${sourceCutoff}
    AND NOT ${originalMailArrivedAfter(sourceCutoff, 'email_message')}`
  await db.with('pre_cutoff_candidates', () => db.selectFrom('email_message')
    .select(['tenant_id', 'id'])
    .where('tenant_id', '=', owner)
    .where('deleted_at', 'is', null)
    .where('sync_state', '=', 'active')
    .where('gate_state', '=', 'pending')
    .where(beforeCutoff)
    .where((eb) => heartbeatEmailCanaryDiscoveryPredicate(eb, tenantGate, emailCanaryScope))
    .orderBy('received_at', 'asc')
    .orderBy('id', 'asc')
    .limit(Math.min(options.batch_size, 200))
    .forUpdate().skipLocked())
    .updateTable('email_message')
    .set({
      gate_state: 'skipped',
      ai_processing_state: sql`CASE WHEN ai_processing_state = 'pending' THEN 'skipped' ELSE ai_processing_state END`,
      feed_state: sql`CASE WHEN feed_state = 'pending' THEN 'skipped' ELSE feed_state END`,
      flags: sql`COALESCE(flags, '{}'::jsonb) || jsonb_build_object(
        'triage_step_status', COALESCE(flags->'triage_step_status', '{}'::jsonb)
        || jsonb_build_object('skipped_reason', 'before_processing_cutoff', 'skipped_cutoff', ${sourceCutoff.toISOString()}::text))`,
    })
    .where('tenant_id', '=', owner)
    .where('deleted_at', 'is', null)
    .where('sync_state', '=', 'active')
    .where('gate_state', '=', 'pending')
    .where(beforeCutoff)
    .where((eb) => heartbeatEmailCanaryDiscoveryPredicate(eb, tenantGate, emailCanaryScope))
    .where((eb) => eb.exists(eb.selectFrom('pre_cutoff_candidates').select('id')
      .whereRef('pre_cutoff_candidates.tenant_id', '=', 'email_message.tenant_id')
      .whereRef('pre_cutoff_candidates.id', '=', 'email_message.id')))
    .execute()
}

export async function closeNonInboundGateCandidates(
  options: HeartbeatEmailOptions,
  scope: RepositoryEmailDiscoveryContext
) {
  const tenantId = discoveryTenant(options, scope)
  const db = resolveTenantConnection(tenantId)
  const { tenantGate, emailCanaryScope, demoOwnerTenantId, sourceCutoff } = scope
  const { batch_size } = options
  let candidates = db
    .selectFrom('email_message')
    .where('tenant_id', '=', tenantId)
    .select(['tenant_id', 'id'])
    .where('deleted_at', 'is', null)
    .where('sync_state', '=', 'active')
    .where('gate_state', '=', 'pending')
    .where(emailMessageKindSql('email_message'), '!=', 'received')
    .where((eb) => heartbeatEmailCanaryDiscoveryPredicate(eb, tenantGate, emailCanaryScope))
  if (demoOwnerTenantId) candidates = candidates.where('tenant_id', '=', demoOwnerTenantId)
  if (sourceCutoff)
    candidates = candidates.where(originalMailArrivedAfter(sourceCutoff, 'email_message'))
  await db
    .with('non_inbound_candidates', () =>
      candidates
        .orderBy('received_at', 'asc')
        .orderBy('id', 'asc')
        .limit(batch_size)
        .forUpdate()
        .skipLocked()
    )
    .updateTable('email_message')
    .where('tenant_id', '=', tenantId)
    .set({
      gate_state: 'skipped',
      ai_processing_state: 'skipped',
      feed_state: 'skipped',
      flags: sql`COALESCE(flags, '{}'::jsonb) || jsonb_build_object(
            'triage_step_status', COALESCE(flags->'triage_step_status', '{}'::jsonb)
              || jsonb_build_object('skipped_reason', 'non_inbound_message'))`,
    })
    .where('gate_state', '=', 'pending')
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('non_inbound_candidates')
          .select('id')
          .whereRef('non_inbound_candidates.tenant_id', '=', 'email_message.tenant_id')
          .whereRef('non_inbound_candidates.id', '=', 'email_message.id')
      )
    )
    .modifyEnd(sql`/* named_plan:email_heartbeat_close_non_inbound_v1 */`)
    .execute()
}

export function readGateClaimOwner(scope: TenantScope, messageId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .where(emailMessageCorrespondencePredicate('email_message'))
    .select(['user_id'])

    .where('id', '=', messageId)
    .where(
      sql<boolean>`(NOT ${emailGatePreviouslyScreenedPredicate('email_message')} OR ${emailGateLaneERetryPredicate('email_message')})`
    )
    .executeTakeFirst()
}

export function lockGateClaimMessage(scope: TenantScope, messageId: string, userId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .where(emailMessageCorrespondencePredicate('email_message'))
    .select('id')

    .where('id', '=', messageId)
    .where('user_id', '=', userId)
    .where(
      sql<boolean>`(NOT ${emailGatePreviouslyScreenedPredicate('email_message')} OR ${emailGateLaneERetryPredicate('email_message')})`
    )
    .forUpdate()
    .executeTakeFirst()
}

export function reopenGateRetryForClaim(scope: TenantScope, messageId: string) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .updateTable('email_message')
    .where('tenant_id', '=', scope.tenantId)
    .where(emailMessageCorrespondencePredicate('email_message'))
    .set({ gate_state: 'pending' })

    .where('id', '=', messageId)
    .where(emailGateLaneERetryPredicate('email_message'))
    .where((eb) => eb.or([eb('gate_state', '!=', 'processing'), eb('gate_state', 'is', null)]))
    .where((eb) =>
      eb.or([eb('gate_lease_until', 'is', null), eb('gate_lease_until', '<', new Date())])
    )
    .returning('id')
    .executeTakeFirst()
}

export function emailImportMessageCountsSql(tenantId: string, userId: string) {
  return sql`
            SELECT
              em.source_account_id,
              COUNT(*)::bigint AS email_messages_count
            FROM email_message em
            INNER JOIN active_accounts aa ON aa.id = em.source_account_id
            WHERE em.tenant_id::text = ${tenantId}
              AND em.user_id::text = ${userId}
              AND em.deleted_at IS NULL
            GROUP BY em.source_account_id
          `
}

export function emailImportLaneCountsSql(tenantId: string, userId: string) {
  return sql`
            SELECT
              em.source_account_id,
              COUNT(*) FILTER (WHERE em.spam_state = 'pending')::bigint AS spam_pending_count,
              COUNT(*) FILTER (WHERE em.spam_state = 'processing')::bigint AS spam_processing_count,
              COUNT(*) FILTER (WHERE em.spam_state = 'error')::bigint AS spam_failed_count,
              COUNT(*) FILTER (WHERE em.spam_state = 'done')::bigint AS spam_completed_count,
              COUNT(*) FILTER (
                WHERE em.spam_state = 'processing'
                  AND em.spam_lease_until IS NOT NULL
                  AND em.spam_lease_until < NOW()
              )::bigint AS spam_stale_count,
              COUNT(*) FILTER (WHERE em.gate_state = 'pending')::bigint AS gate_pending_count,
              COUNT(*) FILTER (WHERE em.gate_state = 'processing')::bigint AS gate_processing_count,
              COUNT(*) FILTER (WHERE em.gate_state = 'error')::bigint AS gate_failed_count,
              COUNT(*) FILTER (WHERE em.gate_state IN ('done', 'skipped'))::bigint AS gate_completed_count,
              COUNT(*) FILTER (
                WHERE em.gate_state = 'processing'
                  AND em.gate_lease_until IS NOT NULL
                  AND em.gate_lease_until < NOW()
              )::bigint AS gate_stale_count,
              COUNT(*) FILTER (WHERE em.ai_processing_state = 'pending')::bigint AS enrich_pending_count,
              COUNT(*) FILTER (WHERE em.ai_processing_state = 'processing')::bigint AS enrich_processing_count,
              COUNT(*) FILTER (WHERE em.ai_processing_state = 'failed')::bigint AS enrich_failed_count,
              COUNT(*) FILTER (WHERE em.ai_processing_state IN ('completed', 'skipped'))::bigint AS enrich_completed_count,
              COUNT(*) FILTER (
                WHERE em.ai_processing_state = 'processing'
                  AND em.enrich_lease_until IS NOT NULL
                  AND em.enrich_lease_until < NOW()
              )::bigint AS enrich_stale_count,
              COUNT(*) FILTER (WHERE em.feed_state = 'pending')::bigint AS feed_pending_count,
              COUNT(*) FILTER (WHERE em.feed_state = 'processing')::bigint AS feed_processing_count,
              COUNT(*) FILTER (WHERE em.feed_state = 'error')::bigint AS feed_failed_count,
              COUNT(*) FILTER (WHERE em.feed_state = 'done')::bigint AS feed_completed_count,
              COUNT(*) FILTER (
                WHERE em.feed_state = 'processing'
                  AND em.feed_lease_until IS NOT NULL
                  AND em.feed_lease_until < NOW()
              )::bigint AS feed_stale_count
            FROM email_message em
            INNER JOIN active_accounts aa ON aa.id = em.source_account_id
            WHERE em.tenant_id::text = ${tenantId}
              AND em.user_id::text = ${userId}
              AND em.deleted_at IS NULL
            GROUP BY em.source_account_id
          `
}

export function integrationAccountEmailCountSql(tenantId: string, userId: string) {
  return sql`(
                        SELECT COUNT(*)::bigint
                        FROM email_message em
                        WHERE em.tenant_id::text = ${tenantId}
                          AND em.user_id::text = ${userId}
                          AND em.source_account_id = ia.id
                          AND em.deleted_at IS NULL
                      )`
}

type RepositoryIntegrationRecentEmailRow = {
  id: string
  source_provider: string
  source_account_id: string
  account_label: string | null
  account_email: string | null
  thread_id: string | null
  thread_subject: string | null
  subject: string
  snippet: string | null
  direction: string | null
  from_addr: unknown
  to_addrs: unknown
  sent_at: Date | string | null
  received_at: Date | string | null
  sync_state: string
  attachment_count: string | number | bigint | null
}

export async function listIntegrationRecentEmailsPage(
  scope: TenantScope,
  userId: string,
  limit: number,
  hasAttachmentTable: boolean,
  after?: string | null
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const candidates = sql<
    RepositoryIntegrationRecentEmailRow & { __repo_sort: Date | string | null }
  >`(
              SELECT
                COALESCE(em.received_at, em.sent_at, em.ingested_at) AS __repo_sort,
                em.id::text AS id,
                em.source_provider::text AS source_provider,
                em.source_account_id::text AS source_account_id,
                ia.account_label,
                ia.account_email,
                em.thread_id::text AS thread_id,
                et.subject_norm AS thread_subject,
                em.subject,
                em.snippet,
                em.direction,
                em.from_addr,
                em.to_addrs,
                em.sent_at,
                em.received_at,
                em.sync_state::text AS sync_state,
                ${
                  hasAttachmentTable
                    ? sql`(
                        SELECT COUNT(*)::bigint
                        FROM email_attachment ea
                        WHERE ea.tenant_id = ${scope.tenantId}::uuid AND ea.email_message_id = em.id
                          AND ea.deleted_at IS NULL
                      )`
                    : sql`0::bigint`
                } AS attachment_count
              FROM email_message em
              LEFT JOIN email_thread et ON et.id = em.thread_id
              LEFT JOIN integration_account ia ON ia.id = em.source_account_id
              WHERE em.tenant_id::text = ${scope.tenantId}
                AND em.user_id::text = ${userId}
                AND em.deleted_at IS NULL
            )`
  const page = await keysetPage({
    query: db.selectFrom(candidates.as('candidate')).selectAll(),
    key: [{ column: '__repo_sort', direction: 'desc', nulls: 'first' }, 'id'],
    size: limit,
    after,
  })
  return { rows: page.rows.map(({ __repo_sort, ...row }) => row), next: page.next }
}

type RepositoryIntegrationRecentAttachmentRow = {
  id: string
  source_provider: string
  source_account_id: string
  account_label: string | null
  account_email: string | null
  email_message_id: string
  message_subject: string | null
  filename: string | null
  mime_type: string | null
  size_bytes: string | number | bigint | null
  dam_ingest_status: string
  sync_state: string
  created_at: Date | string | null
  ingested_at: Date | string | null
}

export async function listIntegrationRecentAttachmentsPage(
  scope: TenantScope,
  userId: string,
  limit: number,
  hasAttachmentTable: boolean,
  after?: string | null
) {
  const db = scope.trx ?? resolveTenantConnection(scope.tenantId)
  const candidates = sql<
    RepositoryIntegrationRecentAttachmentRow & { __repo_sort: Date | string | null }
  >`(
              SELECT
                COALESCE(ea.ingested_at, ea.created_at) AS __repo_sort,
                ea.id::text AS id,
                ea.source_provider::text AS source_provider,
                ea.source_account_id::text AS source_account_id,
                ia.account_label,
                ia.account_email,
                ea.email_message_id::text AS email_message_id,
                em.subject AS message_subject,
                ea.filename,
                ea.mime_type,
                ea.size_bytes,
                ea.dam_ingest_status::text AS dam_ingest_status,
                ea.sync_state::text AS sync_state,
                ea.created_at,
                ea.ingested_at
              FROM email_attachment ea
              LEFT JOIN email_message em ON em.tenant_id = ${scope.tenantId}::uuid AND em.id = ea.email_message_id
              LEFT JOIN integration_account ia ON ia.id = ea.source_account_id
              WHERE ea.tenant_id::text = ${scope.tenantId}
                AND ea.user_id::text = ${userId}
                AND ea.deleted_at IS NULL
            )`
  const page = await keysetPage({
    query: db.selectFrom(candidates.as('candidate')).selectAll(),
    key: [{ column: '__repo_sort', direction: 'desc', nulls: 'first' }, 'id'],
    size: limit,
    after,
  })
  return { rows: page.rows.map(({ __repo_sort, ...row }) => row), next: page.next }
}

export async function listHeartbeatSpamDiscoveryPage(
  options: HeartbeatEmailOptions,
  context: RepositoryEmailDiscoveryContext,
  page: { after?: string | null; size?: number } = {}
) {
  const query = buildEmailSpamDiscoveryQueryRepository(options, context)
  if (!query) return { rows: [], next: null }
  return keysetPage({ query, key: 'id', ...page, marker: 'email_heartbeat_spam_discovery_v1' })
}

export async function listHeartbeatEnrichDiscoveryPage(
  options: HeartbeatEmailOptions,
  context: RepositoryEmailDiscoveryContext,
  page: { after?: string | null; size?: number } = {}
) {
  const query = buildEmailEnrichDiscoveryQueryRepository(options, context)
  if (!query) return { rows: [], next: null }
  const candidates = query.select([
    sql<number>`case when ai_processing_state = 'pending' then 0 else 1 end`.as('__repo_priority'),
    sql<Date>`coalesce(received_at,ingested_at)`.as('__repo_arrived_at'),
  ])
  const db = resolveTenantConnection(discoveryTenant(options, context))
  const result = await keysetPage({
    query: db.selectFrom(candidates.as('candidate')).selectAll(),
    key: ['__repo_priority', '__repo_arrived_at', 'id'],
    ...page,
    marker: 'email_heartbeat_enrich_discovery_v1',
  })
  return {
    rows: result.rows.map(({ __repo_priority, __repo_arrived_at, ...row }) => row),
    next: result.next,
  }
}

export async function listHeartbeatFeedDiscoveryPage(
  options: HeartbeatEmailOptions,
  context: RepositoryEmailDiscoveryContext,
  page: { after?: string | null; size?: number } = {}
) {
  const query = buildFeedMaterializeDiscoveryQueryRepository(options, context)
  if (!query) return { rows: [], next: null }
  return keysetPage({ query, key: 'id', ...page, marker: 'email_heartbeat_feed_discovery_v1' })
}

export async function listHeartbeatGateDiscoveryPage(
  options: HeartbeatEmailOptions,
  context: RepositoryEmailDiscoveryContext,
  page: { after?: string | null; size?: number } = {},
  retryLaneE: boolean,
  retryCandidates?: readonly LaneERetryCandidate[]
) {
  const query = gateBuildDiscoveryQueryRepository(options, retryLaneE, context, retryCandidates)
  if (!query) return { rows: [], next: null }
  const candidates = query.select(['gate_processed_at', 'received_at'])
  const db = resolveTenantConnection(discoveryTenant(options, context))
  const result = await keysetPage({
    query: db.selectFrom(candidates.as('candidate')).selectAll(),
    key: [
      { column: 'gate_processed_at', nulls: 'first' },
      { column: 'received_at', direction: 'desc', nulls: 'first' },
      'id',
    ],
    ...page,
    marker: 'email_heartbeat_gate_discovery_v1',
  })
  return {
    rows: result.rows.map(({ gate_processed_at, received_at, ...row }) => row),
    next: result.next,
  }
}

const SYNC_EMAIL_PHYSICAL_COLUMNS = [
  'message_kind',
  'provider_state',
  'folder_role',
  'provider_flags',
  'superseded_by_message_id',
  'id',
  'tenant_id',
  'user_id',
  'thread_id',
  'source_provider',
  'source_account_id',
  'source_object_id',
  'provider_message_id',
  'provider_thread_id',
  'provider_conversation_id',
  'internet_message_id',
  'message_id_header',
  'in_reply_to',
  'references',
  'from_addr',
  'from_email_norm',
  'from_name',
  'to_addrs',
  'to_emails_norm',
  'cc_addrs',
  'cc_emails_norm',
  'bcc_addrs',
  'bcc_emails_norm',
  'reply_to_addrs',
  'subject_raw',
  'subject_normalized',
  'subject',
  'snippet',
  'body_text',
  'body_html',
  'body_clean_text',
  'body_hash',
  'has_attachments',
  'importance',
  'is_auto_generated',
  'signature_removed',
  'quoted_text_removed',
  'language',
  'search_vector',
  'sent_at',
  'received_at',
  'direction',
  'flags',
  'raw_headers',
  'source_etag',
  'source_last_modified_at',
  'ingested_at',
  'last_synced_at',
  'updated_at',
  'deleted_at',
  'sync_state',
  'raw',
  'ai_processing_state',
  'embedding_version',
  'ai_summary',
  'ai_action_items',
  'ai_last_processed_at',
  'ai_error',
  'spam_state',
  'spam_lease_until',
  'spam_lease_owner',
  'spam_attempts',
  'spam_next_retry_at',
  'spam_error',
  'rspamd_score',
  'rspamd_required_score',
  'rspamd_action',
  'rspamd_symbols',
  'rspamd_scanned_at',
  'enrich_lease_until',
  'enrich_lease_owner',
  'enrich_attempts',
  'enrich_next_retry_at',
  'gate_state',
  'gate_lease_until',
  'gate_lease_owner',
  'gate_attempts',
  'gate_next_retry_at',
  'gate_error',
  'gate_processed_at',
  'gate_config_hash',
  'gate_config_version',
  'feed_state',
  'feed_materialized_at',
  'feed_lease_until',
  'feed_lease_owner',
  'feed_attempts',
  'feed_next_retry_at',
  'feed_error',
] as const
const SYNC_COMMAND_DETAIL_COLUMNS = [
  'imap_locator',
  'id',
  'tenant_id',
  'user_id',
  'source_account_id',
  'message_id',
  'source_provider',
  'source_object_id',
  'request_id',
  'action',
  'desired_is_read',
  'params',
  'status',
  'attempt_count',
  'next_retry_at',
  'lease_owner',
  'lease_until',
  'last_error_code',
  'created_at',
  'updated_at',
  'completed_at',
] as const
const SYNC_EMAIL_COLUMNS = defineColumns('email_message', {
  list: [
    'id',
    'tenant_id',
    'user_id',
    'thread_id',
    'source_provider',
    'source_account_id',
    'source_object_id',
    'from_addr',
    'from_email_norm',
    'from_name',
    'to_addrs',
    'cc_addrs',
    'bcc_addrs',
    'reply_to_addrs',
    'subject',
    'snippet',
    'folder_role',
    'received_at',
    'sent_at',
    'ingested_at',
    'has_attachments',
    'direction',
    'message_kind',
    'provider_state',
    'ai_processing_state',
    'spam_state',
    'gate_state',
    'feed_state',
  ],
  detail: SYNC_EMAIL_PHYSICAL_COLUMNS,
})
const SYNC_EMAIL_DETAIL_COLUMNS = SYNC_EMAIL_COLUMNS.detail

type EmailRow = Selectable<Database['email_message']>
type MessageIdentity = { tenantId: string; messageId: string }
type SourceIdentity = {
  tenantId: string
  userId: string
  sourceAccountId: string
  provider: 'google' | 'microsoft' | 'imap' | 'sara' | 'mail_import'
}
export async function readPreviouslyScreenedMessage(input: MessageIdentity) {
  const db = resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', input.tenantId)
    .select('id')
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.messageId)
    .where(emailGatePreviouslyScreenedPredicate('email_message'))
    .executeTakeFirst()
}

export async function readLaneERetryMessage(input: MessageIdentity) {
  const db = resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', input.tenantId)
    .select('id')
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.messageId)
    .where(emailGateLaneERetryPredicate('email_message'))
    .executeTakeFirst()
}

export async function readProductionMessage(input: MessageIdentity) {
  const db = resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', input.tenantId)
    .select(SYNC_EMAIL_DETAIL_COLUMNS)
    .select(sql<string | null>`email_message.speaker_source_hash`.as('speaker_source_hash'))
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.messageId)
    .executeTakeFirst()
}

export async function readProductionMessageAfterSpam(input: MessageIdentity) {
  const db = resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', input.tenantId)
    .select(SYNC_EMAIL_DETAIL_COLUMNS)
    .select(sql<string | null>`email_message.speaker_source_hash`.as('speaker_source_hash'))
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.messageId)
    .executeTakeFirst()
}

export async function readImapAccountMessage(
  tenantId: string,
  userId: string,
  account: { id: string }
) {
  const db = resolveTenantConnection(tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', tenantId)
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .where('source_provider', '=', 'imap')
    .where('source_account_id', '=', account.id)
    .limit(1)
    .executeTakeFirst()
}

export async function readImapSourceMessage(
  tenantId: string,
  userId: string,
  account: { id: string },
  sourceObjectId: string
) {
  const db = resolveTenantConnection(tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', tenantId)
    .select(SYNC_EMAIL_DETAIL_COLUMNS)
    .select(sql<string | null>`email_message.speaker_source_hash`.as('speaker_source_hash'))
    .select(emailMessageRawSql('email_message').as('raw'))
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .where('source_provider', '=', 'imap')
    .where('source_account_id', '=', account.id)
    .where('source_object_id', '=', sourceObjectId)
    .executeTakeFirst()
}

export async function readMicrosoftSourceMessage(
  tenantId: string,
  userId: string,
  account: { id: string },
  sourceObjectId: string
) {
  const db = resolveTenantConnection(tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', tenantId)
    .select(SYNC_EMAIL_DETAIL_COLUMNS)
    .select(sql<string | null>`email_message.speaker_source_hash`.as('speaker_source_hash'))
    .select(emailMessageRawSql('email_message').as('raw'))
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .where('source_provider', '=', 'microsoft')
    .where('source_account_id', '=', account.id)
    .where('source_object_id', '=', sourceObjectId)
    .executeTakeFirst()
}

export async function readMicrosoftStoredMessage(
  tenantId: string,
  userId: string,
  account: { id: string },
  entry: { source_object_id: string }
) {
  const db = resolveTenantConnection(tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', tenantId)
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .where('source_account_id', '=', account.id)
    .where('source_provider', '=', 'microsoft')
    .where('source_object_id', '=', entry.source_object_id)
    .executeTakeFirst()
}

export async function readOldestAccountMessage(input: SourceIdentity) {
  const db = resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', input.tenantId)
    .select((eb) =>
      eb
        .fn<Date | null>('min', [
          sql`COALESCE("received_at", "sent_at", "ingested_at", "updated_at")` as any,
        ])
        .as('oldest_at')
    )
    .where('tenant_id', '=', input.tenantId)
    .where('user_id', '=', input.userId)
    .where('source_provider', '=', input.provider)
    .where('source_account_id', '=', input.sourceAccountId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
}

export async function readExistingSourceMessagesPage(
  input: SourceIdentity,
  chunk: string[],
  after?: string | null
) {
  const db = resolveTenantConnection(input.tenantId)
  const query = db
    .selectFrom('email_message')
    .where('tenant_id', '=', input.tenantId)
    .select(['source_object_id'])
    .where('tenant_id', '=', input.tenantId)
    .where('user_id', '=', input.userId)
    .where('source_provider', '=', input.provider)
    .where('source_account_id', '=', input.sourceAccountId)
    .where('source_object_id', 'in', chunk)
    .where('deleted_at', 'is', null)

  return keysetPage({ query: query, key: 'source_object_id', after })
}

export async function readGoogleSourceMessage(
  input: { tenantId: string; userId: string; account: { id: string } },
  message: { id?: string | null }
) {
  const db = resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', input.tenantId)
    .select(SYNC_EMAIL_DETAIL_COLUMNS)
    .select(sql<string | null>`email_message.speaker_source_hash`.as('speaker_source_hash'))
    .select(emailMessageRawSql('email_message').as('raw'))
    .where('tenant_id', '=', input.tenantId)
    .where('user_id', '=', input.userId)
    .where('source_provider', '=', 'google')
    .where('source_account_id', '=', input.account.id)
    .where('source_object_id', '=', String(message.id))
    .executeTakeFirst()
}

export async function lockTombstoneSourceMessage(
  input: SourceIdentity & { sourceObjectId: string },
  trx: Transaction<Database>
) {
  const db = trx ?? resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', input.tenantId)
    .select(['id', 'thread_id', 'subject', 'deleted_at'])
    .where('tenant_id', '=', input.tenantId)
    .where('user_id', '=', input.userId)
    .where('source_provider', '=', input.provider)
    .where('source_account_id', '=', input.sourceAccountId)
    .where('source_object_id', '=', input.sourceObjectId)
    .forUpdate()
    .executeTakeFirst()
}

export async function tombstoneSourceMessage(
  input: SourceIdentity,
  row: { id: string },
  deletedAt: Date,
  trx: Transaction<Database>
) {
  const db = trx ?? resolveTenantConnection(input.tenantId)
  return db
    .updateTable('email_message')
    .where('tenant_id', '=', input.tenantId)
    .set({
      deleted_at: deletedAt,
      provider_state: 'deleted',
      sync_state: 'tombstoned' as any,
      updated_at: new Date(),
    })
    .where('id', '=', row.id)
    .where('tenant_id', '=', input.tenantId)
    .where('user_id', '=', input.userId)
    .execute()
}

export async function supersedeDraftCopies(
  input: {
    tenantId: string
    userId: string
    sourceAccountId: string
    messageIdHeader: string | null
  },
  row: { id: string }
) {
  const db = resolveTenantConnection(input.tenantId)
  return db
    .updateTable('email_message')
    .where('tenant_id', '=', input.tenantId)
    .set({
      superseded_by_message_id: row.id,
      provider_state: 'deleted',
      deleted_at: sql`COALESCE(deleted_at, now())`,
    })
    .where('tenant_id', '=', input.tenantId)
    .where('user_id', '=', input.userId)
    .where('source_account_id', '=', input.sourceAccountId)
    .where('message_id_header', '=', input.messageIdHeader)
    .where('message_kind', 'in', ['draft', 'sara_draft'])
    .where('id', '!=', row.id)
    .where('superseded_by_message_id', 'is', null)
    .execute()
}

export async function readSentDraftSuccessor(
  input: {
    tenantId: string
    userId: string
    sourceAccountId: string
    messageIdHeader: string | null
  },
  row: { id: string }
) {
  const db = resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', input.tenantId)
    .select('id')
    .where('tenant_id', '=', input.tenantId)
    .where('user_id', '=', input.userId)
    .where('source_account_id', '=', input.sourceAccountId)
    .where('message_kind', '=', 'sent')
    .where('message_id_header', '=', input.messageIdHeader)
    .where('deleted_at', 'is', null)
    .where('superseded_by_message_id', 'is', null)
    .where('id', '!=', row.id)
    .orderBy('sent_at', 'desc')
    .orderBy('id', 'asc')
    .executeTakeFirst()
}

export async function supersedeSyncedDraft(
  input: { tenantId: string; userId: string; sourceAccountId: string },
  row: { id: string },
  sent: { id: string }
) {
  const db = resolveTenantConnection(input.tenantId)
  return db
    .updateTable('email_message')
    .where('tenant_id', '=', input.tenantId)
    .set({
      superseded_by_message_id: sent.id,
      provider_state: 'deleted',
      deleted_at: sql`COALESCE(deleted_at, now())`,
    })
    .where('tenant_id', '=', input.tenantId)
    .where('user_id', '=', input.userId)
    .where('source_account_id', '=', input.sourceAccountId)
    .where('id', '=', row.id)
    .execute()
}

export async function readAttachmentMessageIdentity(input: {
  tenantId: string
  userId: string
  sourceAccountId: string
  emailMessageId: string
}) {
  const db = resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_message as message')
    .where('message.tenant_id', '=', input.tenantId)
    .select('message.id')
    .where('message.tenant_id', '=', input.tenantId)
    .where('message.user_id', '=', input.userId)
    .where('message.source_account_id', '=', input.sourceAccountId)
    .where('message.id', '=', input.emailMessageId)
    .where(emailMessageCorrespondencePredicate('message'))
    .executeTakeFirst()
}
export async function readGateThreadContextPage(
  tenantId: string,
  message: Pick<EmailRow, 'thread_id'>,
  after?: string | null
) {
  const db = resolveTenantConnection(tenantId)
  const query = db
    .selectFrom('email_message')
    .where('tenant_id', '=', tenantId)
    .where(emailMessageCorrespondencePredicate('email_message'))
    .select(['id', 'direction', 'from_email_norm', 'received_at'])
    .where('tenant_id', '=', tenantId)
    .where('thread_id', '=', message.thread_id)
    .where('deleted_at', 'is', null)

  return keysetPage({ query: query, key: 'id', after })
}

export async function readGateQualificationMessage(input: MessageIdentity & { userId: string }) {
  const db = resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', input.tenantId)
    .where(emailMessageCorrespondencePredicate('email_message'))
    .select(SYNC_EMAIL_DETAIL_COLUMNS)
    .select(sql<string | null>`email_message.speaker_source_hash`.as('speaker_source_hash'))
    .select(emailMessageRawSql('email_message').as('raw'))
    .where('tenant_id', '=', input.tenantId)
    .where('user_id', '=', input.userId)
    .where('id', '=', input.messageId)
    .executeTakeFirst()
}

export async function countGateDuplicates(
  input: { tenantId: string },
  message: Pick<EmailRow, 'from_email_norm' | 'body_hash' | 'subject_normalized' | 'subject'>
) {
  const db = resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', input.tenantId)
    .where(emailMessageCorrespondencePredicate('email_message'))
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where('tenant_id', '=', input.tenantId)
    .where('deleted_at', 'is', null)
    .where('from_email_norm', '=', message.from_email_norm)
    .$if(Boolean(message.body_hash), (qb) =>
      qb.where('body_hash', '=', message.body_hash as string)
    )
    .$if(Boolean(message.subject_normalized), (qb) =>
      qb.where('subject_normalized', '=', message.subject_normalized as string)
    )
    .$if(!message.subject_normalized && Boolean(message.subject), (qb) =>
      qb.where('subject', '=', message.subject as string)
    )
    .executeTakeFirst()
}

export async function readGateMessageSource(input: MessageIdentity) {
  const db = resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', input.tenantId)
    .where(emailMessageCorrespondencePredicate('email_message'))
    .select(['source_provider', 'source_account_id'])
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.messageId)
    .executeTakeFirstOrThrow()
}

export async function replayGateSpamCheck(input: MessageIdentity & { userId: string }) {
  const db = resolveTenantConnection(input.tenantId)
  return db
    .updateTable('email_message')
    .where('tenant_id', '=', input.tenantId)
    .set({
      spam_state: 'pending',
      spam_lease_until: null,
      spam_lease_owner: null,
      spam_next_retry_at: null,
      spam_error: null,
      rspamd_score: null,
      rspamd_required_score: null,
      rspamd_action: null,
      rspamd_symbols: null,
      rspamd_scanned_at: null,
      gate_state: 'pending',
      gate_lease_until: null,
      gate_lease_owner: null,
      gate_next_retry_at: null,
      gate_error: null,
      gate_processed_at: null,
      gate_config_hash: null,
      gate_config_version: null,
      updated_at: new Date(),
    })
    .where('tenant_id', '=', input.tenantId)
    .where('user_id', '=', input.userId)
    .where('id', '=', input.messageId)
    .returning(['id', 'spam_state', 'gate_state'])
    .executeTakeFirst()
}

export async function readGateItemDetail(input: MessageIdentity & { userId: string }) {
  const db = resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', input.tenantId)
    .where(emailMessageCorrespondencePredicate('email_message'))
    .select(SYNC_EMAIL_DETAIL_COLUMNS)
    .select(sql<string | null>`email_message.speaker_source_hash`.as('speaker_source_hash'))
    .select(emailMessageRawSql('email_message').as('raw'))
    .where('tenant_id', '=', input.tenantId)
    .where('user_id', '=', input.userId)
    .where('id', '=', input.messageId)
    .executeTakeFirst()
}

export async function countGatePending(input: { tenantId: string }) {
  const db = resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', input.tenantId)
    .where(emailMessageCorrespondencePredicate('email_message'))
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where('tenant_id', '=', input.tenantId)
    .where(sql<boolean>`${emailMessageDirectionSql('email_message')}='inbound'`)
    .where('gate_state', '=', 'pending')
    .executeTakeFirst()
}

export async function countGateProcessing(input: { tenantId: string }) {
  const db = resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', input.tenantId)
    .where(emailMessageCorrespondencePredicate('email_message'))
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where('tenant_id', '=', input.tenantId)
    .where(sql<boolean>`${emailMessageDirectionSql('email_message')}='inbound'`)
    .where('gate_state', '=', 'processing')
    .executeTakeFirst()
}

export async function countGateError(input: { tenantId: string }) {
  const db = resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', input.tenantId)
    .where(emailMessageCorrespondencePredicate('email_message'))
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where('tenant_id', '=', input.tenantId)
    .where(sql<boolean>`${emailMessageDirectionSql('email_message')}='inbound'`)
    .where('gate_state', '=', 'error')
    .executeTakeFirst()
}

export async function countGateDone(input: { tenantId: string }) {
  const db = resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', input.tenantId)
    .where(emailMessageCorrespondencePredicate('email_message'))
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where('tenant_id', '=', input.tenantId)
    .where(sql<boolean>`${emailMessageDirectionSql('email_message')}='inbound'`)
    .where('gate_state', '=', 'done')
    .executeTakeFirst()
}

export async function readClassificationMessage(input: MessageIdentity & { userId: string }) {
  const db = resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', input.tenantId)
    .select(SYNC_EMAIL_DETAIL_COLUMNS)
    .select(sql<string | null>`email_message.speaker_source_hash`.as('speaker_source_hash'))
    .where('tenant_id', '=', input.tenantId)
    .where('user_id', '=', input.userId)
    .where('id', '=', input.messageId)
    .executeTakeFirst()
}

export async function readClassificationSender(input: MessageIdentity & { userId: string }) {
  const db = resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', input.tenantId)
    .select(['from_email_norm', 'from_addr'])
    .where('tenant_id', '=', input.tenantId)
    .where('user_id', '=', input.userId)
    .where('id', '=', input.messageId)
    .executeTakeFirstOrThrow()
}

export async function readClassificationDetail(input: MessageIdentity & { userId: string }) {
  const db = resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', input.tenantId)
    .select(SYNC_EMAIL_DETAIL_COLUMNS)
    .select(sql<string | null>`email_message.speaker_source_hash`.as('speaker_source_hash'))
    .where('tenant_id', '=', input.tenantId)
    .where('user_id', '=', input.userId)
    .where('id', '=', input.messageId)
    .executeTakeFirst()
}

export async function countClassificationPending(input: { tenantId: string }) {
  const db = resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', input.tenantId)
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where('tenant_id', '=', input.tenantId)
    .where('direction', '=', 'inbound')
    .where('gate_state', '=', 'pending')
    .executeTakeFirst()
}

export async function countClassificationProcessing(input: { tenantId: string }) {
  const db = resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', input.tenantId)
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where('tenant_id', '=', input.tenantId)
    .where('direction', '=', 'inbound')
    .where('gate_state', '=', 'processing')
    .executeTakeFirst()
}

export async function countClassificationError(input: { tenantId: string }) {
  const db = resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', input.tenantId)
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where('tenant_id', '=', input.tenantId)
    .where('direction', '=', 'inbound')
    .where('gate_state', '=', 'error')
    .executeTakeFirst()
}

export async function countClassificationDone(input: { tenantId: string }) {
  const db = resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', input.tenantId)
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where('tenant_id', '=', input.tenantId)
    .where('direction', '=', 'inbound')
    .where('gate_state', '=', 'done')
    .executeTakeFirst()
}
type CommandRow = Selectable<Database['email_action_command']>
type ActionIdentity = {
  tenantId: string
  userId: string
  accountId: string
  messageId?: string
  commandId?: string
  requestId?: string
}
type ImapLocator = { folder: string; uid: number; uidvalidity: string }
type LocatorUpdate = {
  sourceObjectId?: string
  locator?: ImapLocator
  params?: Record<string, unknown>
}
type FolderRole = 'inbox' | 'sent' | 'drafts' | 'trash' | 'spam' | 'archive' | 'other'
type ContainerResult = {
  flags: Record<string, unknown>
  raw?: Record<string, unknown>
  sourceObjectId?: string
  locator?: ImapLocator
  folderRole: string
  evidence: Record<string, unknown>
}
type CommandAction = 'set_read' | 'set_flag' | 'archive' | 'trash' | 'restore' | 'move' | 'label_add' | 'label_remove'
const COMMAND_LEASE_MS = 120_000
export async function readAdmittedTestCommand(
  command: Pick<CommandRow, 'id' | 'tenant_id' | 'user_id' | 'source_account_id' | 'message_id'> & {
    source_provider: string
  },
  trx?: Transaction<Database>
) {
  const db = trx ?? resolveTenantConnection(command.tenant_id)
  return db
    .selectFrom('integration_account as a')
    .where('a.tenant_id', '=', command.tenant_id)
    .innerJoin('email_message as m', (join) =>
      join
        .onRef('m.source_account_id', '=', 'a.id')
        .onRef('m.tenant_id', '=', 'a.tenant_id')
        .onRef('m.user_id', '=', 'a.user_id')
    )
    .select('m.id')
    .where('a.id', '=', command.source_account_id)
    .where('a.tenant_id', '=', command.tenant_id)
    .where('a.user_id', '=', command.user_id)
    .where(
      sql<boolean>`a.provider::text = ${command.source_provider} AND m.source_provider::text = ${command.source_provider}`
    )
    .where('a.status', '=', 'active')
    .where('a.deleted_at', 'is', null)
    .where('m.id', '=', command.message_id)
    .where('m.deleted_at', 'is', null)
    .where((eb) =>
      eb.or([eb('a.account_label', 'like', 'TEST%'), eb('m.subject', 'like', 'TEST%')])
    )
    .executeTakeFirst()
}

export async function readOwnerMessageState(input: ActionIdentity & { messageId: string }) {
  const db = resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_message as m')
    .where('m.tenant_id', '=', input.tenantId)
    .innerJoin('integration_account as a', (join) =>
      join
        .onRef('a.id', '=', 'm.source_account_id')
        .onRef('a.tenant_id', '=', 'm.tenant_id')
        .onRef('a.user_id', '=', 'm.user_id')
    )
    .select(['m.id', emailIsReadSql('m').as('is_read')])
    .where('a.deleted_at', 'is', null)
    .where('m.tenant_id', '=', input.tenantId)
    .where('m.user_id', '=', input.userId)
    .where('m.source_account_id', '=', input.accountId)
    .where('m.id', '=', input.messageId)
    .where('m.deleted_at', 'is', null)
    .where(emailMessageCorrespondencePredicate('m', { includeDeleted: true }))
    .executeTakeFirst()
}

export async function readLatestOwnerCommand(input: ActionIdentity & { messageId: string }) {
  const db = resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_action_command')
    .where('tenant_id', '=', input.tenantId)
    .select(['id', 'request_id', 'action', 'status', 'last_error_code', 'updated_at'])
    .where('tenant_id', '=', input.tenantId)
    .where('user_id', '=', input.userId)
    .where('source_account_id', '=', input.accountId)
    .where('message_id', '=', input.messageId)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst()
}

export async function readDueOwnerCommandsPage(
  tenantId: string,
  actor: { user_id: string },
  after?: string | null
) {
  const db = resolveTenantConnection(tenantId)
  const query = db
    .selectFrom('email_action_command')
    .where('tenant_id', '=', tenantId)
    .select(SYNC_COMMAND_DETAIL_COLUMNS)
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', actor.user_id)
    .where('status', 'in', ['queued', 'processing'])
    .where('next_retry_at', '<=', new Date())
    .where((eb) => eb.or([eb('lease_until', 'is', null), eb('lease_until', '<=', new Date())]))
    .orderBy('next_retry_at')
    .orderBy('created_at')
    .orderBy('id')

  return keysetPage({ query: query, key: ['next_retry_at', 'created_at', 'id'], after })
}

export async function lockDueOwnerCommand(
  input: ActionIdentity & { commandId: string },
  trx: Transaction<Database>
) {
  const db = trx ?? resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_action_command')
    .where('tenant_id', '=', input.tenantId)
    .select(SYNC_COMMAND_DETAIL_COLUMNS)
    .where('id', '=', input.commandId)
    .where('tenant_id', '=', input.tenantId)
    .where('user_id', '=', input.userId)
    .where('source_account_id', '=', input.accountId)
    .where('status', 'in', ['queued', 'processing'])
    .where('next_retry_at', '<=', new Date())
    .where((eb) => eb.or([eb('lease_until', 'is', null), eb('lease_until', '<=', new Date())]))
    .where(
      sql<boolean>`NOT EXISTS (
          SELECT 1 FROM email_action_command earlier
          WHERE earlier.tenant_id = email_action_command.tenant_id
            AND earlier.user_id = email_action_command.user_id
            AND earlier.message_id = email_action_command.message_id
            AND earlier.status IN ('queued','processing')
            AND (earlier.created_at, earlier.id) < (email_action_command.created_at, email_action_command.id)
        )`
    )
    .forUpdate()
    .skipLocked()
    .executeTakeFirst()
}

export async function exhaustOwnerCommand(
  input: ActionIdentity,
  row: CommandRow,
  trx: Transaction<Database>
) {
  const db = trx ?? resolveTenantConnection(input.tenantId)
  return db
    .updateTable('email_action_command')
    .where('tenant_id', '=', input.tenantId)
    .set({
      status: 'failed',
      lease_owner: null,
      lease_until: null,
      completed_at: new Date(),
      updated_at: new Date(),
      last_error_code: 'MAIL_ACTION_ATTEMPTS_EXHAUSTED',
    })
    .where('id', '=', row.id)
    .execute()
}

export async function claimOwnerCommand(
  input: ActionIdentity,
  row: CommandRow,
  leaseOwner: string,
  trx: Transaction<Database>
) {
  const db = trx ?? resolveTenantConnection(input.tenantId)
  return db
    .updateTable('email_action_command')
    .where('tenant_id', '=', input.tenantId)
    .set({
      status: 'processing',
      lease_owner: leaseOwner,
      lease_until: new Date(Date.now() + COMMAND_LEASE_MS),
      attempt_count: row.attempt_count + 1,
      updated_at: new Date(),
    })
    .where('id', '=', row.id)
    .returningAll()
    .executeTakeFirstOrThrow()
}

export async function renewOwnerCommand(
  input: ActionIdentity,
  command: CommandRow,
  leaseOwner: string
) {
  const db = resolveTenantConnection(input.tenantId)
  return db
    .updateTable('email_action_command')
    .where('tenant_id', '=', input.tenantId)
    .set({ lease_until: new Date(Date.now() + COMMAND_LEASE_MS) })
    .where('id', '=', command.id)
    .where('tenant_id', '=', input.tenantId)
    .where('user_id', '=', input.userId)
    .where('status', '=', 'processing')
    .where('lease_owner', '=', leaseOwner)
    .where('lease_until', '>', new Date())
    .returning('id')
    .executeTakeFirst()
}

export async function readCommandMessage(command: CommandRow) {
  const db = resolveTenantConnection(command.tenant_id)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', command.tenant_id)
    .select(['source_object_id', 'source_provider', 'raw', 'subject', 'folder_role'])
    .where('id', '=', command.message_id)
    .where('tenant_id', '=', command.tenant_id)
    .where('user_id', '=', command.user_id)
    .where('source_account_id', '=', command.source_account_id)
    .where('deleted_at', 'is', null)
    .where(
      emailMessageCorrespondencePredicate('email_message', {
        includeDeleted: command.action === 'restore',
      })
    )
    .executeTakeFirst()
}

export async function lockCheckpointMessage(command: CommandRow, trx: Transaction<Database>) {
  const db = trx ?? resolveTenantConnection(command.tenant_id)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', command.tenant_id)
    .select('id')
    .where('id', '=', command.message_id)
    .where('tenant_id', '=', command.tenant_id)
    .where('user_id', '=', command.user_id)
    .forUpdate()
    .executeTakeFirstOrThrow()
}

export async function checkpointOwnerCommand(
  command: CommandRow,
  nextParams: Record<string, unknown>,
  update: LocatorUpdate,
  leaseOwner: string,
  trx: Transaction<Database>
) {
  const db = trx ?? resolveTenantConnection(command.tenant_id)
  return db
    .updateTable('email_action_command')
    .where('tenant_id', '=', command.tenant_id)
    .set({
      params: nextParams,
      ...(update.sourceObjectId ? { source_object_id: update.sourceObjectId } : {}),
      ...(update.locator ? { imap_locator: update.locator } : {}),
      updated_at: new Date(),
    })
    .where('id', '=', command.id)
    .where('tenant_id', '=', command.tenant_id)
    .where('user_id', '=', command.user_id)
    .where('lease_owner', '=', leaseOwner)
    .where('status', '=', 'processing')
    .where('lease_until', '>', new Date())
    .returning('id')
    .executeTakeFirst()
}

export async function checkpointMessageIdentity(
  command: CommandRow,
  update: LocatorUpdate,
  previousObjectId: string,
  trx: Transaction<Database>
) {
  const db = trx ?? resolveTenantConnection(command.tenant_id)
  return db
    .updateTable('email_message')
    .where('tenant_id', '=', command.tenant_id)
    .set({
      ...(update.sourceObjectId
        ? { source_object_id: update.sourceObjectId, provider_message_id: update.sourceObjectId }
        : {}),
      ...(update.locator
        ? { raw: sql`coalesce(raw,'{}'::jsonb)||${JSON.stringify(update.locator)}::jsonb` }
        : {}),
      updated_at: new Date(),
    })
    .where('id', '=', command.message_id)
    .where('tenant_id', '=', command.tenant_id)
    .where('user_id', '=', command.user_id)
    .where('source_account_id', '=', command.source_account_id)
    .where('source_object_id', '=', previousObjectId)
    .returning('id')
    .executeTakeFirst()
}

export async function propagateQueuedMessageIdentity(
  command: CommandRow,
  update: LocatorUpdate,
  previousObjectId: string,
  trx: Transaction<Database>
) {
  const db = trx ?? resolveTenantConnection(command.tenant_id)
  return db
    .updateTable('email_action_command')
    .where('tenant_id', '=', command.tenant_id)
    .set({
      ...(update.sourceObjectId ? { source_object_id: update.sourceObjectId } : {}),
      ...(update.locator ? { imap_locator: update.locator } : {}),
    })
    .where('tenant_id', '=', command.tenant_id)
    .where('user_id', '=', command.user_id)
    .where('message_id', '=', command.message_id)
    .where('source_object_id', '=', previousObjectId)
    .where('status', '=', 'queued')
    .execute()
}

export async function readPreviousContainerCommand(command: CommandRow) {
  const db = resolveTenantConnection(command.tenant_id)
  return db
    .selectFrom('email_action_command')
    .where('tenant_id', '=', command.tenant_id)
    .select('params')
    .where('tenant_id', '=', command.tenant_id)
    .where('user_id', '=', command.user_id)
    .where('source_account_id', '=', command.source_account_id)
    .where('message_id', '=', command.message_id)
    .where('action', 'in', ['archive', 'trash'])
    .where('status', '=', 'succeeded')
    .where(sql<boolean>`(created_at,id) < (${command.created_at},${command.id}::uuid)`)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .executeTakeFirst()
}

export async function lockSettlementMessage(command: CommandRow, trx: Transaction<Database>) {
  const db = trx ?? resolveTenantConnection(command.tenant_id)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', command.tenant_id)
    .select('id')
    .where('id', '=', command.message_id)
    .where('tenant_id', '=', command.tenant_id)
    .where('user_id', '=', command.user_id)
    .forUpdate()
    .executeTakeFirstOrThrow()
}

export async function settleOwnerCommand(
  command: CommandRow,
  leaseOwner: string,
  trx: Transaction<Database>
) {
  const db = trx ?? resolveTenantConnection(command.tenant_id)
  return db
    .updateTable('email_action_command')
    .where('tenant_id', '=', command.tenant_id)
    .set({
      status: 'succeeded',
      completed_at: new Date(),
      updated_at: new Date(),
      lease_owner: null,
      lease_until: null,
      last_error_code: null,
    })
    .where('id', '=', command.id)
    .where('tenant_id', '=', command.tenant_id)
    .where('user_id', '=', command.user_id)
    .where('status', '=', 'processing')
    .where('lease_owner', '=', leaseOwner)
    .where('lease_until', '>', new Date())
    .returning('id')
    .executeTakeFirst()
}

export async function settleOwnerMessage(
  command: CommandRow,
  containerObservation: { result: ContainerResult | null },
  patch: Record<string, unknown>,
  trx: Transaction<Database>
) {
  const db = trx ?? resolveTenantConnection(command.tenant_id)
  return db
    .updateTable('email_message')
    .where('tenant_id', '=', command.tenant_id)
    .set({
      ...(containerObservation.result
        ? {
            folder_role: containerObservation.result.folderRole as FolderRole,
            provider_state:
              containerObservation.result.folderRole === 'trash'
                ? ('deleted' as const)
                : ('active' as const),
            ...(containerObservation.result.raw
              ? {
                  raw: sql`coalesce(raw,'{}'::jsonb)||${JSON.stringify(containerObservation.result.raw)}::jsonb`,
                }
              : {}),
          }
        : {}),
      flags: sql`coalesce(flags,'{}'::jsonb)||${JSON.stringify(patch)}::jsonb`,
      provider_flags: sql`coalesce(provider_flags,'{}'::jsonb)||${JSON.stringify(patch)}::jsonb`,
      updated_at: new Date(),
    })
    .where('id', '=', command.message_id)
    .where('tenant_id', '=', command.tenant_id)
    .where('user_id', '=', command.user_id)
    .where('source_account_id', '=', command.source_account_id)
    .where('source_object_id', '=', command.source_object_id)
    .where('deleted_at', 'is', null)
    .returning('id')
    .executeTakeFirst()
}

export async function recordOwnerCommandFailure(
  command: CommandRow,
  status: 'queued' | 'failed',
  code: string,
  retry: boolean,
  leaseOwner: string
) {
  const db = resolveTenantConnection(command.tenant_id)
  return db
    .updateTable('email_action_command')
    .where('tenant_id', '=', command.tenant_id)
    .set({
      status,
      last_error_code: code,
      lease_owner: null,
      lease_until: null,
      updated_at: new Date(),
      completed_at: retry ? null : new Date(),
      next_retry_at: retry ? transientProviderNextRetryAt(command.attempt_count) : new Date(),
    })
    .where('id', '=', command.id)
    .where('tenant_id', '=', command.tenant_id)
    .where('user_id', '=', command.user_id)
    .where('status', '=', 'processing')
    .where('lease_owner', '=', leaseOwner)
    .where('lease_until', '>', new Date())
    .returning('id')
    .executeTakeFirst()
}

export async function lockOwnedActionMessage(
  input: ActionIdentity & { messageId: string },
  trx: Transaction<Database>
) {
  const db = trx ?? resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_message as m')
    .where('m.tenant_id', '=', input.tenantId)
    .innerJoin('integration_account as a', (join) =>
      join
        .onRef('a.id', '=', 'm.source_account_id')
        .onRef('a.tenant_id', '=', 'm.tenant_id')
        .onRef('a.user_id', '=', 'm.user_id')
    )
    .select([
      'm.id',
      'm.source_object_id',
      'm.source_provider',
      'm.raw',
      'm.flags',
      'm.folder_role',
      emailIsReadSql('m').as('is_read'),
      emailMessageProviderStateSql('m').as('provider_state'),
      emailFolderRoleSql('m').as('effective_folder_role'),
    ])
    .where('a.status', '=', 'active')
    .where('a.deleted_at', 'is', null)
    .where(sql<boolean>`a.provider::text = m.source_provider::text`)
    .where('m.tenant_id', '=', input.tenantId)
    .where('m.user_id', '=', input.userId)
    .where('m.source_account_id', '=', input.accountId)
    .where('m.id', '=', input.messageId)
    .where('m.deleted_at', 'is', null)
    .where(emailMessageCorrespondencePredicate('m', { includeDeleted: true }))
    .forUpdate('m')
    .executeTakeFirst()
}

export async function readOwnerCommandRequest(
  input: ActionIdentity & { requestId: string },
  trx: Transaction<Database>
) {
  const db = trx ?? resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_action_command')
    .where('tenant_id', '=', input.tenantId)
    .select('id')
    .where('tenant_id', '=', input.tenantId)
    .where('user_id', '=', input.userId)
    .where('request_id', '=', input.requestId)
    .executeTakeFirst()
}

export async function readRestoreOriginCommand(
  input: ActionIdentity & { messageId: string },
  trx: Transaction<Database>
) {
  const db = trx ?? resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_action_command')
    .where('tenant_id', '=', input.tenantId)
    .select('params')
    .where('tenant_id', '=', input.tenantId)
    .where('user_id', '=', input.userId)
    .where('source_account_id', '=', input.accountId)
    .where('message_id', '=', input.messageId)
    .where('action', 'in', ['archive', 'trash'])
    .where('status', 'in', ['queued', 'processing', 'succeeded'])
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .executeTakeFirst()
}

export async function insertOwnerCommand(
  input: ActionIdentity & { messageId: string; requestId: string },
  row: { source_provider: string; source_object_id: string },
  action: CommandAction,
  desired: boolean | undefined,
  params: Record<string, unknown>,
  locator: ImapLocator | null,
  missingLocator: boolean,
  trx: Transaction<Database>
) {
  const db = trx ?? resolveTenantConnection(input.tenantId)
  return db
    .insertInto('email_action_command')
    .values({
      id: randomUUID(),
      tenant_id: input.tenantId,
      user_id: input.userId,
      source_account_id: input.accountId,
      message_id: input.messageId,
      source_provider: row.source_provider as 'google' | 'microsoft' | 'imap',
      source_object_id: row.source_object_id,
      request_id: input.requestId,
      action,
      desired_is_read: action === 'set_read' ? desired! : null,
      params,
      imap_locator: locator,
      status: missingLocator ? 'failed' : 'queued',
      last_error_code: missingLocator ? 'IMAP_IDENTITY_UNAVAILABLE' : null,
      completed_at: missingLocator ? new Date() : null,
    })
    .onConflict((oc) => oc.columns(['tenant_id', 'user_id', 'request_id']).doNothing())
    .returningAll()
    .executeTakeFirst()
}

export async function readStoredOwnerCommand(
  input: ActionIdentity & { requestId: string },
  trx: Transaction<Database>
) {
  const db = trx ?? resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_action_command')
    .where('tenant_id', '=', input.tenantId)
    .select(SYNC_COMMAND_DETAIL_COLUMNS)
    .where('tenant_id', '=', input.tenantId)
    .where('user_id', '=', input.userId)
    .where('request_id', '=', input.requestId)
    .executeTakeFirstOrThrow()
}
function asJsonb(value: unknown) {
  return sql<any>`${JSON.stringify(value)}::jsonb`
}
export async function persistSyncedEmailMessage(
  tenantId: string,
  values: import('kysely').InsertObject<Database, 'email_message'>,
  raw: unknown,
  flags: Record<string, unknown>,
  messageKind: EmailRow['message_kind'],
  speakerView: import('../../services/EmailMessageSpeakerViewService').EmailSpeakerView
) {
  const db = resolveTenantConnection(tenantId)
  values = {
    ...values,
    tenant_id: tenantId,
    raw: sql`public.email_message_raw_meta_v1((SELECT raw FROM incoming_mail_raw))`,
  }
  const {
    ingested_at: _ingested,
    deleted_at: _deleted,
    sync_state: _syncState,
    ...updates
  } = values
  // Existing locators retain a prepared body; an empty first sync must not freeze it forever.
  const hasCleanText = sql<boolean>`COALESCE(email_message.body_clean_text, '') ~ '[^[:space:]]'`
  updates.body_clean_text = sql<string>`CASE WHEN ${hasCleanText} THEN email_message.body_clean_text ELSE excluded.body_clean_text END`
  updates.body_hash = sql<string>`CASE WHEN ${hasCleanText} THEN email_message.body_hash ELSE excluded.body_hash END`
  updates.quoted_text_removed = sql<boolean>`CASE WHEN ${hasCleanText} THEN email_message.quoted_text_removed ELSE excluded.quoted_text_removed END`
  updates.signature_removed = sql<boolean>`CASE WHEN ${hasCleanText} THEN email_message.signature_removed ELSE excluded.signature_removed END`
  updates.flags = sql`COALESCE(email_message.flags, '{}'::jsonb) || ${asJsonb({
    ...providerEmailFlags(flags),
  })}`
  updates.message_kind =
    messageKind === 'draft'
      ? sql<
          'sara_draft' | 'draft'
        >`CASE WHEN email_message.message_kind='sara_draft' THEN 'sara_draft' ELSE 'draft' END`
      : messageKind
  // Tombstones belong to explicit delete/restore paths, including when the provider still lists mail.

  // One statement commits the original upsert and its complete provider reply together.
  // Keep the previous provider payload available for unchanged-sync comparisons and raw readers.
  return db
    .with('incoming_mail_raw', (db) => db.selectNoFrom(asJsonb(raw || null).as('raw')))
    .with('saved_email', (db) =>
      db
        .insertInto('email_message')
        .values(values)
        .onConflict((oc) =>
          oc
            .columns([
              'tenant_id',
              'user_id',
              'source_provider',
              'source_account_id',
              'source_object_id',
            ])
            .doUpdateSet(updates)
        )
        // `xmax = 0` holds only for a row this statement inserted, not for one ON CONFLICT updated.
        .returning([
          'id',
          'tenant_id',
          'user_id',
          'source_account_id',
          'updated_at',
          emailSpeakerSourceHashSql('email_message').as('speaker_source_hash'),
          sql<boolean>`(xmax = 0)`.as('inserted'),
        ])
    )
    .with('saved_raw', (db) =>
      db
        .insertInto('email_message_raw')
        .columns(['email_message_id', 'tenant_id', 'raw', 'source_updated_at'])
        .expression((eb) =>
          eb
            .selectFrom('saved_email')
            .select([
              'id',
              'tenant_id',
              sql<any>`(SELECT raw FROM incoming_mail_raw)`.as('raw'),
              'updated_at',
            ])
        )
        .onConflict((oc) =>
          oc.column('email_message_id').doUpdateSet({
            raw: sql`excluded.raw`,
            source_updated_at: sql`excluded.source_updated_at`,
            copied_at: sql`clock_timestamp()`,
          })
        )
        .returning('email_message_id')
    )
    .with('saved_speaker_view', () => sql`(${emailSpeakerViewInsertSql(speakerView)})`)
    .with('saved_speaker_segments', () => sql`(${emailSpeakerSegmentsInsertSql(speakerView)})`)
    .selectFrom('saved_email')
    .innerJoin('saved_raw', 'saved_raw.email_message_id', 'saved_email.id')
    .innerJoin('saved_speaker_view', 'saved_speaker_view.email_message_id', 'saved_email.id')
    .select(['saved_email.id', 'saved_email.inserted'])
    .executeTakeFirstOrThrow()
}

export async function replaceSyncedMessageContainers(
  tenantId: string,
  userId: string,
  messageId: string,
  containerIds: string[]
) {
  return resolveTenantConnection(tenantId)
    .transaction()
    .execute(async (trx) => {
      await trx
        .selectFrom('email_message')
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId)
        .where('id', '=', messageId)
        .select('id')
        .forUpdate()
        .executeTakeFirstOrThrow()
      const current: string[] = []
      let after: string | null = null
      do {
        const page = await keysetPage({
          query: trx
            .selectFrom('email_message_container as membership')
            .innerJoin('email_message as message', 'message.id', 'membership.email_message_id')
            .where('message.tenant_id', '=', tenantId)
            .where('message.user_id', '=', userId)
            .where('message.id', '=', messageId)
            .select('membership.external_container_id'),
          key: 'external_container_id',
          after,
        })
        current.push(...page.rows.map((row) => row.external_container_id))
        after = page.next
      } while (after)
      const next = [...new Set(containerIds)].sort()
      current.sort()
      if (current.length === next.length && current.every((id, index) => id === next[index])) return
      await trx
        .deleteFrom('email_message_container')
        .where(
          sql<boolean>`EXISTS (SELECT 1 FROM email_message message
        WHERE message.tenant_id=${tenantId}::uuid AND message.user_id=${userId}::uuid
          AND message.id=email_message_container.email_message_id)`
        )
        .where('email_message_id', '=', messageId)
        .execute()
      await insertSyncedMessageContainers(tenantId, userId, messageId, next, trx)
      await trx
        .updateTable('email_message')
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId)
        .where('id', '=', messageId)
        .set({ updated_at: new Date() })
        .execute()
    })
}

async function insertSyncedMessageContainers(
  tenantId: string,
  userId: string,
  messageId: string,
  containerIds: string[],
  trx?: Transaction<Database>
) {
  if (!containerIds.length) return
  const db = trx ?? resolveTenantConnection(tenantId)
  await db
    .insertInto('email_message_container')
    .columns(['email_message_id', 'external_container_id'])
    .expression((eb) =>
      eb
        .selectFrom('email_message as message')
        .where('message.tenant_id', '=', tenantId)
        .where('message.user_id', '=', userId)
        .innerJoin('external_container as container', (join) =>
          join
            .onRef('container.tenant_id', '=', 'message.tenant_id')
            .onRef('container.user_id', '=', 'message.user_id')
            .onRef('container.source_account_id', '=', 'message.source_account_id')
        )
        .where('message.id', '=', messageId)
        .where('container.id', 'in', containerIds)
        .select(['message.id as email_message_id', 'container.id as external_container_id'])
    )
    .onConflict((oc) => oc.columns(['email_message_id', 'external_container_id']).doNothing())
    .execute()
}

export async function addSyncedMessageContainers(
  tenantId: string,
  userId: string,
  messageId: string,
  containerIds: string[]
) {
  await insertSyncedMessageContainers(tenantId, userId, messageId, containerIds)
}

export async function readClassificationRelationshipTotals(
  input: { tenantId: string; userId: string; message: { id: string; thread_id: string | null } },
  sentScope: { provider: string; mailbox_id: string },
  since: Date | null,
  senderEmail: string,
  senderDomain: string | null
) {
  const db = resolveTenantConnection(input.tenantId)
  const fromAddress = sql<string>`LOWER(BTRIM(COALESCE(em.from_email_norm, '')))`
  // Match normalized recipient values exactly; a substring of another address or a
  // display name is not correspondence. EXISTS counts a message once, even with duplicates.
  const recipients = sql`jsonb_array_elements(
        (CASE WHEN jsonb_typeof(em.to_addrs) = 'array' THEN em.to_addrs ELSE '[]'::jsonb END) ||
        (CASE WHEN jsonb_typeof(em.cc_addrs) = 'array' THEN em.cc_addrs ELSE '[]'::jsonb END) ||
        (CASE WHEN jsonb_typeof(em.bcc_addrs) = 'array' THEN em.bcc_addrs ELSE '[]'::jsonb END)
      ) AS recipient(value)`
  const recipientAddress = sql<string>`LOWER(BTRIM(COALESCE(recipient.value->>'email', recipient.value->>'address', CASE WHEN jsonb_typeof(recipient.value) = 'string' THEN recipient.value #>> '{}' END, '')))`
  const addressMatch = sql<boolean>`CASE WHEN em.direction = 'inbound'
        THEN ${fromAddress} = ${senderEmail}
        ELSE EXISTS (SELECT 1 FROM ${recipients} WHERE ${recipientAddress} = ${senderEmail}) END`
  const domainMatch = senderDomain
    ? sql<boolean>`CASE WHEN em.direction = 'inbound'
            THEN split_part(${fromAddress}, '@', 2) = ${senderDomain}
              OR right(split_part(${fromAddress}, '@', 2), ${senderDomain.length + 1}) = ${`.${senderDomain}`}
            ELSE EXISTS (SELECT 1 FROM ${recipients}
              WHERE split_part(${recipientAddress}, '@', 2) = ${senderDomain}
                OR right(split_part(${recipientAddress}, '@', 2), ${senderDomain.length + 1}) = ${`.${senderDomain}`}) END`
    : sql<boolean>`false`
  let query = db
    .selectFrom('email_message as em')
    .where('em.tenant_id', '=', input.tenantId)
    .select([
      'em.direction',
      'em.thread_id',
      addressMatch.as('address_match'),
      domainMatch.as('domain_match'),
      sql<Date>`COALESCE(em.sent_at, em.received_at, em.ingested_at, em.updated_at)`.as(
        'message_at'
      ),
    ])
    .where('em.tenant_id', '=', input.tenantId)
    .where('em.user_id', '=', input.userId)
    .where('em.deleted_at', 'is', null)
    .where('em.id', '!=', input.message.id)
    .where('em.direction', 'in', ['inbound', 'outbound'])
    .where(sql<boolean>`(${addressMatch} OR ${domainMatch})`)

  if (since) {
    query = query.where(
      sql<boolean>`COALESCE(em.sent_at, em.received_at, em.ingested_at, em.updated_at) >= ${since}`
    )
  }
  if (sentScope.provider !== 'all') {
    query = query.where('em.source_provider', '=', sentScope.provider as any)
  }
  if (sentScope.mailbox_id !== 'all') {
    query = query.where('em.source_account_id', '=', sentScope.mailbox_id)
  }

  // Aggregate the full configured window. The scoring cap is never a row limit,
  // otherwise automated incoming traffic could distort the sent/received ratio.
  return db
    .selectFrom(query.as('history'))
    .select([
      sql<number>`count(*) FILTER (WHERE address_match AND direction = 'inbound')`.as(
        'inbound_count'
      ),
      sql<number>`count(*) FILTER (WHERE address_match AND direction = 'outbound')`.as(
        'outbound_count'
      ),
      sql<number>`count(*) FILTER (WHERE domain_match AND direction = 'inbound')`.as(
        'domain_inbound_count'
      ),
      sql<number>`count(*) FILTER (WHERE domain_match AND direction = 'outbound')`.as(
        'domain_outbound_count'
      ),
      sql<number>`count(DISTINCT thread_id) FILTER (WHERE address_match AND direction = 'outbound')`.as(
        'thread_count'
      ),
      sql<boolean>`bool_or(address_match AND direction = 'outbound' AND thread_id = ${input.message.thread_id})`.as(
        'current_thread_outbound'
      ),
      sql<Date | null>`max(message_at) FILTER (WHERE address_match AND direction = 'outbound')`.as(
        'last_outbound_at'
      ),
    ])
    .executeTakeFirst()
}

export async function readMicrosoftTrashCandidatesPage(
  input: {
    tenantId: string
    userId: string
    sourceAccountId: string
    retrySourceObjectId?: string
    message: { isDraft?: boolean; internetMessageId?: string }
  },
  message: { isDraft?: boolean; internetMessageId?: string } | null,
  sourceObjectId: string,
  after?: string | null
) {
  const db = resolveTenantConnection(input.tenantId)
  let candidateQuery = db
    .selectFrom('email_message')
    .where('tenant_id', '=', input.tenantId)
    .select(['source_object_id'])
    .where('tenant_id', '=', input.tenantId)
    .where('user_id', '=', input.userId)
    .where('source_provider', '=', 'microsoft')
    .where('source_account_id', '=', input.sourceAccountId)
    .where('deleted_at', 'is', null)
  if (input.retrySourceObjectId) {
    candidateQuery = candidateQuery.where('source_object_id', '=', input.retrySourceObjectId)
  } else {
    candidateQuery = candidateQuery.where((eb) =>
      eb.or([
        eb('source_object_id', '=', sourceObjectId),
        // Unsent Outlook drafts can lack an RFC Message-ID. Only a provider-confirmed draft
        // trash item admits draft candidates; immutable-id translation below still proves identity.
        ...((message || input.message).isDraft === true &&
        !(message || input.message).internetMessageId
          ? [eb('message_kind', 'in', ['draft', 'sara_draft'])]
          : []),
        ...((message || input.message).internetMessageId
          ? [eb('internet_message_id', '=', String((message || input.message).internetMessageId))]
          : []),
      ])
    )
  }
  return keysetPage({ query: candidateQuery, key: 'source_object_id', after })
}

export async function refreshTombstonedThreadCount(
  input: { tenantId: string; userId: string },
  row: { thread_id: string | null },
  trx: Transaction<Database>
) {
  return trx
    .updateTable('email_thread')
    .where('tenant_id', '=', input.tenantId)
    .set({
      message_count: sql<number>`(SELECT COUNT(*)::int FROM email_message counted WHERE counted.tenant_id=${input.tenantId}::uuid AND counted.thread_id = ${row.thread_id} AND counted.user_id=${input.userId}::uuid AND ${emailMessageCorrespondencePredicate('counted')})`,
      updated_at: new Date(),
    })
    .where('id', '=', row.thread_id)
    .where('tenant_id', '=', input.tenantId)
    .where('user_id', '=', input.userId)
    .execute()
}
export async function readClassificationOwnerMessage(
  input: { tenantId: string; userId: string; emailId: string },
  lock = false,
  trx?: Transaction<Database>
) {
  const db = trx ?? resolveTenantConnection(input.tenantId)

  let query = db
    .selectFrom('email_message as message')
    .where('message.tenant_id', '=', input.tenantId)
    .where(emailMessageCorrespondencePredicate('message'))
    .select(SYNC_EMAIL_DETAIL_COLUMNS.map((column) => `message.${column}` as const))
    .select(sql<string | null>`message.speaker_source_hash`.as('speaker_source_hash'))
    .where('message.user_id', '=', input.userId)
    .where('message.id', '=', input.emailId)
    .where('message.deleted_at', 'is', null)
    .where(sql<boolean>`${emailMessageDirectionSql('message')}='inbound'`)
    .where(
      sql<boolean>`EXISTS (SELECT 1 FROM public.user_profiles actor
        WHERE actor.tenant_id=message.tenant_id AND actor.user_id=message.user_id)`
    )
    .where(
      mailboxReadSourcePredicate(
        {
          tenantId: 'message.tenant_id',
          ownerUserId: 'message.user_id',
          sourceAccountId: 'message.source_account_id',
        },
        input.userId,
        false
      )
    )
  if (lock) query = query.forUpdate('message')
  const message = await query.executeTakeFirst()
  if (!message) throw new OperationError('Email not found', 'NOT_FOUND', 404)
  await hydrateEmailMessageRaw(db, input.tenantId, message)
  return message
}
export async function readGateWorkspaceSnapshot(
  input: EmailGateEmailsQuery,
  trx?: Transaction<Database>,
  output: 'rows' | 'metrics' = 'rows'
) {
  const db = trx ?? resolveTenantConnection(input.tenantId)

  const deferTotals = output === 'rows' && input.defer_totals
  const limit = clamp(Number(input.limit ?? 50), 10, 500)
  const offset = Math.max(0, Number(input.offset ?? 0))
  const direction = input.direction ?? 'inbound'
  const sortPreset = input.sort_preset ?? 'all'
  const includeDeleted = input.include_deleted ?? false
  const includeSkipped = input.include_skipped ?? true
  const actionableOnly = input.actionable_only ?? false
  const processingState = normalizeProcessingState(input.processing_state)
  const skipReasonFilter = normalizeText(input.skip_reason)
  const dayRange = getDayRange(input.timeframe, input.date, input.date_from, input.date_to)
  const search = normalizeText(input.search)

  let query = db
    .selectFrom('email_message as em')
    .leftJoin('integration_account as ia', 'ia.id', 'em.source_account_id')
    .select([
      'em.id',
      'em.user_id',
      'em.thread_id',
      'em.source_provider',
      'em.source_account_id',
      'ia.account_email',
      'ia.account_label',
      'em.from_addr',
      'em.from_email_norm',
      'em.to_addrs',
      'em.subject',
      'em.snippet',
      'em.has_attachments',
      emailMessageDirectionSql('em').as('direction'),
      emailMessageKindSql('em').as('message_kind'),
      emailMessageProviderStateSql('em').as('provider_state'),
      'em.folder_role',
      'em.received_at',
      'em.sent_at',
      'em.source_last_modified_at',
      'em.ingested_at',
      'em.deleted_at',
      'em.spam_state',
      'em.rspamd_score',
      'em.rspamd_action',
      'em.spam_attempts',
      'em.sync_state',
      'em.ai_processing_state',
      'em.feed_state',
    ])
    .select([emailUnreadSql('em').as('unread'), emailIsReadSql('em').as('is_read')])
    .where('em.tenant_id', '=', input.tenantId)
    .where('em.user_id', '=', input.userId)
    .where(
      mailAccountContentRetainedPredicate({
        tenantId: 'em.tenant_id',
        sourceAccountId: 'em.source_account_id',
        tenantValue: input.tenantId,
      })
    )

  if (input.source_account_ids?.length)
    query = query.where('em.source_account_id', 'in', input.source_account_ids)
  if (input.message_ids)
    query = query.where(sql<boolean>`em.id = ANY(${input.message_ids}::uuid[])`)

  if (dayRange.from && dayRange.to) {
    query = query
      .where('em.received_at', '>=', dayRange.from)
      // PostgreSQL retains microseconds beyond JS Date precision: include the entire last day.
      .where('em.received_at', '<', new Date(dayRange.to.getTime() + 1))
  }

  if (input.folder === 'inbox') query = query.where(emailInboxSql('em'))
  else if (input.folder === 'archive') query = query.where(emailFolderRoleSql('em'), '=', 'archive')
  if (!includeDeleted) query = query.where(emailFolderRoleSql('em'), 'is distinct from', 'trash')

  const unsearchedQuery = query
  if (search) {
    const candidates = await emailSearchCandidates('complete', {
      executor: db,
      tenantId: input.tenantId,
      userId: input.userId,
      literal: search,
      accounts: input.source_account_ids ?? [],
      from: dayRange.from,
      toExclusive: dayRange.to ? new Date(dayRange.to.getTime() + 1) : null,
    })
    query = query.where('em.id', 'in', sql<string>`(SELECT id FROM (${candidates}) search_matches)`)
  }

  // Count only this authenticated actor's stored rows in the selected date/search window.
  // The ordered CASE is a disjoint partition, not overlapping diagnostic counts.
  const pendingRestore = emailHasPendingRestoreSql('em')
  const correspondence = sql<boolean>`(${emailMessageCorrespondencePredicate('em', {
    includeDeleted,
    retainedTenantValue: input.tenantId,
  })} OR (
      em.deleted_at IS NULL AND ${pendingRestore} AND ${emailMessageCorrespondencePredicate('em', {
        includeDeleted: true,
        retainedTenantValue: input.tenantId,
      })}))`
  const directionPredicate =
    direction === 'all'
      ? sql<boolean>`TRUE`
      : sql<boolean>`(
      em.message_kind=${direction === 'inbound' ? 'received' : 'sent'} OR (
        (em.message_kind IS NULL OR em.message_kind NOT IN ('received','sent','draft','sara_draft'))
        AND ${emailMessageDirectionSql('em')}=${direction}))`
  const hiddenByReason = {
    soft_deleted: 0,
    superseded: 0,
    provider_deleted: 0,
    draft: 0,
    non_correspondence: 0,
    direction: 0,
    workspace_filters: 0,
  }
  const sourceReason = sql<keyof typeof hiddenByReason | 'eligible'>`CASE
      WHEN ${!includeDeleted} AND em.deleted_at IS NOT NULL THEN 'soft_deleted'
      WHEN em.superseded_by_message_id IS NOT NULL THEN 'superseded'
      WHEN ${!includeDeleted} AND NOT ${pendingRestore} AND ${emailMessageProviderStateSql('em')}='deleted' THEN 'provider_deleted'
      WHEN ${emailMessageKindSql('em')} IN ('draft','sara_draft') THEN 'draft'
      WHEN (${correspondence}) IS NOT TRUE THEN 'non_correspondence'
      WHEN (${directionPredicate}) IS NOT TRUE THEN 'direction'
      ELSE 'eligible' END`
  const readPreparedIds = async (query: typeof unsearchedQuery) => {
    const drafts = await timeCandidatePhase('workspace_drafts', () =>
      sql<{ id: string; email_id: string }>`
        SELECT draft.id, message.id AS email_id
        FROM public.outbound_draft draft
        JOIN (${query.clearSelect().select(['em.id', 'em.user_id', 'em.source_account_id'])}) message
          ON draft.source_account_id=message.source_account_id AND draft.user_id=message.user_id
          AND (draft.reply_message_id=message.id::text OR draft.forward_message_id=message.id)
        WHERE draft.tenant_id=${input.tenantId}::uuid AND draft.user_id=${input.userId}::uuid
          AND draft.state='draft'
      `.execute(db)
    )
    const provenance = await readDraftProvenance(db, input, [
      ...new Set(drafts.rows.map((draft) => draft.id)),
    ])
    return [
      ...new Set(
        drafts.rows
          .filter((draft) => provenance.get(draft.id)?.author === 'sara')
          .map((draft) => draft.email_id)
      ),
    ]
  }

  // Newest-first searches can return their page before the exact census. Other
  // workspace sorts/qualification filters retain their existing complete path.
  const pageFirstEligible =
    deferTotals &&
    ['all', 'received'].includes(sortPreset) &&
    includeSkipped &&
    !actionableOnly &&
    !processingState &&
    !skipReasonFilter &&
    !input.prepared_only &&
    !input.lane_a_decision &&
    !input.lane_b_route &&
    !input.importance_band &&
    !input.urgency_band &&
    !input.takeover_status &&
    !input.hat_id &&
    typeof input.known_sender !== 'boolean' &&
    typeof input.not_sorted_out !== 'boolean'
  // Candidate documents already prove the search predicate. Only the existing
  // mailbox visibility, direction and selected row filters remain before paging.
  // Totals are explicitly pending until the separate exact census is requested.
  if (pageFirstEligible) {
    let ordered = query.where(correspondence).where(directionPredicate)
    if (typeof input.unread === 'boolean')
      ordered = ordered.where(emailUnreadSql('em'), '=', input.unread)
    if (typeof input.has_attachments === 'boolean')
      ordered = ordered.where('em.has_attachments', '=', input.has_attachments)
    // Same ordering key as workspaceListSelectionSql for the all/received presets.
    const candidates = ordered
      .clearSelect()
      .select([
        'em.id',
        'em.received_at',
        'em.ingested_at',
        sql<number>`COALESCE(extract(epoch FROM date_trunc('second',COALESCE(em.received_at,em.ingested_at)))*1000,0)::double precision`.as(
          'sort_at'
        ),
      ])
    const found = await timeCandidatePhase('workspace_page_ids', async () => {
      let skipped = offset
      let after: string | null = null
      for (;;) {
        const page = await keysetPage({
          query: db
            .selectFrom(candidates.as('workspace_order'))
            .select(['id', 'sort_at', 'received_at', 'ingested_at']),
          key: [
            { column: 'sort_at', direction: 'desc' },
            { column: 'received_at', direction: 'desc', nulls: 'first' },
            { column: 'ingested_at', direction: 'desc', nulls: 'first' },
            { column: 'id', direction: 'desc' },
          ],
          after,
          size: skipped ? Math.min(500, skipped) : limit,
        })
        if (!skipped) return page
        skipped -= page.rows.length
        after = page.next
        if (!after) return { rows: [], next: null } as typeof page
      }
    })
    const ids = found.rows.map((row) => row.id)
    const prepared = new Set(
      ids.length ? await readPreparedIds(unsearchedQuery.where('em.id', 'in', ids)) : []
    )
    const baseRows = ids.length
      ? await timeCandidatePhase('workspace_page', () =>
          unsearchedQuery.where('em.id', 'in', ids).select('em.flags').execute()
        )
      : []
    const byId = new Map(baseRows.map((row) => [row.id, row]))
    const rows = ids.map((id) => ({ ...byId.get(id)!, prepared: prepared.has(id) }))
    return {
      next: found.next,
      meta: {
        total: null,
        total_status: 'pending' as const,
        has_more: found.next !== null,
        limit,
        offset,
        returned: rows.length,
        day: dayRange.day,
        date_from: dayRange.from ? formatDay(dayRange.from) : '',
        date_to: dayRange.to ? formatDay(dayRange.to) : '',
        period_label: dayRange.label,
        timeframe: dayRange.timeframe,
        mode: input.mode ?? 'feed',
        sort_preset: sortPreset,
        query: search,
      },
      metrics: null,
      rows,
    }
  }
  const sourceCounts = await timeCandidatePhase('workspace_source_counts', () =>
    sql<{ reason: keyof typeof hiddenByReason | 'eligible'; count: number; ids: string[] }>`
      SELECT reason,count(*)::int AS count,${search ? sql`array_agg(id)` : sql`ARRAY[]::uuid[]`} AS ids
      FROM (${query.clearSelect().select(['em.id', sourceReason.as('reason')])}) source_rows
      GROUP BY reason
    `.execute(db)
  )
  let sourceTotal = 0,
    eligibleTotal = 0
  for (const row of sourceCounts.rows) {
    sourceTotal += row.count
    if (row.reason === 'eligible') eligibleTotal = row.count
    else hiddenByReason[row.reason] = row.count
  }
  // The census has already evaluated correspondence/direction in this snapshot.
  // Carry its complete eligible ID set forward instead of repeating those functions
  // in drafts, metrics and page reads.
  query = search
    ? unsearchedQuery.where(
        sql<boolean>`em.id=ANY(${sourceCounts.rows.filter((row) => row.reason === 'eligible').flatMap((row) => row.ids)}::uuid[])`
      )
    : query.where(correspondence).where(directionPredicate)

  // Read the complete candidate draft set, then delegate author truth to the draft owner.
  // No draft-list API limit, subject matching or thread-only inference can invent preparation.
  const preparedIds = await readPreparedIds(query)
  const selection = await timeCandidatePhase('workspace_selection', () =>
    keysetPage({
      query: db
        .selectFrom(
          // The raw WITH statement must be parenthesized to be a table expression (42601 otherwise).
          sql<{ id: string | null; ordinal: string; metrics: Record<string, any> }>`(${workspaceListSelectionSql(
            query.clearSelect().select([
              'em.id',
              'em.user_id',
              'em.tenant_id',
              'em.direction',
              sql<string | null>`em.email_index_source_revision`.as('email_index_source_revision'),
              'em.deleted_at',
              'em.received_at',
              'em.ingested_at',
              'em.ai_processing_state',
              'em.from_email_norm',
              'em.from_addr',
              'em.has_attachments',
              emailUnreadSql('em').as('unread'),
              // Only skipped rows consume these keys. Avoid detoasting every completed mail's flags
              // just to build the complete population's skip-reason counts.
              sql<string | null>`CASE WHEN em.ai_processing_state='skipped'
        AND jsonb_typeof(em.flags#>'{triage_step_status,skipped_reason}')='string'
        THEN NULLIF(btrim(em.flags#>>'{triage_step_status,skipped_reason}'),'') END`.as(
                'skip_reason_recorded'
              ),
              sql<string | null>`CASE WHEN em.ai_processing_state='skipped'
        THEN btrim(em.flags#>>'{sender_policy,action}') END`.as('sender_policy_action'),
            ]),
            input,
            {
              relation: true,
              limit,
              offset,
              sortPreset,
              includeSkipped,
              actionableOnly,
              processingState,
              skipReasonFilter,
              preparedIds,
            }
          )})`.as('workspace_selection')
        )
        .select(['id', 'ordinal', 'metrics']),
      key: 'ordinal',
      size: limit,
    })
  )
  const selected = selection.rows[0]!
  const metrics = selected.metrics
  hiddenByReason.workspace_filters = eligibleTotal - metrics.total_rows
  metrics.visibility = {
    source_scope: 'actor_owned_stored_messages_matching_date_and_search',
    source_total: sourceTotal,
    visible_total: metrics.total_rows,
    hidden_total: sourceTotal - metrics.total_rows,
    hidden_by_reason: hiddenByReason,
    time_window: {
      timeframe: dayRange.timeframe,
      basis: dayRange.timeframe === 'all' ? 'all_stored_time' : 'calendar_days',
      from: dayRange.from?.toISOString() ?? null,
      to: dayRange.to?.toISOString() ?? null,
      time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    },
    workspace_filters: {
      include_skipped: includeSkipped,
      actionable_only: actionableOnly,
      prepared_only: input.prepared_only ?? false,
      unread: input.unread ?? null,
      has_attachments: input.has_attachments ?? null,
      not_sorted_out: input.not_sorted_out ?? null,
      processing_state: processingState,
      skip_reason: skipReasonFilter,
      lane_a_decision: input.lane_a_decision ?? null,
      lane_b_route: input.lane_b_route ?? null,
      importance_band: input.importance_band ?? null,
      urgency_band: input.urgency_band ?? null,
      takeover_status: input.takeover_status ?? null,
      hat_id: input.hat_id ?? null,
      known_sender: input.known_sender ?? null,
      folder: input.folder ?? null,
    },
    direction,
    source_account_ids: input.source_account_ids ?? [],
    include_deleted: includeDeleted,
  }
  metrics.processing.skip_reasons = metrics.processing.skip_reasons
    .sort(
      (left: { reason: string; count: number }, right: { reason: string; count: number }) =>
        right.count - left.count || left.reason.localeCompare(right.reason)
    )
    .map((entry: { reason: string; count: number }) => ({
      ...entry,
      label: labelForSkipReason(entry.reason),
    }))
  // An empty page still has a census row with a null ID.
  const ids = selection.rows.flatMap((row) => (row.id ? [row.id] : []))
  const snapshot = {
    next: selection.next,
    meta: {
      ...(deferTotals
        ? { total_status: 'ready' as const, has_more: offset + ids.length < metrics.total_rows }
        : {}),
      total: metrics.total_rows,
      limit,
      offset,
      returned: ids.length,
      day: dayRange.day,
      date_from: dayRange.from ? formatDay(dayRange.from) : '',
      date_to: dayRange.to ? formatDay(dayRange.to) : '',
      period_label: dayRange.label,
      timeframe: dayRange.timeframe,
      mode: input.mode ?? 'feed',
      sort_preset: sortPreset,
      query: search,
    },
    metrics,
  }
  if (output === 'metrics' || ids.length === 0) return { ...snapshot, rows: [] }

  const baseRows = await timeCandidatePhase('workspace_page', () =>
    query.where('em.id', 'in', ids).select('em.flags').execute()
  )
  const byId = new Map(baseRows.map((row) => [row.id, row]))
  const preparedSet = new Set(preparedIds)
  const rows = ids.map((id) => ({ ...byId.get(id)!, prepared: preparedSet.has(id) }))
  return { ...snapshot, rows }
}
export async function readMailboxAccountRowsPage(
  input: { tenantId: string; userId: string },
  trx?: Transaction<Database>,
  after?: string | null
) {
  const db = trx ?? resolveTenantConnection(input.tenantId)

  const query = db
    .selectFrom('integration_account as ia')
    .select([
      'ia.id',
      'ia.provider',
      'ia.account_email as email',
      'ia.account_label as label',
      'ia.status',
      sql<unknown>`CASE WHEN ia.provider = 'imap' THEN ia.capabilities->'folders' END`.as('imap_folders'),
      sql<ImapActionEvidence | null>`CASE WHEN ia.provider = 'imap' THEN ia.delta_cursor#>'{mail,imap_actions}' END`.as('imap_actions'),
    ])
    .select(
      sql<Record<string, unknown> | null>`ia.delta_cursor->'__read_state'`.as('read_state_sync')
    )
    .select([
      sql<number | null>`(ia.delta_cursor#>>'{__inbox_count,stored,unread}')::int`.as(
        'stored_unread_count'
      ),
      sql<number | null>`(ia.delta_cursor#>>'{__inbox_count,stored,unknown}')::int`.as(
        'unread_unknown_count'
      ),
      sql<string | null>`ia.delta_cursor#>>'{__inbox_count,stored,as_of}'`.as(
        'stored_unread_as_of'
      ),
      sql<string | null>`ia.delta_cursor#>>'{__inbox_count,stored,error}'`.as(
        'stored_unread_error'
      ),
      sql<'inbox'>`'inbox'`.as('unread_scope'),
      sql<number | null>`(ia.delta_cursor#>>'{__inbox_count,unread}')::int`.as('unread_count'),
      sql<string | null>`ia.delta_cursor#>>'{__inbox_count,as_of}'`.as('unread_as_of'),
      sql<string | null>`ia.delta_cursor#>>'{__inbox_count,last_error}'`.as('unread_error'),
      sql<Record<string, unknown>>`jsonb_build_object(
          'scope','inbox','stored',(ia.delta_cursor#>>'{__inbox_count,stored,total}')::int,
          'stored_as_of',ia.delta_cursor#>>'{__inbox_count,stored,as_of}',
          'provider',(ia.delta_cursor#>>'{__inbox_count,total}')::int,
          'as_of',ia.delta_cursor#>>'{__inbox_count,as_of}',
          'completeness','not_asserted')`.as('stored_coverage'),
    ])
    .where('ia.tenant_id', '=', input.tenantId)
    .where('ia.provider', 'in', [...MAIL_SOURCE_PROVIDERS])
    .where(sql<boolean>`ia.deleted_at IS NULL`)
    .where(mailboxReadAccountPredicate('ia', input.userId))
    .orderBy('ia.provider')
    .orderBy('ia.id')
  const page = await keysetPage({ query, key: ['provider', 'id'], after })
  return {
    ...page,
    rows: page.rows.map(({ imap_folders, imap_actions, ...account }) => ({
      ...account,
      action_capabilities: mailActionCapabilities(account.provider,
        account.provider === 'imap' ? imapActionEvidence(imap_folders, imap_actions) : undefined),
    })),
  }
}
export async function readMailboxMessagePage(input: {
  tenantId: string
  userId: string
  accountId: string
  threadId?: string
  messageId?: string
  limit: number
  cursor?: string
  search?: string
  folder?: 'inbox' | 'sent' | 'drafts' | 'spam' | 'archive' | 'other'
  unread?: boolean
  date_from?: string
  date_to?: string
}) {
  const { tenantId, userId, accountId, threadId, messageId, limit } = input
  const claims = {
    scope: { tenantId, actorId: userId },
    adapter: 'email' as const,
    shape: 'mailbox_ui.v1',
    binding: readCursorBinding([
      accountId,
      threadId ?? null,
      messageId ?? null,
      input.search ?? null,
      input.folder ?? null,
      input.unread ?? null,
      input.date_from ?? null,
      input.date_to ?? null,
      limit,
    ]),
  }
  const position = input.cursor
    ? openReadCursor({ ...claims, token: input.cursor, field: 'cursor' })
    : null
  const key = position as { at?: unknown; id?: unknown } | null
  if (
    input.cursor &&
    (!key ||
      typeof key.at !== 'string' ||
      !Number.isFinite(Date.parse(key.at)) ||
      typeof key.id !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key.id))
  ) {
    throw new OperationError('Invalid mail cursor', 'INVALID_CURSOR', 400)
  }
  return executeReadOnlyDatabaseTransaction(
    resolveTenantConnection(input.tenantId),
    async (db) => {
      // Resolve the requested account on every page, including empty pages and cursor resumes.
      const account = await timeCandidatePhase('mailbox_account', () =>
        db
          .selectFrom('integration_account as ia')
          .select(['ia.id', 'ia.provider', 'ia.account_email', 'ia.account_label', 'ia.user_id'])
          .where('ia.tenant_id', '=', tenantId)
          .where('ia.id', '=', accountId)
          .where('ia.provider', 'in', [...MAIL_SOURCE_PROVIDERS])
          .where(sql<boolean>`ia.deleted_at IS NULL`)
          .where(mailboxReadAccountPredicate('ia', userId))
          .executeTakeFirst()
      )
      if (!account) throw new OperationError('Mailbox not found or unavailable', 'NOT_FOUND', 404)
      const effectiveAt = sql<Date>`COALESCE(em.sent_at, em.received_at, em.ingested_at)`
      const unread = emailUnreadSql('em')
      let query = db
        .selectFrom('email_message as em')
        .select([
          'em.id',
          'em.thread_id',
          'em.source_account_id',
          'em.source_provider',
          'em.from_addr',
          'em.from_email_norm',
          'em.from_name',
          'em.to_addrs',
          'em.cc_addrs',
          'em.bcc_addrs',
          'em.reply_to_addrs',
          'em.subject',
          'em.snippet',
          'em.folder_role',
          'em.sent_at',
          'em.received_at',
          'em.has_attachments',
        ])
        .select([
          effectiveAt.as('effective_at'),
          sql<string>`${effectiveAt}::text`.as('cursor_at'),
          unread.as('unread'),
          emailIsReadSql('em').as('is_read'),
          emailMessageDirectionSql('em').as('direction'),
          emailMessageKindSql('em').as('message_kind'),
        ])
        .where('em.tenant_id', '=', tenantId)
        .where('em.source_account_id', '=', accountId)
        .where(
          mailboxReadSourcePredicate(
            {
              tenantId: 'em.tenant_id',
              ownerUserId: 'em.user_id',
              sourceAccountId: 'em.source_account_id',
            },
            userId
          )
        )
        .where(
          messageId || input.folder === 'drafts'
            ? sql<boolean>`(${emailMessageCorrespondencePredicate('em')} OR (
            ${emailMessageKindSql('em')} IN ('draft', 'sara_draft')
            AND ${emailMessageProviderStateSql('em')} <> 'deleted'
            AND em.superseded_by_message_id IS NULL))`
            : sql<boolean>`(${emailMessageCorrespondencePredicate('em')} OR (
            ${emailHasPendingRestoreSql('em')} AND ${emailMessageCorrespondencePredicate('em', { includeDeleted: true })}))`
        )
        .where('em.deleted_at', 'is', null)
      if (!messageId) query = query.where(emailFolderRoleSql('em'), 'is distinct from', 'trash')
      if (threadId) query = query.where('em.thread_id', '=', threadId)
      if (messageId) query = query.where('em.id', '=', messageId)
      if (input.folder === 'drafts')
        query = query.where(emailMessageKindSql('em'), 'in', ['draft', 'sara_draft'])
      else if (input.folder === 'inbox') query = query.where(emailInboxSql('em'))
      else if (input.folder) query = query.where(emailFolderRoleSql('em'), '=', input.folder)
      if (input.unread !== undefined) query = query.where(unread, '=', input.unread)
      if (input.date_from) query = query.where(effectiveAt, '>=', new Date(input.date_from))
      if (input.date_to) query = query.where(effectiveAt, '<=', new Date(input.date_to))
      if (input.search) {
        const candidates = await emailSearchCandidates('complete', {
          executor: db,
          tenantId,
          userId,
          literal: input.search,
          accounts: [accountId],
        })
        query = query.where(
          'em.id',
          'in',
          sql<string>`(SELECT id FROM (${candidates}) search_matches)`
        )
      }

      if (key)
        query = query.where(
          sql<boolean>`(${effectiveAt}, em.id) < (${key.at}::timestamptz, ${key.id}::uuid)`
        )
      const selected = await timeCandidatePhase('mailbox_page', () =>
        keysetPage({
          query: db
            .selectFrom(query.as('mailbox_candidates'))
            .select([
              'id',
              'thread_id',
              'source_account_id',
              'source_provider',
              'from_addr',
              'from_email_norm',
              'from_name',
              'to_addrs',
              'cc_addrs',
              'bcc_addrs',
              'reply_to_addrs',
              'subject',
              'snippet',
              'folder_role',
              'sent_at',
              'received_at',
              'has_attachments',
              'effective_at',
              'cursor_at',
              'unread',
              'is_read',
              'direction',
              'message_kind',
            ]),
          key: [
            { column: 'effective_at', direction: 'desc', nulls: 'first' },
            { column: 'id', direction: 'desc' },
          ],
          size: limit,
        })
      )
      const hasMore = selected.next !== null
      const page = selected.rows
      const ids = page.map((row) => row.id)
      const bodies =
        (threadId || messageId) && ids.length
          ? await timeCandidatePhase('mailbox_bodies', () =>
              db
                .selectFrom('email_message as em')
                .select(['em.id', 'em.body_text', 'em.body_clean_text', 'em.body_html'])
                .where('em.tenant_id', '=', tenantId)
                .where('em.source_account_id', '=', accountId)
                .where('em.user_id', '=', account.user_id)
                .where('em.id', 'in', ids)
                .execute()
            )
          : []
      const attachments = ids.length
        ? await timeCandidatePhase('mailbox_attachments', () =>
            db
              .selectFrom('email_attachment as ea')
              .select([
                'ea.id',
                'ea.email_message_id',
                'ea.filename',
                'ea.mime_type',
                'ea.size_bytes',
                'ea.is_inline',
                'ea.content_id',
                'ea.asset_id',
                'ea.asset_version_id',
              ])
              .where('ea.tenant_id', '=', tenantId)
              .where('ea.user_id', '=', account.user_id)
              .where('ea.source_account_id', '=', accountId)
              .where('ea.email_message_id', 'in', ids)
              .where('ea.deleted_at', 'is', null)
              .where('ea.superseded_by_attachment_id', 'is', null)
              .orderBy('ea.id', 'asc')
              .execute()
          )
        : []
      const items = await timeCandidatePhase('mailbox_items', async () =>
        page.map((row) => {
          const body = bodies.find((body) => body.id === row.id)
          const { cursor_at: _cursorAt, ...message } = row
          return {
            ...message,
            ...(body
              ? {
                  body_text: body.body_text,
                  body_clean_text: body.body_clean_text,
                  body_html: body.body_html === null ? null : sanitizeEmailHtml(body.body_html),
                  body_html_sanitized: true,
                }
              : {}),
            attachments: attachments.filter((file) => file.email_message_id === row.id),
          }
        })
      )
      // Keep the database timestamp's microseconds in the cursor; JS Date loses them.
      const last = page.at(-1)
      const count = await timeCandidatePhase('mailbox_account_metadata', async () =>
        (
          await collectEmailMessagePages((after) =>
            readMailboxAccountRowsPage({ tenantId, userId }, db as Transaction<Database>, after)
          )
        ).find((row) => row.id === accountId)
      )
      const nextCursor = await timeCandidatePhase('mailbox_cursor', async () =>
        hasMore && last
          ? sealReadCursor({ ...claims, position: { at: last.cursor_at, id: last.id } })
          : null
      )
      return {
        account: {
          id: account.id,
          provider: account.provider,
          email: account.account_email,
          label: account.account_label,
          ...count,
        },
        items,
        next_cursor: nextCursor,
        next: selected.next,
        returned: items.length,
        limit,
        coverage: {
          source: 'stored_mail' as const,
          provider_fetch: false,
          body_included: Boolean(threadId || messageId),
          order: 'effective_at_desc_id_desc' as const,
          limitations: [
            'Only stored mail in this active, authorized mailbox is covered; provider import completeness is not implied.',
            'is_read is null when no provider read flag is stored; unread filters exclude unknown states.',
            'Lists and threads cover correspondence; folder=drafts and exact message detail also admit stored drafts.',
            'Deleted, trash and superseded messages are excluded; the trash folder is not supported by this reader.',
          ],
        },
      }
    },
    'repeatable read'
  )
}
export async function readWorkspaceReplyHashes(
  tenantId: string,
  candidates: Array<{ id: unknown }>,
  trx?: Transaction<Database>
) {
  const db = trx ?? resolveTenantConnection(tenantId)
  return db
    .selectFrom('email_message as em')
    .where('em.tenant_id', '=', tenantId)
    .select(['em.id', 'em.user_id', emailReplyJudgmentSourceHashSql('em').as('source_hash')])
    .where('em.tenant_id', '=', tenantId)
    .where(
      'em.id',
      'in',
      candidates.map((row) => String(row.id))
    )
    .where('em.deleted_at', 'is', null)
    .where(emailMessageCorrespondencePredicate('em'))
    .where(emailMessageAiAllowedPredicate('em'))
    .execute()
}

/** Sender, subject and excerpt of one own message, behind the same fences as opening it. */
export async function readOwnMessageLabel(input: {
  tenantId: string
  userId: string
  emailId: string
}) {
  const db = resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_message as em')
    .select(['em.id', 'em.subject', 'em.from_name', 'em.from_email_norm', 'em.snippet'])
    .where('em.tenant_id', '=', input.tenantId)
    .where('em.user_id', '=', input.userId)
    .where('em.id', '=', input.emailId)
    .where('em.deleted_at', 'is', null)
    .where(emailMessageCorrespondencePredicate('em'))
    .where(
      mailAccountContentRetainedPredicate({
        tenantId: 'em.tenant_id',
        sourceAccountId: 'em.source_account_id',
      })
    )
    .executeTakeFirst()
}

export async function readWorkspaceMessageDetail(input: {
  tenantId: string
  userId: string
  emailId: string
  includeDrafts?: boolean
}) {
  const db = resolveTenantConnection(input.tenantId)
  return (
    db
      .selectFrom('email_message as em')
      .where('em.tenant_id', '=', input.tenantId)
      // Only the authenticated single-ID UI route opts in; standard lists and AI readers
      // retain the correspondence-only predicate. An explicit draft is not an incoming mail.
      .where(
        input.includeDrafts === true
          ? sql<boolean>`(${emailMessageCorrespondencePredicate('em')} OR (
          ${emailMessageKindSql('em')} IN ('draft','sara_draft')
          AND ${emailMessageProviderStateSql('em')} <> 'deleted'
          AND em.superseded_by_message_id IS NULL))`
          : emailMessageCorrespondencePredicate('em')
      )
      .leftJoin('integration_account as ia', 'ia.id', 'em.source_account_id')
      .select([
        'em.id',
        'em.user_id',
        'em.thread_id',
        'em.source_provider',
        'em.source_account_id',
        'ia.account_email',
        'ia.account_label',
        'em.from_addr',
        'em.from_email_norm',
        'em.from_name',
        'em.to_addrs',
        'em.cc_addrs',
        'em.bcc_addrs',
        'em.reply_to_addrs',
        'em.subject',
        'em.subject_raw',
        'em.subject_normalized',
        'em.snippet',
        'em.body_text',
        'em.body_html',
        'em.body_clean_text',
        'em.has_attachments',
        emailMessageDirectionSql('em').as('direction'),
        emailMessageKindSql('em').as('message_kind'),
        emailMessageProviderStateSql('em').as('provider_state'),
        'em.folder_role',
        'em.sent_at',
        'em.source_last_modified_at',
        'em.received_at',
        'em.ingested_at',
        'em.deleted_at',
        'em.spam_state',
        'em.rspamd_score',
        'em.rspamd_action',
        'em.spam_attempts',
        'em.sync_state',
        'em.flags',
        'em.ai_processing_state',
        'em.feed_state',
        'em.ai_summary',
        'em.ai_action_items',
        emailMessageRawSql('em').as('raw'),
      ])
      .select(emailIsReadSql('em').as('is_read'))
      .where('em.tenant_id', '=', input.tenantId)
      .where('em.user_id', '=', input.userId)
      .where(
        mailAccountContentRetainedPredicate({
          tenantId: 'em.tenant_id',
          sourceAccountId: 'em.source_account_id',
        })
      )
      .where('em.id', '=', input.emailId)
      .where('em.deleted_at', 'is', null)
      .executeTakeFirst()
  )
}

export async function readRemoteImagePermission(input: {
  tenantId: string
  userId: string
  emailId: string
}) {
  const db = resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_message_remote_images')
    .where('tenant_id', '=', input.tenantId)
    .select('email_message_id')
    .where('tenant_id', '=', input.tenantId)
    .where('user_id', '=', input.userId)
    .where('email_message_id', '=', input.emailId)
    .executeTakeFirst()
}

export async function readRemoteImageOwnerMessage(
  input: { tenantId: string; userId: string; emailId: string },
  trx: Transaction<Database>
) {
  const db = trx ?? resolveTenantConnection(input.tenantId)
  return db
    .selectFrom('email_message')
    .where('tenant_id', '=', input.tenantId)
    .select('id')
    .where('tenant_id', '=', input.tenantId)
    .where('user_id', '=', input.userId)
    .where('id', '=', input.emailId)
    .executeTakeFirst()
}

export async function insertRemoteImagePermission(
  input: { tenantId: string; userId: string; emailId: string },
  trx: Transaction<Database>
) {
  const db = trx ?? resolveTenantConnection(input.tenantId)
  return db
    .insertInto('email_message_remote_images')
    .values({ tenant_id: input.tenantId, user_id: input.userId, email_message_id: input.emailId })
    .onConflict((oc) => oc.columns(['tenant_id', 'email_message_id', 'user_id']).doNothing())
    .execute()
}

export async function readSyncedImapDraftsPage(
  tenantId: string,
  userId: string,
  account: { id: string },
  folder: string,
  uidvalidity: string,
  after?: string | null
) {
  const db = resolveTenantConnection(tenantId)
  const query = db
    .selectFrom('email_message')
    .where('tenant_id', '=', tenantId)
    .select(['source_object_id'])
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .where('source_provider', '=', 'imap')
    .where('source_account_id', '=', account.id)
    .where('message_kind', 'in', ['draft', 'sara_draft'])
    .where('deleted_at', 'is', null)
    .where(sql<boolean>`raw->>'folder'=${folder} AND raw->>'uidvalidity'=${uidvalidity}`)

  return keysetPage({ query: query, key: 'source_object_id', after })
}

export async function readMicrosoftMessageOriginsPage(
  input: { tenantId: string; userId: string; sourceAccountId: string; sourceObjectId: string },
  after?: string | null
) {
  const db = resolveTenantConnection(input.tenantId)
  const query = db
    .selectFrom('email_message as message')
    .where('message.tenant_id', '=', input.tenantId)
    .innerJoin('email_message_container as membership', 'membership.email_message_id', 'message.id')
    .innerJoin('external_container as folder', 'folder.id', 'membership.external_container_id')
    .select(['folder.source_container_id', 'message.internet_message_id'])
    .where('message.tenant_id', '=', input.tenantId)
    .where('message.user_id', '=', input.userId)
    .where('message.source_provider', '=', 'microsoft')
    .where('message.source_account_id', '=', input.sourceAccountId)
    .where('message.source_object_id', '=', input.sourceObjectId)
    .where('message.deleted_at', 'is', null)
    .where('folder.tenant_id', '=', input.tenantId)
    .where('folder.user_id', '=', input.userId)
    .where('folder.source_provider', '=', 'microsoft')
    .where('folder.source_account_id', '=', input.sourceAccountId)
    .where('folder.product', '=', 'mail')
    .where('folder.container_type', '=', 'folder')

  return keysetPage({ query: query, key: 'source_container_id', after })
}

export async function readGateBackfillMessagesPage(
  input: {
    tenantId: string
    since: Date
    mailboxId?: string | null
    provider?: 'all' | 'google' | 'microsoft'
    direction?: 'all' | 'inbound' | 'outbound'
  },
  after?: string | null,
  size?: number
) {
  const db = resolveTenantConnection(input.tenantId)
  let query = db
    .selectFrom('email_message')
    .where('tenant_id', '=', input.tenantId)
    .select([
      'id',
      'tenant_id',
      'user_id',
      'source_account_id',
      'source_provider',
      'direction',
      'subject',
      'received_at',
      'sent_at',
      'spam_state',
    ])
    .where('tenant_id', '=', input.tenantId)
    .where('deleted_at', 'is', null)
    .where((eb) =>
      eb.or([
        eb('received_at', '>=', input.since),
        eb('sent_at', '>=', input.since),
        eb('ingested_at', '>=', input.since),
      ])
    )

  if (input.mailboxId) {
    query = query.where('source_account_id', '=', input.mailboxId)
  }
  if (input.provider && input.provider !== 'all') {
    query = query.where('source_provider', '=', input.provider)
  }
  if (input.direction && input.direction !== 'all') {
    query = query.where('direction', '=', input.direction)
  }

  return keysetPage({ query, key: ['received_at', 'sent_at', 'id'], after, size })
}

export async function readGateBackfillSummaryPage(
  input: {
    tenantId: string
    since: Date
    mailboxId?: string | null
    provider?: 'all' | 'google' | 'microsoft'
  },
  after?: string | null
) {
  const db = resolveTenantConnection(input.tenantId)
  let query = db
    .selectFrom('email_message')
    .where('tenant_id', '=', input.tenantId)
    .select((eb) => [
      'source_account_id',
      'source_provider',
      eb.fn
        .sum<number>(eb.case().when('direction', '=', 'inbound').then(1).else(0).end())
        .as('inbound_total'),
      eb.fn
        .sum<number>(eb.case().when('direction', '=', 'outbound').then(1).else(0).end())
        .as('outbound_total'),
      eb.fn.max('received_at').as('newest_received_at'),
      eb.fn.max('sent_at').as('newest_sent_at'),
    ])
    .where('tenant_id', '=', input.tenantId)
    .where('deleted_at', 'is', null)
    .where((eb) =>
      eb.or([
        eb('received_at', '>=', input.since),
        eb('sent_at', '>=', input.since),
        eb('ingested_at', '>=', input.since),
      ])
    )
    .groupBy(['source_account_id', 'source_provider'])

  if (input.mailboxId) {
    query = query.where('source_account_id', '=', input.mailboxId)
  }
  if (input.provider && input.provider !== 'all') {
    query = query.where('source_provider', '=', input.provider)
  }

  return keysetPage({ query, key: ['source_account_id', 'source_provider'], after })
}

export async function readLatestSenderCorrectionsPage(
  input: { tenantId: string; userId: string },
  field: 'importance' | 'urgency',
  sender: string,
  trx: Transaction<Database>,
  after?: string | null
) {
  const query = trx
    .selectFrom('email_classification_correction as correction')
    .where('correction.tenant_id', '=', input.tenantId)
    .innerJoin('email_message as message', (join) =>
      join
        .onRef('message.id', '=', 'correction.email_id')
        .onRef('message.tenant_id', '=', 'correction.tenant_id')
        .onRef('message.user_id', '=', 'correction.user_id')
    )
    .select(['correction.email_id', 'correction.value', 'correction.created_at', 'correction.id'])
    .distinctOn('correction.email_id')
    .where('correction.tenant_id', '=', input.tenantId)
    .where('correction.user_id', '=', input.userId)
    .where('correction.field', '=', field)
    .where('correction.action', '=', 'correct')
    .where(sql<boolean>`lower(message.from_email_norm) = ${sender}`)
    .where('message.deleted_at', 'is', null)
    .where(
      mailboxProcessingSourcePredicate({
          tenantId: 'message.tenant_id',
          ownerUserId: 'message.user_id',
          sourceAccountId: 'message.source_account_id',
        }, input.userId, false)
    )
    .orderBy('correction.email_id')
    .orderBy('correction.created_at', 'desc')
    .orderBy('correction.id', 'desc')

  return keysetPage({
    query: trx
      .selectFrom(query.as('sender_corrections'))
      .select(['email_id', 'value', 'created_at', 'id']),
    key: 'email_id',
    after,
  })
}
export async function readFailedAttachmentMessagesPage(
  input: {
    tenantId: string
    userId: string
    provider: 'google' | 'microsoft' | 'imap' | 'sara'
    sourceAccountId: string
  },
  after?: string | null,
  size?: number
) {
  const db = resolveTenantConnection(input.tenantId)
  let query = db
    .selectFrom('email_attachment as attachment')
    .where('attachment.tenant_id', '=', input.tenantId)
    .innerJoin('email_attachment_source as source', 'source.email_attachment_id', 'attachment.id')
    .innerJoin('email_message as message', (join) =>
      join
        .onRef('message.id', '=', 'attachment.email_message_id')
        .onRef('message.tenant_id', '=', 'attachment.tenant_id')
    )
    .select([
      'attachment.id as email_attachment_id',
      'attachment.email_message_id as email_message_id',
      'attachment.filename as filename',
      'attachment.mime_type as mime_type',
      'attachment.size_bytes as size_bytes',
      'attachment.source_provider as source_provider',
      'attachment.source_account_id as source_account_id',
      'attachment.source_object_id as source_object_id',
      'source.provider_message_id as provider_message_id',
      'source.provider_attachment_id as provider_attachment_id',
    ])
    .where('attachment.tenant_id', '=', input.tenantId)
    .where('attachment.user_id', '=', input.userId)
    .where('attachment.source_provider', '=', input.provider)
    .where('attachment.source_account_id', '=', input.sourceAccountId)
    .where('attachment.deleted_at', 'is', null)
    .where('attachment.superseded_by_attachment_id', 'is', null)
    .where(emailMessageCorrespondencePredicate('message'))
    .where('attachment.asset_id', 'is', null)
    .where((eb) =>
      eb.or([
        eb('attachment.dam_ingest_status', '=', 'failed'),
        eb('attachment.dam_ingest_status', '=', 'pending'),
      ])
    )
    .select('attachment.updated_at as updated_at')

  if (env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC) {
    query = query.where(
      'message.received_at',
      '>',
      new Date(env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC)
    )
  }

  return keysetPage({
    query: db
      .selectFrom(query.as('failed_attachment_messages'))
      .select([
        'email_attachment_id',
        'email_message_id',
        'filename',
        'mime_type',
        'size_bytes',
        'source_provider',
        'source_account_id',
        'source_object_id',
        'provider_message_id',
        'provider_attachment_id',
        'updated_at',
      ]),
    key: ['updated_at', 'email_attachment_id'],
    after,
    size,
  })
}

/** Existing complete-array consumers drain each explicit continuation. */
export async function collectEmailMessagePages<Row>(
  readPage: (after: string | null) => Promise<import('../paging').KeysetPage<Row>>
): Promise<Row[]> {
  const rows: Row[] = []
  let after: string | null = null
  do {
    const page = await readPage(after)
    rows.push(...page.rows)
    after = page.next
  } while (after)
  return rows
}

export function workspaceListSelectionSql<Relation extends boolean = false>(
  base: import('kysely').OperationNodeSource,
  input: EmailGateEmailsQuery,
  options: {
    relation?: Relation
    limit: number
    offset: number
    sortPreset: EmailWorkspaceSortPreset
    includeSkipped: boolean
    actionableOnly: boolean
    processingState: EmailProcessingState | null
    skipReasonFilter: string | null
    preparedIds?: string[]
  }
) {
  const filters = [sql`TRUE`]
  const equal = (column: string, value: unknown) => {
    if (value) filters.push(sql`${sql.ref(column)} = ${value}`)
  }
  if (!options.includeSkipped) filters.push(sql`decision_status IS DISTINCT FROM 'skipped'`)
  equal('processing_state', options.processingState)
  if (options.skipReasonFilter) {
    filters.push(sql`processing_state='skipped'`)
    filters.push(
      options.skipReasonFilter === UNRECORDED_SKIP_REASON_FILTER
        ? sql`skip_reason IS NULL`
        : sql`skip_reason=${options.skipReasonFilter}`
    )
  }
  equal('gate_decision', input.lane_a_decision)
  equal('route_decision', input.lane_b_route)
  equal('importance_band', input.importance_band)
  equal('urgency_band', input.urgency_band)
  equal('takeover_status', input.takeover_status)
  if (input.hat_id)
    filters.push(sql`(final_hat_id=${input.hat_id}::uuid OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(top_hat_candidates_json)='array'
      THEN top_hat_candidates_json ELSE '[]'::jsonb END) candidate
    WHERE candidate->>'hat_id'=${input.hat_id}))`)
  if (typeof input.known_sender === 'boolean') filters.push(sql`known_sender=${input.known_sender}`)
  const actionable = sql`gate_decision IN ('keep_high','keep_normal','keep_low')
    AND route_decision IN ('priority','normal','hold') AND (takeover_status='suggested'
      OR importance_band='high' OR urgency_band='high' OR route_decision='priority')`
  if (options.actionableOnly) filters.push(actionable)
  if (input.prepared_only) filters.push(sql`prepared=TRUE`)
  if (typeof input.unread === 'boolean') filters.push(sql`unread=${input.unread}`)
  if (typeof input.has_attachments === 'boolean')
    filters.push(sql`has_attachments=${input.has_attachments}`)
  if (typeof input.not_sorted_out === 'boolean')
    filters.push(sql`(gate_decision IS DISTINCT FROM 'drop'
    AND gate_decision IS DISTINCT FROM 'quarantine' AND route_decision IS DISTINCT FROM 'suppress')=${input.not_sorted_out}`)
  const received = sql`COALESCE(extract(epoch FROM date_trunc('second',COALESCE(received_at,ingested_at)))*1000,0)::double precision`
  const importance = sql`COALESCE(importance_score,-1)::double precision`
  const urgency = sql`COALESCE(urgency_score,-1)::double precision`
  const sort =
    options.sortPreset === 'urgency'
      ? sql`${urgency}*1000000+${importance}*1000+${received}/1000000`
      : options.sortPreset === 'importance'
        ? sql`${importance}*1000000+${urgency}*1000+${received}/1000000`
        : options.sortPreset === 'combined'
          ? sql`${importance}*1000000+${urgency}*10000+COALESCE(takeover_confidence,-1)*100+${received}/1000000`
          : received
  const count = (predicate: import('kysely').RawBuilder<unknown>) =>
    sql`count(*) FILTER (WHERE ${predicate})::int`
  const latestLane = (table: string, columns: string[]) => sql`
    SELECT DISTINCT ON (r.email_id) r.email_id,${sql.join(columns.map((column) => sql.ref(`r.${column}`)))}
    FROM ${sql.table(table)} r WHERE r.tenant_id=${input.tenantId}::uuid
      AND r.email_id=ANY(ARRAY(SELECT id FROM base))
    ORDER BY r.email_id,r.processed_at DESC,r.created_at DESC`
  return sql<
    Relation extends true
      ? { id: string | null; ordinal: string; metrics: Record<string, any> }
      : { ids: string[]; metrics: Record<string, any> }
  >`
    WITH base AS MATERIALIZED (${base}),
    corrections AS MATERIALIZED (SELECT DISTINCT ON (email_id,field) email_id,field,value
      FROM email_classification_correction WHERE tenant_id=${input.tenantId}::uuid
        AND user_id=${input.userId}::uuid AND action='correct'
      ORDER BY email_id,field,created_at DESC,id DESC),
    rules AS MATERIALIZED (SELECT * FROM email_classification_rule
      WHERE tenant_id=${input.tenantId}::uuid AND user_id=${input.userId}::uuid AND status='active'),
    latest_a AS MATERIALIZED (${latestLane('email_qualification', ['gate_decision'])}),
    latest_b AS MATERIALIZED (${latestLane('email_semantic', ['route_decision'])}),
    latest_d AS MATERIALIZED (${latestLane('email_lane_d_result', [
      'decision_status',
      'takeover_status',
      'takeover_confidence',
      'final_hat_id',
      'importance_band',
      'urgency_band',
      'importance_score',
      'urgency_score',
      ...(input.hat_id ? ['top_hat_candidates_json'] : []),
      ...(typeof input.known_sender === 'boolean' ? ['relationship_signals_json'] : []),
    ])}),
    weighted AS MATERIALIZED (
      SELECT base.id,base.received_at,base.ingested_at,base.unread,base.has_attachments,
        base.id=ANY(${options.preparedIds ?? []}::uuid[]) AS prepared,
        a.gate_decision,b.route_decision,d.decision_status,d.takeover_status,
        d.takeover_confidence,d.final_hat_id,
        ${input.hat_id ? sql`d.top_hat_candidates_json,` : sql``}
        NULLIF(btrim(h.name),'') AS final_hat_name,
        COALESCE(ci.value,ri.value,CASE WHEN offer.email_message_id IS NOT NULL THEN 'low' END,d.importance_band) AS importance_band,
        COALESCE(cu.value,ru.value,d.urgency_band) AS urgency_band,
        CASE COALESCE(ci.value,ri.value,CASE WHEN offer.email_message_id IS NOT NULL THEN 'low' END)
          WHEN 'high' THEN greatest(COALESCE(d.importance_score,45),70)
          WHEN 'low' THEN least(COALESCE(d.importance_score,45),44)
          WHEN 'normal' THEN greatest(45,least(COALESCE(d.importance_score,45),69.99))
          ELSE d.importance_score END AS importance_score,
        CASE COALESCE(cu.value,ru.value)
          WHEN 'high' THEN greatest(COALESCE(d.urgency_score,45),70)
          WHEN 'low' THEN least(COALESCE(d.urgency_score,45),44)
          WHEN 'normal' THEN greatest(45,least(COALESCE(d.urgency_score,45),69.99))
          ELSE d.urgency_score END AS urgency_score,
        CASE WHEN ai_processing_state IN ('pending','processing','completed','failed','skipped')
          THEN ai_processing_state END AS processing_state,
        CASE WHEN ai_processing_state='skipped' THEN COALESCE(
          ${
            options.relation
              ? sql`skip_reason_recorded`
              : sql`CASE WHEN jsonb_typeof(flags#>'{triage_step_status,skipped_reason}')='string'
            THEN NULLIF(btrim(flags#>>'{triage_step_status,skipped_reason}'),'') END`
          },
          CASE WHEN ${options.relation ? sql`sender_policy_action` : sql`btrim(flags#>>'{sender_policy,action}')`}='deny'
            THEN 'sender_policy_deny' END)
          END AS skip_reason,
        ${
          typeof input.known_sender === 'boolean'
            ? sql`(COALESCE(d.relationship_signals_json->'sender_known'='true'::jsonb,FALSE)
          OR EXISTS (SELECT 1 FROM email_contact_link l JOIN contact c ON c.id=l.contact_id
            AND c.tenant_id=${input.tenantId}::uuid
            WHERE l.tenant_id=${input.tenantId}::uuid AND l.email_message_id=base.id AND l.link_role='from')
          OR EXISTS (SELECT 1 FROM contact c WHERE c.tenant_id=${input.tenantId}::uuid AND (
            lower(c.contacts->>'email')=lower(NULLIF(btrim(base.from_email_norm),''))
            OR EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(c.contacts->'emails','[]'::jsonb)) e
              WHERE lower(e->>'value')=lower(NULLIF(btrim(base.from_email_norm),'')))))) `
            : sql`FALSE`
        } AS known_sender
      -- Each latest set contains at most one row per base ID and no IDs outside base.
      -- FULL JOIN therefore retains the same rows/nulls as LEFT JOIN, while preventing
      -- a one-row base estimate from rescanning each complete latest set for every mail.
      FROM base FULL JOIN latest_a a ON a.email_id=base.id
      FULL JOIN latest_b b ON b.email_id=base.id FULL JOIN latest_d d ON d.email_id=base.id
      LEFT JOIN hats h ON h.id=d.final_hat_id AND h.tenant_id=${input.tenantId}::uuid
      LEFT JOIN public.email_index_classification offer ON ${mailVerdictMatchesCurrentRevision('offer', 'base')}
        AND base.deleted_at IS NULL AND ${mailVerdictIsOffer('offer')}
      CROSS JOIN LATERAL (SELECT lower(NULLIF(btrim(base.from_email_norm),'')) AS address) sender
      LEFT JOIN corrections ci ON ci.email_id=base.id AND ci.field='importance'
      LEFT JOIN corrections cu ON cu.email_id=base.id AND cu.field='urgency'
      LEFT JOIN LATERAL (SELECT r.value FROM rules r
        WHERE r.tenant_id=${input.tenantId}::uuid AND r.user_id=base.user_id AND r.status='active'
          AND r.field='importance' AND ((r.scope='sender' AND r.match_value=sender.address)
            OR (r.scope='domain' AND r.match_value=regexp_replace(sender.address,'^.*@','')))
        ORDER BY (r.scope='sender') DESC,r.created_at DESC,r.id DESC LIMIT 1) ri ON TRUE
      LEFT JOIN LATERAL (SELECT r.value FROM rules r
        WHERE r.tenant_id=${input.tenantId}::uuid AND r.user_id=base.user_id AND r.status='active'
          AND r.field='urgency' AND ((r.scope='sender' AND r.match_value=sender.address)
            OR (r.scope='domain' AND r.match_value=regexp_replace(sender.address,'^.*@','')))
        ORDER BY (r.scope='sender') DESC,r.created_at DESC,r.id DESC LIMIT 1) ru ON TRUE
    ), filtered AS MATERIALIZED (SELECT *,row_number() OVER (
        ORDER BY ${sort} DESC,received_at DESC,ingested_at DESC,id DESC) AS ordinal
      FROM weighted WHERE ${sql.join(filters, sql` AND `)}),
    page AS (SELECT id,ordinal FROM filtered ORDER BY ordinal LIMIT ${options.limit} OFFSET ${options.offset}),
    census AS (SELECT jsonb_build_object('total_rows',count(*)::int,
        'unread_total',${count(sql`unread=TRUE`)},
        'attachments_total',${count(sql`has_attachments=TRUE`)},
        'actionable_total',${count(actionable)},
        'prepared_total',${count(sql`prepared=TRUE`)},
        'effective_importance_high',${count(sql`importance_band='high'`)},
        'processing',jsonb_build_object(
          'pending',${count(sql`processing_state='pending'`)},'processing',${count(sql`processing_state='processing'`)},
          'completed',${count(sql`processing_state='completed'`)},'failed',${count(sql`processing_state='failed'`)},
          'skipped',${count(sql`processing_state='skipped'`)},'unknown_state',${count(sql`processing_state IS NULL`)},
          'skipped_without_reason',${count(sql`processing_state='skipped' AND skip_reason IS NULL`)},
          'skip_reasons',COALESCE((SELECT jsonb_agg(reason_count) FROM (
            SELECT skip_reason AS reason,count(*)::int AS count FROM filtered
            WHERE processing_state='skipped' AND skip_reason IS NOT NULL GROUP BY skip_reason) reason_count),'[]'::jsonb)),
        'lane_a',jsonb_build_object('keep',${count(sql`left(gate_decision,5)='keep_'`)},
          'quarantine',${count(sql`gate_decision='quarantine'`)},'drop',${count(sql`gate_decision='drop'`)}),
        'lane_b',jsonb_build_object('priority',${count(sql`route_decision='priority'`)},
          'normal',${count(sql`route_decision='normal'`)},'hold',${count(sql`route_decision='hold'`)},
          'suppress',${count(sql`route_decision='suppress'`)}),
        'lane_d',jsonb_build_object('importance_high',${count(sql`importance_band='high'`)},
          'urgency_high',${count(sql`urgency_band='high'`)},'takeover_suggested',${count(sql`takeover_status='suggested'`)},
          'decision_complete',${count(sql`decision_status='complete'`)}),
        'top_hats',COALESCE((SELECT jsonb_agg(hats) FROM (SELECT final_hat_name AS hat_name,count(*)::int AS count
          FROM filtered WHERE final_hat_name IS NOT NULL GROUP BY final_hat_name
          ORDER BY count(*) DESC,min(ordinal) LIMIT 5) hats),'[]'::jsonb)) AS metrics FROM filtered)
    ${
      options.relation
        ? sql`
      SELECT filtered.id,filtered.ordinal,census.metrics FROM filtered CROSS JOIN census
      WHERE filtered.ordinal > ${options.offset}
      UNION ALL
      SELECT NULL::uuid AS id,${options.offset + 1}::bigint AS ordinal,census.metrics FROM census
      WHERE NOT EXISTS (SELECT 1 FROM filtered WHERE ordinal > ${options.offset})
    `
        : sql`
      SELECT COALESCE((SELECT jsonb_agg(id ORDER BY ordinal) FROM page),'[]'::jsonb) AS ids,census.metrics FROM census
    `
    }
  `
}

export const UNRECORDED_SKIP_REASON_FILTER = 'unrecorded'
export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}
export function normalizeText(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}
export function formatDay(value: Date): string {
  const year = value.getFullYear()
  const month = String(value.getMonth() + 1).padStart(2, '0')
  const day = String(value.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}
export function getDayRange(
  timeframeInput?: EmailWorkspaceTimeframe | null,
  dayInput?: string | null,
  dateFromInput?: string | null,
  dateToInput?: string | null
): {
  day: string | null
  from: Date | null
  to: Date | null
  label: string
  timeframe: EmailWorkspaceTimeframe
} {
  const now = new Date()
  const timeframe = timeframeInput ?? 'today'
  if (timeframe === 'all') {
    return { day: null, from: null, to: null, label: 'All time', timeframe }
  }
  if (timeframe === 'yesterday') {
    const day = new Date(now)
    day.setDate(day.getDate() - 1)
    const formatted = formatDay(day)
    return {
      day: formatted,
      from: new Date(`${formatted}T00:00:00`),
      to: new Date(`${formatted}T23:59:59.999`),
      label: 'Yesterday',
      timeframe,
    }
  }
  if (timeframe === 'last_7d' || timeframe === 'last_30d' || timeframe === 'last_90d') {
    const span = timeframe === 'last_7d' ? 6 : timeframe === 'last_30d' ? 29 : 89
    const toDay = formatDay(now)
    const fromDate = new Date(now)
    fromDate.setDate(fromDate.getDate() - span)
    const fromDay = formatDay(fromDate)
    return {
      day: null,
      from: new Date(`${fromDay}T00:00:00`),
      to: new Date(`${toDay}T23:59:59.999`),
      label:
        timeframe === 'last_7d'
          ? 'Last 7 days'
          : timeframe === 'last_30d'
            ? 'Last 30 days'
            : 'Last 3 months',
      timeframe,
    }
  }
  const explicitFrom = normalizeText(dateFromInput)
  const explicitTo = normalizeText(dateToInput)
  if (timeframe === 'custom' && (explicitFrom || explicitTo)) {
    const fromDay = explicitFrom || explicitTo || formatDay(now)
    const toDay = explicitTo || explicitFrom || fromDay
    const from = new Date(`${fromDay}T00:00:00`)
    const to = new Date(`${toDay}T23:59:59.999`)
    if (!Number.isNaN(from.getTime()) && !Number.isNaN(to.getTime())) {
      return {
        day: fromDay,
        from,
        to,
        label: fromDay === toDay ? fromDay : `${fromDay} to ${toDay}`,
        timeframe,
      }
    }
  }
  const day = normalizeText(dayInput) || formatDay(now)
  const from = new Date(`${day}T00:00:00`)
  const to = new Date(`${day}T23:59:59.999`)
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    const fallbackDay = formatDay(now)
    return {
      day: fallbackDay,
      from: new Date(`${fallbackDay}T00:00:00`),
      to: new Date(`${fallbackDay}T23:59:59.999`),
      label: fallbackDay,
      timeframe: 'today',
    }
  }
  return {
    day,
    from,
    to,
    label: timeframe === 'today' ? 'Today' : day,
    timeframe: timeframe === 'custom' ? 'custom' : 'today',
  }
}
/** Completed screening is history, regardless of the current configuration or lease state. */
export function emailGatePreviouslyScreenedPredicate(alias: string) {
  return sql<boolean>`(
    COALESCE(${sql.ref(`${alias}.gate_state`)} IN ('done', 'skipped'), false)
    OR ${sql.ref(`${alias}.gate_processed_at`)} IS NOT NULL
    OR EXISTS (
      SELECT 1 FROM pipeline_run prior_gate
      WHERE prior_gate.tenant_id = ${sql.ref(`${alias}.tenant_id`)}
        AND prior_gate.object_id = ${sql.ref(`${alias}.id`)}
        AND prior_gate.object_type = 'email_message'
        AND prior_gate.lane = 'email.gate'
        AND prior_gate.status = 'success'
    )
    OR EXISTS (
      SELECT 1 FROM pipeline_run_archive archived_gate
      WHERE archived_gate.tenant_id = ${sql.ref(`${alias}.tenant_id`)}
        AND archived_gate.object_id = ${sql.ref(`${alias}.id`)}
        AND archived_gate.object_type = 'email_message'
        AND archived_gate.lane = 'email.gate'
        AND archived_gate.status = 'success'
    )
  )`
}

/** A single stable Gate run owns all retries; the full-screening receipt stays immutable. */
export const EMAIL_GATE_LANE_E_RETRY_VERSION = 'email_gate_lane_e_retry.v1'

export function emailGateLaneERetryPredicate(alias: string) {
  return sql<boolean>`(
    EXISTS (
      SELECT 1 FROM pipeline_run unfinished_e
      WHERE unfinished_e.tenant_id = ${sql.ref(`${alias}.tenant_id`)}
        AND unfinished_e.object_id = ${sql.ref(`${alias}.id`)}
        AND unfinished_e.lane = 'email.gate'
        AND unfinished_e.step_version = ${EMAIL_GATE_LANE_E_RETRY_VERSION}
        AND unfinished_e.status IN ('running', 'error')
    )
    AND (${sql.ref(`${alias}.gate_state`)} IS DISTINCT FROM 'error'
      OR ${sql.ref(`${alias}.gate_next_retry_at`)} <= now())
    AND NOT EXISTS (
      SELECT 1 FROM pipeline_run retry_run
      WHERE retry_run.tenant_id = ${sql.ref(`${alias}.tenant_id`)}
        AND retry_run.object_id = ${sql.ref(`${alias}.id`)}
        AND retry_run.lane = 'email.gate'
        AND retry_run.step_version = ${EMAIL_GATE_LANE_E_RETRY_VERSION}
        AND retry_run.status IN ('success', 'permanent_error')
    )
  )`
}


/** Lease success writes completed; bulk mail must retain its terminal skipped state. */
export function restoreBulkEnrichmentSkipped(scope: TenantScope, messageId: string) {
  return tenantUpdate(scope, 'email_message')
    .set({ ai_processing_state: 'skipped' })
    .where('id', '=', messageId)
    .where('feed_state', '=', 'skipped')
    .where(sql<string>`flags->'triage_step_status'->>'skipped_reason'`, '=', 'bulk_band')
    .execute()
}

type AuthorityReassessmentScope = { tenantId: string; userId: string; messageId: string; trx?: Kysely<Database> }

export async function findAuthorityReassessmentSource(scope: AuthorityReassessmentScope) {
  return (await sql<{
      from_email_norm: string | null
    }>`
      SELECT m.from_email_norm
      FROM email_message m
      LEFT JOIN object_ref o ON o.tenant_id=m.tenant_id AND o.object_type='email_message' AND o.object_id=m.id
      JOIN integration_account a ON a.tenant_id=m.tenant_id AND a.id=m.source_account_id AND a.user_id=m.user_id
      WHERE m.tenant_id=${scope.tenantId}::uuid AND m.user_id=${scope.userId}::uuid AND m.id=${scope.messageId}::uuid
        AND m.deleted_at IS NULL AND m.direction='inbound' AND ${emailMessageCorrespondencePredicate('m')}
        AND (o.id IS NULL OR (NOT o.no_ai_usage AND o.deleted_at IS NULL)) AND a.deleted_at IS NULL AND a.status='active'
        AND NOT EXISTS (SELECT 1 FROM object_ref thread_policy WHERE thread_policy.tenant_id=m.tenant_id
          AND thread_policy.object_type='email_thread' AND thread_policy.object_id=m.thread_id
          AND (thread_policy.no_ai_usage OR thread_policy.deleted_at IS NOT NULL))
    `.execute(scope.trx ?? resolveTenantConnection(scope.tenantId))).rows[0]
}

export async function findAuthorityReassessmentCurrent(scope: AuthorityReassessmentScope) {
  return (await sql<{ object_ref_id: string; source_hash: string; source_account_id: string }>`
      SELECT o.id AS object_ref_id,o.source_hash,m.source_account_id FROM email_message m
      JOIN object_ref o ON o.tenant_id=m.tenant_id AND o.object_type='email_message' AND o.object_id=m.id
      WHERE m.tenant_id=${scope.tenantId}::uuid AND m.user_id=${scope.userId}::uuid AND m.id=${scope.messageId}::uuid
        AND o.deleted_at IS NULL AND NOT o.no_ai_usage AND o.source_hash IS NOT NULL
    `.execute(scope.trx ?? resolveTenantConnection(scope.tenantId))).rows[0]
}

export async function findAuthorityReassessmentPrior(scope: AuthorityReassessmentScope, sourceHash: string) {
  return (await sql<{ important: boolean; urgent: boolean; reason: string; needs_decision: boolean;
      decision_question: string | null; due_at: Date | string | null; provider: string; model: string }>`
      SELECT important,urgent,reason,needs_decision,decision_question,due_at,provider,model
      FROM email_message_assessment WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid
        AND email_message_id=${scope.messageId}::uuid AND source_hash=${sourceHash} AND status='complete'
    `.execute(scope.trx ?? resolveTenantConnection(scope.tenantId))).rows[0]
}

export async function emailIndexExecutionMailAllowed(
  db: Kysely<Database>, tenantId: string, userId: string, messageId: string, cutoff: Date
): Promise<boolean> {
  const result = await sql<{ allowed: boolean }>`SELECT ${originalMailArrivedAfter(cutoff, 'release_execution_mail')} AS allowed
    FROM public.email_message release_execution_mail WHERE release_execution_mail.tenant_id=${tenantId}::uuid
      AND release_execution_mail.id=${messageId}::uuid AND release_execution_mail.user_id=${userId}::uuid`.execute(db)
  return result.rows[0]?.allowed === true
}

export function findAttachmentReconciliationMessage(
  db: Kysely<Database> | Transaction<Database>, tenantId: string, userId: string, messageId: string
) {
  return db.selectFrom('email_message').select(['id', 'source_provider', 'source_account_id', 'provider_message_id'])
    .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
    .where('id', '=', messageId).where('deleted_at', 'is', null).executeTakeFirst()
}


export type EmailSpeakerOriginalRow = {
  id: string
  from_email_norm: string | null
  from_name: string | null
  sent_at: Date | string | null
  body_html: string | null
  body_text: string | null
  message_id_header: string | null
  internet_message_id: string | null
}
function speakerOriginalHeaderIds(
  input: EmailSpeakerOriginalTarget,
  normalizeMessageId: (value: string | null | undefined) => string | null
) {
  return [
    ...new Set(
      [input.inReplyTo, ...input.references]
        .map(normalizeMessageId)
        .filter((id): id is string => Boolean(id))
    ),
  ]
}

const speakerOriginalColumns = sql`em.id, em.from_email_norm, em.from_name, em.sent_at,
  em.body_html, em.body_text, em.message_id_header, em.internet_message_id`
const speakerOriginalTime = sql`COALESCE(em.sent_at,em.received_at,em.ingested_at)`

function speakerOriginalOrderSql(
  headerIds: RawBuilder<unknown>,
  ownAddresses: readonly string[],
  originalTime = speakerOriginalTime
) {
  return sql`(lower(btrim(em.message_id_header, ' <>')) = ANY(${headerIds})
        OR lower(btrim(em.internet_message_id, ' <>')) = ANY(${headerIds})) DESC,
      lower(btrim(em.from_email_norm)) = ANY(${ownAddresses}::text[]) DESC,
      ${originalTime} DESC, em.id DESC`
}

/** Complete admitted RFC/thread history in the same real user mailbox. */
export function emailSpeakerOriginalsRepositorySql(
  input: EmailSpeakerOriginalLookup,
  ownAddresses: readonly string[],
  admittedSource: RawBuilder<boolean>,
  normalizeMessageId: (value: string | null | undefined) => string | null
) {
  const messageIds = speakerOriginalHeaderIds(input, normalizeMessageId)
  const boundary = input.sentAt ?? input.receivedAt ?? input.ingestedAt
  return sql<EmailSpeakerOriginalRow>`/* speaker_originals_v2 */ /* repo:email_message.speaker_originals */
    SELECT ${speakerOriginalColumns}
    FROM public.email_message em
    WHERE em.tenant_id = ${input.tenantId}::uuid AND em.user_id = ${input.userId}::uuid
      AND em.source_account_id = ${input.sourceAccountId}::uuid AND em.source_provider = ${input.provider}
      AND em.source_object_id <> ${input.sourceObjectId}
      AND ${admittedSource}
      AND ${boundary}::timestamptz IS NOT NULL
      AND ${speakerOriginalTime} <= ${boundary}::timestamptz
      AND em.id IN (
        SELECT id FROM (
          SELECT c.id FROM public.email_message c
          WHERE c.tenant_id = ${input.tenantId}::uuid AND c.thread_id = ${input.threadId}::uuid
          UNION
          SELECT c.id FROM public.email_message c
          WHERE c.tenant_id = ${input.tenantId}::uuid
            AND c.user_id = ${input.userId}::uuid AND c.source_account_id = ${input.sourceAccountId}::uuid
            AND c.deleted_at IS NULL
            AND c.speaker_header_id_norm = ANY(${messageIds}::text[])
          UNION
          SELECT c.id FROM public.email_message c
          WHERE c.tenant_id = ${input.tenantId}::uuid
            AND c.user_id = ${input.userId}::uuid AND c.source_account_id = ${input.sourceAccountId}::uuid
            AND c.deleted_at IS NULL
            AND c.speaker_internet_id_norm = ANY(${messageIds}::text[])
          UNION
          -- Rows whose projection is not filled yet (backfill pending): normalise only the unfilled field, once per mailbox.
          SELECT c.id FROM public.email_message c
          WHERE c.tenant_id = ${input.tenantId}::uuid
            AND c.user_id = ${input.userId}::uuid AND c.source_account_id = ${input.sourceAccountId}::uuid
            AND c.deleted_at IS NULL
            AND ((c.speaker_header_id_norm IS NULL AND c.message_id_header IS NOT NULL
                  AND lower(btrim(c.message_id_header, ' <>')) = ANY(${messageIds}::text[]))
              OR (c.speaker_internet_id_norm IS NULL AND c.internet_message_id IS NOT NULL
                  AND lower(btrim(c.internet_message_id, ' <>')) = ANY(${messageIds}::text[])))
        ) k
      )
    ORDER BY ${speakerOriginalOrderSql(sql`${messageIds}::text[]`, ownAddresses)}`
}

/** Resolve page keys once, then return one copy of each original with its per-target ranks. */
export function emailSpeakerOriginalsBatchRepositorySql(
  scope: EmailSpeakerScope,
  inputs: readonly EmailSpeakerOriginalTarget[],
  ownAddresses: readonly string[],
  admittedSource: RawBuilder<boolean>,
  normalizeMessageId: (value: string | null | undefined) => string | null
) {
  const requested = inputs.map((input, position) => ({
    position, provider: input.provider, source_object_id: input.sourceObjectId, thread_id: input.threadId,
    boundary: input.sentAt ?? input.receivedAt ?? input.ingestedAt ?? null,
    header_ids: speakerOriginalHeaderIds(input, normalizeMessageId),
  }))
  const candidateScope = sql`c.tenant_id = ${scope.tenantId}::uuid AND c.user_id = ${scope.userId}::uuid
      AND c.source_account_id = ${scope.sourceAccountId}::uuid AND c.deleted_at IS NULL`
  return sql<EmailSpeakerOriginalRow & { target_ranks: [position: number, rank: number][] }>`
    /* speaker_originals_batch_v1 */ /* repo:email_message.speaker_originals */
    WITH requested AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(requested)}::jsonb) AS target(
        position integer, provider public.provider_enum, source_object_id text, thread_id uuid,
        boundary timestamptz, header_ids text[])
      WHERE target.boundary IS NOT NULL
    ), requested_headers AS MATERIALIZED (
      SELECT target.position, target.provider, header.id
      FROM requested target CROSS JOIN LATERAL unnest(target.header_ids) AS header(id)
    ), thread_matches AS MATERIALIZED (
      SELECT c.id, c.thread_id, c.source_provider AS provider
      FROM (SELECT DISTINCT provider, thread_id FROM requested WHERE thread_id IS NOT NULL) AS key
      JOIN public.email_message c ON c.thread_id = key.thread_id AND c.source_provider = key.provider
      WHERE ${candidateScope}
    ), header_keys AS (
      SELECT provider, array_agg(DISTINCT id) AS ids FROM requested_headers GROUP BY provider
    ), header_matches AS MATERIALIZED (
      SELECT key.provider, match.id, match.header_id
      FROM header_keys key CROSS JOIN LATERAL (
        SELECT c.id, c.speaker_header_id_norm AS header_id
        FROM public.email_message c WHERE ${candidateScope} AND c.source_provider = key.provider
          AND c.speaker_header_id_norm = ANY(key.ids)
        UNION ALL
        SELECT c.id, c.speaker_internet_id_norm AS header_id
        FROM public.email_message c WHERE ${candidateScope} AND c.source_provider = key.provider
          AND c.speaker_internet_id_norm = ANY(key.ids)
        UNION ALL
        SELECT c.id, pending.header_id
        FROM public.email_message c CROSS JOIN LATERAL (VALUES
          (CASE WHEN c.speaker_header_id_norm IS NULL THEN lower(btrim(c.message_id_header, ' <>')) END),
          (CASE WHEN c.speaker_internet_id_norm IS NULL THEN lower(btrim(c.internet_message_id, ' <>')) END)
        ) AS pending(header_id)
        WHERE ${candidateScope} AND c.source_provider = key.provider
          AND ((c.speaker_header_id_norm IS NULL AND c.message_id_header IS NOT NULL)
            OR (c.speaker_internet_id_norm IS NULL AND c.internet_message_id IS NOT NULL))
          AND pending.header_id = ANY(key.ids)
      ) match
    ), candidates AS MATERIALIZED (
      SELECT target.position, match.id FROM requested target
      JOIN thread_matches match USING (provider, thread_id)
      UNION
      SELECT header.position, match.id FROM requested_headers header
      JOIN header_matches match ON match.provider = header.provider AND match.header_id = header.id
    ), admitted AS MATERIALIZED (
      SELECT original.*
      FROM (SELECT DISTINCT id FROM candidates) candidate
      CROSS JOIN LATERAL (
        SELECT ${speakerOriginalColumns}, em.source_object_id, ${speakerOriginalTime} AS original_time
        FROM public.email_message em
        WHERE em.id = candidate.id AND em.tenant_id = ${scope.tenantId}::uuid
          AND em.user_id = ${scope.userId}::uuid AND em.source_account_id = ${scope.sourceAccountId}::uuid
          AND ${admittedSource}
        -- Keep admission as a primary-key lookup. Flattening scans mailbox correspondence first.
        OFFSET 0
      ) original
    ), ranked AS (
      SELECT em.id, target.position, row_number() OVER (PARTITION BY target.position
        ORDER BY ${speakerOriginalOrderSql(sql`target.header_ids`, ownAddresses, sql`em.original_time`)}) AS rank
      FROM candidates candidate JOIN requested target USING (position)
      JOIN admitted em ON em.id = candidate.id
      WHERE em.source_object_id <> target.source_object_id AND em.original_time <= target.boundary
    ), ranks AS (
      SELECT id, jsonb_agg(jsonb_build_array(position, rank)) AS target_ranks FROM ranked GROUP BY id
    )
    SELECT ${speakerOriginalColumns}, ranks.target_ranks FROM admitted em JOIN ranks USING (id)`
}

/** Find a message that makes a legacy thread unsafe to rebuild as a single account. */
export async function findThreadMessageFromDifferentAccount(input: {
  tenantId: string; threadId: string; sourceAccountId: string
}) {
  return resolveTenantConnection(input.tenantId)
    .selectFrom('email_message')
    .select(['id'])
    .where('tenant_id', '=', input.tenantId)
    .where('thread_id', '=', input.threadId)
    .where('source_account_id', '!=', input.sourceAccountId)
    .executeTakeFirst()
}

/** Resolve a thread using message headers within the same mailbox. */
export async function findThreadByMessageHeaders(input: {
  tenantId: string; userId: string; sourceAccountId: string
  provider: 'google' | 'microsoft' | 'imap' | 'sara' | 'mail_import'
  headerCandidates: string[]
}) {
  return resolveTenantConnection(input.tenantId)
    .selectFrom('email_message')
    .innerJoin('email_thread as candidate_thread', 'candidate_thread.id', 'email_message.thread_id')
    .select(['email_message.thread_id'])
    .where('email_message.tenant_id', '=', input.tenantId)
    .where('email_message.user_id', '=', input.userId)
    .where('email_message.source_account_id', '=', input.sourceAccountId)
    .where('email_message.source_provider', '=', input.provider)
    .where('email_message.deleted_at', 'is', null)
    .where('candidate_thread.tenant_id', '=', input.tenantId)
    .where('candidate_thread.user_id', '=', input.userId)
    .where('candidate_thread.source_account_id', '=', input.sourceAccountId)
    .where('candidate_thread.deleted_at', 'is', null)
    .where('email_message.internet_message_id', 'in', input.headerCandidates)
    .orderBy('email_message.received_at', 'desc')
    .orderBy('email_message.sent_at', 'desc')
    .executeTakeFirst()
}

function mailKindDirectionCandidate() {
  return sql<boolean>`message.direction='inbound' AND ${emailMessageKindSql('message')} IN ('draft','sara_draft')`
}
export async function countMailKindBackfill(scope: TenantScope) {
  const { tenantId } = scope
  const db = scope.trx ?? resolveTenantConnection(tenantId)
  const result = await sql<{ pending_metadata: string; direction_corrections: string }>`SELECT
    count(*) FILTER (WHERE message.message_kind IS NULL)::text AS pending_metadata,
    count(*) FILTER (WHERE ${mailKindDirectionCandidate()})::text AS direction_corrections
    FROM public.email_message message WHERE message.tenant_id=${tenantId}::uuid`.execute(db)
  return { pending_metadata: Number(result.rows[0]?.pending_metadata ?? 0),
    direction_corrections: Number(result.rows[0]?.direction_corrections ?? 0) }
}

/** Thin early-exit probes only; exact counts belong to the read-only plan. */
export async function pendingMailKindBackfill(scope: TenantScope) {
  const { tenantId } = scope
  const db = scope.trx ?? resolveTenantConnection(tenantId)
  const result = await sql<{ pending_metadata: boolean; known_direction_corrections: boolean }>`SELECT
    EXISTS(SELECT 1 FROM public.email_message message
      WHERE message.tenant_id=${tenantId}::uuid AND message.message_kind IS NULL) AS pending_metadata,
    EXISTS(SELECT 1 FROM public.email_message message WHERE message.tenant_id=${tenantId}::uuid
      AND message.direction='inbound' AND message.message_kind IN ('draft','sara_draft'))
      AS known_direction_corrections`.execute(db)
  return result.rows[0]!
}

export async function updateMailKindBackfill(scope: TenantScope, input: { mode: 'metadata' | 'direction'; afterId?: string | null }, batchSize: number, messageIds: string[]) {
      if (input.mode === 'metadata') {
        const updated = await sql<{ id: string }>`WITH candidates AS MATERIALIZED (
          SELECT message.id FROM public.email_message message
          WHERE message.tenant_id=${scope.tenantId}::uuid AND message.message_kind IS NULL
            ${input.afterId ? sql`AND message.id>${input.afterId}::uuid` : sql``}
          ORDER BY message.id LIMIT ${batchSize} FOR UPDATE SKIP LOCKED
        ), resolved AS MATERIALIZED (
          SELECT message.id,${emailMessageKindSql('message')} AS kind,
            public.email_message_effective_provider_state_v1(
              message.provider_state,message.deleted_at,message.flags,message.raw,message.folder_role,
              ${emailMessageKindSql('message')}) AS provider_state,
            ${emailMessageProviderFlagsSql('message')} AS native_flags
          FROM public.email_message message JOIN candidates ON candidates.id=message.id
          WHERE message.tenant_id=${scope.tenantId}::uuid
        ) UPDATE public.email_message message SET
          message_kind=resolved.kind,provider_state=resolved.provider_state,
          provider_flags=COALESCE(message.provider_flags,'{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object('answered',resolved.native_flags->'answered',
            'forwarded',resolved.native_flags->'forwarded','last_verb_executed',resolved.native_flags->'last_verb_executed'))
          FROM resolved WHERE message.tenant_id=${scope.tenantId}::uuid AND message.id=resolved.id
            AND message.message_kind IS NULL RETURNING message.id`.execute(scope.trx ?? resolveTenantConnection(scope.tenantId))
        return updated.rows.map(row => row.id).sort()
      } else {
        const updated = await sql<{ id: string }>`WITH candidates AS MATERIALIZED (
          SELECT message.id FROM public.email_message message WHERE message.tenant_id=${scope.tenantId}::uuid
            AND message.id=ANY(${sql`ARRAY[${sql.join(messageIds.map(id => sql`${id}::uuid`))}]`}::uuid[])
            AND ${mailKindDirectionCandidate()}
          ORDER BY message.id FOR UPDATE SKIP LOCKED
        ) UPDATE public.email_message message SET direction='outbound' FROM candidates
          WHERE message.tenant_id=${scope.tenantId}::uuid AND message.id=candidates.id
            AND ${mailKindDirectionCandidate()} RETURNING message.id`.execute(scope.trx ?? resolveTenantConnection(scope.tenantId))
        return updated.rows.map(row => row.id).sort()
      }
}

/** Read the source thread only when it contains correspondence mail. */
export function findCohortSourceThread(tenantId: string, threadId: string) {
  return tenantSelect({ tenantId }, 'email_thread')
    .where(sql<boolean>`EXISTS (SELECT 1 FROM public.email_message cohort_mail
      WHERE cohort_mail.tenant_id = ${tenantId} AND cohort_mail.tenant_id=email_thread.tenant_id
        AND cohort_mail.thread_id=email_thread.id
        AND ${emailMessageCorrespondencePredicate('cohort_mail')})`)
    .select([
      'id', 'primary_counterparty_domain', 'outbound_ratio', 'response_latency_avg_seconds',
      'first_message_at', 'last_message_at', 'message_count', 'ai_summary',
    ])
    .where('id', '=', threadId)
    .executeTakeFirst()
}

export function findCohortThreadMetrics(tenantId: string, threadIds: string[]) {
  return tenantSelect({ tenantId }, 'email_thread')
    .where(sql<boolean>`EXISTS (SELECT 1 FROM public.email_message cohort_mail
      WHERE cohort_mail.tenant_id = ${tenantId} AND cohort_mail.tenant_id=email_thread.tenant_id
        AND cohort_mail.thread_id=email_thread.id
        AND ${emailMessageCorrespondencePredicate('cohort_mail')})`)
    .select(['message_count', 'outbound_ratio', 'response_latency_avg_seconds'])
    .where('id', 'in', threadIds)
    .execute()
}

/** The inbound detail endpoint uses the same tenant, user and direction scope as its list. */
export async function findInboundPresentationDetail(
  db: Kysely<Database>,
  input: { tenantId: string; userId: string; emailId: string },
) {
  return db
    .selectFrom('email_message as em')
    .select([
      'em.id', 'em.received_at', 'em.from_addr', 'em.from_email_norm', 'em.from_name',
      'em.subject', 'em.snippet', 'em.spam_state', 'em.rspamd_score', 'em.rspamd_action',
    ])
    .where('em.tenant_id', '=', input.tenantId)
    .where('em.user_id', '=', input.userId)
    .where('em.id', '=', input.emailId)
    .where('em.deleted_at', 'is', null)
    .where('em.direction', '=', 'inbound')
    .executeTakeFirst()
}

/** Preserve the caller's database or transaction when resolving an attachment's parent. */
export function findAttachmentParentMessageDates(
  db: Kysely<Database>,
  input: { tenantId: string; userId: string; messageId: string },
) {
  return db.selectFrom('email_message')
    .select(['received_at', 'sent_at'])
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.messageId)
    .where('user_id', '=', input.userId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
}

/** Reads a previously admitted thread's open draft, including message-linked drafts. */
export function findOpenBackgroundThreadDraft(scope: { tenantId: string; userId: string; threadId: string; trx?: Kysely<Database> }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('outbound_draft').select(['id', 'thread_id'])
    .where('tenant_id', '=', scope.tenantId).where('user_id', '=', scope.userId)
    .where(eb => eb.or([eb('thread_id', '=', scope.threadId), eb.and([
      eb('thread_id', 'is', null),
      sql<boolean>`EXISTS(SELECT 1 FROM email_message original WHERE original.tenant_id=outbound_draft.tenant_id
        AND original.user_id=outbound_draft.user_id AND original.id::text=outbound_draft.reply_message_id
        AND original.thread_id=${scope.threadId}::uuid)`,
    ])])).where('state', '=', 'draft')
    .orderBy('created_at', 'asc').orderBy('id', 'asc').executeTakeFirst()
}

export function findBackgroundReplyThread(scope: { tenantId: string; userId: string; replyMessageId: string; trx?: Kysely<Database> }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('email_message').select('thread_id')
    .where('tenant_id', '=', scope.tenantId).where('user_id', '=', scope.userId)
    .where('id', '=', scope.replyMessageId).where('deleted_at', 'is', null).executeTakeFirst()
}

export function findAttachmentParentAutoGenerated(scope: { tenantId: string; attachmentId: string; trx?: Kysely<Database> }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId))
    .selectFrom('email_attachment as attachment').innerJoin('email_message as message', join => join
      .onRef('message.tenant_id', '=', 'attachment.tenant_id').onRef('message.id', '=', 'attachment.email_message_id'))
    .select('message.is_auto_generated').where('attachment.tenant_id', '=', scope.tenantId)
    .where('attachment.id', '=', scope.attachmentId).executeTakeFirst()
}

export function findMessageAutoGenerated(scope: { tenantId: string; messageId: string; trx?: Kysely<Database> }) {
  return (scope.trx ?? resolveTenantConnection(scope.tenantId)).selectFrom('email_message').select('is_auto_generated')
    .where('tenant_id', '=', scope.tenantId).where('id', '=', scope.messageId).executeTakeFirst()
}

/** Read one outbound message matching the triage sender candidate. */
export function findTriageOutboundHistory(input: { tenantId: string; userId: string; address: string; trx?: Kysely<Database> }) {
  return (input.trx ?? resolveTenantConnection(input.tenantId)).selectFrom('email_message')
    .select('id').where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId)
    .where('direction', '=', 'outbound').where('to_addrs', 'is not', null)
    .where(sql<boolean>`to_addrs::text ILIKE ${`%${input.address}%`}`).limit(1).executeTakeFirst()
}

/** Evaluate the configured search terms against one tenant-owned message. */
export function findTriageLexicalSignals(input: { tenantId: string; messageId: string; queries: string[]; trx?: Kysely<Database> }) {
  const projections = input.queries.map((query, idx) =>
    sql<boolean>`COALESCE(search_vector @@ websearch_to_tsquery('simple', public.unaccent(${query})), FALSE)`.as(`hit_${idx}`))
  return (input.trx ?? resolveTenantConnection(input.tenantId)).selectFrom('email_message')
    .select(projections as any).where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.messageId).executeTakeFirst()
}

/** Keep the caller's transaction and share lock while admitting a contact source. */
export async function lockContactCandidateSourceMessage(
  db: Kysely<Database>, input: { tenantId: string; userId: string; messageId: string },
) {
  return (await sql<{ id: string }>`SELECT message.id FROM public.email_message message
    WHERE message.tenant_id=${input.tenantId}::uuid AND message.user_id=${input.userId}::uuid
      AND message.id=${input.messageId}::uuid AND message.deleted_at IS NULL
    FOR SHARE OF message`.execute(db)).rows[0]
}

/** Read the complete source message for object registration on the caller's connection. */
export function findRegistrationMessage(db: Kysely<Database>, tenantId: string, messageId: string) {
  return db.selectFrom('email_message').selectAll()
    .where('tenant_id', '=', tenantId).where('id', '=', messageId).executeTakeFirst()
}

/** Read the active message identity within the caller's registration transaction. */
export function findRegistrationThreadMessage(db: Kysely<Database>, tenantId: string, messageId: string) {
  return db.selectFrom('email_message').select(['id', 'thread_id', 'direction'])
    .where('tenant_id', '=', tenantId).where('id', '=', messageId)
    .where('deleted_at', 'is', null).executeTakeFirst()
}

export async function getThreadReplyEvidence(
  scope: EmailMessageScope, userId: string, messageId: string, boundary: Date | null
) {
  const authorizedReplies = sql`SELECT reply.* FROM public.email_message reply
    WHERE reply.tenant_id=${scope.tenantId}::uuid AND reply.user_id=${userId}::uuid
      AND reply.sent_at > ${boundary}::timestamptz
      AND ${emailMessageCorrespondencePredicate('reply')}
      AND ${mailboxProcessingSourcePredicate({tenantId:'reply.tenant_id',ownerUserId:'reply.user_id',
        sourceAccountId:'reply.source_account_id'}, userId, false)}
      AND NOT EXISTS (SELECT 1 FROM public.object_ref policy WHERE policy.tenant_id=reply.tenant_id
        AND policy.object_type='email_message' AND policy.object_id=reply.id
        AND (policy.no_ai_usage OR policy.deleted_at IS NOT NULL))`
  const asOf = new Date()
  const baseMessage = sql`SELECT * FROM public.email_message
    WHERE tenant_id=${scope.tenantId}::uuid AND id=${messageId}::uuid
      AND user_id=${userId}::uuid`
  const replyCandidates = emailReplyCandidateProjectionSql(
    authorizedReplies, asOf, sql`${boundary}::timestamptz`, baseMessage
  )
  const evidenceRows = await sql<{evidence:EmailReplyEvidence;own_sender:boolean}>`/* thread_reply_evidence_v1 */
    SELECT ${emailReplyEvidenceSql({messageAlias:'em',authorizedMessages:replyCandidates,asOf,normalizedReplyColumns:true})} AS evidence,${emailMessageOwnedReplySenderPredicate('em')} AS own_sender
    FROM public.email_message em WHERE em.tenant_id=${scope.tenantId}::uuid
      AND em.id=${messageId}::uuid AND em.user_id=${userId}::uuid
      AND ${emailMessageCorrespondencePredicate('em')}
  `.execute(emailMessageConnection(scope))
  return evidenceRows
}

/** Count the complete stored inbox using the scoped pending-command snapshot. */
export function countStoredInboxMessages(input: { tenantId: string; userId: string; accountId: string }) {
  return sql<{total:number;unread:number;unknown:number}>`
    WITH email_action_command AS MATERIALIZED (
      SELECT * FROM public.email_action_command
      WHERE tenant_id=${input.tenantId}::uuid AND user_id=${input.userId}::uuid
        AND status IN ('queued','processing')
    ), stored_inbox AS MATERIALIZED (
      SELECT m.id,m.tenant_id,m.user_id,m.source_account_id,m.source_provider,m.flags
      FROM email_message m WHERE m.tenant_id=${input.tenantId}::uuid AND m.user_id=${input.userId}::uuid
        AND m.source_account_id=${input.accountId}::uuid AND m.deleted_at IS NULL AND ${emailInboxSql('m')}
    ), read_observation AS MATERIALIZED (
      -- Read each provider flag once after inbox selection. The canonical read-state helper
      -- can then inspect it repeatedly without detoasting the full stored flags each time.
      SELECT id,tenant_id,user_id,source_account_id,source_provider,
        CASE source_provider
          WHEN 'google' THEN jsonb_build_object('labels',flags->'labels')
          WHEN 'microsoft' THEN jsonb_build_object('isRead',flags->'isRead')
          WHEN 'imap' THEN jsonb_build_object('seen',flags->'seen')
          WHEN 'mail_import' THEN jsonb_build_object('seen',flags->'seen')
        END AS flags
      FROM stored_inbox
    ), counted AS MATERIALIZED (
      SELECT ${emailIsReadSql('m')} AS is_read FROM read_observation m
    )
    SELECT count(*)::int AS total,
      count(*) FILTER (WHERE is_read=false)::int AS unread,
      count(*) FILTER (WHERE is_read IS NULL)::int AS unknown FROM counted`.execute(resolveTenantConnection(input.tenantId))
}

export function findAuthorizedJudgmentMessage(input: {
  tenantId: string; userId: string; emailId: string; trx: Kysely<Database>
}) {
  return input.trx.selectFrom('email_message as message').select('message.id')
    .where('message.tenant_id', '=', input.tenantId).where('message.user_id', '=', input.userId)
    .where('message.id', '=', input.emailId).where(emailMessageCorrespondencePredicate('message'))
    .where(mailboxReadSourcePredicate({tenantId:'message.tenant_id',ownerUserId:'message.user_id',sourceAccountId:'message.source_account_id'}, input.userId))
    .executeTakeFirst()
}

/** Lock source and authority rows in the caller’s existing transaction. */
export async function lockContactEnrichmentMessage(input: {
  db: Kysely<Database>; tenantId: string; sourceObjectId: string; actorUserId: string
}) {
  return input.db.selectFrom('email_message as message')
      .where('message.tenant_id', '=', input.tenantId)
      .where(emailMessageCorrespondencePredicate('message'))
      .innerJoin('object_ref as object', join => join.onRef('object.tenant_id', '=', 'message.tenant_id')
        .on('object.object_type', '=', 'email_message').onRef('object.object_id', '=', 'message.id'))
      .innerJoin('integration_account as account', join => join.onRef('account.tenant_id', '=', 'message.tenant_id')
        .onRef('account.id', '=', 'message.source_account_id').onRef('account.user_id', '=', 'message.user_id'))
      .select('message.user_id')
      .where('message.id', '=', input.sourceObjectId)
      .where('message.deleted_at', 'is', null).where('message.sync_state', '!=', 'tombstoned')
      .where('object.deleted_at', 'is', null).where('object.no_ai_usage', '=', false)
      .where(mailboxProcessingSourcePredicate({tenantId: 'message.tenant_id', ownerUserId: 'message.user_id',
        sourceAccountId: 'message.source_account_id'}, input.actorUserId, true))
      .forUpdate('message').forShare(['object', 'account']).executeTakeFirst()
}

/** All source tables are read only. Actor filters exclude other users, even within one tenant.
 * Active sender policies are standing signals, including policies older than the lookback.
 * Feedback mirrors in learning_event and score_override are counted once, at their source.
 */
export function senderSignalQuery(
  scope: SenderLearningScope,
  since: Date,
  normalizedSenders?: readonly string[]
) {
  const { tenantId, userId } = scope
  // Keep senders outside printable ASCII (including spaces) for the existing JS normalization.
  const senderFilter = normalizedSenders === undefined ? sql`` : sql`
    AND (lower(sender) = ANY(${normalizedSenders}::text[]) OR sender COLLATE "C" ~ '[^!-~]')`
  return sql<SenderSignal>`/* b_sender_signals_v2 */ /* repo:email_message.b_sender_signals */
    -- Both relations are reused below. The default materialization reads and authorizes
    -- the entire mailbox before any signal's event ID/time/direction can restrict it.
    -- Inline them so each branch can reach just its matching mail via existing indexes;
    -- the correspondence, mailbox ownership and NoAI predicates still apply to every row.
    WITH own_mail AS NOT MATERIALIZED (
      SELECT m.id,m.tenant_id,m.user_id,m.source_account_id,m.thread_id,m.from_email_norm,
        m.to_emails_norm,m.direction,m.sent_at,m.received_at,m.ingested_at FROM email_message m
      WHERE m.tenant_id=${tenantId}::uuid AND m.user_id=${userId}::uuid
        AND ${emailMessageCorrespondencePredicate('m')} AND ${mailboxProcessingSourcePredicate({ tenantId: 'm.tenant_id', ownerUserId: 'm.user_id', sourceAccountId: 'm.source_account_id' }, userId, false)}
        AND NOT EXISTS (SELECT 1 FROM object_ref o WHERE o.tenant_id=m.tenant_id
          AND o.object_type='email_message' AND o.object_id=m.id AND (o.no_ai_usage OR o.deleted_at IS NOT NULL))
    ), inbound AS NOT MATERIALIZED (SELECT * FROM own_mail WHERE direction='inbound'), signals AS (
      SELECT 'correction:'||c.id AS id,m.from_email_norm AS sender,'classification_'||c.field AS kind,
        sign(array_position(ARRAY['low','normal','high'],c.value)-array_position(ARRAY['low','normal','high'],c.previous_value))::int AS direction
      FROM email_classification_correction c JOIN inbound m ON m.id=c.email_id AND m.tenant_id=c.tenant_id
      WHERE c.tenant_id=${tenantId}::uuid AND c.user_id=${userId}::uuid AND c.actor_user_id=${userId}::uuid
        AND c.created_at>=${since} AND c.action='correct' AND c.previous_value IS NOT NULL AND c.value<>c.previous_value
      UNION ALL
      SELECT 'policy:'||p.id,p.sender_email_norm,'sender_block',-1 FROM email_sender_policy p
      WHERE p.tenant_id=${tenantId}::uuid AND p.user_id=${userId}::uuid
        AND (p.created_by IS NULL OR p.created_by=p.user_id) AND p.is_active AND p.action='deny'
      UNION ALL
      SELECT 'policy_review:'||s.id,s.sender_email_norm,'block_rejected',1 FROM email_sender_policy_suggestion s
      WHERE s.tenant_id=${tenantId}::uuid AND s.user_id=${userId}::uuid AND s.reviewed_by=${userId}::uuid AND s.status='rejected'
        AND s.suggested_action='deny' AND s.reviewed_at>=${since}
      UNION ALL
      SELECT DISTINCT 'reply:'||r.id,m.from_email_norm,'owner_reply',1 FROM own_mail r JOIN inbound m
        ON m.thread_id=r.thread_id AND m.source_account_id=r.source_account_id
          AND r.to_emails_norm ? m.from_email_norm
      WHERE r.direction='outbound' AND r.sent_at>=${since}
        AND r.id = ANY(ARRAY(SELECT x.id FROM email_message x
          WHERE x.tenant_id=${tenantId}::uuid AND x.user_id=${userId}::uuid
            AND x.direction='outbound' AND x.deleted_at IS NULL AND x.sent_at>=${since}))
        AND r.sent_at>COALESCE(m.received_at,m.ingested_at)
      UNION ALL
      SELECT 'info:'||n.id,m.from_email_norm,CASE WHEN n.resolved_at IS NOT NULL THEN 'info_done' ELSE 'info_dismissed' END,
        CASE WHEN n.resolved_at IS NOT NULL THEN 1 ELSE -1 END
      FROM user_notification n JOIN inbound m ON n.entity_type='email_message' AND n.entity_id=m.id AND n.tenant_id=m.tenant_id
      WHERE n.tenant_id=${tenantId}::uuid AND n.user_id=${userId}::uuid AND n.type='sara.info'
        AND COALESCE(n.resolved_at,n.dismissed_at)>=${since}
      UNION ALL
      SELECT 'state:'||s.source_id||':'||s.hat_id,m.from_email_norm,'feed_'||s.state,
        CASE s.state WHEN 'done' THEN 1 WHEN 'ignored' THEN -1 ELSE 0 END
      FROM prepared_item_user_state s JOIN inbound m ON s.source_type='email_message' AND m.id=s.source_id AND m.tenant_id=s.tenant_id
      WHERE s.tenant_id=${tenantId}::uuid AND s.user_id=${userId}::uuid AND s.updated_at>=${since}
        AND s.state IN ('done','ignored','snoozed')
      UNION ALL
      SELECT 'feedback:'||f.id,m.from_email_norm,'feed_'||f.feedback_kind,
        CASE f.feedback_kind WHEN 'thumbs_up' THEN 1 WHEN 'thumbs_down' THEN -1 ELSE 0 END
      FROM feed_item_feedback f JOIN inbound m ON f.source_type='email_message' AND m.id=f.source_id AND m.tenant_id=f.tenant_id
      WHERE f.tenant_id=${tenantId}::uuid AND f.user_id=${userId}::uuid AND f.created_at>=${since}
        AND f.feedback_kind IN ('thumbs_up','thumbs_down','note')
      UNION ALL
      SELECT 'feedback:'||f.updated_from_feedback_id,m.from_email_norm,'feed_override',
        (SELECT sign(sum(v.score-COALESCE((e.features_json->'before_scores'->'effective_scores'->>v.key)::numeric,
          (e.features_json->'model_scores'->>v.key)::numeric,v.baseline)))::int
          FROM (VALUES ('rank',f.rank_override,p.rank_score),('importance',f.importance_override,p.importance_score),
            ('urgency',f.urgency_override,p.urgency_score),('trust',f.trust_override,p.trust_score)) v(key,score,baseline)
          WHERE v.score IS NOT NULL)
      FROM feed_item_score_override f JOIN inbound m ON f.source_type='email_message' AND m.id=f.source_id AND m.tenant_id=f.tenant_id
      JOIN feed_item_feedback fb ON fb.id=f.updated_from_feedback_id AND fb.tenant_id=f.tenant_id AND fb.user_id=f.user_id AND fb.feedback_kind='override'
      LEFT JOIN prepared_feed_item p ON p.tenant_id=f.tenant_id AND p.user_id=f.user_id AND p.hat_id=f.hat_id AND p.source_type=f.source_type AND p.source_id=f.source_id
      LEFT JOIN LATERAL (SELECT ev.features_json FROM learning_event ev WHERE ev.tenant_id=f.tenant_id AND ev.actor_user_id=f.user_id
        AND ev.event_family='feed_feedback' AND ev.target_id=f.source_id AND ev.hat_id=f.hat_id AND ev.created_at=fb.created_at ORDER BY ev.id LIMIT 1) e ON true
      WHERE f.tenant_id=${tenantId}::uuid AND f.user_id=${userId}::uuid AND f.updated_by_user_id=${userId}::uuid AND f.updated_at>=${since}
      UNION ALL
      SELECT 'learning:'||e.id,m.from_email_norm,e.event_type,
        CASE WHEN e.event_type IN ('proposal.accepted','proposal.executed') THEN 1 WHEN e.event_type='proposal.rejected' THEN -1 ELSE 0 END
      FROM learning_event e CROSS JOIN LATERAL (
        SELECT i.from_email_norm FROM inbound i
        WHERE i.tenant_id=e.tenant_id AND i.id=(
          SELECT CASE WHEN k.ref ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN k.ref::uuid END
          FROM (SELECT CASE
            WHEN e.target_type='email_message' THEN e.target_id::text
            ELSE COALESCE(e.features_json->>'email_message_id',e.features_json->>'email_id',
              CASE WHEN e.features_json->>'source_type'='email_message' THEN e.features_json->>'source_id' END) END AS ref) k
        ) LIMIT 1
      ) m
      WHERE e.tenant_id=${tenantId}::uuid AND e.actor_user_id=${userId}::uuid AND e.created_at>=${since}
        AND e.event_family<>'feed_feedback'
    ) SELECT id,lower(sender) AS sender,kind,COALESCE(direction,0) AS direction FROM signals
    WHERE sender IS NOT NULL ${senderFilter}
  `
}

export interface RspamdHamCandidate {
  id: string
  user_id: string
  subject: string
  body_text: string | null
  body_html: string | null
  from_addr: unknown
  to_addrs: unknown
  sent_at: Date | null
  received_at: Date | null
  cc_addrs: unknown
  message_id_header: string | null
  in_reply_to: string | null
}

export async function listRspamdHamLearningCandidates(
  { tenantId, trx }: EmailMessageScope & { trx: Kysely<Database> },
  cutoff: Date | undefined,
  cohort: readonly string[] | null,
) {
  const { rows } = await sql<RspamdHamCandidate>`/* repo:email_message.spam_learn */
      select m.id, m.user_id, m.subject, m.body_text, m.body_html, m.from_addr, m.to_addrs, m.cc_addrs, m.message_id_header, m.in_reply_to, m.sent_at, m.received_at
      from public.email_message m
      where m.tenant_id = ${tenantId}::uuid and m.deleted_at is null
        and m.direction = 'inbound' and m.folder_role is distinct from 'spam'
        and m.rspamd_ham_learned_at is null
        and (${cohort === null} or m.id = any(${cohort ?? []}::uuid[]))
        ${cutoff ? sql`and coalesce(m.received_at, m.sent_at, m.ingested_at) > ${cutoff}` : sql``}
        and ${mailboxProcessingSourcePredicate({ tenantId: 'm.tenant_id', ownerUserId: 'm.user_id',
          sourceAccountId: 'm.source_account_id' }, sql<string>`m.user_id`, false)}
        and not exists (select 1 from object_ref blocked where blocked.tenant_id=m.tenant_id
          and ((blocked.object_type='email_message' and blocked.object_id=m.id)
            or (blocked.object_type='email_thread' and blocked.object_id=m.thread_id))
          and (blocked.no_ai_usage or blocked.deleted_at is not null))
        and not exists (select 1 from user_settings prefs where prefs.tenant_id=m.tenant_id
          and prefs.user_id=m.user_id and prefs.key='email_triage' and prefs.value->>'rspamd_enabled'='false')
        and (nullif(btrim(m.body_text), '') is not null or nullif(btrim(m.body_html), '') is not null)
        and ((('x' || substr(md5(m.id::text), 1, 8))::bit(32)::int) % 10) <> 0
        and exists (select 1 from public.email_message reply
          where reply.tenant_id = m.tenant_id and reply.user_id = m.user_id
            and reply.thread_id = m.thread_id and reply.direction = 'outbound'
            and reply.message_kind = 'sent' and reply.deleted_at is null
            and not exists (select 1 from object_ref blocked where blocked.tenant_id=reply.tenant_id
              and blocked.object_type='email_message' and blocked.object_id=reply.id
              and (blocked.no_ai_usage or blocked.deleted_at is not null))
            and reply.sent_at > coalesce(m.sent_at, m.received_at))
      order by m.id limit 100`.execute(trx)
  return rows
}

export function markRspamdHamLearned(
  { tenantId, trx }: EmailMessageScope & { trx: Kysely<Database> },
  messageId: string,
) {
  return sql`/* repo:email_message.mark_rspamd_ham_learned */
    update public.email_message set rspamd_ham_learned_at = now() where tenant_id = ${tenantId}::uuid and id = ${messageId}::uuid`.execute(trx)
}

type ImapReadScope = { tenantId: string; userId: string; accountId: string }

/** IMAP locator of every live mail of one account; legacy rows carry it in the raw metadata.
 * OFFSET 0 keeps the compressed flags and the CASE expressions to one evaluation per row. */
function storedImapLocators({ tenantId, userId, accountId }: ImapReadScope) {
  return sql`
    SELECT id, updated_at, flags->'seen' AS seen,
      CASE WHEN typed THEN imap_folder ELSE raw->>'folder' END AS folder,
      CASE WHEN typed THEN imap_uidvalidity::text ELSE raw->>'uidvalidity' END AS validity,
      CASE WHEN typed THEN imap_uid::bigint
        WHEN raw->>'uid' ~ '^[1-9][0-9]{0,14}$' THEN (raw->>'uid')::bigint END AS uid
    FROM (
      SELECT id, updated_at, flags, raw, imap_folder, imap_uid, imap_uidvalidity,
        imap_folder IS NOT NULL AND imap_uid IS NOT NULL AND imap_uidvalidity IS NOT NULL AS typed
      FROM email_message
      WHERE tenant_id = ${tenantId}::uuid AND user_id = ${userId}::uuid AND source_account_id = ${accountId}::uuid
        AND source_provider = 'imap' AND deleted_at IS NULL
    ) AS mail
    OFFSET 0`
}

/**
 * One pass over the account: per folder generation the UIDs not stored as read and not stored as
 * unread (a missing value is both). `mails - located` rows have no usable UID.
 */
export async function listStoredImapReadFolders(db: Kysely<Database>, scope: ImapReadScope) {
  const result = await sql<{
    folder: string | null; validity: string | null; mails: number; located: number
    not_read: string[] | null; not_unread: string[] | null
  }>`
    SELECT folder, validity, count(*)::int AS mails, count(uid)::int AS located,
      array_agg(uid) FILTER (WHERE uid IS NOT NULL AND seen IS DISTINCT FROM 'true'::jsonb) AS not_read,
      array_agg(uid) FILTER (WHERE uid IS NOT NULL AND seen IS DISTINCT FROM 'false'::jsonb) AS not_unread
    FROM (${storedImapLocators(scope)}) AS stored
    GROUP BY folder, validity
    /* repo:email_message.imap_read_folders */`.execute(db)
  return result.rows.map(row => ({
    ...row, not_read: (row.not_read ?? []).map(Number), not_unread: (row.not_unread ?? []).map(Number),
  }))
}

/** The rows of one folder generation whose stored read state differs from what the server reported. */
export async function listStoredImapReadRows(
  db: Kysely<Database>,
  scope: ImapReadScope,
  folder: { folder: string; validity: string; readUids: number[]; unreadUids: number[] },
) {
  const result = await sql<{ id: string; uid: number; updated_token: string; server_seen: boolean }>`
    SELECT id, uid::float8 AS uid, updated_at::text AS updated_token, uid = ANY(${folder.readUids}::bigint[]) AS server_seen
    FROM (${storedImapLocators(scope)}) AS stored
    WHERE folder = ${folder.folder} AND validity = ${folder.validity} AND (
      (uid = ANY(${folder.readUids}::bigint[]) AND seen IS DISTINCT FROM 'true'::jsonb)
      OR (uid = ANY(${folder.unreadUids}::bigint[]) AND seen IS DISTINCT FROM 'false'::jsonb))
    ORDER BY uid, id
    /* repo:email_message.imap_read_rows */`.execute(db)
  return result.rows
}

/** Resolve each referenced source once, separately from the complete-history metadata aggregate. */
export function runInventoryCutoffCtes(
  tenantId: string,
  cutoffState: RawBuilder<unknown>,
) {
  return sql`
    cutoff_refs AS MATERIALIZED (
      SELECT ref.id, ref.tenant_id, ref.deleted_at,
        ${preparedSourceArrival('ref', 'arrival_mail')} AS source_arrival
      FROM (SELECT DISTINCT object_ref_id FROM prepared_job
        WHERE tenant_id = ${tenantId}::uuid AND status IN ('pending', 'retry_scheduled')
          AND object_ref_id IS NOT NULL) AS waiting_refs
      JOIN object_ref AS ref ON ref.tenant_id = ${tenantId}::uuid AND ref.id = waiting_refs.object_ref_id
      LEFT JOIN public.email_message AS arrival_mail ON arrival_mail.tenant_id = ref.tenant_id
        AND arrival_mail.id = CASE WHEN ref.object_type = 'email_message' THEN ref.object_id END
    ),
    cutoff_states AS MATERIALIZED (
      SELECT job.lane::text AS lane, job.job_version::text AS variant,
        job.status::text AS status, job.created_at, ${cutoffState} AS cutoff_state
      FROM prepared_job AS job
      LEFT JOIN cutoff_refs AS source_ref ON source_ref.tenant_id = job.tenant_id
        AND source_ref.id = job.object_ref_id
      WHERE job.tenant_id = ${tenantId}::uuid
        AND job.status IN ('pending', 'retry_scheduled')
    ), cutoff_observed AS (
      SELECT lane, variant, status,
        count(*) FILTER (WHERE cutoff_state = 'eligible')::int AS cutoff_eligible,
        count(*) FILTER (WHERE cutoff_state = 'fenced')::int AS cutoff_fenced,
        count(*) FILTER (WHERE cutoff_state = 'unknown')::int AS cutoff_unknown,
        min(created_at) FILTER (WHERE cutoff_state = 'eligible') AS cutoff_oldest_eligible
      FROM cutoff_states GROUP BY 1, 2, 3
    ),
  `
}
