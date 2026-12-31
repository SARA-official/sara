import { randomUUID } from 'node:crypto'

import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { Database } from '../../../config/database'
import { createTestDb } from '../../../tests/heartbeat/test-fixtures'
import type { AtomicUnitSourceDiscoveryAdapter } from '../../atomic-units/AtomicUnitSourceDiscoveryAdapter'
import { AtomicUnitSourceDiscoveryService } from '../../atomic-units/AtomicUnitSourceDiscoveryService'
import { PREPARATION_LANE_REGISTRY_HASH } from '../../prepared-work/PreparationLaneRegistry'
import {
  normalizeSemanticSourceAdmissionOverrides,
  normalizeSemanticSourceSelector,
} from '../admission/SemanticSourceAdmissionContracts'
import type { SemanticSourceAdmissionDatabase } from '../admission/SemanticSourceAdmissionRuleContracts'
import { SemanticSourceAdmissionRuleService } from '../admission/SemanticSourceAdmissionRuleService'
import { createSemanticSourceAdmissionService } from '../admission/SemanticSourceAdmissionService'
import { createSemanticSourceCoverageService } from '../admission/SemanticSourceCoverageService'
import {
  type CanonicalEmailSemanticSource,
  EmailSemanticSourceRegistrationService,
} from './EmailSemanticSourceRegistrationService'
import { KyselyEmailAttachmentSemanticSourceRepository } from './KyselyEmailAttachmentSemanticSourceRepository'
import { KyselyEmailMessageSemanticSourceRepository } from './KyselyEmailMessageSemanticSourceRepository'
import { EmailMessageSemanticSourceAdapter } from './EmailMessageSemanticSourceAdapter'
import { KyselyEmailSemanticSourceRegistrationRepository } from './KyselyEmailSemanticSourceRegistrationRepository'
import { KyselyEmailThreadSemanticSourceRepository } from './KyselyEmailThreadSemanticSourceRepository'

const managedV2 =
  process.env.SARA_INTEGRATION_TESTS === '1' &&
  process.env.SARA_TEST_DATABASE_IDENTITY === 'sara-local-postgres-test-v1'
    ? describe.sequential
    : describe.skip

const tenantId = randomUUID()
const otherTenantId = randomUUID()
const userId = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'
const accountId = randomUUID()
const threadId = randomUUID()
const messageId = randomUUID()
const containerId = randomUUID()
const ineligibleMessageId = randomUUID()
const incompleteThreadId = randomUUID()
const incompleteMessageId = randomUUID()
const deletedThreadId = randomUUID()
const deletedMessageId = randomUUID()
const removableThreadId = randomUUID()
const retainedMessageId = randomUUID()
const removableMessageId = randomUUID()
const hardBlockThreadId = randomUUID()
const hardBlockMessageId = randomUUID()
const overflowThreadId = randomUUID()
const overflowMessageIds = Array.from({ length: 501 }, () => randomUUID())
const attachmentId = randomUUID()
const assetId = randomUUID()
const assetVersionId = randomUUID()
const segmentId = randomUUID()
// Keep current-mail fixtures inside the database's rolling discovery window.
const now = new Date()
const claimFenceIdentity = Object.freeze({
  laneRegistryHash: PREPARATION_LANE_REGISTRY_HASH,
})

managedV2('Kysely email semantic source repositories', () => {
  let db: Kysely<Database>
  let rules: SemanticSourceAdmissionRuleService
  let messages: KyselyEmailMessageSemanticSourceRepository
  let threads: KyselyEmailThreadSemanticSourceRepository
  let attachments: KyselyEmailAttachmentSemanticSourceRepository
  let registration: EmailSemanticSourceRegistrationService
  let objectRefs: KyselyEmailSemanticSourceRegistrationRepository

  beforeAll(async () => {
    db = createTestDb()
    rules = new SemanticSourceAdmissionRuleService(
      db as unknown as Kysely<SemanticSourceAdmissionDatabase>
    )
    messages = new KyselyEmailMessageSemanticSourceRepository(db)
    threads = new KyselyEmailThreadSemanticSourceRepository(db)
    attachments = new KyselyEmailAttachmentSemanticSourceRepository(db)
    objectRefs = new KyselyEmailSemanticSourceRegistrationRepository(db, claimFenceIdentity)
    registration = new EmailSemanticSourceRegistrationService(
      {
        readCurrent: async (input) => {
          if (input.sourceFamily === 'email_message') {
            return messages.readRegistrationSource(input)
          }
          if (input.sourceFamily === 'email_thread') {
            return threads.readRegistrationSource(input)
          }
          return attachments.readRegistrationSource(input)
        },
      },
      objectRefs
    )
    await db
      .insertInto('tenant')
      .values([
        { id: tenantId, name: 'Email semantic repository tenant', created_at: now },
        { id: otherTenantId, name: 'Other semantic repository tenant', created_at: now },
      ])
      .execute()
    await sql`
      INSERT INTO public.user_roles (user_id, tenant_id, role)
      VALUES
        (${userId}::uuid, ${tenantId}::uuid, 'admin'),
        (${userId}::uuid, ${otherTenantId}::uuid, 'admin')
    `.execute(db)
    await db
      .insertInto('integration_account')
      .values({
        id: accountId,
        tenant_id: tenantId,
        user_id: userId,
        provider: 'imap',
        account_label: 'Semantic source repository',
        provider_account_id: `account-${accountId}`,
        status: 'active',
        enabled_products: {},
        capabilities: {},
        delta_cursor: {},
        heartbeat_sync_enabled: false,
        next_sync_at: now,
        processing_attempts: 0,
      })
      .execute()
    await db
      .insertInto('external_container')
      .values({
        id: containerId,
        tenant_id: tenantId,
        user_id: userId,
        source_provider: 'imap',
        source_account_id: accountId,
        product: 'mail',
        container_type: 'folder',
        source_container_id: 'inbox',
        name: 'Inbox',
      })
      .execute()
    await db
      .insertInto('email_thread')
      .values({
        id: threadId,
        tenant_id: tenantId,
        user_id: userId,
        source_provider: 'imap',
        source_account_id: accountId,
        source_object_id: `thread-${threadId}`,
        provider_thread_id: `provider-thread-${threadId}`,
        subject_norm: 'semantic repository',
        subject_canonical: 'Semantic repository',
        last_message_at: now,
        thread_kind: 'single_message',
        message_count: 1,
        inbound_count: 1,
        outbound_count: 0,
        external_domains: sql`'[]'::jsonb`,
        participant_count: 2,
        thread_confidence: 'provider',
        thread_status: 'active',
        thread_reasoning_json: sql`'{}'::jsonb`,
        last_direction: 'inbound',
        waiting_on: 'us',
        thread_state: 'waiting_on_us',
        ingested_at: now,
        created_at: now,
        updated_at: now,
        sync_state: 'active',
        raw: sql`'{}'::jsonb`,
        ai_processing_state: 'pending',
      } as never)
      .execute()
    await db
      .insertInto('email_message')
      .values({
        id: messageId,
        tenant_id: tenantId,
        user_id: userId,
        thread_id: threadId,
        source_provider: 'imap',
        source_account_id: accountId,
        source_object_id: `message-${messageId}`,
        provider_message_id: `provider-message-${messageId}`,
        from_addr: sql`'{"email":"sender@example.test"}'::jsonb`,
        from_email_norm: 'sender@example.test',
        to_addrs: sql`'[{"email":"owner@example.test"}]'::jsonb`,
        to_emails_norm: sql`'["owner@example.test"]'::jsonb`,
        cc_addrs: sql`'[]'::jsonb`,
        cc_emails_norm: sql`'[]'::jsonb`,
        bcc_addrs: sql`'[]'::jsonb`,
        bcc_emails_norm: sql`'[]'::jsonb`,
        subject: 'Semantic repository',
        body_hash: 'a'.repeat(64),
        received_at: now,
        direction: 'inbound',
        raw_headers: sql`'{}'::jsonb`,
        ingested_at: now,
        updated_at: now,
        sync_state: 'active',
        raw: sql`'{}'::jsonb`,
        spam_state: 'done',
        ai_processing_state: 'pending',
      } as never)
      .execute()
    await db
      .insertInto('email_message_container')
      .values({ email_message_id: messageId, external_container_id: containerId, created_at: now })
      .execute()
    await seedThreadParticipants(db, threadId)
    await seedIncompleteThread(db)
    await seedDeletedThread(db)
    await seedIneligibleEarlierMessage(db)
    await seedAttachment(db)
  })

  afterAll(async () => {
    try {
      // Admission revisions are immutable. The managed-v2 wrapper owns disposal of this isolated
      // database, while random tenant identities keep retained fixture rows suite-local.
      await Promise.resolve()
    } finally {
      await db.destroy()
    }
  })

  it('performs zero source work without an enabled include rule', async () => {
    await expect(
      messages.listCurrentEnabledIncludeRuleTenantIds({
        sourceFamily: 'email_message',
        scanFloorAt: new Date(now.getTime() - 60_000),
        tenantIds: [tenantId],
        limit: 25,
      })
    ).resolves.toEqual([])
    await expect(
      attachments.listCurrentPolicySnapshots({
        sourceFamily: 'email_attachment',
        currentOnly: true,
        enabledOnly: true,
        admissionAction: 'include',
        attachmentInclusion: 'not_disabled',
        tenantIds: [tenantId],
        limit: 25,
      })
    ).resolves.toEqual([])
    const checkpoints = await db
      .selectFrom('semantic_source_admission_checkpoint')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .where('tenant_id', '=', tenantId)
      .executeTakeFirstOrThrow()
    expect(Number(checkpoints.count)).toBe(0)
  })

  it('persists a real checkpoint failure without advancing the failed candidate cursor', async () => {
    const failedSourceId = randomUUID()
    const adapter: AtomicUnitSourceDiscoveryAdapter = {
      sourceFamily: 'email_attachment',
      admissionPolicyRevision: 'repository-checkpoint.v1',
      admissionPolicyHash: '8'.repeat(64),
      lookbackMs: 60_000,
      readAdmissionPolicy: async () => ({
        revision: 'repository-checkpoint.v1',
        hash: '8'.repeat(64),
        historyStartAt: now,
        historyEndAt: null,
        unboundedHistory: false,
      }),
      listTenantIds: async () => [tenantId],
      readCandidates: async () => [{ tenantId, sourceId: failedSourceId, cursorAt: now }],
      dispatch: async () => ({
        status: 'failed',
        idempotent: false,
        reason: 'evidence_segment_limit_exceeded',
      }),
    }
    await new AtomicUnitSourceDiscoveryService(db, {
      adapters: [{ ...adapter, readCandidates: async () => [] }],
    }).recoverRegistered({ tenantIds: [tenantId], limit: 1, now })
    await db
      .updateTable('semantic_source_admission_checkpoint')
      .set({ gap_codes: ['unrelated_gap'], gap_count: '1' })
      .where('tenant_id', '=', tenantId)
      .where('source_family', '=', 'email_attachment')
      .execute()
    const result = await new AtomicUnitSourceDiscoveryService(db, {
      adapters: [adapter],
    }).recoverRegistered({ tenantIds: [tenantId], limit: 1, now })

    expect(result).toMatchObject({ examined: 1, failed: 1, hasMore: true })
    const checkpoint = await db
      .selectFrom('semantic_source_admission_checkpoint')
      .select([
        'coverage_state',
        'cursor_completed_at',
        'cursor_source_id',
        'last_error_code',
        'gap_codes',
        'gap_count',
      ])
      .where('tenant_id', '=', tenantId)
      .where('source_family', '=', 'email_attachment')
      .executeTakeFirstOrThrow()
    expect(checkpoint).toMatchObject({
      coverage_state: 'failed',
      cursor_completed_at: null,
      cursor_source_id: null,
      last_error_code: 'EVIDENCE_SEGMENT_LIMIT_EXCEEDED',
      gap_codes: expect.arrayContaining(['source_discovery_failed']),
      gap_count: '2',
    })
    await db
      .updateTable('semantic_source_admission_checkpoint')
      .set({ gap_codes: [], gap_count: '0' })
      .where('tenant_id', '=', tenantId)
      .where('source_family', '=', 'email_attachment')
      .execute()

    const recoveredAdapter: AtomicUnitSourceDiscoveryAdapter = {
      ...adapter,
      readCandidates: async () => [{ tenantId, sourceId: failedSourceId, cursorAt: now }],
      dispatch: async () => ({ status: 'queued', idempotent: false }),
    }
    await expect(
      new AtomicUnitSourceDiscoveryService(db, {
        adapters: [recoveredAdapter],
      }).recoverRegistered({ tenantIds: [tenantId], limit: 1, now })
    ).resolves.toMatchObject({ examined: 1, admitted: 1, failed: 0, hasMore: false })
    await expect(
      db
        .selectFrom('semantic_source_admission_checkpoint')
        .select(['coverage_state', 'gap_count', 'gap_codes', 'last_error_code'])
        .where('tenant_id', '=', tenantId)
        .where('source_family', '=', 'email_attachment')
        .executeTakeFirstOrThrow()
    ).resolves.toMatchObject({
      coverage_state: 'current',
      gap_count: '0',
      gap_codes: [],
      last_error_code: null,
    })
  })

  it('persists a real checkpoint failure when the candidate repository throws', async () => {
    const adapter: AtomicUnitSourceDiscoveryAdapter = {
      sourceFamily: 'email_thread',
      admissionPolicyRevision: 'repository-candidate-read.v1',
      admissionPolicyHash: '7'.repeat(64),
      lookbackMs: 60_000,
      readAdmissionPolicy: async () => ({
        revision: 'repository-candidate-read.v1',
        hash: '7'.repeat(64),
        historyStartAt: now,
        historyEndAt: null,
        unboundedHistory: false,
      }),
      listTenantIds: async () => [tenantId],
      readCandidates: async () => {
        throw new Error('repository unavailable')
      },
      dispatch: async () => ({ status: 'queued', idempotent: false }),
    }
    const result = await new AtomicUnitSourceDiscoveryService(db, {
      adapters: [adapter],
    }).recoverFamily('email_thread', { tenantIds: [tenantId], limit: 1, now })

    expect(result).toMatchObject({ examined: 0, failed: 1, hasMore: true })
    const checkpoint = await db
      .selectFrom('semantic_source_admission_checkpoint')
      .select(['coverage_state', 'last_error_code', 'gap_codes'])
      .where('tenant_id', '=', tenantId)
      .where('source_family', '=', 'email_thread')
      .executeTakeFirstOrThrow()
    expect(checkpoint).toMatchObject({
      coverage_state: 'failed',
      last_error_code: 'SOURCE_DISCOVERY_FAMILY_FAILED',
      gap_codes: expect.arrayContaining(['source_discovery_failed']),
    })
  })

  it('discovers, registers, and versions exact message and thread generations tenant-locally', async () => {
    await persistIncludeRule(rules, 'email_message')
    const candidates = await messages.readCurrentEnabledIncludeCandidates({
      sourceFamily: 'email_message',
      tenantId,
      scanFloorAt: new Date(now.getTime() - 60_000),
      cursorAt: null,
      cursorSourceId: null,
      orderBy: 'coalesced_message_time_source_id_asc',
      limit: 10,
    })
    expect(candidates).toHaveLength(1)
    expect(candidates[0]?.sourceId).toBe(messageId)
    expect(candidates[0]?.objectRef).toBeNull()
    const initialMessageCursor = candidates[0]!.cursorAt

    const first = await registration.register({
      tenantId,
      sourceFamily: 'email_message',
      sourceObjectId: messageId,
    })
    expect(first).toMatchObject({ status: 'registered', idempotent: false })
    const retry = await registration.register({
      tenantId,
      sourceFamily: 'email_message',
      sourceObjectId: messageId,
    })
    expect(retry).toMatchObject({ status: 'registered', idempotent: true })
    await expect(
      messages.readRegistrationSource({ tenantId: otherTenantId, sourceObjectId: messageId })
    ).resolves.toBeUndefined()

    await persistIncludeRule(rules, 'email_thread')
    await db
      .updateTable('object_ref')
      .set({ source_hash: '0'.repeat(64), updated_at: new Date(now.getTime() - 1_000) })
      .where('tenant_id', '=', tenantId)
      .where('object_type', '=', 'email_message')
      .where('object_id', '=', messageId)
      .execute()
    const staleThreadCandidates = await threads.readCurrentThreadCandidates({
      tenantId,
      scanFloorAt: new Date(now.getTime() - 60_000),
      cursorAt: null,
      cursorSourceId: null,
      limit: 10,
    })
    expect(
      staleThreadCandidates.find((candidate) => candidate.threadObjectId === threadId)
    ).toMatchObject({
      generationCompleteness: { state: 'incomplete', reason: 'message_ref_missing' },
      orderedMessages: [],
    })
    const repaired = await registration.register({
      tenantId,
      sourceFamily: 'email_message',
      sourceObjectId: messageId,
    })
    expect(repaired).toMatchObject({ status: 'registered', idempotent: false })
    const threadCandidates = await threads.readCurrentThreadCandidates({
      tenantId,
      scanFloorAt: new Date(now.getTime() - 60_000),
      cursorAt: null,
      cursorSourceId: null,
      limit: 10,
    })
    expect(threadCandidates).toHaveLength(2)
    expect(
      threadCandidates.find((candidate) => candidate.threadObjectId === threadId)?.threadObjectRefId
    ).toBeNull()
    const initialThread = threadCandidates.find(
      (candidate) => candidate.threadObjectId === threadId
    )!
    const firstThreadRegistration = await registration.register({
      tenantId,
      sourceFamily: 'email_thread',
      sourceObjectId: threadId,
    })
    expect(firstThreadRegistration).toMatchObject({ status: 'registered', idempotent: false })

    await db
      .updateTable('email_message')
      .set({ body_hash: 'b'.repeat(64), updated_at: new Date(now.getTime() + 1_000) })
      .where('id', '=', messageId)
      .execute()
    const productionMessageAdapter = new EmailMessageSemanticSourceAdapter(messages, {
      dispatch: async () => ({ status: 'failed', reason: 'enqueue_failed', retryable: true }),
    })
    const rediscoveredMessages = await productionMessageAdapter.readCandidates({
      tenantId,
      scanFloorAt: new Date(now.getTime() - 60_000),
      cursorAt: initialMessageCursor,
      cursorSourceId: messageId,
      limit: 10,
    })
    expect(rediscoveredMessages.map((candidate) => candidate.sourceId)).toContain(messageId)
    expect(
      rediscoveredMessages.find((candidate) => candidate.sourceId === messageId)?.objectRef
    ).toBeNull()
    const changed = await registration.register({
      tenantId,
      sourceFamily: 'email_message',
      sourceObjectId: messageId,
    })
    expect(changed).toMatchObject({ status: 'registered', idempotent: false })
    if (repaired.status === 'registered' && changed.status === 'registered') {
      expect(changed.objectRef.sourceVersion).toBe(repaired.objectRef.sourceVersion + 1)
    }
    const rediscoveredThreads = await threads.readCurrentThreadCandidates({
      tenantId,
      scanFloorAt: new Date(now.getTime() - 60_000),
      cursorAt: initialThread.cursorAt,
      cursorSourceId: initialThread.threadObjectId,
      limit: 10,
    })
    expect(
      rediscoveredThreads.find((candidate) => candidate.threadObjectId === threadId)
    ).toMatchObject({ generationCompleteness: { state: 'complete' } })
    const changedThreadRegistration = await registration.register({
      tenantId,
      sourceFamily: 'email_thread',
      sourceObjectId: threadId,
    })
    expect(changedThreadRegistration).toMatchObject({ status: 'registered', idempotent: false })
    if (
      firstThreadRegistration.status === 'registered' &&
      changedThreadRegistration.status === 'registered'
    ) {
      expect(changedThreadRegistration.objectRef.sourceVersion).toBe(
        firstThreadRegistration.objectRef.sourceVersion + 1
      )
    }
  })

  it('filters deleted thread rows before the page limit so eligible continuation is preserved', async () => {
    const page = await threads.readCurrentThreadCandidates({
      tenantId,
      scanFloorAt: new Date(now.getTime() - 60_000),
      cursorAt: null,
      cursorSourceId: null,
      limit: 1,
    })
    expect(page).toHaveLength(1)
    expect(page[0]).toMatchObject({ deleted: false })
    expect(page.some((candidate) => candidate.threadObjectId === deletedThreadId)).toBe(false)
  })

  it('rediscovers and versions a thread after a member tombstone changes the live generation', async () => {
    await seedIsolatedThread(db, {
      threadObjectId: removableThreadId,
      messageObjectIds: [retainedMessageId, removableMessageId],
      subject: 'Removable member thread',
    })
    for (const sourceObjectId of [retainedMessageId, removableMessageId]) {
      await expect(
        registration.register({ tenantId, sourceFamily: 'email_message', sourceObjectId })
      ).resolves.toMatchObject({ status: 'registered', idempotent: false })
    }

    const withMember = (
      await threads.readCurrentThreadCandidates({
        tenantId,
        scanFloorAt: new Date(now.getTime() - 60_000),
        cursorAt: null,
        cursorSourceId: null,
        limit: 10,
      })
    ).find((candidate) => candidate.threadObjectId === removableThreadId)!
    expect(withMember.orderedMessages.map((member) => member.messageObjectId)).toContain(
      removableMessageId
    )
    const added = await registration.register({
      tenantId,
      sourceFamily: 'email_thread',
      sourceObjectId: removableThreadId,
    })
    expect(added).toMatchObject({ status: 'registered', idempotent: false })

    const tombstonedAt = new Date(now.getTime() + 4_000)
    await db
      .updateTable('email_message')
      .set({ deleted_at: tombstonedAt, sync_state: 'tombstoned', updated_at: tombstonedAt })
      .where('id', '=', removableMessageId)
      .execute()
    const persistedTombstone = await db
      .selectFrom('email_message')
      .select(['deleted_at', 'updated_at'])
      .where('id', '=', removableMessageId)
      .executeTakeFirstOrThrow()
    expect(persistedTombstone.deleted_at).toEqual(tombstonedAt)
    const afterRemoval = (
      await threads.readCurrentThreadCandidates({
        tenantId,
        scanFloorAt: new Date(now.getTime() - 60_000),
        cursorAt: withMember.cursorAt,
        cursorSourceId: withMember.threadObjectId,
        limit: 10,
      })
    ).find((candidate) => candidate.threadObjectId === removableThreadId)!
    expect(afterRemoval.cursorAt).toEqual(persistedTombstone.updated_at)
    expect(afterRemoval.orderedMessages.map((member) => member.messageObjectId)).not.toContain(
      removableMessageId
    )
    const removed = await registration.register({
      tenantId,
      sourceFamily: 'email_thread',
      sourceObjectId: removableThreadId,
    })
    expect(removed).toMatchObject({ status: 'registered', idempotent: false })
    if (added.status === 'registered' && removed.status === 'registered') {
      expect(removed.objectRef.sourceVersion).toBe(added.objectRef.sourceVersion + 1)
    }
  })

  it('preserves canonical thread hard-block truth and rediscovers a cleared no-AI fence', async () => {
    await seedIsolatedThread(db, {
      threadObjectId: hardBlockThreadId,
      messageObjectIds: [hardBlockMessageId],
      subject: 'Hard-block thread',
    })
    await expect(
      registration.register({
        tenantId,
        sourceFamily: 'email_message',
        sourceObjectId: hardBlockMessageId,
      })
    ).resolves.toMatchObject({ status: 'registered', idempotent: false })
    const beforeBlock = (
      await threads.readCurrentThreadCandidates({
        tenantId,
        scanFloorAt: new Date(now.getTime() - 60_000),
        cursorAt: null,
        cursorSourceId: null,
        limit: 10,
      })
    ).find((candidate) => candidate.threadObjectId === hardBlockThreadId)!
    await expect(
      registration.register({
        tenantId,
        sourceFamily: 'email_thread',
        sourceObjectId: hardBlockThreadId,
      })
    ).resolves.toMatchObject({ status: 'registered', idempotent: false })
    const threadRef = await db
      .selectFrom('object_ref')
      .select(['id', 'source_version'])
      .where('tenant_id', '=', tenantId)
      .where('object_type', '=', 'email_thread')
      .where('object_id', '=', hardBlockThreadId)
      .executeTakeFirstOrThrow()

    const blockedAt = new Date(Date.now() + 1_000)
    await db
      .updateTable('object_ref')
      .set({ no_ai_usage: true, updated_at: blockedAt })
      .where('id', '=', threadRef.id)
      .execute()
    await expect(
      threads.readRegistrationSource({ tenantId, sourceObjectId: hardBlockThreadId })
    ).resolves.toMatchObject({ noAiUsage: true, deletedAt: null })
    expect(
      (
        await threads.readCurrentThreadCandidates({
          tenantId,
          scanFloorAt: new Date(now.getTime() - 60_000),
          cursorAt: beforeBlock.cursorAt,
          cursorSourceId: beforeBlock.threadObjectId,
          limit: 10,
        })
      ).some((candidate) => candidate.threadObjectId === hardBlockThreadId)
    ).toBe(false)

    const clearedAt = new Date(blockedAt.getTime() + 1_000)
    await db
      .updateTable('object_ref')
      .set({ no_ai_usage: false, updated_at: clearedAt })
      .where('id', '=', threadRef.id)
      .execute()
    const rediscovered = (
      await threads.readCurrentThreadCandidates({
        tenantId,
        scanFloorAt: new Date(now.getTime() - 60_000),
        cursorAt: beforeBlock.cursorAt,
        cursorSourceId: beforeBlock.threadObjectId,
        limit: 10,
      })
    ).find((candidate) => candidate.threadObjectId === hardBlockThreadId)!
    expect(rediscovered).toMatchObject({
      cursorAt: clearedAt,
      sourceVersion: String(threadRef.source_version),
      noAiUsage: false,
    })
    await expect(
      registration.register({
        tenantId,
        sourceFamily: 'email_thread',
        sourceObjectId: hardBlockThreadId,
      })
    ).resolves.toMatchObject({
      status: 'registered',
      idempotent: true,
      objectRef: { sourceVersion: Number(threadRef.source_version) },
    })

    const deletedAt = new Date(clearedAt.getTime() + 1_000)
    await db
      .updateTable('email_thread')
      .set({ deleted_at: deletedAt, sync_state: 'tombstoned', updated_at: deletedAt })
      .where('id', '=', hardBlockThreadId)
      .execute()
    await expect(
      threads.readRegistrationSource({ tenantId, sourceObjectId: hardBlockThreadId })
    ).resolves.toMatchObject({ noAiUsage: false, deletedAt })
    expect(
      (
        await threads.readCurrentThreadCandidates({
          tenantId,
          scanFloorAt: new Date(now.getTime() - 60_000),
          cursorAt: null,
          cursorSourceId: null,
          limit: 10,
        })
      ).some((candidate) => candidate.threadObjectId === hardBlockThreadId)
    ).toBe(false)
    await db
      .updateTable('email_thread')
      .set({
        deleted_at: null,
        sync_state: 'active',
        updated_at: new Date(deletedAt.getTime() + 1_000),
      })
      .where('id', '=', hardBlockThreadId)
      .execute()
  })

  it('applies exact selectors before the raw page limit and never leaks cross-tenant candidates', async () => {
    const page = await messages.readCurrentEnabledIncludeCandidates({
      sourceFamily: 'email_message',
      tenantId,
      scanFloorAt: new Date(now.getTime() - 120_000),
      cursorAt: null,
      cursorSourceId: null,
      orderBy: 'coalesced_message_time_source_id_asc',
      limit: 1,
    })
    expect(page).toHaveLength(1)
    expect(page[0]?.sourceId).not.toBe(ineligibleMessageId)
    expect(page[0]?.message.externalContainerIds).toContain(containerId)
    const otherTenantMessageRule = await rules.persistRevision(
      { tenantId: otherTenantId, createdBy: userId },
      {
        operationId: randomUUID(),
        expectedRevision: 0,
        selector: normalizeSemanticSourceSelector({
          sourceFamily: 'email_message',
          sourceObjectRefId: null,
          sourceAccountId: null,
          externalContainerId: null,
          partyRole: 'any',
          partyMatchType: null,
          partyMatchValue: null,
          direction: 'any',
        }),
        overrides: normalizeSemanticSourceAdmissionOverrides({
          enabled: true,
          admissionAction: 'include',
          processingPolicy: 'local_only',
          historyStartAt: null,
          historyEndAt: null,
          includeThreadContext: true,
          includeAttachments: true,
          attachmentMimeAllowlist: null,
          maxAttachmentBytes: null,
          priority: 0,
        }),
      }
    )
    try {
      await expect(
        messages.readCurrentEnabledIncludeCandidates({
          sourceFamily: 'email_message',
          tenantId: otherTenantId,
          scanFloorAt: new Date(now.getTime() - 120_000),
          cursorAt: null,
          cursorSourceId: null,
          orderBy: 'coalesced_message_time_source_id_asc',
          limit: 10,
        })
      ).resolves.toEqual([])
    } finally {
      await rules.persistRevision(
        { tenantId: otherTenantId, createdBy: userId },
        {
          operationId: randomUUID(),
          expectedRevision: otherTenantMessageRule.rule.revision,
          selector: otherTenantMessageRule.rule.selector,
          overrides: { ...otherTenantMessageRule.rule.overrides, enabled: false },
        }
      )
    }
  })

  it('surfaces an incomplete multi-message thread without accepting a message subset', async () => {
    const candidates = await threads.readCurrentThreadCandidates({
      tenantId,
      scanFloorAt: new Date(now.getTime() - 120_000),
      cursorAt: null,
      cursorSourceId: null,
      limit: 10,
    })
    const incomplete = candidates.find(
      (candidate) => candidate.threadObjectId === incompleteThreadId
    )
    expect(incomplete).toMatchObject({
      generationCompleteness: { state: 'incomplete', reason: 'message_ref_missing' },
      orderedMessages: [],
    })
  })

  it('surfaces the bounded thread membership limit instead of truncating at 500 messages', async () => {
    await seedOverflowThread(db)
    const candidates = await threads.readCurrentThreadCandidates({
      tenantId,
      scanFloorAt: new Date(now.getTime() - 120_000),
      cursorAt: null,
      cursorSourceId: null,
      limit: 10,
    })
    expect(
      candidates.find((candidate) => candidate.threadObjectId === overflowThreadId)
    ).toMatchObject({
      generationCompleteness: { state: 'incomplete', reason: 'message_limit_exceeded' },
      orderedMessages: [],
    })
  })

  it('discovers and registers the real prepared attachment chain with page evidence', async () => {
    await persistIncludeRule(rules, 'email_attachment')
    const candidates = await attachments.readCandidates({
      tenantId,
      scanFloorAt: new Date(now.getTime() - 60_000),
      cursorAt: null,
      cursorSourceId: null,
      limit: 10,
      policyRevision: 'repository-test',
      policyHash: '0'.repeat(64),
      eligibleRules: [],
    })
    expect(candidates).toHaveLength(1)
    expect(candidates[0]).toMatchObject({
      sourceObjectId: attachmentId,
      sourceAvailability: { state: 'complete' },
      evidenceLocators: [
        expect.objectContaining({ kind: 'page', pageNumber: 1, pageObjectId: expect.any(String) }),
      ],
    })
    await expectRecentAttachmentDiscoveryParity(db)

    const preparedLater = new Date(now.getTime() + 20_000)
    await db
      .updateTable('asset_text_segment')
      .set({ updated_at: preparedLater })
      .where('id', '=', segmentId)
      .execute()
    const rediscovered = await attachments.readCandidates({
      tenantId,
      scanFloorAt: new Date(now.getTime() - 60_000),
      cursorAt: candidates[0]!.cursorAt,
      cursorSourceId: candidates[0]!.sourceObjectId,
      limit: 10,
      policyRevision: 'repository-test',
      policyHash: '0'.repeat(64),
      eligibleRules: [],
    })
    expect(rediscovered).toHaveLength(1)
    expect(rediscovered[0]?.cursorAt).toEqual(preparedLater)

    await db
      .deleteFrom('email_attachment_source')
      .where('email_attachment_id', '=', attachmentId)
      .execute()
    await expect(
      attachments.readCurrent({ tenantId, sourceObjectId: attachmentId })
    ).resolves.toMatchObject({
      source: { sourceAvailability: { state: 'incomplete', reason: 'provider_source_missing' } },
    })
    await insertAttachmentSource(db)

    await db.deleteFrom('asset_text_segment').where('id', '=', segmentId).execute()
    await expect(
      attachments.readCurrent({ tenantId, sourceObjectId: attachmentId })
    ).resolves.toMatchObject({
      source: { sourceAvailability: { state: 'incomplete', reason: 'evidence_segments_missing' } },
    })
    await insertAttachmentSegment(db, { id: segmentId, updatedAt: preparedLater })

    await sql`
      INSERT INTO public.asset_text_segment (
        id, tenant_id, asset_id, asset_version_id, segment_index, segment_kind,
        text_exact, text_search, char_start, char_end, page_number, sheet_name,
        row_start, row_end, extraction_version, content_hash, metadata_json,
        created_at, updated_at
      )
      SELECT
        gen_random_uuid(), ${tenantId}::uuid, ${assetId}::uuid, ${assetVersionId}::uuid,
        ordinal, 'document', 'Overflow evidence', 'overflow evidence',
        ordinal * 20, ordinal * 20 + 17, NULL, NULL, NULL, NULL,
        'asset_text.v1', ${'f'.repeat(64)}, '{}'::jsonb, ${preparedLater}, ${preparedLater}
      FROM generate_series(1, 500) AS ordinal
    `.execute(db)
    await expect(
      attachments.readCurrent({ tenantId, sourceObjectId: attachmentId })
    ).resolves.toMatchObject({
      source: {
        sourceAvailability: {
          state: 'incomplete',
          reason: 'evidence_segment_limit_exceeded',
        },
      },
    })
    await db
      .deleteFrom('asset_text_segment')
      .where('tenant_id', '=', tenantId)
      .where('asset_version_id', '=', assetVersionId)
      .where('segment_index', '>', 0)
      .execute()

    await db
      .updateTable('asset_text_segment')
      .set({ page_number: null, sheet_name: 'Sheet1', row_start: 2, row_end: 2 })
      .where('id', '=', segmentId)
      .execute()
    await expect(
      attachments.readCurrent({ tenantId, sourceObjectId: attachmentId })
    ).resolves.toMatchObject({
      source: { evidenceLocators: [expect.objectContaining({ kind: 'table', rowKey: '2:2' })] },
    })
    await db
      .updateTable('asset_text_segment')
      .set({ page_number: null, sheet_name: null, row_start: null, row_end: null })
      .where('id', '=', segmentId)
      .execute()
    await expect(
      attachments.readCurrent({ tenantId, sourceObjectId: attachmentId })
    ).resolves.toMatchObject({
      source: { evidenceLocators: [expect.objectContaining({ kind: 'text_segment' })] },
    })
    await db
      .updateTable('asset_text_segment')
      .set({ page_number: 1, sheet_name: null, row_start: null, row_end: null })
      .where('id', '=', segmentId)
      .execute()

    await db
      .updateTable('asset_text')
      .set({ text_source: 'unknown' })
      .where('asset_version_id', '=', assetVersionId)
      .execute()
    await expect(
      attachments.readCurrent({ tenantId, sourceObjectId: attachmentId })
    ).resolves.toMatchObject({
      source: { sourceAvailability: { state: 'incomplete', reason: 'extracted_text_unavailable' } },
    })
    await db
      .updateTable('asset_text')
      .set({ text_source: 'pdf_native' })
      .where('asset_version_id', '=', assetVersionId)
      .execute()

    await db
      .updateTable('email_attachment')
      .set({ asset_id: null, asset_version_id: null })
      .where('id', '=', attachmentId)
      .execute()
    await expect(
      attachments.readCurrent({ tenantId, sourceObjectId: attachmentId })
    ).resolves.toMatchObject({
      source: { sourceAvailability: { state: 'incomplete', reason: 'asset_link_missing' } },
    })
    await db
      .updateTable('email_attachment')
      .set({ asset_id: assetId, asset_version_id: null })
      .where('id', '=', attachmentId)
      .execute()
    await expect(
      attachments.readCurrent({ tenantId, sourceObjectId: attachmentId })
    ).resolves.toMatchObject({
      source: { sourceAvailability: { state: 'incomplete', reason: 'asset_version_missing' } },
    })
    await db
      .updateTable('email_attachment')
      .set({ asset_id: assetId, asset_version_id: assetVersionId })
      .where('id', '=', attachmentId)
      .execute()

    await db
      .deleteFrom('object_ref')
      .where('tenant_id', '=', tenantId)
      .where('object_type', '=', 'email_message')
      .where('object_id', '=', messageId)
      .execute()
    await expect(
      attachments.readCurrent({ tenantId, sourceObjectId: attachmentId })
    ).resolves.toMatchObject({
      source: { sourceAvailability: { state: 'incomplete', reason: 'parent_message_ref_missing' } },
    })
    await expect(
      registration.register({ tenantId, sourceFamily: 'email_message', sourceObjectId: messageId })
    ).resolves.toMatchObject({ status: 'registered' })

    await expect(
      registration.register({
        tenantId,
        sourceFamily: 'email_attachment',
        sourceObjectId: attachmentId,
      })
    ).resolves.toMatchObject({ status: 'registered', idempotent: false })
  })

  it('keeps discovery and admission history parity for ingested-only messages and attachments', async () => {
    const updatedMessage = await db
      .updateTable('email_message')
      .set({ sent_at: null, received_at: null, updated_at: new Date(now.getTime() + 5_000) })
      .where('id', '=', messageId)
      .returning('updated_at')
      .executeTakeFirstOrThrow()
    const updatedAt = updatedMessage.updated_at
    const registeredMessage = await registration.register({
      tenantId,
      sourceFamily: 'email_message',
      sourceObjectId: messageId,
    })
    expect(registeredMessage).toMatchObject({ status: 'registered', idempotent: true })
    const registrationRetry = await registration.register({
      tenantId,
      sourceFamily: 'email_message',
      sourceObjectId: messageId,
    })
    expect(registrationRetry).toMatchObject({ status: 'registered', idempotent: true })
    if (registeredMessage.status === 'registered' && registrationRetry.status === 'registered') {
      expect(registeredMessage.source.observedAt).toEqual(updatedAt)
      expect(registrationRetry.source.observedAt).toEqual(registeredMessage.source.observedAt)
      expect(registrationRetry.objectRef).toMatchObject({
        id: registeredMessage.objectRef.id,
        sourceVersion: registeredMessage.objectRef.sourceVersion,
      })
    }
    const messageCandidates = await messages.readCurrentEnabledIncludeCandidates({
      sourceFamily: 'email_message',
      tenantId,
      scanFloorAt: new Date(now.getTime() - 60_000),
      cursorAt: null,
      cursorSourceId: null,
      orderBy: 'coalesced_message_time_source_id_asc',
      limit: 10,
    })
    expect(messageCandidates.find((candidate) => candidate.sourceId === messageId)).toMatchObject({
      cursorAt: updatedAt,
      message: {
        sentAt: null,
        receivedAt: null,
        ingestedAt: now,
        sourceUpdatedAt: updatedAt,
      },
    })
    const attachmentCandidates = await attachments.readCandidates({
      tenantId,
      scanFloorAt: new Date(now.getTime() - 60_000),
      cursorAt: null,
      cursorSourceId: null,
      limit: 10,
      policyRevision: 'repository-test',
      policyHash: '0'.repeat(64),
      eligibleRules: [],
    })
    expect(attachmentCandidates.map((candidate) => candidate.sourceObjectId)).toContain(
      attachmentId
    )

    const admission = createSemanticSourceAdmissionService(db)
    const messageRef = await db
      .selectFrom('object_ref')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('object_type', '=', 'email_message')
      .where('object_id', '=', messageId)
      .executeTakeFirstOrThrow()
    const attachmentRef = await db
      .selectFrom('object_ref')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('object_type', '=', 'email_attachment')
      .where('object_id', '=', attachmentId)
      .executeTakeFirstOrThrow()
    await expect(admission.read({ tenantId, objectRefId: messageRef.id })).resolves.toMatchObject({
      admitted: true,
      reason: 'effective_rule',
    })
    await expect(
      admission.read({ tenantId, objectRefId: attachmentRef.id })
    ).resolves.toMatchObject({ admitted: true, reason: 'effective_rule' })
  })

  it('serializes first registration and rejects stale or equal-conflicting observations', async () => {
    const sourceObjectId = randomUUID()
    const firstObservedAt = new Date(now.getTime() + 10_000)
    const firstSource = registrationSource({
      sourceObjectId,
      observedAt: firstObservedAt,
      sourceHash: 'c'.repeat(64),
    })

    const concurrent = await Promise.all([
      objectRefs.upsertExact(firstSource),
      objectRefs.upsertExact(firstSource),
    ])
    expect(concurrent.filter((result) => result.created)).toHaveLength(1)
    expect(concurrent.filter((result) => !result.created)).toHaveLength(1)
    expect(concurrent.every((result) => !result.sourceChanged)).toBe(true)
    expect(new Set(concurrent.map((result) => result.id)).size).toBe(1)
    expect(new Set(concurrent.map((result) => result.sourceVersion))).toEqual(new Set([1]))

    const newestSource = registrationSource({
      sourceObjectId,
      observedAt: new Date(firstObservedAt.getTime() + 2_000),
      sourceHash: 'd'.repeat(64),
    })
    const newest = await objectRefs.upsertExact(newestSource)
    expect(newest).toMatchObject({
      created: false,
      sourceChanged: true,
      sourceHash: newestSource.sourceHash,
      sourceVersion: 2,
    })

    const stale = await objectRefs.upsertExact(
      registrationSource({
        sourceObjectId,
        observedAt: new Date(firstObservedAt.getTime() + 1_000),
        sourceHash: 'e'.repeat(64),
      })
    )
    expect(stale).toMatchObject({
      created: false,
      sourceChanged: false,
      sourceHash: newestSource.sourceHash,
      sourceVersion: 2,
    })

    const equalConflicting = await objectRefs.upsertExact(
      registrationSource({
        sourceObjectId,
        observedAt: newestSource.observedAt,
        sourceHash: 'f'.repeat(64),
      })
    )
    expect(equalConflicting).toMatchObject({
      created: false,
      sourceChanged: false,
      sourceHash: newestSource.sourceHash,
      sourceVersion: 2,
    })

    const persisted = await db
      .selectFrom('object_ref')
      .select(['source_hash', 'source_version', 'updated_at'])
      .where('tenant_id', '=', tenantId)
      .where('object_type', '=', 'email_message')
      .where('object_id', '=', sourceObjectId)
      .executeTakeFirstOrThrow()
    expect(persisted.source_hash).toBe(newestSource.sourceHash)
    expect(Number(persisted.source_version)).toBe(2)
    expect(persisted.updated_at).toEqual(newestSource.observedAt)
  })

  it('does not require attachment coverage for a production include rule that disables attachments', async () => {
    await rules.persistRevision(
      { tenantId: otherTenantId, createdBy: userId },
      {
        operationId: randomUUID(),
        expectedRevision: 0,
        selector: normalizeSemanticSourceSelector({
          sourceFamily: 'email_attachment',
          sourceObjectRefId: null,
          sourceAccountId: null,
          externalContainerId: null,
          partyRole: 'any',
          partyMatchType: null,
          partyMatchValue: null,
          direction: 'any',
        }),
        overrides: normalizeSemanticSourceAdmissionOverrides({
          enabled: true,
          admissionAction: 'include',
          processingPolicy: 'inherit',
          historyStartAt: null,
          historyEndAt: null,
          includeThreadContext: true,
          includeAttachments: false,
          attachmentMimeAllowlist: null,
          maxAttachmentBytes: null,
          priority: 0,
        }),
      }
    )
    await db
      .insertInto('semantic_source_admission_checkpoint')
      .values({
        tenant_id: otherTenantId,
        workspace_key: '00000000-0000-0000-0000-000000000000',
        scope_kind: 'tenant',
        owner_user_id: null,
        source_family: 'chat',
        source_account_id: null,
        external_container_id: null,
        admission_policy_revision: 'chat.compatibility.v1',
        admission_policy_hash: '0'.repeat(64),
        scan_floor_at: now,
        coverage_state: 'current',
        last_successful_discovery_at: now,
        control_state: 'active',
        created_at: now,
        updated_at: now,
      })
      .execute()

    await expect(
      createSemanticSourceCoverageService(db).readTenant({ tenantId: otherTenantId })
    ).resolves.toEqual({ forcePartial: false, stale: false, limitations: [] })
  })

  it('applies priority before the equal-specificity exclusion tie in production SQL', async () => {
    const isTargetMessageDiscovered = async () =>
      (
        await messages.readCurrentEnabledIncludeCandidates({
          sourceFamily: 'email_message',
          tenantId,
          scanFloorAt: new Date(now.getTime() - 60_000),
          cursorAt: null,
          cursorSourceId: null,
          orderBy: 'coalesced_message_time_source_id_asc',
          limit: 10,
        })
      ).some((candidate) => candidate.sourceId === messageId)
    const selector = normalizeSemanticSourceSelector({
      sourceFamily: 'email_message',
      sourceObjectRefId: null,
      sourceAccountId: accountId,
      externalContainerId: containerId,
      partyRole: 'sender',
      partyMatchType: 'exact_email',
      partyMatchValue: 'sender@example.test',
      direction: 'inbound',
    })
    const exclusion = await rules.persistRevision(
      { tenantId, createdBy: userId },
      {
        operationId: randomUUID(),
        expectedRevision: 0,
        selector,
        overrides: normalizeSemanticSourceAdmissionOverrides({
          enabled: true,
          admissionAction: 'exclude',
          processingPolicy: 'inherit',
          historyStartAt: new Date(now.getTime() - 60_000).toISOString(),
          historyEndAt: new Date(now.getTime() + 60_000).toISOString(),
          includeThreadContext: true,
          includeAttachments: true,
          attachmentMimeAllowlist: null,
          maxAttachmentBytes: null,
          priority: 0,
        }),
      }
    )
    await expect(isTargetMessageDiscovered()).resolves.toBe(true)

    await rules.persistRevision(
      { tenantId, createdBy: userId },
      {
        operationId: randomUUID(),
        expectedRevision: exclusion.rule.revision,
        selector,
        overrides: { ...exclusion.rule.overrides, priority: 1 },
      }
    )
    await expect(isTargetMessageDiscovered()).resolves.toBe(false)

    await rules.persistRevision(
      { tenantId, createdBy: userId },
      {
        operationId: randomUUID(),
        expectedRevision: 2,
        selector,
        overrides: {
          ...exclusion.rule.overrides,
          admissionAction: 'include',
          priority: 2,
        },
      }
    )
    await expect(isTargetMessageDiscovered()).resolves.toBe(true)
  })

  it('applies thread and attachment selector priority and exclusion ties in production SQL', async () => {
    const isDiscovered = async (family: 'email_thread' | 'email_attachment') => {
      if (family === 'email_thread') {
        return (
          await threads.readCurrentThreadCandidates({
            tenantId,
            scanFloorAt: new Date(now.getTime() - 60_000),
            cursorAt: null,
            cursorSourceId: null,
            limit: 10,
          })
        ).some((candidate) => candidate.threadObjectId === threadId)
      }
      return (
        await attachments.readCandidates({
          tenantId,
          scanFloorAt: new Date(now.getTime() - 60_000),
          cursorAt: null,
          cursorSourceId: null,
          limit: 10,
          policyRevision: 'repository-test',
          policyHash: '0'.repeat(64),
          eligibleRules: [],
        })
      ).some((candidate) => candidate.sourceObjectId === attachmentId)
    }

    for (const family of ['email_thread', 'email_attachment'] as const) {
      const selector = normalizeSemanticSourceSelector({
        sourceFamily: family,
        sourceObjectRefId: null,
        sourceAccountId: accountId,
        externalContainerId: containerId,
        partyRole: 'sender',
        partyMatchType: 'exact_email',
        partyMatchValue: 'sender@example.test',
        direction: 'inbound',
      })
      const exclusion = await rules.persistRevision(
        { tenantId, createdBy: userId },
        {
          operationId: randomUUID(),
          expectedRevision: 0,
          selector,
          overrides: normalizeSemanticSourceAdmissionOverrides({
            enabled: true,
            admissionAction: 'exclude',
            processingPolicy: 'inherit',
            historyStartAt: new Date(now.getTime() - 60_000).toISOString(),
            historyEndAt: new Date(now.getTime() - 1).toISOString(),
            includeThreadContext: true,
            includeAttachments: true,
            attachmentMimeAllowlist: null,
            maxAttachmentBytes: null,
            priority: 100,
          }),
        }
      )
      await expect(isDiscovered(family)).resolves.toBe(true)

      const applicableExclusion = await rules.persistRevision(
        { tenantId, createdBy: userId },
        {
          operationId: randomUUID(),
          expectedRevision: exclusion.rule.revision,
          selector,
          overrides: {
            ...exclusion.rule.overrides,
            historyEndAt: new Date(now.getTime() + 60_000).toISOString(),
            priority: 0,
          },
        }
      )
      await expect(isDiscovered(family)).resolves.toBe(true)

      await rules.persistRevision(
        { tenantId, createdBy: userId },
        {
          operationId: randomUUID(),
          expectedRevision: applicableExclusion.rule.revision,
          selector,
          overrides: { ...applicableExclusion.rule.overrides, priority: 1 },
        }
      )
      await expect(isDiscovered(family)).resolves.toBe(false)

      await rules.persistRevision(
        { tenantId, createdBy: userId },
        {
          operationId: randomUUID(),
          expectedRevision: 3,
          selector,
          overrides: {
            ...applicableExclusion.rule.overrides,
            admissionAction: 'include',
            priority: 2,
          },
        }
      )
      await expect(isDiscovered(family)).resolves.toBe(true)
    }
  })

  it('does not discover a source when a more-specific exclude rule wins admission', async () => {
    const messageRef = await db
      .selectFrom('object_ref')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('object_type', '=', 'email_message')
      .where('object_id', '=', messageId)
      .executeTakeFirstOrThrow()
    const beforeExclusion = await messages.readCurrentEnabledIncludeCandidates({
      sourceFamily: 'email_message',
      tenantId,
      scanFloorAt: new Date(now.getTime() - 60_000),
      cursorAt: null,
      cursorSourceId: null,
      orderBy: 'coalesced_message_time_source_id_asc',
      limit: 10,
    })
    expect(beforeExclusion.some((candidate) => candidate.sourceId === messageId)).toBe(true)
    const unrelatedSourceIds = beforeExclusion
      .map((candidate) => candidate.sourceId)
      .filter((sourceId) => sourceId !== messageId)
    expect(unrelatedSourceIds.length).toBeGreaterThan(0)
    await rules.persistRevision(
      { tenantId, createdBy: userId },
      {
        operationId: randomUUID(),
        expectedRevision: 0,
        selector: normalizeSemanticSourceSelector({
          sourceFamily: 'email_message',
          sourceObjectRefId: messageRef.id,
          sourceAccountId: accountId,
          externalContainerId: containerId,
          partyRole: 'counterparty',
          partyMatchType: 'exact_email',
          partyMatchValue: 'sender@example.test',
          direction: 'inbound',
        }),
        overrides: normalizeSemanticSourceAdmissionOverrides({
          enabled: true,
          admissionAction: 'exclude',
          processingPolicy: 'inherit',
          historyStartAt: new Date(now.getTime() - 60_000).toISOString(),
          historyEndAt: new Date(now.getTime() + 60_000).toISOString(),
          includeThreadContext: true,
          includeAttachments: true,
          attachmentMimeAllowlist: null,
          maxAttachmentBytes: null,
          priority: 100,
        }),
      }
    )
    const afterExclusion = await messages.readCurrentEnabledIncludeCandidates({
      sourceFamily: 'email_message',
      tenantId,
      scanFloorAt: new Date(now.getTime() - 60_000),
      cursorAt: null,
      cursorSourceId: null,
      orderBy: 'coalesced_message_time_source_id_asc',
      limit: 10,
    })
    const afterExclusionIds = afterExclusion.map((candidate) => candidate.sourceId)
    expect(afterExclusionIds).not.toContain(messageId)
    expect(afterExclusionIds).toEqual(expect.arrayContaining(unrelatedSourceIds))
  })
})

function registrationSource(input: {
  readonly sourceObjectId: string
  readonly observedAt: Date
  readonly sourceHash: string
}): CanonicalEmailSemanticSource {
  return {
    tenantId,
    sourceFamily: 'email_message',
    sourceObjectType: 'email_message',
    sourceObjectId: input.sourceObjectId,
    sourceKind: 'provider_synced',
    sourceProvider: 'imap',
    sourceExternalId: `registration-${input.sourceObjectId}`,
    sourceAccountId: accountId,
    workspaceId: null,
    ownerUserId: userId,
    creatorUserId: null,
    visibilityScope: 'tenant',
    noAiUsage: false,
    deletedAt: null,
    observedAt: input.observedAt,
    sourceHash: input.sourceHash,
    providerMessageId: `provider-registration-${input.sourceObjectId}`,
    threadObjectId: threadId,
    externalContainerIds: [containerId],
    parentMessageObjectId: null,
  }
}

async function persistIncludeRule(
  service: SemanticSourceAdmissionRuleService,
  sourceFamily: 'email_message' | 'email_thread' | 'email_attachment'
) {
  await service.persistRevision(
    { tenantId, createdBy: userId },
    {
      operationId: randomUUID(),
      expectedRevision: 0,
      selector: normalizeSemanticSourceSelector({
        sourceFamily,
        sourceObjectRefId: null,
        sourceAccountId: accountId,
        externalContainerId: containerId,
        partyRole: 'counterparty',
        partyMatchType: 'exact_email',
        partyMatchValue: 'sender@example.test',
        direction: 'inbound',
      }),
      overrides: normalizeSemanticSourceAdmissionOverrides({
        enabled: true,
        admissionAction: 'include',
        processingPolicy: 'local_only',
        historyStartAt: new Date(now.getTime() - 60_000).toISOString(),
        historyEndAt: new Date(now.getTime() + 60_000).toISOString(),
        includeThreadContext: true,
        includeAttachments: true,
        attachmentMimeAllowlist: null,
        maxAttachmentBytes: null,
        priority: 1,
      }),
    }
  )
}

async function seedThreadParticipants(
  db: Kysely<Database>,
  seededThreadId: string,
  explicitParticipantMessageId?: string
) {
  const participantMessageId =
    explicitParticipantMessageId ??
    (seededThreadId === threadId
      ? messageId
      : seededThreadId === incompleteThreadId
        ? incompleteMessageId
        : overflowMessageIds[0]!)
  await db
    .insertInto('thread_participant')
    .values([
      {
        id: randomUUID(),
        thread_id: seededThreadId,
        contact_id: null,
        email_norm: 'sender@example.test',
        role: 'sender',
        first_seen_message_id: participantMessageId,
        last_seen_message_id: participantMessageId,
        message_count: 1,
        direct_message_count: 1,
        cc_count: 0,
        join_type: 'direct',
        leave_type: 'unknown',
        is_primary: true,
        confidence: 1,
        created_at: now,
        updated_at: now,
      },
      {
        id: randomUUID(),
        thread_id: seededThreadId,
        contact_id: null,
        email_norm: 'owner@example.test',
        role: 'direct_recipient',
        first_seen_message_id: participantMessageId,
        last_seen_message_id: participantMessageId,
        message_count: 1,
        direct_message_count: 1,
        cc_count: 0,
        join_type: 'direct',
        leave_type: 'unknown',
        is_primary: true,
        confidence: 1,
        created_at: now,
        updated_at: now,
      },
    ])
    .execute()
}

async function seedIneligibleEarlierMessage(db: Kysely<Database>) {
  const earlier = new Date(now.getTime() - 30_000)
  await db
    .insertInto('email_message')
    .values({
      id: ineligibleMessageId,
      tenant_id: tenantId,
      user_id: userId,
      thread_id: incompleteThreadId,
      source_provider: 'imap',
      source_account_id: accountId,
      source_object_id: `message-${ineligibleMessageId}`,
      provider_message_id: `provider-message-${ineligibleMessageId}`,
      from_addr: sql`'{"email":"sender@example.test"}'::jsonb`,
      from_email_norm: 'sender@example.test',
      to_addrs: sql`'[{"email":"owner@example.test"}]'::jsonb`,
      to_emails_norm: sql`'["owner@example.test"]'::jsonb`,
      cc_addrs: sql`'[]'::jsonb`,
      cc_emails_norm: sql`'[]'::jsonb`,
      bcc_addrs: sql`'[]'::jsonb`,
      bcc_emails_norm: sql`'[]'::jsonb`,
      subject: 'Unselected earlier message',
      body_hash: '9'.repeat(64),
      received_at: earlier,
      direction: 'inbound',
      raw_headers: sql`'{}'::jsonb`,
      ingested_at: earlier,
      updated_at: earlier,
      sync_state: 'active',
      raw: sql`'{}'::jsonb`,
      spam_state: 'done',
      ai_processing_state: 'pending',
    } as never)
    .execute()
}

async function seedIncompleteThread(db: Kysely<Database>) {
  const later = new Date(now.getTime() + 10_000)
  await db
    .insertInto('email_thread')
    .values({
      id: incompleteThreadId,
      tenant_id: tenantId,
      user_id: userId,
      source_provider: 'imap',
      source_account_id: accountId,
      source_object_id: `thread-${incompleteThreadId}`,
      provider_thread_id: `provider-thread-${incompleteThreadId}`,
      subject_norm: 'incomplete thread',
      subject_canonical: 'Incomplete thread',
      last_message_at: later,
      thread_kind: 'single_message',
      message_count: 1,
      inbound_count: 1,
      outbound_count: 0,
      external_domains: sql`'[]'::jsonb`,
      participant_count: 2,
      thread_confidence: 'provider',
      thread_status: 'active',
      thread_reasoning_json: sql`'{}'::jsonb`,
      last_direction: 'inbound',
      waiting_on: 'us',
      thread_state: 'waiting_on_us',
      ingested_at: later,
      created_at: later,
      updated_at: later,
      sync_state: 'active',
      raw: sql`'{}'::jsonb`,
      ai_processing_state: 'pending',
    } as never)
    .execute()
  await db
    .insertInto('email_message')
    .values({
      id: incompleteMessageId,
      tenant_id: tenantId,
      user_id: userId,
      thread_id: incompleteThreadId,
      source_provider: 'imap',
      source_account_id: accountId,
      source_object_id: `message-${incompleteMessageId}`,
      provider_message_id: `provider-message-${incompleteMessageId}`,
      from_addr: sql`'{"email":"sender@example.test"}'::jsonb`,
      from_email_norm: 'sender@example.test',
      to_addrs: sql`'[{"email":"owner@example.test"}]'::jsonb`,
      to_emails_norm: sql`'["owner@example.test"]'::jsonb`,
      cc_addrs: sql`'[]'::jsonb`,
      cc_emails_norm: sql`'[]'::jsonb`,
      bcc_addrs: sql`'[]'::jsonb`,
      bcc_emails_norm: sql`'[]'::jsonb`,
      subject: 'Incomplete thread message',
      body_hash: null,
      received_at: later,
      direction: 'inbound',
      raw_headers: sql`'{}'::jsonb`,
      ingested_at: later,
      updated_at: later,
      sync_state: 'active',
      raw: sql`'{}'::jsonb`,
      spam_state: 'done',
      ai_processing_state: 'pending',
    } as never)
    .execute()
  await db
    .insertInto('email_message_container')
    .values({
      email_message_id: incompleteMessageId,
      external_container_id: containerId,
      created_at: later,
    })
    .execute()
  await seedThreadParticipants(db, incompleteThreadId)
}

async function seedDeletedThread(db: Kysely<Database>) {
  const deletedAt = new Date(now.getTime() - 30_000)
  await db
    .insertInto('email_thread')
    .values({
      id: deletedThreadId,
      tenant_id: tenantId,
      user_id: userId,
      source_provider: 'imap',
      source_account_id: accountId,
      source_object_id: `thread-${deletedThreadId}`,
      provider_thread_id: `provider-thread-${deletedThreadId}`,
      subject_norm: 'deleted thread',
      subject_canonical: 'Deleted thread',
      last_message_at: deletedAt,
      thread_kind: 'single_message',
      message_count: 1,
      inbound_count: 1,
      outbound_count: 0,
      external_domains: sql`'[]'::jsonb`,
      participant_count: 2,
      thread_confidence: 'provider',
      thread_status: 'active',
      thread_reasoning_json: sql`'{}'::jsonb`,
      last_direction: 'inbound',
      waiting_on: 'us',
      thread_state: 'waiting_on_us',
      ingested_at: deletedAt,
      created_at: deletedAt,
      updated_at: deletedAt,
      deleted_at: deletedAt,
      sync_state: 'tombstoned',
      raw: sql`'{}'::jsonb`,
      ai_processing_state: 'pending',
    } as never)
    .execute()
  await db
    .insertInto('email_message')
    .values({
      id: deletedMessageId,
      tenant_id: tenantId,
      user_id: userId,
      thread_id: deletedThreadId,
      source_provider: 'imap',
      source_account_id: accountId,
      source_object_id: `message-${deletedMessageId}`,
      provider_message_id: `provider-message-${deletedMessageId}`,
      from_addr: sql`'{"email":"sender@example.test"}'::jsonb`,
      from_email_norm: 'sender@example.test',
      to_addrs: sql`'[{"email":"owner@example.test"}]'::jsonb`,
      to_emails_norm: sql`'["owner@example.test"]'::jsonb`,
      cc_addrs: sql`'[]'::jsonb`,
      cc_emails_norm: sql`'[]'::jsonb`,
      bcc_addrs: sql`'[]'::jsonb`,
      bcc_emails_norm: sql`'[]'::jsonb`,
      subject: 'Deleted thread message',
      body_hash: null,
      received_at: deletedAt,
      direction: 'inbound',
      raw_headers: sql`'{}'::jsonb`,
      ingested_at: deletedAt,
      updated_at: deletedAt,
      sync_state: 'active',
      raw: sql`'{}'::jsonb`,
      spam_state: 'done',
      ai_processing_state: 'pending',
    } as never)
    .execute()
  await db
    .insertInto('email_message_container')
    .values({
      email_message_id: deletedMessageId,
      external_container_id: containerId,
      created_at: deletedAt,
    })
    .execute()
  await seedThreadParticipants(db, deletedThreadId, deletedMessageId)
}

async function seedIsolatedThread(
  db: Kysely<Database>,
  input: {
    threadObjectId: string
    messageObjectIds: readonly string[]
    subject: string
  }
) {
  const observed = new Date(now.getTime() + 2_000)
  await db
    .insertInto('email_thread')
    .values({
      id: input.threadObjectId,
      tenant_id: tenantId,
      user_id: userId,
      source_provider: 'imap',
      source_account_id: accountId,
      source_object_id: `thread-${input.threadObjectId}`,
      provider_thread_id: `provider-thread-${input.threadObjectId}`,
      subject_norm: input.subject.toLowerCase(),
      subject_canonical: input.subject,
      last_message_at: observed,
      thread_kind: input.messageObjectIds.length === 1 ? 'single_message' : 'multi_message',
      message_count: input.messageObjectIds.length,
      inbound_count: input.messageObjectIds.length,
      outbound_count: 0,
      external_domains: sql`'[]'::jsonb`,
      participant_count: 2,
      thread_confidence: 'provider',
      thread_status: 'active',
      thread_reasoning_json: sql`'{}'::jsonb`,
      last_direction: 'inbound',
      waiting_on: 'us',
      thread_state: 'waiting_on_us',
      ingested_at: observed,
      created_at: observed,
      updated_at: observed,
      sync_state: 'active',
      raw: sql`'{}'::jsonb`,
      ai_processing_state: 'pending',
    } as never)
    .execute()
  await db
    .insertInto('email_message')
    .values(
      input.messageObjectIds.map((messageObjectId, index) => ({
        id: messageObjectId,
        tenant_id: tenantId,
        user_id: userId,
        thread_id: input.threadObjectId,
        source_provider: 'imap',
        source_account_id: accountId,
        source_object_id: `message-${messageObjectId}`,
        provider_message_id: `provider-message-${messageObjectId}`,
        from_addr: sql`'{"email":"sender@example.test"}'::jsonb`,
        from_email_norm: 'sender@example.test',
        to_addrs: sql`'[{"email":"owner@example.test"}]'::jsonb`,
        to_emails_norm: sql`'["owner@example.test"]'::jsonb`,
        cc_addrs: sql`'[]'::jsonb`,
        cc_emails_norm: sql`'[]'::jsonb`,
        bcc_addrs: sql`'[]'::jsonb`,
        bcc_emails_norm: sql`'[]'::jsonb`,
        subject: input.subject,
        body_hash: String(index + 6).repeat(64),
        received_at: new Date(observed.getTime() + index),
        direction: 'inbound',
        raw_headers: sql`'{}'::jsonb`,
        ingested_at: new Date(observed.getTime() + index),
        updated_at: new Date(observed.getTime() + index),
        sync_state: 'active',
        raw: sql`'{}'::jsonb`,
        spam_state: 'done',
        ai_processing_state: 'pending',
      })) as never
    )
    .execute()
  await db
    .insertInto('email_message_container')
    .values(
      input.messageObjectIds.map((messageObjectId) => ({
        email_message_id: messageObjectId,
        external_container_id: containerId,
        created_at: observed,
      }))
    )
    .execute()
  await seedThreadParticipants(db, input.threadObjectId, input.messageObjectIds[0])
}

async function expectRecentAttachmentDiscoveryParity(db: Kysely<Database>) {
  const dayMs = 24 * 60 * 60 * 1000
  const clock = vi.spyOn(Date, 'now')
  const changes = [
    { table: 'email_attachment', key: 'id', id: attachmentId },
    { table: 'assets', key: 'id', id: assetId },
    { table: 'asset_versions', key: 'id', id: assetVersionId },
    { table: 'asset_text', key: 'asset_version_id', id: assetVersionId },
    { table: 'asset_text_segment', key: 'id', id: segmentId },
  ]
  try {
    for (const { table, key, id } of changes) {
      const tx = await db.startTransaction().execute()
      try {
        const { rows } = await sql<{ changed_at: Date }>`
          UPDATE ${sql.table(table)}
          SET updated_at = CURRENT_TIMESTAMP
          WHERE ${sql.ref(key)} = ${id}::uuid
          RETURNING date_trunc('milliseconds', updated_at) AS changed_at
        `.execute(tx)
        const changedAt = rows[0]!.changed_at
        const repository = new KyselyEmailAttachmentSemanticSourceRepository(tx)
        const readBoth = async (
          scanFloorAt: Date,
          cursor: { cursorAt: Date; sourceObjectId: string } | null = null,
          candidateTenant = tenantId,
        ) => {
          const input = {
            tenantId: candidateTenant,
            scanFloorAt,
            cursorAt: cursor?.cursorAt ?? null,
            cursorSourceId: cursor?.sourceObjectId ?? null,
            limit: 1,
            policyRevision: 'repository-test',
            policyHash: '0'.repeat(64),
            eligibleRules: [],
          }
          clock.mockReturnValue(changedAt.getTime() + 7 * dayMs)
          const recent = await repository.readCandidates(input)
          clock.mockReturnValue(changedAt.getTime() + 30 * dayMs)
          expect(recent).toEqual(await repository.readCandidates(input))
          return recent
        }
        expect(await readBoth(changedAt), table).toMatchObject([
          { sourceObjectId: attachmentId, cursorAt: changedAt },
        ])

        if (table === 'asset_text_segment') {
          const tiedAttachmentId = randomUUID()
          await sql`
            INSERT INTO email_attachment (
              id, tenant_id, user_id, email_message_id, source_provider, source_account_id,
              source_object_id, mime_type, asset_id, asset_version_id, updated_at
            )
            SELECT ${tiedAttachmentId}::uuid, tenant_id, user_id, email_message_id,
              source_provider, source_account_id, ${tiedAttachmentId}, mime_type, asset_id,
              asset_version_id, ${changedAt}::timestamptz + interval '500 microseconds'
            FROM email_attachment WHERE id = ${attachmentId}::uuid
          `.execute(tx)
          const [first, second] = [attachmentId, tiedAttachmentId].sort()
          expect(await readBoth(changedAt)).toMatchObject([
            { sourceObjectId: first, cursorAt: changedAt },
          ])
          // A recent cursor must still select the narrow path when the scan floor is old.
          const afterFirst = { sourceObjectId: first!, cursorAt: changedAt }
          expect(await readBoth(now, afterFirst)).toMatchObject([
            { sourceObjectId: second, cursorAt: changedAt },
          ])
          expect(await readBoth(now, { sourceObjectId: second!, cursorAt: changedAt })).toEqual([])
          expect(await readBoth(changedAt, null, otherTenantId)).toEqual([])

          await tx.updateTable('assets')
            .set({ no_ai_usage: true })
            .where('id', '=', assetId)
            .execute()
          expect(await readBoth(changedAt)).toEqual([])
          await tx.updateTable('assets')
            .set({ no_ai_usage: false })
            .where('id', '=', assetId)
            .execute()
          await tx.updateTable('email_message')
            .set({ deleted_at: changedAt })
            .where('id', '=', messageId)
            .execute()
          expect(await readBoth(changedAt)).toEqual([])
        }
      } finally {
        await tx.rollback().execute()
      }
    }
  } finally {
    clock.mockRestore()
  }
}

async function seedAttachment(db: Kysely<Database>) {
  const observed = new Date(now.getTime() + 5_000)
  await db
    .insertInto('assets')
    .values({
      id: assetId,
      tenant_id: tenantId,
      owner_id: userId,
      title: 'Semantic repository attachment',
      description: null,
      original_filename: 'repository.pdf',
      mime: 'application/pdf',
      size_bytes: 120,
      read_only: false,
      no_ai_usage: false,
      current_version: 1,
      status: 'ready',
      created_at: observed,
      updated_at: observed,
    } as never)
    .execute()
  await db
    .insertInto('asset_versions')
    .values({
      id: assetVersionId,
      asset_id: assetId,
      version_number: 1,
      storage_bucket: 'assets',
      storage_path: `tests/${assetId}.pdf`,
      filename: 'repository.pdf',
      mime: 'application/pdf',
      size_bytes: 120,
      checksum: 'c'.repeat(64),
      metadata: sql`'{}'::jsonb`,
      status: 'ready',
      created_by: userId,
      created_at: observed,
      updated_at: observed,
    } as never)
    .execute()
  await db
    .insertInto('asset_text')
    .values({
      asset_version_id: assetVersionId,
      text_plain: 'Prepared attachment evidence',
      text_source: 'pdf_native',
      content_hash: 'd'.repeat(64),
      coverage_status: 'complete',
      extraction_version: 'asset_text.v1',
      metadata_json: sql`'{}'::jsonb`,
      created_at: observed,
      updated_at: observed,
    } as never)
    .execute()
  await insertAttachmentSegment(db, { id: segmentId, updatedAt: observed })
  await db
    .insertInto('email_attachment')
    .values({
      id: attachmentId,
      tenant_id: tenantId,
      user_id: userId,
      email_message_id: messageId,
      source_provider: 'imap',
      source_account_id: accountId,
      source_object_id: `attachment-${attachmentId}`,
      filename: 'repository.pdf',
      mime_type: 'application/pdf',
      size_bytes: 120,
      asset_id: assetId,
      asset_version_id: assetVersionId,
      dam_ingest_status: 'ready',
      dam_error: null,
      is_inline: false,
      content_id: null,
      disposition: 'attachment',
      provider_part_id: null,
      source_etag: null,
      source_last_modified_at: observed,
      created_at: observed,
      ingested_at: observed,
      updated_at: observed,
      deleted_at: null,
      sync_state: 'active',
      raw: sql`'{}'::jsonb`,
    } as never)
    .execute()
  await insertAttachmentSource(db)
}

async function insertAttachmentSource(db: Kysely<Database>) {
  await db
    .insertInto('email_attachment_source')
    .values({
      tenant_id: tenantId,
      user_id: userId,
      email_attachment_id: attachmentId,
      source_provider: 'imap',
      source_account_id: accountId,
      provider_message_id: `provider-message-${messageId}`,
      provider_attachment_id: `provider-attachment-${attachmentId}`,
      fetch_hint: sql`'{}'::jsonb`,
    } as never)
    .execute()
}

async function insertAttachmentSegment(
  db: Kysely<Database>,
  input: { id: string; updatedAt: Date }
) {
  await db
    .insertInto('asset_text_segment')
    .values({
      id: input.id,
      tenant_id: tenantId,
      asset_id: assetId,
      asset_version_id: assetVersionId,
      segment_index: 0,
      segment_kind: 'document',
      text_exact: 'Prepared attachment evidence',
      text_search: 'prepared attachment evidence',
      char_start: 0,
      char_end: 28,
      page_number: 1,
      sheet_name: null,
      row_start: null,
      row_end: null,
      extraction_version: 'asset_text.v1',
      content_hash: 'e'.repeat(64),
      metadata_json: sql`'{"region":{"x":1,"y":2,"width":3,"height":4}}'::jsonb`,
      created_at: input.updatedAt,
      updated_at: input.updatedAt,
    } as never)
    .execute()
}

async function seedOverflowThread(db: Kysely<Database>) {
  const observed = new Date(now.getTime() + 30_000)
  await db
    .insertInto('email_thread')
    .values({
      id: overflowThreadId,
      tenant_id: tenantId,
      user_id: userId,
      source_provider: 'imap',
      source_account_id: accountId,
      source_object_id: `thread-${overflowThreadId}`,
      provider_thread_id: `provider-thread-${overflowThreadId}`,
      subject_norm: 'overflow thread',
      subject_canonical: 'Overflow thread',
      last_message_at: observed,
      thread_kind: 'multi_message',
      message_count: overflowMessageIds.length,
      inbound_count: overflowMessageIds.length,
      outbound_count: 0,
      external_domains: sql`'[]'::jsonb`,
      participant_count: 2,
      thread_confidence: 'provider',
      thread_status: 'active',
      thread_reasoning_json: sql`'{}'::jsonb`,
      last_direction: 'inbound',
      waiting_on: 'us',
      thread_state: 'waiting_on_us',
      ingested_at: observed,
      created_at: observed,
      updated_at: observed,
      sync_state: 'active',
      raw: sql`'{}'::jsonb`,
      ai_processing_state: 'pending',
    } as never)
    .execute()
  await db
    .insertInto('email_message')
    .values(
      overflowMessageIds.map((id, index) => ({
        id,
        tenant_id: tenantId,
        user_id: userId,
        thread_id: overflowThreadId,
        source_provider: 'imap',
        source_account_id: accountId,
        source_object_id: `message-${id}`,
        provider_message_id: `provider-message-${id}`,
        from_addr: sql`'{"email":"sender@example.test"}'::jsonb`,
        from_email_norm: 'sender@example.test',
        to_addrs: sql`'[{"email":"owner@example.test"}]'::jsonb`,
        to_emails_norm: sql`'["owner@example.test"]'::jsonb`,
        cc_addrs: sql`'[]'::jsonb`,
        cc_emails_norm: sql`'[]'::jsonb`,
        bcc_addrs: sql`'[]'::jsonb`,
        bcc_emails_norm: sql`'[]'::jsonb`,
        subject: 'Overflow thread message',
        body_hash: null,
        received_at: new Date(observed.getTime() + index),
        direction: 'inbound' as const,
        raw_headers: sql`'{}'::jsonb`,
        ingested_at: new Date(observed.getTime() + index),
        updated_at: new Date(observed.getTime() + index),
        sync_state: 'active',
        raw: sql`'{}'::jsonb`,
        spam_state: 'done',
        ai_processing_state: 'pending',
      })) as never
    )
    .execute()
  await db
    .insertInto('email_message_container')
    .values({
      email_message_id: overflowMessageIds[0]!,
      external_container_id: containerId,
      created_at: observed,
    })
    .execute()
  await seedThreadParticipants(db, overflowThreadId)
}
