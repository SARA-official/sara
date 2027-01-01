import { uncategorizedChatThread } from '../ProactivePrivacy'
import { mailboxSourcePredicate, type MailboxUse } from '../MailboxReadAccess'
import { emailMessageCorrespondencePredicate } from '../MailIdentityService'
import {
  EmailMessageSpeakerViewService,
  emailSpeakerSourceHashSql,
} from '../EmailMessageSpeakerViewService'
import { validateEmailSpeakerView } from '../EmailMessageSpeakerView'
import { segmentEmail, EMAIL_SEGMENTS_VERSION } from '../EmailThreadSegmenter'
import { createHash } from 'crypto'
import { Kysely, sql } from 'kysely'
import type { Database } from '../../config/database'
import {
  chatMessageSourcePayload,
  hashCanonicalJson,
  type CanonicalChatMessagePayloadRow,
} from '../chat/ChatAtomicUnitSourceRegistrationService'
import { getDatabaseTenantContext } from '../DatabaseTenantContext'
import {
  preparedSourceAuthorizationQuery,
  withPreparedSourceStatementTimeout,
} from './PreparedSourceVisibility'
import { resolvePreparedObjectMailboxAccess } from '../prepared-metadata/PreparedObjectReadService'
import { mailAdmitted, markRetiredMailRetrievalForReadmission } from '../email-index/EmailVerdict'

const TARGET_CHARS = 1_600
const OVERLAP_CHARS = 180

/** Retire existing source chunks for admitted-as-noise mail, without deleting history. */
export async function retireNoiseMailChunks(
  db: Kysely<Database>, scope: { tenantId: string; userId: string }, cutoff: Date, limit: number
): Promise<{ mails: number; chunks: number; embeddings: number }> {
  const actor = getDatabaseTenantContext()
  if (actor?.tenantId !== scope.tenantId || actor.userId !== scope.userId || actor.isPlatformAdmin)
    throw new Error('EMAIL_INDEX_OWNER_CONTEXT_REQUIRED')
  return db.transaction().execute(async (trx) => {
    const mails = (await sql<{ id: string }>`SELECT c.email_message_id AS id
      FROM public.email_index_classification c
      JOIN public.email_message m ON m.tenant_id=c.tenant_id AND m.id=c.email_message_id
      WHERE c.tenant_id=${scope.tenantId}::uuid AND c.user_id=${scope.userId}::uuid
        AND c.admission='noise' AND COALESCE(m.received_at,m.sent_at)>${cutoff}
        AND EXISTS (SELECT 1 FROM public.object_ref r JOIN public.rag_chunk ch
          ON ch.tenant_id=r.tenant_id AND ch.object_ref_id=r.id AND ch.owner_kind='source'
          WHERE r.tenant_id=c.tenant_id AND r.object_type='email_message' AND r.object_id=m.id
            AND (ch.is_current OR EXISTS (SELECT 1 FROM public.prepared_chunk_embedding e
              WHERE e.tenant_id=ch.tenant_id AND e.rag_chunk_id=ch.id AND e.is_current)))
      ORDER BY c.email_message_id LIMIT ${limit} FOR UPDATE OF c SKIP LOCKED`.execute(trx)).rows
    if (!mails.length) return { mails: 0, chunks: 0, embeddings: 0 }
    const ids = mails.map((mail) => mail.id)
    const embeddings = await sql`UPDATE public.prepared_chunk_embedding e
      SET status='stale', is_current=false, invalidated_at=clock_timestamp(), updated_at=clock_timestamp()
      FROM public.rag_chunk ch, public.object_ref r
      WHERE e.tenant_id=${scope.tenantId}::uuid AND e.is_current
        AND ch.tenant_id=e.tenant_id AND ch.id=e.rag_chunk_id AND ch.owner_kind='source'
        AND r.tenant_id=ch.tenant_id AND r.id=ch.object_ref_id
        AND r.object_type='email_message' AND r.object_id=ANY(${ids}::uuid[])`.execute(trx)
    const chunks = await sql`UPDATE public.rag_chunk ch
      SET is_current=false, invalidated_at=clock_timestamp(), updated_at=clock_timestamp()
      FROM public.object_ref r
      WHERE ch.tenant_id=${scope.tenantId}::uuid AND ch.is_current AND ch.owner_kind='source'
        AND r.tenant_id=ch.tenant_id AND r.id=ch.object_ref_id
        AND r.object_type='email_message' AND r.object_id=ANY(${ids}::uuid[])`.execute(trx)
    return { mails: mails.length, chunks: Number(chunks.numAffectedRows ?? 0), embeddings: Number(embeddings.numAffectedRows ?? 0) }
  })
}

/** Queue the existing retrieval arrival again once the stored admission admits a retired mail. */
export async function readmitAdmittedMailChunks(
  db: Kysely<Database>, scope: { tenantId: string; userId: string }, cutoff: Date, limit: number
): Promise<{ mails: number; queued: number; unchanged: number }> {
  const actor = getDatabaseTenantContext()
  if (actor?.tenantId !== scope.tenantId || actor.userId !== scope.userId || actor.isPlatformAdmin)
    throw new Error('EMAIL_INDEX_OWNER_CONTEXT_REQUIRED')
  // The retirement generation (invalidated_at) is the readmission token: equal inputs mean
  // nothing to do, a new retirement means one new arrival, and a stable one keeps the retry deduplicated.
  const candidates = (await sql<{ id: string; revision: string }>`SELECT verdict.email_message_id AS id,
      COALESCE((SELECT extract(epoch FROM COALESCE(max(retired.invalidated_at), max(retired.updated_at)))::text
        FROM public.rag_chunk retired
        WHERE retired.tenant_id=ref.tenant_id AND retired.object_ref_id=ref.id
          AND retired.owner_kind='source' AND retired.source_hash=ref.source_hash
          AND NOT retired.is_current),'0') AS revision
    FROM public.email_index_classification verdict
    JOIN public.email_message mail ON mail.tenant_id=verdict.tenant_id AND mail.id=verdict.email_message_id
    JOIN public.object_ref ref ON ref.tenant_id=verdict.tenant_id AND ref.object_type='email_message'
      AND ref.object_id=mail.id
    WHERE verdict.tenant_id=${scope.tenantId}::uuid AND verdict.user_id=${scope.userId}::uuid
      AND ${mailAdmitted(sql.ref<string | null>('verdict.admission'))}
      AND COALESCE(mail.received_at,mail.sent_at)>${cutoff}
      AND verdict.source_revision IS NOT DISTINCT FROM mail.email_index_source_revision
      AND EXISTS (SELECT 1 FROM public.rag_chunk retired
        WHERE retired.tenant_id=ref.tenant_id AND retired.object_ref_id=ref.id
          AND retired.owner_kind='source' AND retired.source_hash=ref.source_hash
          AND NOT retired.is_current)
      AND NOT EXISTS (SELECT 1 FROM public.rag_chunk current_chunk
        WHERE current_chunk.tenant_id=ref.tenant_id AND current_chunk.object_ref_id=ref.id
          AND current_chunk.owner_kind='source' AND current_chunk.source_hash=ref.source_hash
          AND current_chunk.is_current)
      AND NOT EXISTS (SELECT 1 FROM public.prepared_chunk_embedding embedding
        JOIN public.rag_chunk embedding_chunk
          ON embedding_chunk.tenant_id=embedding.tenant_id AND embedding_chunk.id=embedding.rag_chunk_id
        WHERE embedding.tenant_id=ref.tenant_id AND embedding_chunk.object_ref_id=ref.id
          AND embedding.is_current)
    ORDER BY verdict.email_message_id LIMIT ${limit}`.execute(db)).rows
  if (!candidates.length) return { mails: 0, queued: 0, unchanged: 0 }
  const { ensurePreparedRetrievalArrival } = await import('./PreparedRetrievalPipelineService')
  let queued = 0, unchanged = 0
  for (const mail of candidates) {
    await markRetiredMailRetrievalForReadmission(db, scope, mail.id, mail.revision)
    const result = await ensurePreparedRetrievalArrival({ ...scope, objectType: 'email_message', objectId: mail.id })
    if (result.outcome === 'queued') queued++
    else if (result.outcome === 'unchanged') unchanged++
  }
  return { mails: candidates.length, queued, unchanged }
}

interface SourceText {
  text: string
  language: string | null
  sourceTextSegmentId: string | null
  sourceTable: string
  sourceId: string
  coverageStatus: string
  extractionVersion: string | null
  inputs?: Array<{ text: string; metadata: Record<string, unknown> }>
  speakerGeneration?: string
}

export interface PreparedChunkResult {
  chunkCount: number
  sourceChars: number
  outputFingerprint: string
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function estimateTokens(value: string): number {
  return Math.max(1, Math.ceil(value.length / 4))
}

function hasVisibleText(value: string): boolean {
  return /[^\p{Z}\p{Cf}\p{White_Space}]/u.test(value)
}

function preserveUtf16Boundary(value: string, index: number): number {
  if (
    index > 0 &&
    index < value.length &&
    /[\uD800-\uDBFF]/.test(value[index - 1]) &&
    /[\uDC00-\uDFFF]/.test(value[index])
  ) {
    return index - 1
  }
  return index
}

function* splitText(
  value: string,
  options: { preserveOriginal?: boolean } = {}
): Generator<{ text: string; index: number; start: number; end: number }> {
  const normalized = options.preserveOriginal ? value : value.replace(/\r\n?/g, '\n').trim()
  if (!normalized) return
  let index = 0
  let start = 0
  while (start < normalized.length) {
    const proposedHardEnd = Math.min(normalized.length, start + TARGET_CHARS)
    const hardEnd = options.preserveOriginal
      ? preserveUtf16Boundary(normalized, proposedHardEnd)
      : proposedHardEnd
    let end = hardEnd
    if (hardEnd < normalized.length) {
      const window = normalized.slice(start, hardEnd)
      const paragraph = window.lastIndexOf('\n\n')
      const sentence = Math.max(
        window.lastIndexOf('. '),
        window.lastIndexOf('! '),
        window.lastIndexOf('? ')
      )
      const word = window.lastIndexOf(' ')
      const candidate = Math.max(paragraph, sentence >= 0 ? sentence + 1 : -1, word)
      if (candidate > Math.floor(TARGET_CHARS * 0.55)) end = start + candidate
    }
    const originalSlice = normalized.slice(start, end)
    const text = options.preserveOriginal ? originalSlice : originalSlice.trim()
    // Keep source offsets intact; separators, format controls and whitespace carry no meaning.
    if (hasVisibleText(text)) yield { text, index: index++, start, end }
    if (end >= normalized.length) break
    const proposedStart = Math.max(start + 1, end - OVERLAP_CHARS)
    start = options.preserveOriginal
      ? preserveUtf16Boundary(normalized, proposedStart)
      : proposedStart
  }
}

type CurrentChatMessage = CanonicalChatMessagePayloadRow & {
  readonly superseded_by_message_id: string | null
  readonly thread_owner_user_id: string
  readonly thread_visibility: 'private' | 'tenant'
  readonly thread_is_archived: boolean
}

async function readCurrentChatMessage(
  db: Kysely<Database>,
  input: {
    tenantId: string
    messageId: string
    sourceOwnerUserId?: string | null
    lockForWrite?: boolean
  }
): Promise<CurrentChatMessage | null> {
  const actor = getDatabaseTenantContext()
  // As for other prepared sources, background work uses the persisted source owner.
  // That owner must still be a member and entitled to the current thread below.
  const userId = actor?.userId ?? input.sourceOwnerUserId
  if (!userId || (actor?.tenantId && actor.tenantId !== input.tenantId)) return null

  let query = db
    .selectFrom('chat_messages as message')
    .innerJoin('chat_threads as thread', 'thread.id', 'message.thread_id')
    .select([
      'message.id',
      'message.thread_id',
      'message.role',
      'message.content',
      'message.reasoning_content',
      'message.agent_session_id',
      'message.agent_session_run_id',
      'message.chat_turn_id',
      'message.ai_context_enabled',
      'message.ai_context_toggled_at',
      'message.ai_context_toggled_by',
      'message.created_at',
      'message.superseded_by_message_id',
      'thread.owner_user_id as thread_owner_user_id',
      'thread.visibility as thread_visibility',
      'thread.is_archived as thread_is_archived',
    ])
    .where('thread.tenant_id', '=', input.tenantId)
    .where(uncategorizedChatThread('thread'))
    .where('message.id', '=', input.messageId)
    .where('message.role', 'in', ['user', 'assistant'])
    .where(sql<boolean>`message.deleted_at IS NULL`)
    .where('message.superseded_by_message_id', 'is', null)
    .where('message.ai_context_enabled', '=', true)
    .where(
      sql<boolean>`(
        thread.owner_user_id = ${userId}::uuid OR thread.visibility = 'tenant'
      )`
    )
    .where(
      sql<boolean>`EXISTS (
        SELECT 1 FROM user_roles membership
        WHERE membership.tenant_id = thread.tenant_id
          AND membership.user_id = ${userId}::uuid
          AND membership.role IN ('admin', 'user')
      )`
    )
  // A reader of the message: FOR NO KEY UPDATE keeps every change and delete of it waiting, and lets a
  // foreign key check of the turn that names it pass (scripts/architecture/lock-order.json).
  if (input.lockForWrite) query = query.forNoKeyUpdate('message')
  const message = await query.executeTakeFirst()
  if (
    !message ||
    !['user', 'assistant'].includes(message.role) ||
    message.ai_context_enabled !== true ||
    message.superseded_by_message_id !== null ||
    (message.thread_visibility === 'private' && message.thread_owner_user_id !== userId)
  ) {
    return null
  }
  return message as CurrentChatMessage
}

/** Same canonical source and mailbox policy before preparation, egress and persistence. */
export async function assertPreparedSourceCurrent(
  db: Kysely<Database>,
  input: {
    /** 'processing' for jobs; 'reading' only for a search the person runs. */
    use: MailboxUse
    tenantId: string
    objectRefId: string
    sourceHash?: string
    expectedSourceIdentity?: string | null
    lockChatSourceForWrite?: boolean
  }
) {
  const actor = getDatabaseTenantContext()
  if (actor?.tenantId && actor.tenantId !== input.tenantId)
    throw new Error('POLICY_TENANT_MISMATCH')
  const source = await db
    .selectFrom('object_ref')
    .modifyFront(sql`/* named_plan:prepared_source_current_v1 */`)
    .select([
      'id',
      'object_type',
      'object_id',
      'owner_user_id',
      'creator_user_id',
      'source_provider',
      'source_hash',
    ])
    .select(
      sql<string | null>`CASE
      WHEN object_type = 'asset' THEN (SELECT version.id::text || ':' || COALESCE(text.content_hash, text.updated_at::text, '') FROM assets asset
        JOIN asset_versions version ON version.asset_id = asset.id
          AND version.version_number = asset.current_version
        LEFT JOIN asset_text text ON text.asset_version_id = version.id
        WHERE asset.tenant_id = object_ref.tenant_id AND asset.id = object_ref.object_id::uuid
          AND asset.deleted_at IS NULL AND asset.status <> 'deleted'
          AND version.deleted_at IS NULL AND version.status <> 'deleted')
      WHEN object_type = 'email_message' THEN (SELECT COALESCE(message.body_hash, 'legacy:' || message.updated_at::text) FROM email_message message
        WHERE message.tenant_id = object_ref.tenant_id AND message.id = object_ref.object_id::uuid
          AND ${emailMessageCorrespondencePredicate('message')})
      ELSE NULL END`.as('source_identity')
    )
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.objectRefId)
    .where('deleted_at', 'is', null)
    .where('no_ai_usage', '=', false)
    .executeTakeFirst()
  if (!source) throw new Error('POLICY_SOURCE_UNAVAILABLE')
  if (source.object_type === 'chat_message') {
    const message = await readCurrentChatMessage(db, {
      tenantId: input.tenantId,
      messageId: source.object_id,
      sourceOwnerUserId: source.owner_user_id ?? source.creator_user_id,
      lockForWrite: input.lockChatSourceForWrite,
    })
    if (!message || source.source_provider !== 'sara-chat') {
      throw new Error('POLICY_SOURCE_UNAVAILABLE')
    }
    const sourceIdentity = hashCanonicalJson(chatMessageSourcePayload(message))
    if (!/^[a-f0-9]{64}$/.test(source.source_hash) || source.source_hash !== sourceIdentity) {
      throw new Error('STALE_SOURCE_HASH')
    }
    if (
      input.expectedSourceIdentity !== undefined &&
      sourceIdentity !== input.expectedSourceIdentity
    ) {
      throw new Error('STALE_SOURCE_IDENTITY')
    }
    if (input.sourceHash && source.source_hash !== input.sourceHash) {
      throw new Error('STALE_SOURCE_HASH')
    }
    return { ...source, source_identity: sourceIdentity }
  }
  if (
    input.expectedSourceIdentity !== undefined &&
    source.source_identity !== input.expectedSourceIdentity
  ) {
    throw new Error('STALE_SOURCE_IDENTITY')
  }
  if (input.sourceHash && source.source_hash !== input.sourceHash)
    throw new Error('STALE_SOURCE_HASH')
  const access = await resolvePreparedObjectMailboxAccess(db, { use: input.use,
    tenantId: input.tenantId,
    userId: actor?.userId ?? source.owner_user_id ?? source.creator_user_id,
  })
  const authorized = await withPreparedSourceStatementTimeout(
    db,
    { tenantId: input.tenantId, objectRefId: input.objectRefId, check: 'source_current' },
    (scopedDb) =>
      preparedSourceAuthorizationQuery(scopedDb, {
        tenantId: input.tenantId,
        objectRefId: input.objectRefId,
        sourceHash: source.source_hash,
        objectType: source.object_type,
        access,
      }).executeTakeFirst()
  )
  if (!authorized) throw new Error('POLICY_SOURCE_UNAVAILABLE')
  return source
}

export const EMAIL_SPEAKER_CHUNKER = 'prepared-chunker.v3.email-speakers'

async function readPreparedEmailSpeakerSource(
  db: Kysely<Database>,
  input: {
    /** 'processing' for jobs; 'reading' only for a search the person runs. */
    use: MailboxUse; tenantId: string; emailId: string; sourceOwnerUserId?: string | null }
) {
  const actor = getDatabaseTenantContext()
  const actingUserId = actor?.userId ?? input.sourceOwnerUserId
  if (!actingUserId || (actor?.tenantId && actor.tenantId !== input.tenantId))
    throw new Error('POLICY_SOURCE_UNAVAILABLE')
  const message = await db
    .selectFrom('email_message')
    .select([
      'id',
      'user_id',
      'source_account_id',
      'source_provider',
      'source_object_id',
      'thread_id',
      'in_reply_to',
      'references',
      'sent_at',
      'received_at',
      'ingested_at',
      'language',
      'body_html',
      'body_text',
      'from_email_norm',
      'from_name',
    ])
    .select(emailSpeakerSourceHashSql('email_message').as('speaker_source_hash'))
    .select(
      sql<
        string | null
      >`(SELECT extract(epoch FROM thread.updated_at)::text FROM email_thread thread
      WHERE thread.tenant_id=email_message.tenant_id AND thread.id=email_message.thread_id)`.as(
        'speaker_thread_revision'
      )
    )
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.emailId)
    .where('deleted_at', 'is', null)
    .where(
      mailboxSourcePredicate(input.use, {
          tenantId: 'email_message.tenant_id',
          ownerUserId: 'email_message.user_id',
          sourceAccountId: 'email_message.source_account_id',
        }, actingUserId, true)
    )
    .executeTakeFirst()
  if (!message?.source_account_id || !message.user_id) throw new Error('POLICY_SOURCE_UNAVAILABLE')
  const service = new EmailMessageSpeakerViewService({ db, use: input.use })
  // Every caller first runs assertPreparedSourceCurrent for the acting user's current mailbox grants.
  // Attribution and historical originals belong to the actual mailbox owner, not that reader.
  const scope = {
    tenantId: input.tenantId,
    userId: message.user_id,
    sourceAccountId: message.source_account_id,
  }
  const view = await service.readCurrent({
    ...scope,
    emailId: input.emailId,
    segmentsVersion: EMAIL_SEGMENTS_VERSION,
  })
  if (!view || !validateEmailSpeakerView(view)) throw new Error('OUTPUT_MISSING_EMAIL_SPEAKER_VIEW')
  if (view.source_hash !== message.speaker_source_hash)
    throw new Error('STALE_EMAIL_SPEAKER_SOURCE')
  const { addressRoles, originals } = await service.loadOriginals({
    ...scope,
    provider: message.source_provider as 'google' | 'microsoft' | 'imap' | 'sara',
    sourceObjectId: message.source_object_id,
    threadId: message.thread_id,
    inReplyTo: message.in_reply_to,
    references: message.references ?? [],
    sentAt: message.sent_at,
    receivedAt: message.received_at,
    ingestedAt: message.ingested_at,
  })
  // Re-run the canonical parser against admitted originals: a late original can change attribution
  // even while the stored view has the current parser version and unchanged raw source.
  const projected = await service.project(
    input.tenantId,
    segmentEmail({
      bodyHtml: message.body_html,
      bodyText: message.body_text,
      from: { email: message.from_email_norm, name: message.from_name },
      sentAt: (message.sent_at ?? message.received_at)?.toISOString() ?? null,
      originals,
    }),
    addressRoles
  )
  if (!validateEmailSpeakerView(projected)) throw new Error('OUTPUT_INVALID_EMAIL_SPEAKER_VIEW')
  const originalDependencies = originals.map((original) => ({
    id: original.id,
    html_hash: sha256(original.bodyHtml ?? ''),
    text_hash: sha256(original.bodyText ?? ''),
    author_email: original.author.email,
    author_name: original.author.name,
    sent_at: original.sentAt ?? null,
  }))
  // Admission and live identity can change without changing the stored email or speaker view.
  const generation = sha256(
    JSON.stringify([
      view.source_hash,
      projected.view_hash,
      projected.segments_hash,
      projected.segments_version,
      [...addressRoles].sort(([a], [b]) => a.localeCompare(b)),
      message.speaker_thread_revision,
      originalDependencies,
    ])
  )
  return {
    service,
    scope,
    message,
    view,
    projected,
    addressRoles,
    originals,
    originalDependencies,
    generation,
  }
}

/** Call only after assertPreparedSourceCurrent; a derivation is independent of the legacy source hash. */
export async function readPreparedEmailSpeakerGeneration(
  db: Kysely<Database>,
  input: {
    /** 'processing' for jobs; 'reading' only for a search the person runs. */
    use: MailboxUse; tenantId: string; emailId: string; sourceOwnerUserId?: string | null }
): Promise<string> {
  return (await readPreparedEmailSpeakerSource(db, { ...input, use: input.use })).generation
}

/** Strictly reject pre-speaker chunks for emails; other source families keep their existing contract. */
export function preparedChunkGenerationMatches(
  objectType: string,
  chunk: { chunker: string | null; speaker_generation?: string | null },
  speakerGeneration: string | null
): boolean {
  return objectType === 'email_message'
    ? chunk.chunker === EMAIL_SPEAKER_CHUNKER &&
        Boolean(speakerGeneration) &&
        chunk.speaker_generation === speakerGeneration
    : chunk.chunker === 'prepared-chunker.v2.complete'
}

export class PreparedChunkService {
  constructor(private readonly db: Kysely<Database>) {}

  async prepare(input: {
    tenantId: string
    objectRefId: string
    sourceHash: string
    expectedSourceIdentity?: string | null
    onProgress?: (db: Kysely<Database>) => Promise<void>
  }): Promise<PreparedChunkResult> {
    const objectRef = await assertPreparedSourceCurrent(this.db, { ...input, use: 'processing' })

    const source = await this.loadSourceText({
      tenantId: input.tenantId,
      objectRefId: input.objectRefId,
      objectType: objectRef.object_type,
      objectId: objectRef.object_id,
      expectedSourceHash: objectRef.source_hash,
      sourceOwnerUserId: objectRef.owner_user_id ?? objectRef.creator_user_id,
    })
    const now = new Date()

    const rows = await this.db.transaction().execute(async (trx) => {
      await assertPreparedSourceCurrent(trx, { use: 'processing',
        ...input,
        expectedSourceIdentity: objectRef.source_identity,
        lockChatSourceForWrite: objectRef.object_type === 'chat_message',
      })
      await trx
        .updateTable('rag_chunk')
        .set({ is_current: false, invalidated_at: now, updated_at: now })
        .where('tenant_id', '=', input.tenantId)
        .where('object_ref_id', '=', input.objectRefId)
        .where('owner_kind', '=', 'source')
        .where('is_current', '=', true)
        .where('source_hash', '!=', input.sourceHash)
        .execute()

      if (
        source.speakerGeneration &&
        source.speakerGeneration !==
          (await readPreparedEmailSpeakerGeneration(trx, { use: 'processing',
            tenantId: input.tenantId,
            emailId: objectRef.object_id,
            sourceOwnerUserId: objectRef.owner_user_id ?? objectRef.creator_user_id,
          }))
      )
        throw new Error('STALE_EMAIL_SPEAKER_VIEW')
      const upserted = []
      const chunkInputs = source.inputs ?? [{ text: source.text, metadata: {} }]
      let chunkIndex = 0
      for (const segment of chunkInputs) {
        for (const chunk of splitText(segment.text, {
          preserveOriginal: objectRef.object_type === 'chat_message' || Boolean(source.inputs),
        })) {
          chunk.index = chunkIndex++
          const metadata = {
            source_table: source.sourceTable,
            source_id: source.sourceId,
            chunker: source.inputs ? EMAIL_SPEAKER_CHUNKER : 'prepared-chunker.v2.complete',
            truncated_source: false,
            native_source_identity: objectRef.source_identity,
            source_coverage_status: source.coverageStatus,
            source_extraction_version: source.extractionVersion,
            ...segment.metadata,
            ...(source.inputs
              ? {
                  chunk_start_char: Number(segment.metadata.segment_start_char) + chunk.start,
                  chunk_end_char: Number(segment.metadata.segment_start_char) + chunk.end,
                }
              : {}),
          }
          if (chunk.index % 32 === 0) await input.onProgress?.(trx)
          const chunkHash = sha256(chunk.text)
          const row = await trx
            .insertInto('rag_chunk')
            .values({
              tenant_id: input.tenantId,
              object_ref_id: input.objectRefId,
              source_text_segment_id: source.sourceTextSegmentId,
              source_hash: input.sourceHash,
              chunk_kind: 'source',
              chunk_index: chunk.index,
              chunk_text: chunk.text,
              chunk_hash: chunkHash,
              language: source.language,
              token_count: estimateTokens(chunk.text),
              metadata_json: sql`${JSON.stringify(metadata)}::jsonb`,
              trust_tier: 'tenant_internal',
              owner_kind: 'source',
              is_current: true,
              invalidated_at: null,
              updated_at: now,
            } as any)
            .onConflict((conflict) =>
              conflict
                .columns(['tenant_id', 'object_ref_id', 'source_hash', 'chunk_index', 'chunk_hash'])
                .doUpdateSet({
                  source_text_segment_id: source.sourceTextSegmentId,
                  language: source.language,
                  token_count: estimateTokens(chunk.text),
                  metadata_json: sql`${JSON.stringify(metadata)}::jsonb`,
                  is_current: true,
                  invalidated_at: null,
                  updated_at: now,
                })
            )
            .returning(['id', 'chunk_hash', 'chunk_index'])
            .executeTakeFirstOrThrow()
          upserted.push(row)
        }
      }

      await trx
        .updateTable('rag_chunk')
        .set({ is_current: false, invalidated_at: now, updated_at: now })
        .where('tenant_id', '=', input.tenantId)
        .where('object_ref_id', '=', input.objectRefId)
        .where('owner_kind', '=', 'source')
        .where('source_hash', '=', input.sourceHash)
        .where('is_current', '=', true)
        .where(sql<boolean>`id <> ALL(${upserted.map((row) => row.id)}::uuid[])`)
        .execute()
      return upserted
    })

    return {
      chunkCount: rows.length,
      sourceChars: source.text.length,
      outputFingerprint: sha256(
        JSON.stringify(
          source.speakerGeneration
            ? [source.speakerGeneration, rows.map((row) => [row.chunk_index, row.chunk_hash])]
            : rows.map((row) => [row.chunk_index, row.chunk_hash])
        )
      ),
    }
  }

  private async loadSourceText(input: {
    tenantId: string
    objectRefId: string
    objectType: string
    objectId: string
    expectedSourceHash?: string
    sourceOwnerUserId?: string | null
  }): Promise<SourceText> {
    if (input.objectType === 'chat_message') {
      const message = await readCurrentChatMessage(this.db, {
        tenantId: input.tenantId,
        messageId: input.objectId,
        sourceOwnerUserId: input.sourceOwnerUserId,
      })
      if (!message?.content?.trim()) throw new Error('OUTPUT_MISSING_SOURCE_TEXT')
      if (hashCanonicalJson(chatMessageSourcePayload(message)) !== input.expectedSourceHash) {
        throw new Error('STALE_SOURCE_HASH')
      }
      return {
        text: message.content,
        language: null,
        sourceTextSegmentId: null,
        sourceTable: 'chat_messages',
        sourceId: message.id,
        coverageStatus: 'stored_chat_message',
        extractionVersion: null,
      }
    }
    if (input.objectType === 'email_message') {
      const lookup = {
        tenantId: input.tenantId,
        emailId: input.objectId,
        sourceOwnerUserId: input.sourceOwnerUserId,
      }
      let current = await readPreparedEmailSpeakerSource(this.db, { ...lookup, use: 'processing' })
      if (current.projected.segments_hash !== current.view.segments_hash) {
        const stored = await current.service.persistCurrentSource({
          ...current.scope,
          emailId: input.objectId,
          sourceHash: current.view.source_hash,
          view: current.projected,
        })
        if (!stored) throw new Error('STALE_EMAIL_SPEAKER_SOURCE')
        const refreshed = await readPreparedEmailSpeakerSource(this.db, { ...lookup, use: 'processing' })
        if (
          refreshed.generation !== current.generation ||
          refreshed.projected.segments_hash !== refreshed.view.segments_hash
        )
          throw new Error('STALE_EMAIL_SPEAKER_VIEW')
        current = refreshed
      }
      const { message, view, generation, addressRoles, originals, originalDependencies } = current
      // A stored orig_message_id alone is not current authorization to omit its text.
      const admittedOriginals = new Map(originals.map((original) => [original.id, original]))
      const parsedOriginals = new Map<string, ReturnType<typeof segmentEmail>>()
      const parseOriginal = (original: (typeof originals)[number]) => {
        let parsed = parsedOriginals.get(original.id)
        if (!parsed) {
          parsed = segmentEmail({
            bodyHtml: original.bodyHtml,
            bodyText: original.bodyText,
            from: original.author,
            sentAt: original.sentAt,
          })
          parsedOriginals.set(original.id, parsed)
        }
        return parsed
      }
      const normalizeQuote = (text: string) =>
        text
          .replace(/^\s*>+\s?/gm, '')
          .replace(/\s+/g, ' ')
          .trim()
      const signatures = new Set<string>()
      const signatureKeyFor = (email: string, textHash: string) =>
        `${message.thread_id ?? message.id}:${email}:${textHash}`
      // Deduplicate only exact signatures of the same author in admitted thread originals.
      // Full signatures remain in each immutable view and the reader provides complete access.
      const signatureAuthors = new Set(
        view.segments
          .filter((segment) => ['signature', 'quoted_signature'].includes(segment.kind))
          .map((segment) => segment.author.email?.trim().toLowerCase())
      )
      for (const original of originals) {
        const email = original.author.email?.trim().toLowerCase()
        if (!message.thread_id || !email || !signatureAuthors.has(email)) continue
        const parsed = parseOriginal(original)
        for (const segment of parsed.segments) {
          if (
            ['signature', 'quoted_signature'].includes(segment.kind) &&
            segment.author.email?.trim().toLowerCase() === email
          )
            signatures.add(signatureKeyFor(email, sha256(segment.text)))
        }
      }
      const inputs: NonNullable<SourceText['inputs']> = []
      for (const segment of view.segments) {
        const isQuote =
          segment.quoted ||
          ['quoted', 'quoted_signature', 'unattributed_quote', 'quote_header'].includes(
            segment.kind
          )
        const original = segment.orig_message_id
          ? admittedOriginals.get(segment.orig_message_id)
          : undefined
        if (isQuote && original && !segment.edit && segment.confidence === 'high') {
          const quotedText = normalizeQuote(segment.text)
          const originalText = normalizeQuote(
            parseOriginal(original)
              .segments.map((part) => part.text)
              .join('')
          )
          if (quotedText && originalText.includes(quotedText)) continue
        }
        const email = segment.author.email?.trim().toLowerCase() || null
        const role = !email ? null : addressRoles.get(email) === 'own' ? 'me' : 'counterpart'
        const signature = ['signature', 'quoted_signature'].includes(segment.kind)
        const signatureKey = signature && email ? signatureKeyFor(email, segment.text_hash) : null
        if (signatureKey && signatures.has(signatureKey)) continue
        if (signatureKey) signatures.add(signatureKey)
        inputs.push({
          text: segment.text,
          metadata: {
            speaker_generation: generation,
            speaker_view_id: view.id,
            speaker_view_hash: view.view_hash,
            speaker_thread_revision: message.speaker_thread_revision,
            speaker_original_dependencies: originalDependencies,
            speaker_segments_hash: view.segments_hash,
            speaker_segments_version: view.segments_version,
            email_message_segment_id: segment.id,
            segment_index: segment.index,
            segment_kind: segment.kind,
            segment_start_char: segment.start_char,
            segment_end_char: segment.end_char,
            source_start: segment.source_start,
            source_end: segment.source_end,
            author_email: email,
            author_name: segment.author.name,
            author_role: role,
            sent_at: segment.sent_at,
            orig_message_id: segment.orig_message_id,
            thread_id: message.thread_id,
            attribution_confidence: segment.confidence,
            attribution_via: segment.via,
            evidence_eligibility:
              !isQuote &&
              ['own_text', 'inline_reply'].includes(segment.kind) &&
              email &&
              segment.confidence === 'high'
                ? 'assertion'
                : 'context_only',
            signature_dedup_key: signatureKey,
            // The full immutable view retains even signatures deduplicated from this projection.
            full_text_view_id: view.id,
          },
        })
      }
      if (!inputs.some((segment) => hasVisibleText(segment.text))) {
        const reference = view.segments.find((segment) => hasVisibleText(segment.text))
        if (reference) {
          const email = reference.author.email?.trim().toLowerCase() || null
          inputs.push({
            text: reference.text,
            metadata: {
              speaker_generation: generation,
              speaker_view_id: view.id,
              speaker_view_hash: view.view_hash,
              speaker_thread_revision: message.speaker_thread_revision,
              speaker_original_dependencies: originalDependencies,
              speaker_segments_hash: view.segments_hash,
              speaker_segments_version: view.segments_version,
              email_message_segment_id: reference.id,
              segment_index: reference.index,
              segment_kind: reference.kind,
              segment_start_char: reference.start_char,
              segment_end_char: reference.end_char,
              source_start: reference.source_start,
              source_end: reference.source_end,
              author_email: email,
              author_name: reference.author.name,
              author_role: !email ? null : addressRoles.get(email) === 'own' ? 'me' : 'counterpart',
              sent_at: reference.sent_at,
              orig_message_id: reference.orig_message_id,
              thread_id: message.thread_id,
              attribution_confidence: reference.confidence,
              attribution_via: reference.via,
              evidence_eligibility: 'context_only',
              reference_only: true,
              all_content_already_in_original: true,
              full_text_view_id: view.id,
            },
          })
        }
      }
      return {
        text: view.view_text,
        inputs,
        speakerGeneration: generation,
        language: message.language,
        sourceTextSegmentId: null,
        sourceTable: 'email_message_speaker_view',
        sourceId: view.id,
        coverageStatus: 'stored_mail_speaker_segments',
        extractionVersion: String(view.segments_version),
      }
    }
    if (input.objectType === 'asset') {
      const assetText = await this.db
        .selectFrom('assets as asset')
        .innerJoin('asset_versions as version', (join) =>
          join
            .onRef('version.asset_id', '=', 'asset.id')
            .onRef('version.version_number', '=', 'asset.current_version')
            .on('version.deleted_at', 'is', null)
        )
        .innerJoin('asset_text as text', 'text.asset_version_id', 'version.id')
        .select([
          'text.asset_version_id',
          'text.text_plain',
          'text.coverage_status',
          'text.extraction_version',
        ])
        .where('asset.tenant_id', '=', input.tenantId)
        .where('asset.id', '=', input.objectId)
        .where('asset.deleted_at', 'is', null)
        .where('asset.status', '!=', 'deleted')
        .where('version.status', '!=', 'deleted')
        .where('asset.no_ai_usage', '=', false)
        .executeTakeFirst()
      if (assetText?.text_plain?.trim()) {
        return {
          text: assetText.text_plain,
          language: null,
          sourceTextSegmentId: null,
          sourceTable: 'asset_text',
          sourceId: assetText.asset_version_id,
          coverageStatus: assetText.coverage_status,
          extractionVersion: assetText.extraction_version,
        }
      }
      // No current promoted text: older source segments cannot prove this asset generation.
      throw new Error('OUTPUT_MISSING_SOURCE_TEXT')
    }

    const segments = await this.db
      .selectFrom('source_text_segment')
      .select(['id', 'text', 'language', 'source_text_table', 'source_text_id', 'quality_state'])
      .where('tenant_id', '=', input.tenantId)
      .where('object_ref_id', '=', input.objectRefId)
      .where('quality_state', 'in', ['usable', 'weak'])
      .orderBy('segment_index', 'asc')
      .execute()
    if (segments.length === 0) throw new Error('OUTPUT_MISSING_SOURCE_TEXT')
    return {
      text: segments.map((segment) => segment.text).join('\n\n'),
      language: segments.find((segment) => segment.language)?.language ?? null,
      sourceTextSegmentId: segments[0].id,
      sourceTable: segments[0].source_text_table,
      sourceId: segments[0].source_text_id,
      coverageStatus: segments.some((segment) => segment.quality_state === 'weak')
        ? 'weak_available_segments'
        : 'available_segments',
      extractionVersion: null,
    }
  }
}
