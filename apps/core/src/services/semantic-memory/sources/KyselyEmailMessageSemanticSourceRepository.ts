import { createHash } from 'node:crypto'
import { EMAIL_MESSAGE_NORMALIZER_VERSION } from '../../EmailMessageNormalizationService'
import { semanticSourceDataCode } from '../admission/SemanticSourceFailure'
import { emailMessageCorrespondencePredicate, emailMessageKindSql, emailMessageDirectionSql } from '../../MailIdentityService'
import { sql, type Kysely, type RawBuilder } from 'kysely'

import type { Database } from '../../../config/database'
import { EMAIL_GATE_LANE_A_SETTINGS_KEY } from '../../../config/emailLaneRepositoryConstants'
import { TENANT_WIDE_SEMANTIC_WORKSPACE_KEY } from '../../atomic-units/AtomicUnitSourceAdmissionCheckpointContract'
import { mailKnowledgeSettingsPermit } from '../../prepared-work/PreparedWorkAdmissionService'
import { mailAdmitted, mailVerdictMatchesMessage } from '../../email-index/EmailVerdict'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../../DatabaseTenantContext'
import { MAILBOX_READ_GRANTS_SETTING_KEY, mailboxProcessingSourcePredicate } from '../../MailboxReadAccess'
import type { SemanticSourceAdmissionDatabase } from '../admission/SemanticSourceAdmissionRuleContracts'
import { SemanticSourceAdmissionRuleService } from '../admission/SemanticSourceAdmissionRuleService'
import {
  EmailMessageSemanticSourceAdapterError,
  EMAIL_MESSAGE_NO_CONTENT_REASON,
  deriveEmailMessageSemanticSourceHash,
  deriveEmailMessageLegacyBodySourceHash,
  deriveEmailMessageSubjectGenerationHash,
  type EmailMessageDiscoveryReadCandidate,
  type EmailMessageDiscoveryRecord,
  type EmailMessageEnvelopeParticipant,
  type EmailMessageSemanticSourceRepositoryPort,
} from './EmailMessageSemanticSourceAdapter'
import type { CanonicalEmailSemanticSource } from './EmailSemanticSourceRegistrationService'
import {
  deriveEmailAdmissionPolicySnapshot,
  emailMessageEnabledIncludePredicate,
} from './EmailSemanticSourcePolicyMatcher'

/** Canonical Kysely read owner for email-message discovery and exact registration snapshots. */
export class KyselyEmailMessageSemanticSourceRepository implements EmailMessageSemanticSourceRepositoryPort {
  private readonly rules: SemanticSourceAdmissionRuleService

  constructor(private readonly db: Kysely<Database>) {
    this.rules = new SemanticSourceAdmissionRuleService(
      db as unknown as Kysely<SemanticSourceAdmissionDatabase>
    )
  }

  listCurrentEnabledIncludeRuleTenantIds(input: {
    sourceFamily: 'email_message'
    scanFloorAt: Date
    tenantIds: readonly string[] | null
    limit: number
  }): Promise<readonly string[]> {
    return this.rules.listCurrentEnabledIncludeTenantIds({
      sourceFamily: input.sourceFamily,
      tenantIds: input.tenantIds,
      limit: input.limit,
    })
  }

  async hasCurrentEnabledIncludeRuleForTenant(input: {
    sourceFamily: 'email_message'
    tenantId: string
    current: true
    enabled: true
    admissionAction: 'include'
  }): Promise<boolean> {
    const tenants = await this.rules.listCurrentEnabledIncludeTenantIds({
      sourceFamily: input.sourceFamily,
      tenantIds: [input.tenantId],
      limit: 1,
    })
    return tenants[0] === input.tenantId
  }

  async readCurrentEnabledIncludePolicy(input: {
    tenantId: string
    sourceFamily: 'email_message'
  }) {
    return deriveEmailAdmissionPolicySnapshot(
      await this.rules.readCurrentForTenant({ tenantId: input.tenantId }),
      input.sourceFamily
    )
  }

  async readCurrentEnabledIncludeCandidates(input: {
    sourceFamily: 'email_message'
    tenantId: string
    scanFloorAt: Date
    cursorAt: Date | null
    cursorSourceId: string | null
    orderBy: 'coalesced_message_time_source_id_asc'
    limit: number
  }): Promise<readonly EmailMessageDiscoveryReadCandidate[]> {
    const policy = await this.readCurrentEnabledIncludePolicy({
      tenantId: input.tenantId,
      sourceFamily: 'email_message',
    })
    if (!policy) return []
    const readPage = () => this.readRows({
      tenantId: input.tenantId,
      policyHash: policy.hash,
      scanFloorAt: input.scanFloorAt,
      cursorAt: input.cursorAt,
      cursorSourceId: input.cursorSourceId,
      limit: input.limit,
    })
    const actor = getDatabaseTenantContext()
    const rows = actor?.isPlatformAdmin && !actor.tenantId && !actor.userId
      ? await runWithDatabaseTenantContext({ ...actor, tenantId: input.tenantId }, readPage)
      : await readPage()
    return Promise.all(rows.map(async (row): Promise<EmailMessageDiscoveryReadCandidate> => {
      const rejected = (skipReason?: typeof EMAIL_MESSAGE_NO_CONTENT_REASON, sourceHash?: string): EmailMessageDiscoveryReadCandidate => ({
        tenantId: row.tenant_id, sourceId: row.id, cursorAt: row.discovery_cursor_at,
        sourceHash,
        skipReason: skipReason ?? (row.message_kind === null ? 'EMAIL_MESSAGE_KIND_UNCLASSIFIED' :
          !row.body_hash ? 'EMAIL_MESSAGE_BODY_NOT_PREPARED' : !row.from_email_norm
            ? 'EMAIL_MESSAGE_SENDER_MISSING' : 'EMAIL_MESSAGE_CANONICAL_SOURCE_INCOMPLETE'),
        admissionPolicyRevision: policy.revision, admissionPolicyHash: policy.hash,
      })
      try {
        if (row.message_kind === null) return rejected()
        const record = await this.toRecord(row)
        if (!record) return rejected()
        const sourceHash = deriveEmailMessageSemanticSourceHash(record.message)
        const exactRef =
          record.objectRef &&
          record.objectRef.sourceHash === sourceHash &&
          record.objectRef.sourceAccountId === record.message.sourceAccountId &&
          record.objectRef.deleted === record.message.sourceDeleted &&
          record.objectRef.noAiUsage === record.message.noAiUsage
            ? record.objectRef
            : null
        return {
          tenantId: record.message.tenantId,
          sourceId: record.message.id,
          cursorAt: record.discoveryCursorAt,
          discoveryCursorAt: record.discoveryCursorAt,
          sourceHash, sourceVersion: record.objectRef ? String(record.objectRef.sourceVersion) : null,
          message: record.message,
          objectRef: exactRef,
          admissionPolicyRevision: policy.revision,
          admissionPolicyHash: policy.hash,
        }
      } catch (error) {
        if (semanticSourceDataCode(error) || error instanceof EmailMessageSemanticSourceAdapterError) return rejected()
        throw error
      }
    }))
  }

  /** Identity only; callers retain their existing family-specific admission authority. */
  async readCurrentIdentity(input: { tenantId: string; sourceObjectId: string }) {
    const row = await this.baseQuery()
      .where('message.tenant_id', '=', input.tenantId)
      .where('message.id', '=', input.sourceObjectId)
      .executeTakeFirst()
    const record = await this.toRecord(row)
    if (!record) return undefined
    return {
      sourceHash: deriveEmailMessageSemanticSourceHash(record.message),
      legacyBodySourceHash: deriveEmailMessageLegacyBodySourceHash(record.message),
      noAiUsage: record.message.noAiUsage,
      deleted: record.message.sourceDeleted,
    }
  }

  /** Exact on-demand evidence, under current actor scope; no admission or registration effect. */
  async readForContactEnrichment(input: {
    tenantId: string; sourceObjectId: string; actorUserId: string
  }) {
    if (!this.db.isTransaction) throw new Error('CONTACT_ENRICHMENT_SOURCE_TRANSACTION_REQUIRED')
    // A repeatable snapshot alone does not fence a concurrent grant revoke or body/no-AI update.
    // Retain source and authority locks in the contact writer's transaction through its commit.
    const { lockContactEnrichmentMessage } = await import('../../../db/repositories/emailMessage')
    const locked = await lockContactEnrichmentMessage({ ...input, db: this.db })
    if (!locked) return undefined
    if (locked.user_id !== input.actorUserId) {
      const grant = await this.db.selectFrom('tenant_settings').select('tenant_id')
        .where('tenant_id', '=', input.tenantId).where('key', '=', MAILBOX_READ_GRANTS_SETTING_KEY)
        .forShare().executeTakeFirst()
      const profiles = (await sql<{user_id: string}>`select user_id from public.user_profiles
        where tenant_id=${input.tenantId}::uuid
          and user_id=ANY(${[locked.user_id, input.actorUserId]}::uuid[])
        order by user_id for share`.execute(this.db)).rows
      if (!grant || profiles.length !== 2) return undefined
    }
    // Source FOR UPDATE also fences new link inserts via the existing immediate message FK.
    // Include deleted/moved containers in the lock set: restoration can change canonical hash.
    await this.db.selectFrom('email_message_container as link')
      .innerJoin('external_container as container', 'container.id', 'link.external_container_id')
      .select('container.id').where('container.tenant_id', '=', input.tenantId)
      .where('link.email_message_id', '=', input.sourceObjectId).orderBy('container.id', 'asc')
      .forShare(['link', 'container']).execute()
    const row = await this.baseQuery()
      .select([
        'message.body_text', 'message.body_clean_text', 'message.body_html',
        'message.in_reply_to', 'message.references', 'message.from_name',
      ])
      .where('message.tenant_id', '=', input.tenantId)
      .where('message.id', '=', input.sourceObjectId)
      .where('message.deleted_at', 'is', null)
      .where('message.sync_state', '!=', 'tombstoned')
      .where('object.id', 'is not', null)
      .where('object.deleted_at', 'is', null)
      .where('object.no_ai_usage', '=', false)
      .where(mailboxProcessingSourcePredicate({tenantId: 'message.tenant_id', ownerUserId: 'message.user_id',
        sourceAccountId: 'message.source_account_id'}, input.actorUserId, true))
      .executeTakeFirst()
    // On-demand contact enrichment keeps its existing prepared-body requirement.
    if (!row?.body_hash) return undefined
    const record = await this.toRecord(row)
    if (!record?.objectRef || record.message.sourceDeleted || record.message.noAiUsage) return undefined
    const sourceHash = deriveEmailMessageSemanticSourceHash(record.message)
    // Reuse upsertExact's changed-hash generation arithmetic as a read-snapshot label.
    // This is not a registered generation or a promise about a future registration result;
    // cached registration observation timestamps confer no on-demand read authority.
    if (!Number.isSafeInteger(record.objectRef.sourceVersion) || record.objectRef.sourceVersion < 1) return undefined
    const sourceVersion = record.objectRef.sourceVersion + Number(record.objectRef.sourceHash !== sourceHash)
    if (!Number.isSafeInteger(sourceVersion) || sourceVersion < 1) return undefined
    return {...row, objectRefId: record.objectRef.id, source_hash: sourceHash, source_version: sourceVersion}
  }

  async readRegistrationSource(input: {
    tenantId: string
    sourceObjectId: string
  }): Promise<
    Extract<CanonicalEmailSemanticSource, { sourceFamily: 'email_message' }> | undefined
  > {
    const row = await this.readOne(input)
    if (!row) return undefined
    const record = await this.toRecord(row)
    if (!record) return undefined
    return {
      tenantId: record.message.tenantId,
      sourceFamily: 'email_message',
      sourceObjectType: 'email_message',
      sourceObjectId: record.message.id,
      sourceKind: 'provider_synced',
      sourceProvider: record.message.sourceProvider,
      sourceExternalId: record.message.sourceObjectId,
      sourceAccountId: record.message.sourceAccountId,
      workspaceId: null,
      ownerUserId: row.user_id,
      creatorUserId: null,
      visibilityScope: 'tenant',
      noAiUsage: record.message.noAiUsage,
      deletedAt: record.message.sourceDeleted ? (row.deleted_at ?? row.updated_at) : null,
      observedAt: row.updated_at,
      sourceHash: deriveEmailMessageSemanticSourceHash(record.message),
      providerMessageId: record.message.providerMessageId,
      threadObjectId: record.message.threadObjectId,
      externalContainerIds: record.message.externalContainerIds,
      parentMessageObjectId: null,
    }
  }

  private readRows(input: {
    tenantId: string
    policyHash: string
    scanFloorAt: Date
    cursorAt: Date | null
    cursorSourceId: string | null
    limit: number
  }) {
    // A verdict completed by the sweeper must re-enter discovery even if the message
    // itself has not changed. Its original date still controls the existing age window.
    const verdictAt = sql.ref<Date>('verdict.updated_at')
    const verdictCursor = messageDiscoveryCursor(verdictAt)
    // Sweeps can commit after discovery has already advanced past a verdict's write time.
    // Re-offer a late verdict through the same keyset until the existing source outcome records it.
    const behindCursor = input.cursorAt === null ? sql`FALSE`
      : sql`(${verdictCursor}, message.id) <= (${input.cursorAt}::timestamptz, ${input.cursorSourceId}::uuid)`
    const replayAt = input.cursorAt === null ? sql`${input.scanFloorAt}::timestamptz`
      : sql`GREATEST(${input.scanFloorAt}::timestamptz, ${input.cursorAt}::timestamptz + interval '1 millisecond')`
    const cursor = sql<Date>`CASE WHEN
      (${verdictCursor} < ${input.scanFloorAt} OR ${behindCursor})
      AND NOT EXISTS (
        SELECT 1 FROM public.semantic_source_outcome seen
        WHERE seen.tenant_id = message.tenant_id AND seen.source_family = 'email_message'
          AND seen.workspace_key = ${TENANT_WIDE_SEMANTIC_WORKSPACE_KEY}::uuid
          AND seen.source_id = message.id AND seen.policy_hash = ${input.policyHash}
          AND seen.reason_code <> 'EMAIL_MESSAGE_GATE_PENDING'
          AND (seen.cursor_at >= ${verdictCursor} OR (
            seen.outcome_kind IN ('processed', 'abstained', 'unavailable')
            AND verdict.stage_facts->'readmitted' IS DISTINCT FROM 'true'::jsonb
            AND seen.source_hash = object.source_hash AND seen.source_version = object.source_version::text
          ))
      ) THEN ${replayAt} ELSE ${verdictCursor} END`
    const discoveryFloor = sql<Date>`date_trunc('milliseconds', now() - interval '7 days', 'UTC')`
    const recentMessage = sql<boolean>`COALESCE(message.sent_at, message.received_at, message.ingested_at) >= ${discoveryFloor}`
    const verdictTable = sql<{ admission: string | null; updated_at: Date }>`public.email_index_classification`.as('verdict')
    const verdictJoin = mailVerdictMatchesMessage('verdict', 'message')
    const admitted = mailAdmitted(sql.ref<string | null>('verdict.admission'))

    // The highest non-deleted key in the same RLS snapshot bounds every eligible row.
    // LIMIT 0 skips the page entirely. Possible hits use the full policy query and page size.
    const latestMessage = this.db.selectFrom('email_message as message')
      .innerJoin(verdictTable, join => join.on(verdictJoin))
      .leftJoin('object_ref as object', join => join.on(emailMessageObjectJoin))
      .select([cursor.as('cursor_at'), 'message.id'])
      .where('message.tenant_id', '=', input.tenantId)
      .where('message.deleted_at', 'is', null)
      .where(messageDiscoveryCursor(), '>=', discoveryFloor)
      .where(recentMessage)
      .where(admitted)
      .orderBy(cursor, 'desc')
      .orderBy('message.id', 'desc')
      .limit(sql.lit(1))
    const afterCursor = input.cursorAt === null ? sql`` : sql`
      AND (latest_message.cursor_at, latest_message.id) >
        (${input.cursorAt}::timestamptz, ${input.cursorSourceId}::uuid)
    `
    const pageLimit = sql<number>`CASE WHEN EXISTS (
      SELECT 1 FROM (${latestMessage}) AS latest_message
      WHERE latest_message.cursor_at >= ${input.scanFloorAt}::timestamptz ${afterCursor}
    ) THEN ${input.limit}::bigint ELSE 0 END`

    return this.baseQuery(cursor)
      .innerJoin(verdictTable, join => join.on(verdictJoin))
      .where('message.tenant_id', '=', input.tenantId)
      .where(messageDiscoveryCursor(), '>=', discoveryFloor)
      .where(admitted)
      // Gate's unlimited default adds no restriction to the seven-day background window.
      .where(sql<boolean>`COALESCE(message.sent_at, message.received_at, message.ingested_at) >=
        now() - LEAST(7, COALESCE((
          SELECT CASE WHEN (settings.value->>'processing_lookback_days') ~ '^[1-9][0-9]{0,3}$'
            THEN (settings.value->>'processing_lookback_days')::int END
          FROM public.user_settings AS settings
          WHERE settings.tenant_id = message.tenant_id
            AND settings.user_id = message.user_id
            AND settings.key = ${EMAIL_GATE_LANE_A_SETTINGS_KEY}
        ), 7)) * interval '1 day'`)
      .where(sql<boolean>`CASE
        WHEN message.direction IS DISTINCT FROM 'inbound' THEN true
        WHEN lower(message.flags->'triage_step_a'->>'route') = 'spam' THEN false
        WHEN message.gate_state = 'done' THEN COALESCE((
          SELECT qualification.gate_decision
          FROM public.email_qualification AS qualification
          WHERE qualification.tenant_id = message.tenant_id
            AND qualification.email_id = message.id
          ORDER BY qualification.processed_at DESC, qualification.created_at DESC
          LIMIT 1
        ) NOT IN ('drop', 'quarantine'), true)
        ELSE true
      END`)
      .where(emailMessageEnabledIncludePredicate())
      .where(mailKnowledgeSettingsPermit('message', true))
      .where(sql<boolean>`(object.id IS NULL OR (object.no_ai_usage = false AND object.deleted_at IS NULL))`)
      .where(cursor, '>=', input.scanFloorAt)
      .where((expression) =>
        input.cursorAt === null
          ? expression.val(true)
          : expression.or([
              expression(cursor, '>', input.cursorAt),
              expression.and([
                expression(cursor, '=', input.cursorAt),
                expression('message.id', '>', input.cursorSourceId!),
              ]),
            ])
      )
      .orderBy(cursor, 'asc')
      .orderBy('message.id', 'asc')
      .limit(pageLimit)
      .execute()
  }

  private readOne(input: { tenantId: string; sourceObjectId: string }) {
    return this.baseQuery()
      .where('message.tenant_id', '=', input.tenantId)
      .where('message.id', '=', input.sourceObjectId)
      .where(emailMessageEnabledIncludePredicate())
      .where(mailKnowledgeSettingsPermit('message', true))
      .executeTakeFirst()
  }

  private baseQuery(cursor = messageDiscoveryCursor()) {
    return this.db
      .selectFrom('email_message as message')
      .where(emailMessageCorrespondencePredicate('message'))
      .leftJoin('object_ref as object', join => join.on(emailMessageObjectJoin))
      .select(emailMessageKindSql('message').as('message_kind'))
      .select(emailMessageDirectionSql('message').as('direction'))
      .select(sql<string | null>`CASE WHEN message.body_hash IS NULL AND COALESCE(object.no_ai_usage, false) = false AND object.deleted_at IS NULL THEN message.body_text ELSE NULL END`.as('body_text'))
      .select(sql<string | null>`CASE WHEN message.body_hash IS NULL AND COALESCE(object.no_ai_usage, false) = false AND object.deleted_at IS NULL THEN message.body_html ELSE NULL END`.as('body_html'))
      .select([
        'message.id',
        'message.tenant_id',
        'message.user_id',
        'message.thread_id',
        'message.source_provider',
        'message.source_account_id',
        'message.source_object_id',
        'message.provider_message_id',
        'message.from_email_norm',
        'message.to_emails_norm',
        'message.cc_emails_norm',
        'message.bcc_emails_norm',
        'message.subject',
        'message.body_hash',
        'message.received_at',
        'message.sent_at',
        'message.ingested_at',
        'message.updated_at',
        'message.deleted_at',
        'message.sync_state',
        'object.id as object_id',
        'object.source_account_id as object_source_account_id',
        'object.source_hash as object_source_hash',
        'object.source_version as object_source_version',
        'object.deleted_at as object_deleted_at',
        'object.no_ai_usage as object_no_ai_usage',
        cursor.as('discovery_cursor_at'),
      ])
  }

  private async toRecord(row: Awaited<ReturnType<typeof this.readOne>>) {
    if (!row?.thread_id || !row.provider_message_id || !row.direction) return null
    if (!row.body_hash && row.direction !== 'inbound') return null
    const externalContainerIds = await readContainerIds(
      this.db,
      row.tenant_id,
      row.id,
      row.source_account_id
    )
    const participants = envelopeParticipants(row)
    if (participants.length < 2 || !participants.some((participant) => participant.role === 'sender') ||
        !participants.some((participant) => participant.role !== 'sender')) return null
    const sourceDeleted = row.deleted_at !== null || row.sync_state === 'tombstoned'
    const noAiUsage = row.object_no_ai_usage ?? false
    const message: EmailMessageDiscoveryRecord = {
      id: row.id,
      tenantId: row.tenant_id,
      threadObjectId: row.thread_id,
      sourceProvider: row.source_provider,
      sourceAccountId: row.source_account_id,
      sourceObjectId: row.source_object_id,
      providerMessageId: row.provider_message_id,
      externalContainerIds,
      subjectGenerationHash: deriveEmailMessageSubjectGenerationHash(row.subject),
      // Raw-input identity is only for assessment when the canonical body is unavailable.
      // It never pretends to be a prepared clean-body product or changes the mail row.
      cleanBodyGenerationHash: row.body_hash?.toLowerCase() ?? createHash('sha256').update(JSON.stringify({
        assessment: 'headers-and-available-text.v1', normalizer: EMAIL_MESSAGE_NORMALIZER_VERSION,
        bodyText: row.body_text ?? null, bodyHtml: row.body_html ?? null,
      })).digest('hex'),
      envelopeParticipants: participants,
      direction: row.direction,
      receivedAt: row.received_at,
      sentAt: row.sent_at,
      ingestedAt: row.ingested_at,
      sourceUpdatedAt: row.updated_at,
      sourceDeleted,
      noAiUsage,
    }
    return {
      message,
      discoveryCursorAt: row.discovery_cursor_at,
      objectRef: row.object_id
        ? {
            id: row.object_id,
            tenantId: row.tenant_id,
            objectType: 'email_message' as const,
            objectId: row.id,
            sourceAccountId: row.object_source_account_id ?? '',
            sourceHash: row.object_source_hash ?? '',
            sourceVersion: Number(row.object_source_version),
            deleted: row.object_deleted_at !== null,
            noAiUsage,
          }
        : null,
    }
  }
}

async function readContainerIds(
  db: Kysely<Database>,
  tenantId: string,
  messageId: string,
  sourceAccountId: string
) {
  const rows = await db
    .selectFrom('email_message_container as link')
    .innerJoin('external_container as container', 'container.id', 'link.external_container_id')
    .select('container.id')
    .where('container.tenant_id', '=', tenantId)
    .where('container.source_account_id', '=', sourceAccountId)
    .where('container.product', '=', 'mail')
    .where('container.deleted_at', 'is', null)
    .where('link.email_message_id', '=', messageId)
    .orderBy('container.id', 'asc')
    .execute()
  return [...new Set(rows.map((row) => row.id))]
}

function envelopeParticipants(row: {
  from_email_norm: string | null
  to_emails_norm: unknown
  cc_emails_norm: unknown
  bcc_emails_norm: unknown
}): EmailMessageEnvelopeParticipant[] {
  const values: EmailMessageEnvelopeParticipant[] = []
  if (row.from_email_norm)
    values.push({ role: 'sender', addressNorm: normalizeEmail(row.from_email_norm) })
  for (const [role, source] of [
    ['to', row.to_emails_norm],
    ['cc', row.cc_emails_norm],
    ['bcc', row.bcc_emails_norm],
  ] as const) {
    for (const address of stringArray(source))
      values.push({ role, addressNorm: normalizeEmail(address) })
  }
  return values
    .filter((entry) => entry.addressNorm.includes('@'))
    .sort(
      (left, right) =>
        left.role.localeCompare(right.role) || left.addressNorm.localeCompare(right.addressNorm)
    )
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string')
}

function normalizeEmail(value: string): string {
  return value.trim().toLowerCase()
}

const emailMessageObjectJoin = sql<boolean>`object.tenant_id = message.tenant_id
  AND object.object_type = 'email_message' AND object.object_id = message.id`

function messageDiscoveryCursor(verdictAt?: RawBuilder<Date>): RawBuilder<Date> {
  // Millisecond truncation is timezone-independent; the explicit UTC form is immutable
  // and can be indexed together with the ID used to break ties.
  return sql<Date>`date_trunc('milliseconds', ${messageDiscoveryTimestamp(verdictAt)}, 'UTC')`
}

function messageDiscoveryTimestamp(verdictAt?: RawBuilder<Date>): RawBuilder<Date> {
  return sql<Date>`GREATEST(
    COALESCE(message.sent_at, message.received_at, message.ingested_at),
    message.updated_at${verdictAt ? sql`, ${verdictAt}` : sql``}
  )`
}
