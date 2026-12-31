import { createHash } from 'node:crypto'

import { sql, type Kysely, type RawBuilder } from 'kysely'

import type { Database } from '../../../config/database'
import { TENANT_WIDE_SEMANTIC_WORKSPACE_KEY } from '../admission/SemanticSourceAdmissionContracts'
import type { SemanticSourceAdmissionDatabase } from '../admission/SemanticSourceAdmissionRuleContracts'
import { SemanticSourceAdmissionRuleService } from '../admission/SemanticSourceAdmissionRuleService'
import {
  EmailThreadGenerationSchema,
  deriveEmailThreadGeneration,
  type EmailThreadGeneration,
} from './EmailSemanticSourceContracts'
import type { CanonicalEmailSemanticSource } from './EmailSemanticSourceRegistrationService'
import {
  deriveEmailMessageSemanticSourceHash,
  deriveEmailMessageLegacyBodySourceHash,
  deriveEmailMessageSubjectGenerationHash,
  type EmailMessageDiscoveryRecord,
  type EmailMessageEnvelopeParticipant,
} from './EmailMessageSemanticSourceAdapter'
import type {
  EmailThreadAdmissionPolicyIdentity,
  EmailThreadDiscoverySnapshot,
  EmailThreadSourceDiscoveryRepository,
} from './EmailThreadSemanticSourceAdapter'
import {
  deriveEmailAdmissionPolicySnapshot,
  emailThreadEnabledIncludePredicate,
} from './EmailSemanticSourcePolicyMatcher'
import { millisecondDiscoveryCursor } from './EmailSemanticSourceDiscoveryCursor'

/** Canonical Kysely read owner for exact email-thread generations. */
export class KyselyEmailThreadSemanticSourceRepository implements EmailThreadSourceDiscoveryRepository {
  private readonly rules: SemanticSourceAdmissionRuleService

  constructor(private readonly db: Kysely<Database>) {
    this.rules = new SemanticSourceAdmissionRuleService(
      db as unknown as Kysely<SemanticSourceAdmissionDatabase>
    )
  }

  listCurrentEnabledIncludeRuleTenantIds(input: {
    sourceFamily: 'email_thread'
    tenantIds: readonly string[] | null
    limit: number
  }): Promise<readonly string[]> {
    return this.rules.listCurrentEnabledIncludeTenantIds({
      sourceFamily: input.sourceFamily,
      tenantIds: input.tenantIds,
      limit: input.limit,
    })
  }

  async readCurrentThreadCandidates(input: {
    tenantId: string
    scanFloorAt: Date
    cursorAt: Date | null
    cursorSourceId: string | null
    limit: number
  }): Promise<readonly EmailThreadDiscoverySnapshot[]> {
    const cursor = threadDiscoveryCursor()
    const rows = await this.baseQuery()
      .where('thread.tenant_id', '=', input.tenantId)
      .where(activeThreadDiscoveryPredicate())
      .where(emailThreadEnabledIncludePredicate())
      .where(cursor, '>=', input.scanFloorAt)
      .where(
        sql<boolean>`(
          ${input.cursorAt}::timestamptz IS NULL
          OR (${cursor}, thread.id) >
             (${input.cursorAt}::timestamptz, ${input.cursorSourceId}::uuid)
        )`
      )
      .orderBy(cursor, 'asc')
      .orderBy('thread.id', 'asc')
      .limit(input.limit)
      .execute()
    const snapshots = await Promise.all(rows.map((row) => this.toSnapshot(row)))
    if (snapshots.some((row) => row === null)) {
      throw new Error('EMAIL_THREAD_POLICY_CHANGED_DURING_PAGE')
    }
    return snapshots as EmailThreadDiscoverySnapshot[]
  }

  async readCurrentThread(input: {
    tenantId: string
    threadObjectId: string
  }): Promise<EmailThreadDiscoverySnapshot | null> {
    const row = await this.baseQuery()
      .where('thread.tenant_id', '=', input.tenantId)
      .where('thread.id', '=', input.threadObjectId)
      .where(activeThreadDiscoveryPredicate())
      .where(emailThreadEnabledIncludePredicate())
      .executeTakeFirst()
    return row ? this.toSnapshot(row) : null
  }

  /**
   * Reconstructs the exact bounded D1 generation without requiring a currently included policy.
   * Terminal settlement uses this after policy exclusion so the last processed generation remains
   * available to the canonical D1 previous-generation reader.
   */
  async readExactCurrentGeneration(input: {
    tenantId: string
    threadObjectId: string
    historicalBodyEvidence?: boolean
  }): Promise<{
    sourceHash: string
    sourceVersion: string
    generation: EmailThreadGeneration
  } | null> {
    const row = await this.baseQuery()
      .where('thread.tenant_id', '=', input.tenantId)
      .where('thread.id', '=', input.threadObjectId)
      .executeTakeFirst()
    if (!row?.object_id || row.object_source_version === null) return null
    const messages = await readOrderedMessageGenerations(
      this.db,
      row.tenant_id,
      row.id,
      input.historicalBodyEvidence
    )
    if (messages.state !== 'complete' || messages.orderedMessages.length === 0) return null
    const noAiUsage = row.object_no_ai_usage ?? false
    const deletedAt =
      row.deleted_at !== null || row.sync_state === 'tombstoned'
        ? (row.deleted_at ?? row.updated_at)
        : null
    return {
      sourceHash: threadSourceHash({
        tenantId: row.tenant_id,
        threadObjectId: row.id,
        sourceAccountId: row.source_account_id,
        providerThreadId: row.provider_thread_id,
        orderedMessages: messages.orderedMessages,
        deletedAt,
        noAiUsage,
      }),
      sourceVersion: String(row.object_source_version),
      generation: deriveEmailThreadGeneration({
        tenantId: row.tenant_id,
        threadObjectRefId: row.object_id,
        threadObjectId: row.id,
        orderedMessages: messages.orderedMessages,
      }),
    }
  }

  async readCurrentEnabledIncludePolicy(input: {
    tenantId: string
    sourceFamily: 'email_thread'
  }): Promise<EmailThreadAdmissionPolicyIdentity | null> {
    return deriveEmailAdmissionPolicySnapshot(
      await this.rules.readCurrentForTenant({ tenantId: input.tenantId }),
      input.sourceFamily
    )
  }

  async readRegistrationSource(input: {
    tenantId: string
    sourceObjectId: string
  }): Promise<Extract<CanonicalEmailSemanticSource, { sourceFamily: 'email_thread' }> | undefined> {
    const row = await this.baseQuery()
      .where('thread.tenant_id', '=', input.tenantId)
      .where('thread.id', '=', input.sourceObjectId)
      .where(emailThreadEnabledIncludePredicate())
      .executeTakeFirst()
    if (!row) return undefined
    const generation = await readOrderedMessageGenerations(this.db, row.tenant_id, row.id)
    if (generation.state !== 'complete' || generation.orderedMessages.length === 0) return undefined
    const orderedMessages = generation.orderedMessages
    const externalContainerIds = await readThreadContainerIds(
      this.db,
      row.tenant_id,
      row.id,
      row.source_account_id
    )
    const noAiUsage = row.object_no_ai_usage ?? false
    const deletedAt =
      row.deleted_at !== null || row.sync_state === 'tombstoned'
        ? (row.deleted_at ?? row.updated_at)
        : null
    return {
      tenantId: row.tenant_id,
      sourceFamily: 'email_thread',
      sourceObjectType: 'email_thread',
      sourceObjectId: row.id,
      sourceKind: 'provider_synced',
      sourceProvider: row.source_provider,
      sourceExternalId: row.source_object_id,
      sourceAccountId: row.source_account_id,
      workspaceId: null,
      ownerUserId: row.user_id,
      creatorUserId: null,
      visibilityScope: 'tenant',
      noAiUsage,
      deletedAt,
      observedAt: row.discovery_cursor_at,
      sourceHash: threadSourceHash({
        tenantId: row.tenant_id,
        threadObjectId: row.id,
        sourceAccountId: row.source_account_id,
        providerThreadId: row.provider_thread_id,
        orderedMessages,
        deletedAt,
        noAiUsage,
      }),
      providerThreadId: row.provider_thread_id,
      externalContainerIds,
      parentMessageObjectId: null,
    }
  }

  private baseQuery() {
    return this.db
      .selectFrom('email_thread as thread')
      .leftJoin('object_ref as object', (join) =>
        join
          .onRef('object.tenant_id', '=', 'thread.tenant_id')
          .on('object.object_type', '=', 'email_thread')
          .onRef('object.object_id', '=', 'thread.id')
      )
      .select([
        'thread.id',
        'thread.tenant_id',
        'thread.user_id',
        'thread.source_provider',
        'thread.source_account_id',
        'thread.source_object_id',
        'thread.provider_thread_id',
        'thread.source_last_modified_at',
        'thread.last_message_at',
        'thread.updated_at',
        'thread.deleted_at',
        'thread.sync_state',
        'object.id as object_id',
        'object.source_version as object_source_version',
        'object.no_ai_usage as object_no_ai_usage',
        threadDiscoveryCursor().as('discovery_cursor_at'),
      ])
      .where('thread.provider_thread_id', 'is not', null)
      .$narrowType<{ provider_thread_id: string }>()
  }

  private async toSnapshot(
    row: NonNullable<Awaited<ReturnType<ReturnType<typeof this.baseQuery>['executeTakeFirst']>>>
  ): Promise<EmailThreadDiscoverySnapshot | null> {
    const policy = await this.readCurrentEnabledIncludePolicy({
      tenantId: row.tenant_id,
      sourceFamily: 'email_thread',
    })
    if (!policy) return null
    const generation = await readOrderedMessageGenerations(this.db, row.tenant_id, row.id)
    return {
      tenantId: row.tenant_id,
      workspaceKey: TENANT_WIDE_SEMANTIC_WORKSPACE_KEY,
      scopeKind: 'tenant',
      ownerUserId: null,
      threadObjectRefId: row.object_id ?? null,
      threadObjectId: row.id,
      sourceAccountId: row.source_account_id,
      providerThreadId: row.provider_thread_id,
      sourceVersion:
        row.object_id && row.object_source_version !== null
          ? String(row.object_source_version)
          : null,
      observedAt: row.source_last_modified_at?.toISOString() ?? null,
      recordedAt: row.updated_at.toISOString(),
      deleted: row.deleted_at !== null || row.sync_state === 'tombstoned',
      noAiUsage: row.object_no_ai_usage ?? false,
      cursorAt: row.discovery_cursor_at,
      admissionPolicy: policy,
      orderedMessages: generation.state === 'complete' ? generation.orderedMessages : [],
      generationCompleteness:
        generation.state === 'complete'
          ? { state: 'complete' }
          : { state: 'incomplete', reason: generation.reason },
      previousTerminalGeneration: await readPreviousTerminalGeneration(
        this.db,
        row.tenant_id,
        row.id
      ),
    }
  }
}

function threadDiscoveryCursor(): RawBuilder<Date> {
  return millisecondDiscoveryCursor(sql<Date>`GREATEST(
    thread.last_message_at,
    thread.updated_at,
    COALESCE(object.updated_at, thread.updated_at),
    COALESCE((
      SELECT MAX(GREATEST(
        discovery_message.updated_at,
        COALESCE(discovery_object.updated_at, discovery_message.updated_at)
      ))
      FROM public.email_message AS discovery_message
      LEFT JOIN public.object_ref AS discovery_object
        ON discovery_object.tenant_id = discovery_message.tenant_id
        AND discovery_object.object_type = 'email_message'
        AND discovery_object.object_id = discovery_message.id
      WHERE discovery_message.tenant_id = thread.tenant_id
        AND discovery_message.thread_id = thread.id
    ), thread.updated_at)
  )`)
}

function activeThreadDiscoveryPredicate(): RawBuilder<boolean> {
  return sql<boolean>`(
    thread.deleted_at IS NULL
    AND thread.sync_state <> 'tombstoned'
    AND object.deleted_at IS NULL
    AND object.no_ai_usage IS DISTINCT FROM TRUE
  )`
}

async function readOrderedMessageGenerations(
  db: Kysely<Database>,
  tenantId: string,
  threadId: string,
  historicalBodyEvidence = false
) {
  const rows = await db
    .selectFrom('email_message as message')
    .leftJoin('object_ref as object', (join) =>
      join
        .onRef('object.tenant_id', '=', 'message.tenant_id')
        .on('object.object_type', '=', 'email_message')
        .onRef('object.object_id', '=', 'message.id')
    )
    .select([
      'message.id',
      'message.source_account_id',
      'message.thread_id',
      'message.source_provider',
      'message.source_object_id',
      'message.provider_message_id',
      'message.from_email_norm',
      'message.to_emails_norm',
      'message.cc_emails_norm',
      'message.bcc_emails_norm',
      'message.subject',
      'message.body_hash',
      'message.direction',
      'message.received_at',
      'message.sent_at',
      'message.ingested_at',
      'message.updated_at',
      'object.id as object_id',
      'object.source_version',
      'object.source_hash',
      'object.source_account_id as object_source_account_id',
      'object.deleted_at as object_deleted_at',
      'object.no_ai_usage as object_no_ai_usage',
    ])
    .where('message.tenant_id', '=', tenantId)
    .where('message.thread_id', '=', threadId)
    .where('message.deleted_at', 'is', null)
    .where('message.sync_state', '!=', 'tombstoned')
    .orderBy(sql`COALESCE(message.sent_at, message.received_at, message.ingested_at)`, 'asc')
    .orderBy('message.id', 'asc')
    .limit(501)
    .execute()
  if (rows.length > 500)
    return { state: 'incomplete' as const, reason: 'message_limit_exceeded' as const }
  const canonical = await Promise.all(
    rows.map(async (row) => {
      if (
        !row.thread_id ||
        !row.provider_message_id ||
        !row.body_hash ||
        !row.direction ||
        !row.object_id ||
        row.source_version === null ||
        !row.source_hash ||
        row.source_account_id !== row.object_source_account_id ||
        row.object_deleted_at !== null ||
        row.object_no_ai_usage === true
      ) {
        return null
      }
      const message: EmailMessageDiscoveryRecord = {
        id: row.id,
        tenantId,
        threadObjectId: row.thread_id,
        sourceProvider: row.source_provider,
        sourceAccountId: row.source_account_id,
        sourceObjectId: row.source_object_id,
        providerMessageId: row.provider_message_id,
        externalContainerIds: await readMessageContainerIds(
          db,
          tenantId,
          row.id,
          row.source_account_id
        ),
        subjectGenerationHash: deriveEmailMessageSubjectGenerationHash(row.subject),
        cleanBodyGenerationHash: row.body_hash.toLowerCase(),
        envelopeParticipants: messageParticipants(row),
        direction: row.direction,
        receivedAt: row.received_at,
        sentAt: row.sent_at,
        ingestedAt: row.ingested_at,
        sourceUpdatedAt: row.updated_at,
        sourceDeleted: false,
        noAiUsage: false,
      }
      try {
        const expectedHash = deriveEmailMessageSemanticSourceHash(message)
        if (
          expectedHash !== row.source_hash.toLowerCase() &&
          !(
            historicalBodyEvidence &&
            deriveEmailMessageLegacyBodySourceHash(message) === row.source_hash.toLowerCase()
          )
        )
          return null
      } catch {
        return null
      }
      return row
    })
  )
  const exactRows = canonical.filter((row): row is NonNullable<typeof row> => row !== null)
  if (exactRows.length !== rows.length) {
    return { state: 'incomplete' as const, reason: 'message_ref_missing' as const }
  }
  return {
    state: 'complete' as const,
    orderedMessages: exactRows.map((row) => ({
      messageObjectRefId: row.object_id!,
      messageObjectId: row.id,
      sourceVersion: String(row.source_version),
      sourceHash: row.source_hash!.toLowerCase(),
    })),
  }
}

async function readMessageContainerIds(
  db: Kysely<Database>,
  tenantId: string,
  messageId: string,
  sourceAccountId: string
) {
  const rows = await db
    .selectFrom('email_message_container as link')
    .innerJoin('external_container as container', 'container.id', 'link.external_container_id')
    .select('container.id')
    .where('link.email_message_id', '=', messageId)
    .where('container.tenant_id', '=', tenantId)
    .where('container.source_account_id', '=', sourceAccountId)
    .where('container.product', '=', 'mail')
    .where('container.deleted_at', 'is', null)
    .distinct()
    .orderBy('container.id', 'asc')
    .execute()
  return rows.map((row) => row.id)
}

function messageParticipants(row: {
  from_email_norm: string | null
  to_emails_norm: unknown
  cc_emails_norm: unknown
  bcc_emails_norm: unknown
}): EmailMessageEnvelopeParticipant[] {
  const participants: EmailMessageEnvelopeParticipant[] = []
  if (row.from_email_norm) {
    participants.push({ role: 'sender', addressNorm: normalizeEmail(row.from_email_norm) })
  }
  for (const [role, values] of [
    ['to', row.to_emails_norm],
    ['cc', row.cc_emails_norm],
    ['bcc', row.bcc_emails_norm],
  ] as const) {
    for (const value of stringArray(values)) {
      participants.push({ role, addressNorm: normalizeEmail(value) })
    }
  }
  return participants
    .filter((participant) => participant.addressNorm.includes('@'))
    .sort(
      (left, right) =>
        left.role.localeCompare(right.role) || left.addressNorm.localeCompare(right.addressNorm)
    )
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : []
}

function normalizeEmail(value: string): string {
  return value.trim().toLowerCase()
}

async function readThreadContainerIds(
  db: Kysely<Database>,
  tenantId: string,
  threadId: string,
  sourceAccountId: string
) {
  const rows = await db
    .selectFrom('email_message as message')
    .innerJoin('email_message_container as link', 'link.email_message_id', 'message.id')
    .innerJoin('external_container as container', 'container.id', 'link.external_container_id')
    .select('container.id')
    .where('message.tenant_id', '=', tenantId)
    .where('message.thread_id', '=', threadId)
    .where('message.source_account_id', '=', sourceAccountId)
    .where('container.tenant_id', '=', tenantId)
    .where('container.source_account_id', '=', sourceAccountId)
    .where('container.product', '=', 'mail')
    .where('container.deleted_at', 'is', null)
    .distinct()
    .orderBy('container.id', 'asc')
    .execute()
  return rows.map((row) => row.id)
}

async function readPreviousTerminalGeneration(
  db: Kysely<Database>,
  tenantId: string,
  threadId: string
): Promise<EmailThreadGeneration | null> {
  const row = await db
    .selectFrom('prepared_job')
    .select('metrics_json')
    .where('tenant_id', '=', tenantId)
    .where('source_job_table', '=', 'email_thread')
    .where('source_job_id', '=', threadId)
    .where('status', 'in', ['completed', 'permanent_error', 'cancelled', 'skipped'])
    .orderBy('updated_at', 'desc')
    .executeTakeFirst()
  const parsed = EmailThreadGenerationSchema.safeParse(row?.metrics_json?.thread_generation)
  return parsed.success ? parsed.data : null
}

function threadSourceHash(input: {
  tenantId: string
  threadObjectId: string
  sourceAccountId: string
  providerThreadId: string
  orderedMessages: readonly unknown[]
  deletedAt: Date | null
  noAiUsage: boolean
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        schema: 'sara.email-thread-semantic-source-hash.v1',
        tenant_id: input.tenantId,
        thread_object_id: input.threadObjectId,
        source_account_id: input.sourceAccountId,
        provider_thread_id: input.providerThreadId,
        ordered_messages: input.orderedMessages,
        deleted_at: input.deletedAt?.toISOString() ?? null,
        no_ai_usage: input.noAiUsage,
      })
    )
    .digest('hex')
}
