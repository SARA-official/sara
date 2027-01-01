import { withEmailMailboxFactsScope } from './EmailReferenceReadBatch'
import { createHash, createHmac } from 'node:crypto'

import {
  type CompiledQuery,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  sql,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'
vi.mock('../OwnIdentityService', () => ({ ownIdentityService: { getAddressRoles: vi.fn(async () => new Map()) } }))
vi.mock('../EmailMessageSpeakerViewService', async (original) => {
  const actual = await original<typeof import('../EmailMessageSpeakerViewService')>()
  const { projectEmailSpeakerView } = await import('../EmailMessageSpeakerView')
  return { ...actual, EmailMessageSpeakerViewService: class extends actual.EmailMessageSpeakerViewService {
    async project(_tenant: string, segmented: any, addressRoles: any) { return projectEmailSpeakerView(segmented, { addressRoles }) }
  } }
})
import { EmailReadAdapter } from '../read-adapters/EmailReadAdapter'
import { emailSearchMissingDocumentMatches } from '../EmailWorkspaceSearch'
import { ownIdentityService } from '../OwnIdentityService'
import { EmailMessageSpeakerViewService } from '../EmailMessageSpeakerViewService'
import { projectEmailSpeakerView } from '../EmailMessageSpeakerView'
import { segmentEmail } from '../EmailThreadSegmenter'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { PreparedRetrievalBranchProvider } from './RetrievalGatewayService'
import { PreparedEmbeddingService } from '../prepared-work/PreparedEmbeddingService'
import { EMAIL_COVERAGE_MATCH_CEILING } from '../../config/emailRetrievalLimits'
import type { Database } from '../../config/database'
import * as emailMessageRepository from '../../db/repositories/emailMessage'
import {
  EMAIL_MESSAGE_DETAIL_BODY_CHARS,
  EmailMailboxScopeError,
  EmailRetrievalGatewayService,
  extractContactContactAddresses,
  normalizeEmailRetrievalTerms,
  contactNameMatchesTokens,
  scoreEmailRetrievalCandidate,
  contactNameWords,
} from './EmailRetrievalGatewayService'
import { readSameNameSenders } from './sameNameSenders'

function recordingDb(rowsForQuery?: (query: CompiledQuery) => unknown[] | undefined | Promise<unknown[]>) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        // One owned, active mailbox, so a scoped read reaches its own statements.
        return {
          rows:
            (await rowsForQuery?.(query)) ??
            (query.sql.includes('SELECT ia.id, ia.status')
              ? [{ id: ACCOUNT_A, status: 'active' }]
              : []),
        }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used by email retrieval')
      },
    }) as never

  return {
    db: new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    }),
    queries,
  }
}

describe('EmailRetrievalGatewayService scoring', () => {
  it('applies the configured email search statement timeout to candidate retrieval', async () => {
    const { db, queries } = recordingDb()
    vi.stubEnv('EMAIL_MESSAGE_SEARCH_STATEMENT_TIMEOUT_MS', '41000')

    const service = new EmailRetrievalGatewayService(db, {
      getCoverageSnapshot: async () => ({
        schema: 'sara.email-intelligence.coverage.v1',
        available: true,
        measurement_status: 'measured',
        message_count: 0,
        rspamd_scanned_count: 0,
        gate_completed_count: 0,
        semantic_completed_count: 0,
        prepared_signal_count: 0,
        configured_mailbox_count: 0,
        active_owned_reply_identity_count: 0,
        unavailable_reason: null,
      }),
    })

    try {
      await service.search({
        tenantId: '00000000-0000-4000-8000-000000000001',
        mailboxScope: OWNER_SCOPE,
        queryTerms: ['project inquiry'],
      })
      const statementTimeout = queries.find((query) => query.sql.includes('set_config'))
      expect(statementTimeout?.parameters).toContain('41000')
    } finally {
      await db.destroy()
      vi.unstubAllEnvs()
    }
  })

  it('keeps terms as bounded retrieval anchors without converting them into intent rules', () => {
    expect(
      normalizeEmailRetrievalTerms([
        '  Heinz Schnorr ',
        'Heinz Schnorr',
        'x',
        'Project inquiry',
        'Renewal timeline',
      ])
    ).toEqual(['Heinz Schnorr', 'Project inquiry'])
  })

  it('demotes high-noise candidates for opportunity research without excluding them', () => {
    const highNoise = scoreEmailRetrievalCandidate({
      sparseScore: 1,
      noiseLevel: 'high',
      noisePolicy: 'opportunity_research',
      timestampMs: Date.now(),
      mailboxRoleMatches: true,
      replyState: 'not_available',
    })
    const lowNoise = scoreEmailRetrievalCandidate({
      sparseScore: 1,
      noiseLevel: 'low',
      noisePolicy: 'opportunity_research',
      timestampMs: Date.now(),
      mailboxRoleMatches: true,
      replyState: 'not_available',
    })

    expect(highNoise.noise_penalty).toBeGreaterThan(0)
    expect(highNoise.rerank_score).toBeLessThan(lowNoise.rerank_score)
    expect(highNoise.score_kind).toBe('ranking_score_uncalibrated')
  })

  it('retains high-noise candidates for forensic research as possible false positives', () => {
    const forensic = scoreEmailRetrievalCandidate({
      sparseScore: 1,
      noiseLevel: 'high',
      noisePolicy: 'forensic_research',
      timestampMs: Date.now(),
      mailboxRoleMatches: null,
      replyState: 'not_available',
    })

    expect(forensic.noise_penalty).toBe(0)
  })

  it('keeps the subject-match axis separate from calibrated-looking scores', () => {
    const exact = scoreEmailRetrievalCandidate({
      sparseScore: 0.1,
      subjectMatchScore: 1,
      noiseLevel: 'low',
      noisePolicy: 'default',
      timestampMs: Date.now(),
      mailboxRoleMatches: null,
      replyState: 'not_available',
    })
    expect(exact.subject_match_score).toBe(1)
    expect(exact.score_kind).toBe('ranking_score_uncalibrated')
  })

  it('does not score an unavailable reply state as a no-reply conclusion', () => {
    const unavailable = scoreEmailRetrievalCandidate({
      sparseScore: 0.8,
      noiseLevel: 'low',
      noisePolicy: 'default',
      timestampMs: Date.now(),
      mailboxRoleMatches: null,
      replyState: 'not_available',
    })
    const confirmed = scoreEmailRetrievalCandidate({
      sparseScore: 0.8,
      noiseLevel: 'low',
      noisePolicy: 'default',
      timestampMs: Date.now(),
      mailboxRoleMatches: null,
      replyState: 'replied_after_confirmed',
    })

    expect(unavailable.reply_state_score).toBeLessThan(confirmed.reply_state_score)
    expect(unavailable.score_kind).toBe('ranking_score_uncalibrated')
  })
})

const TENANT = '00000000-0000-4000-8000-000000000001'
const PERSON_A = '217d8c59-af35-4e42-945c-3f8fbfe2bb40'
const PERSON_B = '6d506c07-a7e2-4462-9e42-36873d2bf1ba'
const THREAD_A = '47b7ae33-4313-43e4-877d-05383f1adfab'
const THREAD_B = '0265444d-3aaa-4ff2-b7ac-0d0fb6ec7fca'
const MESSAGE_A = 'fd6e6b73-3249-4686-be24-b5d165e3322b'
const USER = '11111111-1111-4111-8111-111111111111'
const OTHER_USER = '22222222-2222-4222-8222-222222222222'
const ACCOUNT_A = '33333333-3333-4333-8333-333333333333'
const ACCOUNT_B = '44444444-4444-4444-8444-444444444444'
const ACCOUNT_C = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OWNER_SCOPE = { kind: 'owner' as const, userId: USER }

describe('EmailRetrievalGatewayService index lag', () => {
  it('prefilters pending jobs for exact and empty selections while retaining the mailbox-wide query', async () => {
    const { db, queries } = recordingDb((query) => query.sql.includes('WITH pending AS MATERIALIZED')
      ? [{ pending_jobs: '0', index_jobs: '0', preparation_jobs: '0', sources: '0', oldest: null }]
      : undefined)
    const service = new EmailRetrievalGatewayService(db)
    const input = { tenantId: TENANT, userId: USER }

    try {
      await service.indexLag({ ...input, recordRefs: [`email_message:${MESSAGE_A}`] })
      await service.indexLag({ ...input, recordRefs: [] })
      await service.indexLag(input)

      const progressQueries = queries.filter((query) => query.sql.includes('WITH pending AS MATERIALIZED'))
      expect(progressQueries).toHaveLength(3)
      const [selected, empty, mailboxWide] = progressQueries
      const pendingSql = (query: CompiledQuery) => query.sql.split(') SELECT count(DISTINCT job.id)')[0]
      expect(pendingSql(selected)).toMatch(/AND job\.object_ref_id IN \(\s*SELECT selected\.id FROM public\.object_ref selected/)
      expect(pendingSql(selected)).toMatch(/WHERE selected\.tenant_id=\$2::uuid\s+AND selected\.object_type='email_message'/)
      // One array parameter, so one text and one plan serve every selection.
      expect(pendingSql(selected)).toContain('AND selected.object_id=ANY($3::uuid[])')
      expect(selected.parameters.slice(0, 3)).toEqual([TENANT, TENANT, [MESSAGE_A]])
      expect(selected.sql).toContain('point_mail.id=ref.object_id::uuid')
      expect(pendingSql(empty)).toContain('AND selected.object_id=ANY($3::uuid[])')
      expect(empty.parameters[2]).toEqual([])
      expect(pendingSql(mailboxWide)).not.toContain('AND job.object_ref_id IN')
      expect(mailboxWide.sql).not.toContain('point_mail')
    } finally {
      await db.destroy()
    }
  })
})

describe('EmailRetrievalGatewayService declared mailbox window', () => {
  it('materializes newest N per authorized mailbox before semantic predicates and returns exact bounds', async () => {
    const { db, queries } = recordingDb((query) =>
      query.sql.includes('WITH requested_mailboxes AS MATERIALIZED')
        ? [
            {
              message_id: MESSAGE_A,
              sparse_score: 0.9,
              mailbox_count: 2,
              examined_message_count: 175,
              matching_message_count: 1,
              oldest_message_at: new Date('2026-01-01T00:00:00.000Z'),
              newest_message_at: new Date('2026-09-27T00:00:00.000Z'),
              membership_digest: 'source-membership-digest',
              matching_digest: 'matching-membership-digest',
            },
          ]
        : undefined
    )
    const service = new EmailRetrievalGatewayService(db)

    try {
      const page = await (service as any).loadWindowedCandidateIds({
        tenantId: TENANT,
        mailboxUserId: USER,
        queryTerms: ['Cedar'],
        sourceAccountIds: [ACCOUNT_A, ACCOUNT_B],
        direction: 'inbound',
        senderAddresses: ['sender@example.test'],
        candidateOffset: 0,
        candidateLimit: 10,
        newestMessagesPerMailbox: 100,
      })
      const query = queries.find((candidate) =>
        candidate.sql.includes('WITH requested_mailboxes AS MATERIALIZED')
      )

      expect(query).toBeDefined()
      expect(query!.sql.indexOf('CROSS JOIN LATERAL')).toBeLessThan(query!.sql.indexOf('LIMIT'))
      expect(query!.sql.indexOf('LIMIT')).toBeLessThan(
        query!.sql.indexOf('window_message.search_vector')
      )
      expect(query!.sql.indexOf('window_message.search_vector')).toBeLessThan(
        query!.sql.indexOf('AND search_vector @@')
      )
      expect(query!.sql).toContain('PARTITION BY ids.source_account_id')
      expect(query!.sql).toContain('em.deleted_at IS NULL')
      expect(query!.sql).toContain('readable_mailbox.user_id = "em"."user_id"')
      expect(query!.sql).toContain('FROM public.tenant_settings mailbox_read_setting')
      expect(query!.sql).toContain('from_email_norm = ANY')
      expect(query!.sql).toContain('policy_ref.no_ai_usage = TRUE')
      expect(query!.sql).toContain('policy_ref.deleted_at IS NOT NULL')
      expect(query!.sql).toMatch(
        /matching_summary[\s\S]*ORDER BY sparse_score DESC, effective_message_at DESC, message_id DESC/
      )
      expect(query!.sql).toMatch(
        /candidate_page AS[\s\S]*SELECT message_id, sparse_score, effective_message_at[\s\S]*ORDER BY sparse_score DESC, effective_message_at DESC, message_id DESC/
      )
      expect(query!.sql).toMatch(
        /ORDER BY\s+candidate_page\.sparse_score DESC NULLS LAST,\s+candidate_page\.effective_message_at DESC NULLS LAST,\s+candidate_page\.message_id DESC NULLS LAST/
      )
      expect(query!.sql).not.toContain('sara_email_sparse_candidate_page_lookup')
      expect(query!.parameters).toEqual(
        expect.arrayContaining([TENANT, USER, ACCOUNT_A, ACCOUNT_B, 'sender@example.test', 100])
      )
      expect(page).toMatchObject({
        candidates: [{ message_id: MESSAGE_A, sparse_score: 0.9 }],
        window: {
          requested_per_mailbox: 100,
          mailbox_count: 2,
          examined_message_count: 175,
          matching_message_count: 1,
          oldest_message_at: '2026-01-01T00:00:00.000Z',
          newest_message_at: '2026-09-27T00:00:00.000Z',
          fully_searched: true,
          disclosure: expect.stringContaining('newest 100'),
        },
        membershipDigest: 'source-membership-digest',
        matchingDigest: 'matching-membership-digest',
      })
    } finally {
      await db.destroy()
    }
  })

  it.each([99, 1_001, 100.5])(
    'refuses an invalid declared window %s without a candidate read',
    async (window) => {
      const { db, queries } = recordingDb()
      const service = new EmailRetrievalGatewayService(db)
      try {
        await expect(
          service.search({
            tenantId: TENANT,
            mailboxScope: OWNER_SCOPE,
            queryTerms: ['Cedar'],
            newestMessagesPerMailbox: window,
          })
        ).rejects.toThrow(/between 100 and 1000/)
        expect(
          queries.some(
            (query) =>
              query.sql.includes('mailbox_window_ranked') ||
              query.sql.includes('sara_email_sparse_candidate_page_lookup')
          )
        ).toBe(false)
      } finally {
        await db.destroy()
      }
    }
  )

  it('refuses unsupported prepared-signal window shapes before reading mail', async () => {
    const { db, queries } = recordingDb()
    const service = new EmailRetrievalGatewayService(db)
    try {
      await expect(
        service.search({
          tenantId: TENANT,
          mailboxScope: OWNER_SCOPE,
          queryTerms: ['Cedar'],
          newestMessagesPerMailbox: 100,
          replyStates: ['replied_after_confirmed'],
        })
      ).rejects.toThrow(/do not support.*reply-state/i)
      expect(queries).toEqual([])
    } finally {
      await db.destroy()
    }
  })
})

/** Which statement a recorded query is, by a fragment unique to that statement. */
function statementKind(sql: string): string {
  if (sql.includes("m.flags #>> '{triage_step_a,route}' AS triage_route")) return 'mail_labels'
  if (sql.includes('AS pipeline_verdict')) return 'message_pipeline'
  if (sql.includes('set_config')) return 'statement_timeout'
  if (sql.includes('email_header_name_identity')) return 'header_identity'
  if (sql.includes('email_same_name_sender')) return 'same_name_sender'
  if (sql.includes('participant_card')) return 'traffic_addresses'
  if (sql.includes('SELECT ia.id, ia.status')) return 'mailbox_scope'
  if (sql.includes('WITH message_attachments AS')) return 'message_attachments'
  // First, because the bounded match count wraps the same FROM clauses the page statements use.
  if (sql.includes('AS matched_total')) return 'matched_total'
  if (sql.includes('AS correspondence')) return 'sender_recency'
  if (sql.includes('SELECT visible.* FROM candidates candidate')) return 'speaker_originals'
  if (sql.includes('em.body_clean_text')) return 'message_detail'
  if (sql.includes('FROM public.contact')) return 'person_lookup'
  if (sql.includes('FROM public.email_contact_link')) return 'contact_link_addresses'
  if (sql.includes('array_agg(DISTINCT tp.role)')) return 'thread_recency'
  if (sql.includes('tp.contact_id')) return 'traffic_addresses'
  if (sql.includes("FILTER (WHERE em.direction = 'outbound')")) return 'thread_reply_state'
  if (sql.includes('FROM public.email_message em')) return 'sender_recency'
  return 'other'
}

/**
 * `mailboxes` are the active integration accounts the acting user owns. Mutable, so a test can
 * disconnect one between two pages; the default is one owned, active mailbox.
 */
function scriptedDb(
  rowsFor: (kind: string, sql: string) => unknown[] = () => [],
  mailboxes: string[] = [ACCOUNT_A],
  inactiveMailboxes: string[] = []
) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        const kind = statementKind(query.sql)
        const suppliedRows = rowsFor(kind, query.sql)
        return {
          rows:
            kind === 'mailbox_scope'
              ? [
                  ...mailboxes.map((id) => ({ id, status: 'active' })),
                  ...inactiveMailboxes.map((id) => ({ id, status: 'error' })),
                ]
              : kind === 'message_attachments'
                ? suppliedRows.length > 0
                  ? suppliedRows.map((value) => {
                      const row = value as Record<string, unknown>
                      return {
                        ...row,
                        source_revision:
                          row.source_revision ??
                          createHash('sha256')
                            .update(
                              JSON.stringify([row.inline_count ?? 0, row.attachments ?? []]),
                              'utf8'
                            )
                            .digest('hex'),
                      }
                    })
                  : [
                      {
                        inline_count: '0',
                        attachments: [],
                        source_revision: createHash('sha256').update('[]').digest('hex'),
                      },
                    ]
                : suppliedRows,
        }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used by email retrieval')
      },
    }) as never

  return {
    db: new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    }),
    queries,
    mailboxes,
    inactiveMailboxes,
    kinds: () => queries.map((query) => statementKind(query.sql)),
  }
}

describe('email mailbox source authorization', () => {
  const measuredIntelligence = {
    getCoverageSnapshot: async () => ({
      schema: 'sara.email-intelligence.coverage.v1' as const,
      available: true,
      measurement_status: 'measured' as const,
      message_count: 0,
      rspamd_scanned_count: 0,
      gate_completed_count: 0,
      semantic_completed_count: 0,
      prepared_signal_count: 0,
      configured_mailbox_count: 2,
      active_owned_reply_identity_count: 0,
      unavailable_reason: null,
    }),
  }

  it('captures sorted exact active account ids and denies replay after the mail of one is removed', async () => {
    const { db, mailboxes, inactiveMailboxes } = scriptedDb(
      () => [],
      [ACCOUNT_B, ACCOUNT_A, ACCOUNT_A]
    )
    const service = new EmailRetrievalGatewayService(db, measuredIntelligence)

    try {
      const sourceAuthorization = await service.captureMailboxSourceAuthorization({
        tenantId: TENANT,
        mailboxOwnerUserId: USER,
      })

      expect(sourceAuthorization).toEqual({
        owner_user_id: USER,
        source_account_ids: [ACCOUNT_A, ACCOUNT_B],
        scope_digest: expect.stringMatching(/^[a-f0-9]{64}$/),
      })
      await expect(
        service.authorizeMailboxSourceAuthorization({ tenantId: TENANT, sourceAuthorization })
      ).resolves.toBe(true)

      mailboxes.push(ACCOUNT_C)
      await expect(
        service.authorizeMailboxSourceAuthorization({ tenantId: TENANT, sourceAuthorization })
      ).resolves.toBe(false)
      mailboxes.pop()

      mailboxes.splice(mailboxes.indexOf(ACCOUNT_A), 2)
      await expect(
        service.authorizeMailboxSourceAuthorization({ tenantId: TENANT, sourceAuthorization })
      ).resolves.toBe(false)
    } finally {
      await db.destroy()
    }
  })

  it('pins every search to the captured accounts and refuses drift before a candidate read', async () => {
    const { db, queries, mailboxes, inactiveMailboxes } = scriptedDb()
    const service = new EmailRetrievalGatewayService(db, measuredIntelligence)

    try {
      const sourceAuthorization = await service.captureMailboxSourceAuthorization({
        tenantId: TENANT,
        mailboxOwnerUserId: USER,
        sourceAccountIds: [ACCOUNT_A],
      })
      mailboxes.push(ACCOUNT_B)

      await service.search({
        tenantId: TENANT,
        mailboxScope: OWNER_SCOPE,
        sourceAuthorization,
        queryTerms: ['Cedar'],
      })
      const candidateQuery = queries.find((query) =>
        query.sql.includes('sara_email_sparse_candidate_page_lookup')
      )
      expect(candidateQuery?.parameters).toContain(ACCOUNT_A)
      expect(candidateQuery?.parameters).not.toContain(ACCOUNT_B)

      const candidateReadsBeforeRevocation = queries.filter((query) =>
        query.sql.includes('sara_email_sparse_candidate_page_lookup')
      ).length
      mailboxes.splice(mailboxes.indexOf(ACCOUNT_A), 1)

      await expect(
        service.search({
          tenantId: TENANT,
          mailboxScope: OWNER_SCOPE,
          sourceAuthorization,
          queryTerms: ['Cedar'],
          candidateOffset: 24,
        })
      ).rejects.toThrow(/no longer active and owned/)
      expect(
        queries.filter((query) => query.sql.includes('sara_email_sparse_candidate_page_lookup'))
      ).toHaveLength(candidateReadsBeforeRevocation)
    } finally {
      await db.destroy()
    }
  })

  it('denies malformed or non-canonical stored source metadata without querying mail', async () => {
    const { db, queries } = scriptedDb()
    const service = new EmailRetrievalGatewayService(db, measuredIntelligence)
    try {
      await expect(
        service.authorizeMailboxSourceAuthorization({
          tenantId: TENANT,
          sourceAuthorization: {
            owner_user_id: USER,
            source_account_ids: [ACCOUNT_B, ACCOUNT_A],
            scope_digest: '0'.repeat(64),
          },
        })
      ).resolves.toBe(false)
      await expect(
        service.authorizeMailboxSourceAuthorization({
          tenantId: TENANT,
          sourceAuthorization: {
            owner_user_id: USER,
            source_account_ids: [ACCOUNT_C.toUpperCase()],
            scope_digest: '0'.repeat(64),
          },
        })
      ).resolves.toBe(false)
      await expect(
        service.authorizeMailboxSourceAuthorization({
          tenantId: TENANT,
          sourceAuthorization: {
            owner_user_id: USER,
            source_account_ids: [ACCOUNT_A, ACCOUNT_A],
            scope_digest: '0'.repeat(64),
          },
        })
      ).resolves.toBe(false)
      expect(queries).toEqual([])
    } finally {
      await db.destroy()
    }
  })
})

const contactRow = (id: string, first: string, last: string, contacts: unknown) => ({
  id,
  first_name: first,
  last_name: last,
  is_active: true,
  nickname: null,
  contacts,
})

describe('email identity resolution', () => {
  it('resolves person_ref to all merged addresses and the authorized contact identity', async () => {
    const addresses = Array.from({ length: 20 }, (_, i) => `address${i}@example.test`)
    const { db, queries } = scriptedDb(kind => {
      if (kind === 'person_lookup') return [contactRow(PERSON_A, 'Joerg', 'Example', {
        email: addresses[0], emails: addresses.slice(1).map(value => ({ label: 'Primary', value })),
      })]
      if (kind === 'traffic_addresses') return [{ email_norm: 'traffic@example.test' }]
      if (kind === 'contact_link_addresses') return [{ from_email_norm: 'linked@example.test' }]
      return []
    })
    try {
      const result = await new EmailRetrievalGatewayService(db).resolveEmailIdentities({
        tenantId: TENANT, mailboxScope: OWNER_SCOPE,
        participants: [{ person_ref: `person:${PERSON_A}`, role: 'sender' }],
      })
      expect(result).toMatchObject({ outcome: 'unambiguous', input_kind: 'record_ref', method: 'record_ref', address_count: 22 })
      expect(result.addresses).toEqual([...addresses, 'traffic@example.test', 'linked@example.test'])
      expect(result.per_selector[0]?.person_ref).toBe(`person:${PERSON_A}`)
      const contactQuery = queries.find(q => q.sql.includes('FROM public.contact p'))!
      expect(contactQuery.sql).toContain('p.deleted_at IS NULL')
      expect(contactQuery.sql).toContain('ref.no_ai_usage')
      expect(contactQuery.sql).toContain('p.id =')
      expect(contactQuery.parameters).toContain(TENANT)
      expect(contactQuery.parameters).toContain(PERSON_A)
      expect(contactQuery.sql).not.toContain('regexp_split_to_array')
      const traffic = queries.find(q => q.sql.includes('SELECT DISTINCT tp.email_norm'))!
      expect(traffic.sql).toContain('t.tenant_id =')
      expect(traffic.parameters).toContain(ACCOUNT_A)
      expect(traffic.sql).not.toMatch(/LIMIT/)
      // The custom plan is bought for this one statement and released right after,
      // so the rest of the transaction keeps PostgreSQL's default plan choice.
      const trafficIndex = queries.indexOf(traffic)
      expect(queries[trafficIndex - 1]!.sql).toContain("set_config('plan_cache_mode'")
      expect(queries[trafficIndex - 1]!.sql).toContain('force_custom_plan')
      expect(queries[trafficIndex + 1]!.sql).toContain("set_config('plan_cache_mode'")
      expect(queries[trafficIndex + 1]!.sql).toContain("'auto'")
    } finally { await db.destroy() }
  })

  it.each([['outbound', 'sent'], ['inbound', 'received']] as const)(
    'keeps %s recency on the canonical %s kind predicate used by partial indexes',
    async (direction, kind) => {
      const { db, queries } = scriptedDb()
      try {
        await new EmailRetrievalGatewayService(db).senderRecency({
          tenantId: TENANT, userId: USER, participants: [], direction, count: 3,
        })
        const read = queries.find(query => query.sql.includes('recency_page AS MATERIALIZED'))!
        const page = read.sql.split('recency_page_source AS MATERIALIZED')[1]!.split('recency_page AS MATERIALIZED')[0]!
        const predicate = page.match(/ELSE NULL::text END\) END = \$(\d+)/)!
        expect(predicate).not.toBeNull()
        expect(read.parameters[Number(predicate[1]) - 1]).toBe(kind)
        expect(page).not.toContain("WHEN 'received' THEN 'inbound'")
        expect(page).toContain('em.tenant_id =')
        expect(page).toContain('mr.no_ai_usage = TRUE')
        expect(page).toContain('readable_mailbox')
      } finally { await db.destroy() }
    }
  )

  it('matches sender contact links only as FROM, alongside every contact address', async () => {
    const { db, queries } = scriptedDb(kind => kind === 'person_lookup'
      ? [contactRow(PERSON_A, 'Joerg', 'Example', { emails: ['old@example.test', 'new@example.test'] })] : [])
    try {
      await new EmailRetrievalGatewayService(db).senderRecency({ tenantId: TENANT, userId: USER,
        participants: [{ person_ref: `person:${PERSON_A}`, role: 'sender' }], direction: 'inbound', count: 1 })
      const query = queries.find(q => q.sql.includes('AS correspondence'))!
      expect(query.sql).toContain('em.from_email_norm = ANY')
      expect(query.sql).toContain('participant_link.tenant_id = em.tenant_id')
      expect(query.sql).toContain('participant_link.email_message_id = em.id')
      expect(query.sql).toContain('participant_link.contact_id = ANY')
      const role = query.sql.match(/participant_link\.link_role = ANY\(ARRAY\[\$(\d+)\]::text\[\]\)/)!
      expect(role).not.toBeNull()
      expect(query.parameters[Number(role[1]) - 1]).toBe('from')
      for (const value of [TENANT, USER, ACCOUNT_A, PERSON_A, 'old@example.test', 'new@example.test']) {
        expect(query.parameters).toContain(value)
      }
    } finally { await db.destroy() }
  })

  it('does not broaden an unavailable person_ref into a name or mailbox read', async () => {
    const { db, queries } = scriptedDb(() => [])
    try {
      const result = await new EmailRetrievalGatewayService(db).senderRecency({
        tenantId: TENANT, userId: USER, participants: [{ person_ref: `person:${PERSON_A}`, role: 'sender' }],
      })
      expect(result.resolution.outcome).toBe('unresolved')
      expect(queries.some(q => q.sql.includes('SELECT DISTINCT tp.email_norm'))).toBe(false)
    } finally { await db.destroy() }
  })

  it('refuses a person_ref mixed with an explicit address', async () => {
    const { db } = scriptedDb()
    try {
      await expect(new EmailRetrievalGatewayService(db).resolveEmailIdentities({
        tenantId: TENANT, mailboxScope: OWNER_SCOPE,
        participants: [{ person_ref: `person:${PERSON_A}`, email: 'old@example.test' }],
      })).rejects.toThrow(/cannot be combined/)
    } finally { await db.destroy() }
  })

  it('resolves an exact address verbatim and never opens the person book for it', async () => {
    const { db, kinds } = scriptedDb()
    const service = new EmailRetrievalGatewayService(db)

    try {
      const resolution = await service.resolveEmailIdentities({
        tenantId: TENANT,
        mailboxScope: OWNER_SCOPE,
        participants: [{ email: '  ContactB81101E4@Example.INVALID ' }],
      })

      expect(resolution.outcome).toBe('unambiguous')
      expect(resolution.method).toBe('verbatim_email')
      expect(resolution.input_kind).toBe('email')
      expect(resolution.addresses).toEqual(['contactb81101e4@example.invalid'])
      expect(resolution.address_sources).toEqual(['verbatim_email'])
      // An exact address is the answer to "which address"; expanding it to the person's other
      // addresses would answer a question the caller did not ask.
      expect(kinds()).not.toContain('person_lookup')
    } finally {
      await db.destroy()
    }
  })

  it('resolves one person to the union of their configured and traffic-derived addresses', async () => {
    const { db } = scriptedDb((kind) => {
      if (kind === 'person_lookup') {
        return [
          contactRow(PERSON_A, 'Erika', 'Muster', {
            email: 'contactb81101e4@example.invalid',
            emails: [{ label: 'Primary', value: 'contactb81101e4@example.invalid' }],
          }),
        ]
      }
      if (kind === 'traffic_addresses') return [{ email_norm: 'contact66a0ffa8@example.invalid' }]
      if (kind === 'contact_link_addresses') return [{ from_email_norm: null }]
      return []
    })
    const service = new EmailRetrievalGatewayService(db)

    try {
      const resolution = await service.resolveEmailIdentities({
        tenantId: TENANT,
        mailboxScope: OWNER_SCOPE,
        participants: [{ name: 'Erika Muster' }],
      })

      expect(resolution.outcome).toBe('unambiguous')
      expect(resolution.method).toBe('person_book')
      expect(resolution.matched_person_count).toBe(1)
      expect(resolution.addresses).toEqual([
        'contactb81101e4@example.invalid',
        'contact66a0ffa8@example.invalid',
      ])
      expect(resolution.address_sources).toEqual(['person_contacts', 'thread_participant'])
      expect(resolution.per_selector[0]?.name_tokens).toEqual(['erika', 'muster'])
    } finally {
      await db.destroy()
    }
  })

  it.each([
    { label: 'same-name inactive copies', active: true, otherLast: ' Muster ', outcome: 'unambiguous', count: 1 },
    { label: 'a different inactive surname', active: true, otherLast: 'Maier', outcome: 'ambiguous', count: 2 },
    { label: 'only inactive namesakes', active: false, otherLast: 'Muster', outcome: 'ambiguous', count: 3 },
  ])('preserves name resolution for $label', async ({ active, otherLast, outcome, count }) => {
    const { db, queries } = scriptedDb((kind) => kind === 'person_lookup' ? [
      { ...contactRow(PERSON_A, 'Erika', 'Muster', { email: 'active@example.test' }), is_active: active },
      { ...contactRow(PERSON_B, ' ERIKA ', otherLast, { email: 'copy@example.test' }), is_active: false },
      { ...contactRow('00000000-0000-4000-8000-000000000099', 'erika', 'muster', {}), is_active: false },
    ] : [])
    try {
      const resolution = await new EmailRetrievalGatewayService(db).resolveEmailIdentities({
        tenantId: TENANT, mailboxScope: OWNER_SCOPE, participants: [{ name: 'Erika' }],
      })
      expect(resolution).toMatchObject({ outcome, matched_person_count: count })
      expect(resolution.addresses).toEqual(outcome === 'unambiguous' ? ['active@example.test'] : [])
      if (outcome === 'unambiguous') expect(resolution.per_selector[0]?.person_ref).toBe(`person:${PERSON_A}`)
      expect(queries.find(query => query.sql.includes('FROM public.contact p'))?.sql).toContain('p.is_active')
    } finally {
      await db.destroy()
    }
  })

  it('keeps an explicit inactive person_ref addressable', async () => {
    const { db } = scriptedDb((kind) => kind === 'person_lookup' ? [
      { ...contactRow(PERSON_B, 'Erika', 'Muster', { email: 'copy@example.test' }), is_active: false },
    ] : [])
    try {
      const resolution = await new EmailRetrievalGatewayService(db).resolveEmailIdentities({
        tenantId: TENANT, mailboxScope: OWNER_SCOPE, participants: [{ person_ref: `person:${PERSON_B}` }],
      })
      expect(resolution).toMatchObject({ outcome: 'unambiguous', matched_person_count: 1, addresses: ['copy@example.test'] })
      expect(resolution.per_selector[0]?.person_ref).toBe(`person:${PERSON_B}`)
    } finally {
      await db.destroy()
    }
  })

  it('reports an ambiguous person as ambiguous with alternatives instead of picking one', async () => {
    const { db } = scriptedDb((kind) =>
      kind === 'person_lookup'
        ? [
            contactRow(PERSON_A, 'Erika', 'Muster', { email: 'erika.muster@example.test' }),
            contactRow(PERSON_B, 'Erika', 'Muster', { email: 'erika.muster@other.test' }),
          ]
        : []
    )
    const service = new EmailRetrievalGatewayService(db)

    try {
      const resolution = await service.resolveEmailIdentities({
        tenantId: TENANT,
        mailboxScope: OWNER_SCOPE,
        participants: [{ name: 'Erika' }],
      })

      expect(resolution.outcome).toBe('ambiguous')
      expect(resolution.alternatives_count).toBe(2)
      expect(resolution.alternatives.map((entry) => entry.person_ref)).toEqual([
        `person:${PERSON_A}`,
        `person:${PERSON_B}`,
      ])
      expect(resolution.alternatives.every((entry) => entry.display_name === 'Erika Muster')).toBe(
        true
      )
      // No address is carried out of an ambiguous match, so nothing downstream can read from one.
      expect(resolution.addresses).toEqual([])
    } finally {
      await db.destroy()
    }
  })

  it('reports an unknown person as unresolved rather than falling back to a text search', async () => {
    const { db, kinds } = scriptedDb()
    const service = new EmailRetrievalGatewayService(db)

    try {
      const resolution = await service.resolveEmailIdentities({
        tenantId: TENANT,
        mailboxScope: OWNER_SCOPE,
        participants: [{ name: 'Nobody Here' }],
      })

      expect(resolution.outcome).toBe('unresolved')
      expect(resolution.matched_person_count).toBe(0)
      expect(resolution.addresses).toEqual([])
      expect(kinds()).not.toContain('sender_recency')
    } finally {
      await db.destroy()
    }
  })

  it('treats one uncertain selector as making the whole read uncertain', async () => {
    const { db } = scriptedDb((kind) =>
      kind === 'person_lookup'
        ? [
            contactRow(PERSON_A, 'Erika', 'Muster', { email: 'erika.muster@example.test' }),
            contactRow(PERSON_B, 'Erika', 'Sommer', { email: 'erika.sommer@example.test' }),
          ]
        : []
    )
    const service = new EmailRetrievalGatewayService(db)

    try {
      const resolution = await service.resolveEmailIdentities({
        tenantId: TENANT,
        mailboxScope: OWNER_SCOPE,
        participants: [{ email: 'known@example.test' }, { name: 'Erika' }],
      })

      expect(resolution.outcome).toBe('ambiguous')
    } finally {
      await db.destroy()
    }
  })

  it('matches identity by equality on name words and never by a substring of an address', async () => {
    const { db, queries } = scriptedDb()
    const service = new EmailRetrievalGatewayService(db)

    try {
      await service.resolveEmailIdentities({
        tenantId: TENANT,
        mailboxScope: OWNER_SCOPE,
        participants: [{ name: 'Erika' }],
      })

      const lookup = queries.find((query) => statementKind(query.sql) === 'person_lookup')
      expect(lookup).toBeDefined()
      const sql = lookup?.sql ?? ''
      // The row that justifies this rule: from_email_norm ILIKE '%erika%' also returns
      // contact725fa117@example.invalid, contact57f59814@example.invalid and
      // contactee6dec1f@example.invalid on the test tenant.
      expect(sql.toLowerCase()).not.toContain('ilike')
      expect(sql.toLowerCase()).not.toContain(' like ')
      expect(sql).not.toContain('%')
      // Identity is read from name fields only. `contacts` is selected so the address set can be
      // built from it, but it is never a predicate: matching the blob as text is how a search for
      // "erika" reaches an unrelated address in the first place.
      expect(sql.split('WHERE')[1] ?? '').not.toContain('contacts')
      expect(lookup?.parameters).toContain('erika')
    } finally {
      await db.destroy()
    }
  })
})

describe('extractContactContactAddresses', () => {
  it('reads both live shapes of contacts.emails and drops JSON null', () => {
    expect(
      extractContactContactAddresses({
        email: null,
        emails: [
          { label: 'Primary', value: 'contactd6fd12a1@example.invalid' },
          { label: 'Business', value: 'contact7d7e3687@example.invalid' },
          'sara.test_user+contact6696ea50@gmail.com',
        ],
      })
    ).toEqual(['contactd6fd12a1@example.invalid', 'contact7d7e3687@example.invalid', 'sara.test_user+contact6696ea50@gmail.com'])
  })

  it('reads the singular string shape and deduplicates against the array', () => {
    expect(
      extractContactContactAddresses({
        email: 'contactb81101e4@example.invalid',
        emails: [{ label: 'Primary', value: 'contactb81101e4@example.invalid' }],
      })
    ).toEqual(['contactb81101e4@example.invalid'])
  })

  it('yields nothing rather than a malformed predicate value for unusable entries', () => {
    expect(
      extractContactContactAddresses({ email: '', emails: [{ label: 'Primary' }, 42] })
    ).toEqual([])
    expect(extractContactContactAddresses(null)).toEqual([])
  })
})

describe('contactNameMatchesTokens', () => {
  it('matches a token against a whole word of a name field, in either order', () => {
    expect(contactNameMatchesTokens(['Erika', 'Muster', null], ['erika'])).toBe(true)
    expect(contactNameMatchesTokens(['Erika', 'Muster', null], ['muster', 'erika'])).toBe(true)
    expect(contactNameMatchesTokens(['Anna Maria', 'Berger', null], ['maria'])).toBe(true)
    expect(contactNameMatchesTokens(['Erika', 'Müller-Lüdenscheidt', null], ['müller'])).toBe(true)
  })

  it('never matches a token that is only a fragment of a name word', () => {
    expect(contactNameMatchesTokens(['Erika', 'Muster', null], ['eri'])).toBe(false)
    expect(contactNameMatchesTokens(['Erika', 'Muster', null], ['must'])).toBe(false)
    expect(contactNameMatchesTokens(['Erika', 'Muster', null], ['rika'])).toBe(false)
  })

  it('requires every supplied token to match a distinct word', () => {
    expect(contactNameMatchesTokens(['Erika', 'Muster', null], ['erika', 'sommer'])).toBe(false)
    expect(contactNameMatchesTokens(['Erika', 'Muster', null], ['erika', 'erika'])).toBe(false)
    expect(contactNameMatchesTokens(['Erika', 'Muster', null], [])).toBe(false)
  })
})

describe('contact enrichment own-Sent recipient paging', () => {
  it('uses exact To equality, own actor/account/alias, outbound, current AI visibility and sent-time ordering without changing sender mode', async () => {
    const {db, queries} = recordingDb(query => query.sql.includes('AS correspondence') ? [
      {id: PERSON_A, thread_id: PERSON_A, subject: 'Sent one', direction: 'outbound', effective_at: '2026-10-17T12:00:00Z'},
      {id: PERSON_B, thread_id: PERSON_B, subject: 'Sent two', direction: 'outbound', effective_at: '2026-10-16T12:00:00Z'},
    ] : undefined)
    try {
      const result = await new EmailRetrievalGatewayService(db).contactSentRecency({tenantId: TENANT, userId: USER,
        recipientAddresses: ['kurt@example.invalid', 'second@example.invalid'], count: 1})
      expect(result.executed_shape).toBe('email.contact_sent_recency')
      expect(result.coverage.has_more).toBe(true)
      expect(result.coverage.continuation.cursor).toEqual({id: PERSON_A, effective_at: '2026-10-17T12:00:00.000Z'})
      const read = queries.find(query => query.sql.includes('AS correspondence'))!
      expect(read.sql).toContain('jsonb_array_elements_text(em.to_emails_norm) recipient(address)')
      expect(read.sql).toContain('recipient.address=ANY(')
      expect(read.sql).toContain("em.direction='outbound'")
      expect(read.sql).toContain('em.user_id=')
      expect(read.sql).toContain('owned_account.user_id=')
      expect(read.sql).toContain('own_alias.source_account_id=em.source_account_id')
      expect(read.sql).toContain('own_alias.is_owned_reply_identity')
      expect(read.sql).toContain('mr.no_ai_usage = TRUE OR mr.deleted_at IS NOT NULL')
      expect(read.sql).toContain('ORDER BY COALESCE(em.sent_at, em.received_at, em.ingested_at) DESC, em.id DESC')
      expect(read.parameters).toContain('kurt@example.invalid')
      expect(read.parameters).toContain('second@example.invalid')
      expect(read.parameters).toContain(USER)
      const before = queries.length
      await new EmailRetrievalGatewayService(db).contactSentRecency({tenantId: TENANT, userId: USER,
        recipientAddresses: ['kurt@example.invalid'], count: 1, cursor: result.coverage.continuation.cursor})
      const continued = queries.slice(before).find(query => query.sql.includes('AS correspondence'))!
      expect(continued.sql).toContain('(COALESCE(em.sent_at, em.received_at, em.ingested_at), em.id) <')
      expect(continued.parameters).toContain(PERSON_A)
      await expect(new EmailRetrievalGatewayService(db).contactSentRecency({tenantId: TENANT, userId: USER,
        recipientAddresses: []})).rejects.toThrow('exact recipient addresses')
    } finally { await db.destroy() }
  })
})

describe('email.participant_recency', () => {
  it('reads inbound and sent participant mail in the selected time/mailbox window with complete paging', async () => {
    const { db, queries } = recordingDb(query => query.sql.includes('AS correspondence') ? [
      { id: PERSON_A, thread_id: PERSON_A, subject: 'Newest sent', direction: 'outbound', effective_at: '2026-10-26T12:00:00Z' },
      { id: PERSON_B, thread_id: PERSON_B, subject: 'Older incoming', direction: 'inbound', effective_at: '2026-10-25T12:00:00Z' },
    ] : undefined)
    const service = new EmailRetrievalGatewayService(db)
    const input = { tenantId: TENANT, userId: USER, participants: [{ email: 'guest@example.invalid' }],
      sourceAccountIds: [ACCOUNT_A], dateRange: { from: '2026-10-01T00:00:00Z', to: '2026-10-27T00:00:00Z' }, count: 1 }
    try {
      const result = await service.participantRecency(input)
      expect(result.executed_shape).toBe('email.participant_recency')
      expect(result.status).toBe('success')
      expect(result.retrieval.direction).toBe('all')
      expect(result.retrieval.source_account_ids).toEqual([ACCOUNT_A])
      expect(result.messages[0]).toMatchObject({ message_id: PERSON_A, direction: 'outbound' })
      expect(result.coverage.has_more).toBe(true)
      expect(result.coverage.negative_claims_allowed).toBe(false)
      expect(result.coverage.continuation.cursor).toEqual({ id: PERSON_A, effective_at: '2026-10-26T12:00:00.000Z' })
      const query = queries.find(q => q.sql.includes('AS correspondence'))!
      for (const field of ['em.from_email_norm', 'em.to_emails_norm', 'em.cc_emails_norm', 'em.bcc_emails_norm',
        'em.to_addrs', 'em.cc_addrs', 'em.bcc_addrs']) expect(query.sql).toContain(field)
      expect(query.sql).toContain("lower(btrim(recipient.address->>'email'))")
      expect(query.sql).toContain('mr.no_ai_usage = TRUE OR mr.deleted_at IS NOT NULL')
      expect(query.sql).toContain('em.deleted_at IS NULL')
      expect(query.sql).toContain('ORDER BY COALESCE(em.received_at, em.sent_at, em.ingested_at) DESC, em.id DESC')
      for (const value of [TENANT, USER, ACCOUNT_A, 'guest@example.invalid']) expect(query.parameters).toContain(value)
      const before = queries.length
      await service.participantRecency({ ...input, cursor: result.coverage.continuation.cursor })
      const continued = queries.slice(before).find(q => q.sql.includes('AS correspondence'))!
      expect(continued.sql).toContain('(COALESCE(em.received_at, em.sent_at, em.ingested_at), em.id) <')
      expect(continued.parameters).toContain(PERSON_A)
    } finally { await db.destroy() }
  })

  it('keeps each selector role paired with its addresses and preserves sender-only reads', async () => {
    const { db, queries } = recordingDb()
    const service = new EmailRetrievalGatewayService(db)
    try {
      await service.participantRecency({ tenantId: TENANT, userId: USER, participants: [
        { email: 'sender@example.invalid', role: 'sender' },
        { email: 'recipient@example.invalid', role: 'recipient' },
      ] })
      const query = queries.find(q => q.sql.includes('AS correspondence'))!
      // The first participant is matched only as sender; recipient address parameters belong
      // to their own normalized/header predicates rather than a union shared with the sender.
      const senderMatch = query.sql.match(/em\.from_email_norm = ANY\(([^)]+)\)/)!
      expect(senderMatch).not.toBeNull()
      const placeholders = [...senderMatch[1]!.matchAll(/\$(\d+)/g)].map(m => query.parameters[Number(m[1]) - 1])
      expect(placeholders).toContain('sender@example.invalid')
      expect(placeholders).not.toContain('recipient@example.invalid')
      expect(query.parameters).toContain('recipient@example.invalid')
      const before = queries.length
      await service.senderRecency({ tenantId: TENANT, userId: USER, participants: [{ email: 'sender@example.invalid' }] })
      const sender = queries.slice(before).find(q => q.sql.includes('AS correspondence'))!
      expect(sender.sql).not.toContain('em.cc_addrs')
      expect(sender.sql).not.toContain('em.bcc_addrs')
    } finally { await db.destroy() }
  })

  it('refuses missing participants or invalid roles/ranges before reading, and never widens a denied mailbox selection', async () => {
    const { db, queries } = recordingDb()
    const service = new EmailRetrievalGatewayService(db)
    try {
      await expect(service.participantRecency({ tenantId: TENANT, userId: USER, participants: [] })).rejects.toThrow('at least one participant')
      await expect(service.participantRecency({ tenantId: TENANT, userId: USER,
        participants: [{ email: 'guest@example.invalid', role: 'invalid' as 'any' }] })).rejects.toThrow('unsupported participant role')
      await expect(service.participantRecency({ tenantId: TENANT, userId: USER,
        participants: [{ email: 'guest@example.invalid' }], dateRange: { from: '2026-10-27', to: '2026-10-01' } })).rejects.toThrow('must not be after')
      expect(queries).toHaveLength(0)
      const result = await service.participantRecency({ tenantId: TENANT, userId: USER,
        participants: [{ email: 'guest@example.invalid' }], sourceAccountIds: [ACCOUNT_B] })
      expect(result.status).toBe('insufficient')
      expect(result.messages).toEqual([])
      expect(result.coverage.negative_claims_allowed).toBe(false)
      expect(queries.some(q => q.sql.includes('AS correspondence'))).toBe(false)
      const partial = await service.participantRecency({ tenantId: TENANT, userId: USER,
        participants: [{ email: 'guest@example.invalid' }], sourceAccountIds: [ACCOUNT_A, ACCOUNT_B] })
      expect(partial.mailbox_scope.dropped_source_account_ids).toEqual([ACCOUNT_B])
      expect(partial.messages).toEqual([])
      expect(partial.coverage.negative_claims_allowed).toBe(false)
      expect(partial.coverage.predicate_exhausted).toBe(false)
    } finally { await db.destroy() }
  })
})

describe('email.sender_recency', () => {
  it.each(['newest_first', 'oldest_first'] as const)(
    'checks current mailbox authority inside the ordered %s keyset page',
    async orderBy => {
      const { db, queries } = scriptedDb()
      try {
        await new EmailRetrievalGatewayService(db).senderRecency({
          tenantId: TENANT, userId: USER, participants: [], orderBy, count: 3,
          cursor: { effective_at: '2026-11-04T07:13:00Z', id: MESSAGE_A },
        })
        const query = queries.find(query => query.sql.includes('recency_page_source AS MATERIALIZED'))!
        const page = query.sql.split('recency_page_source AS MATERIALIZED')[1]!.split('recency_page AS MATERIALIZED')[0]!
        const authority = page.split('AND (SELECT (')[1]!.split(') OFFSET 0)')[0]!
        expect(authority).toContain('em.user_id IN (')
        expect(authority).toContain('scoped_account.id=ANY')
        expect(authority).toContain('em.source_account_id = ANY')
        expect(authority).toContain('readable_mailbox')
        expect(authority).toContain('mailbox_read_setting')
        expect(page).toContain('mr.no_ai_usage = TRUE')
        expect(page).toContain('mr.deleted_at IS NOT NULL')
        expect(page).toContain(`(COALESCE(em.received_at, em.sent_at, em.ingested_at), em.id) ${orderBy === 'oldest_first' ? '>' : '<'}`)
        expect(page).toContain(`ORDER BY COALESCE(em.received_at, em.sent_at, em.ingested_at) ${orderBy === 'oldest_first' ? 'ASC' : 'DESC'}, em.id`)
        expect(page.indexOf(') OFFSET 0)')).toBeLessThan(page.indexOf('LIMIT'))
        expect(query.parameters).toContain(TENANT)
        expect(query.parameters).toContain(USER)
        expect(query.parameters).toContain(4)
      } finally { await db.destroy() }
    }
  )

  it('9.13 windows and pages late-arriving messages by ingestion only for server-owned wake capture', async () => {
    const { db, queries } = resolvingDb([])
    try {
      await new EmailRetrievalGatewayService(db).senderRecency({ tenantId: TENANT, userId: USER, participants: [],
        dateBasis: 'ingested_at', dateRange: { from: '2026-11-04T07:12:04.362Z', to: '2026-11-04T07:46:05.180Z' },
        cursor: { effective_at: '2026-11-04T07:13:00Z', id: MESSAGE_A } })
      const query = queries.find(query => query.sql.includes('em.ingested_at AS effective_at'))!
      expect(query).toBeDefined()
      expect(query.sql).toContain('em.ingested_at >=')
      expect(query.sql).toContain('em.ingested_at <=')
      expect(query.sql).toContain('(em.ingested_at, em.id) <')
      expect(query.sql).toContain('ORDER BY em.ingested_at DESC, em.id DESC')
    } finally { await db.destroy() }
  })

  const resolvingDb = (messageRows: unknown[], matchedTotal = 0, mailLabels: unknown[] = []) =>
    scriptedDb((kind) => {
      if (kind === 'person_lookup') {
        return [
          contactRow(PERSON_A, 'Erika', 'Muster', {
            email: 'contactb81101e4@example.invalid',
          }),
        ]
      }
      if (kind === 'matched_total') return [{ matched_total: matchedTotal }]
      if (kind === 'sender_recency') return messageRows
      if (kind === 'mail_labels') return mailLabels
      return []
    })

  it('orders by the contract dimension and allows a negative claim once the predicate is exhausted', async () => {
    const { db, queries } = resolvingDb([])
    const service = new EmailRetrievalGatewayService(db)

    try {
      const result = await service.senderRecency({
        tenantId: TENANT,
        userId: USER,
        participants: [{ name: 'Erika Muster', role: 'sender' }],
        count: 3,
      })

      expect(result.executed_shape).toBe('email.sender_recency')
      expect(result.status).toBe('success')
      expect(result.messages).toEqual([])
      // An ordered scan that reached the end of its own predicate IS the filtered population, so
      // "no mail from X" is an honest negative here in a way it never is from a ranked pool.
      expect(result.coverage.predicate_exhausted).toBe(true)
      expect(result.coverage.negative_claims_allowed).toBe(true)
      // An exhausted window already knows its own total, so the count does not run. Paying for a
      // second statement to learn "zero remain" is a cost with no answer attached.
      expect(result.coverage.matched_total).toBe(0)
      expect(queries.map((query) => statementKind(query.sql))).not.toContain('matched_total')

      const read = queries.find((query) => statementKind(query.sql) === 'sender_recency')
      expect(read?.sql).toContain('COALESCE(em.received_at, em.sent_at, em.ingested_at)')
      expect(read?.sql).toContain('em.deleted_at IS NULL')
      expect(read?.sql.toLowerCase()).not.toContain('ilike')
      expect(read?.parameters).toContain('contactb81101e4@example.invalid')
    } finally {
      await db.destroy()
    }
  })

  it('counts the real remainder when the window is truncated', async () => {
    // Doc 51 §3: this shape used to report the returned count as the examined count, so the
    // adapter published `omitted_count: 0` next to `has_more: true`. The count below is what makes
    // the omission a number rather than an artefact of the probe row.
    const { db, queries } = resolvingDb(
      [
        {
          id: MESSAGE_A,
          thread_id: THREAD_A,
          subject: 'Angebot',
          from_email_norm: 'contactb81101e4@example.invalid',
          direction: 'inbound',
          effective_at: new Date('2026-07-29T14:00:33.000Z'),
        },
        {
          id: THREAD_B,
          thread_id: THREAD_B,
          subject: 'Rueckfrage',
          from_email_norm: 'contactb81101e4@example.invalid',
          direction: 'inbound',
          effective_at: new Date('2026-07-13T08:11:06.000Z'),
        },
      ],
      37
    )
    const service = new EmailRetrievalGatewayService(db)

    try {
      const result = await service.senderRecency({
        tenantId: TENANT,
        userId: USER,
        participants: [{ name: 'Erika Muster' }],
        count: 1,
      })

      expect(result.coverage.has_more).toBe(true)
      expect(result.coverage.returned_count).toBe(1)
      expect(result.coverage.matched_total).toBe(37)

      const count = queries.find((query) => statementKind(query.sql) === 'matched_total')
      expect(count, 'a truncated window must count what it left behind').toBeDefined()
      // Bounded: Postgres stops at the ceiling rather than counting a whole mailbox.
      expect(count!.parameters).toContain(EMAIL_COVERAGE_MATCH_CEILING)
      // Same predicate as the page it describes, in the same transaction.
      expect(count!.parameters).toContain('contactb81101e4@example.invalid')
      expect(count!.sql).toContain('em.deleted_at IS NULL')
    } finally {
      await db.destroy()
    }
  })

  it.each([['a person', [{ email: 'contactb81101e4@example.invalid' }], 1], ['the whole mailbox', [], 0]] as const)(
    'delivers a finished page of %s when its rest cannot be counted, and says so', async (_whose, participants, asked) => {
    const mail = (id: string) => ({ id, thread_id: id, subject: 'Offer', from_email_norm: 'contactb81101e4@example.invalid', direction: 'inbound', effective_at: new Date('2026-07-29T14:00:33.000Z') })
    const { db, queries } = recordingDb(async query => {
      const kind = statementKind(query.sql)
      if (kind === 'matched_total') throw new Error('canceling statement due to statement timeout')
      return kind === 'sender_recency' || kind === 'mailbox_recency' || query.sql.includes('recency_page_source AS MATERIALIZED') ? [mail(MESSAGE_A), mail(THREAD_B)] : undefined as never
    })
    try {
      const result = await new EmailRetrievalGatewayService(db).senderRecency({ tenantId: TENANT, userId: USER, participants: [...participants], count: 1 })
      expect(result.messages.map(message => message.ref)).toEqual([`email_message:${MESSAGE_A}`])
      expect(result.coverage).toMatchObject({ returned_count: 1, matched_total: 1, has_more: true, continuation: { cursor: { id: MESSAGE_A } } })
      expect(result.limitations.join(' ')).toContain('How many follow was not counted.')
      // No index knows how many mails of a whole mailbox pass the filters, so nobody asks.
      expect(queries.filter(query => statementKind(query.sql) === 'matched_total')).toHaveLength(asked)
    } finally { await db.destroy() }
  })

  it('reports a truncated window as not exhausted and offers a keyset cursor', async () => {
    const effectiveAt = new Date('2026-07-29T14:00:33.000Z')
    const { db, queries } = resolvingDb([
      {
        id: MESSAGE_A,
        thread_id: THREAD_A,
        subject: 'Angebot',
        from_email_norm: 'contactb81101e4@example.invalid',
        direction: 'inbound',
        effective_at: effectiveAt,
      },
      {
        id: THREAD_B,
        thread_id: THREAD_B,
        subject: 'Rueckfrage',
        from_email_norm: 'contactb81101e4@example.invalid',
        direction: 'inbound',
        effective_at: new Date('2026-07-13T08:11:06.000Z'),
      },
    ], 2, [{ id: MESSAGE_A, gate_state: 'done', gate_decision: 'drop' }])
    const service = new EmailRetrievalGatewayService(db)

    try {
      const result = await service.senderRecency({
        tenantId: TENANT,
        userId: USER,
        participants: [{ name: 'Erika Muster' }],
        count: 1,
      })

      expect(result.messages).toHaveLength(1)
      expect(result.messages[0]?.effective_at).toBe(effectiveAt.toISOString())
      expect(result.messages[0]?.ref).toBe(`email_message:${MESSAGE_A}`)
      expect(result.messages[0]?.mail_labels).toEqual(['drop'])
      expect(result.coverage.has_more).toBe(true)
      expect(result.coverage.predicate_exhausted).toBe(false)
      // A truncated window cannot carry a negative claim, however well ordered it is.
      expect(result.coverage.negative_claims_allowed).toBe(false)
      expect(result.coverage.continuation.cursor).toEqual({
        effective_at: effectiveAt.toISOString(),
        id: MESSAGE_A,
      })

      // `id` is the last ORDER BY key, which is what makes the (effective_at, id) cursor sound.
      const read = queries.find((query) => statementKind(query.sql) === 'sender_recency')
      expect(read?.sql).toContain('DESC, em.id DESC')
      const labelRead = queries.find(query => statementKind(query.sql) === 'mail_labels')
      expect(labelRead?.parameters).toEqual([TENANT, [MESSAGE_A]])
    } finally {
      await db.destroy()
    }
  })

  it('reads no messages at all when the identity did not resolve', async () => {
    const { db, kinds } = scriptedDb()
    const service = new EmailRetrievalGatewayService(db)

    try {
      const result = await service.senderRecency({
        tenantId: TENANT,
        userId: USER,
        participants: [{ name: 'Nobody Here' }],
      })

      expect(result.status).toBe('insufficient')
      expect(result.resolution.outcome).toBe('unresolved')
      expect(result.coverage.negative_claims_allowed).toBe(false)
      expect(kinds()).not.toContain('sender_recency')
      expect(result.limitations.join(' ')).toContain('did not resolve')
    } finally {
      await db.destroy()
    }
  })

  it('keeps the read on the centralized email search statement timeout', async () => {
    const { db, queries } = resolvingDb([])
    vi.stubEnv('EMAIL_MESSAGE_SEARCH_STATEMENT_TIMEOUT_MS', '41000')
    const service = new EmailRetrievalGatewayService(db)

    try {
      await service.senderRecency({
        tenantId: TENANT,
        userId: USER,
        participants: [{ name: 'Erika Muster' }],
      })
      const statementTimeout = queries.find((query) => query.sql.includes('set_config'))
      expect(statementTimeout?.parameters).toContain('41000')
    } finally {
      await db.destroy()
      vi.unstubAllEnvs()
    }
  })

  it('stops on an already-aborted signal without issuing a statement', async () => {
    const { db, queries } = resolvingDb([])
    const service = new EmailRetrievalGatewayService(db)
    const controller = new AbortController()
    controller.abort()

    try {
      await expect(
        service.senderRecency({
          tenantId: TENANT,
          userId: USER,
          participants: [{ name: 'Erika Muster' }],
          signal: controller.signal,
        })
      ).rejects.toThrow()
      expect(queries).toHaveLength(0)
    } finally {
      await db.destroy()
    }
  })

  it('rejects a selector that names neither a person nor an address', async () => {
    const { db } = scriptedDb()
    const service = new EmailRetrievalGatewayService(db)

    try {
      await expect(
        service.senderRecency({ tenantId: TENANT, userId: USER, participants: [{}] })
      ).rejects.toThrow(/name or email/)
    } finally {
      await db.destroy()
    }
  })
})

describe('email.participant_thread_recency', () => {
  const resolvingDb = (threadRows: unknown[], replyRows: unknown[] = []) =>
    scriptedDb((kind) => {
      if (kind === 'person_lookup') {
        return [
          contactRow(PERSON_A, 'Erika', 'Muster', {
            email: 'contactb81101e4@example.invalid',
          }),
        ]
      }
      if (kind === 'thread_recency') return threadRows
      if (kind === 'thread_reply_state') return replyRows
      return []
    })

  it('returns one row per thread even when the address holds several roles in it', async () => {
    const { db, queries } = resolvingDb([
      {
        id: THREAD_A,
        subject_norm: 'Angebot',
        last_message_at: new Date('2026-07-30T07:29:48.000Z'),
        message_count: 6,
        participant_roles: ['cc', 'direct_recipient', 'sender'],
        participant_message_count: 4,
      },
    ])
    const service = new EmailRetrievalGatewayService(db)

    try {
      const result = await service.participantThreadRecency({
        tenantId: TENANT,
        userId: USER,
        participants: [{ name: 'Erika Muster' }],
        count: 3,
      })

      expect(result.threads).toHaveLength(1)
      expect(result.threads[0]?.ref).toBe(`email_thread:${THREAD_A}`)
      expect(result.threads[0]?.participant_roles).toEqual(['cc', 'direct_recipient', 'sender'])

      // The aggregate runs before ORDER BY/LIMIT, so the window and has_more count threads and not
      // participant rows. Joining without it returned the same thread twice inside one LIMIT 3.
      const read = queries.find((query) => statementKind(query.sql) === 'thread_recency')
      expect(read?.sql).toContain('GROUP BY t.id')
      expect(read?.sql).toContain('array_agg(DISTINCT tp.role)')
      // thread_participant carries no tenant column, so the tenant predicate lives on the join.
      expect(read?.sql).toContain('t.tenant_id')
      // A stored link alone, for example to the owner's own address, must not select a thread.
      expect(read?.sql).toContain('tp.email_norm = ANY')
      expect(read?.sql).not.toContain('tp.contact_id')
    } finally {
      await db.destroy()
    }
  })

  it('does not call a thread with no outbound message unreplied', async () => {
    const { db } = resolvingDb(
      [
        {
          id: THREAD_A,
          subject_norm: 'Angebot',
          last_message_at: new Date('2026-07-30T07:29:48.000Z'),
          message_count: 2,
          participant_roles: ['sender'],
          participant_message_count: 2,
        },
      ],
      [{ thread_id: THREAD_A, last_outbound_at: null, last_from_person_at: new Date() }]
    )
    const service = new EmailRetrievalGatewayService(db)

    try {
      const result = await service.participantThreadRecency({
        tenantId: TENANT,
        userId: USER,
        participants: [{ name: 'Erika Muster' }],
        includeReplyState: true,
      })

      expect(result.threads[0]?.reply_state?.replied).toBeNull()
    } finally {
      await db.destroy()
    }
  })

  it('reads a reply as a reply only when it lands after the outbound message', async () => {
    const { db } = resolvingDb(
      [
        {
          id: THREAD_A,
          subject_norm: 'Angebot',
          last_message_at: new Date('2026-07-30T07:29:48.000Z'),
          message_count: 3,
          participant_roles: ['sender'],
          participant_message_count: 2,
        },
      ],
      [
        {
          thread_id: THREAD_A,
          last_outbound_at: new Date('2026-07-29T10:00:00.000Z'),
          last_from_person_at: new Date('2026-07-30T07:29:48.000Z'),
        },
      ]
    )
    const service = new EmailRetrievalGatewayService(db)

    try {
      const result = await service.participantThreadRecency({
        tenantId: TENANT,
        userId: USER,
        participants: [{ name: 'Erika Muster' }],
        includeReplyState: true,
      })

      expect(result.threads[0]?.reply_state?.replied).toBe(true)
    } finally {
      await db.destroy()
    }
  })

  it('rejects a thread reference that is not a usable thread ref', async () => {
    const { db } = resolvingDb([])
    const service = new EmailRetrievalGatewayService(db)

    try {
      await expect(
        service.participantThreadRecency({
          tenantId: TENANT,
          userId: USER,
          participants: [{ name: 'Erika Muster' }],
          threadRef: 'email_thread:not-a-uuid',
        })
      ).rejects.toThrow(/email_thread/)
    } finally {
      await db.destroy()
    }
  })
})

describe('email read transaction settings', () => {
  const emptyCoverage = {
    getCoverageSnapshot: async () => ({
      schema: 'sara.email-intelligence.coverage.v1' as const,
      available: true as const,
      measurement_status: 'measured' as const,
      message_count: 0,
      rspamd_scanned_count: 0,
      gate_completed_count: 0,
      semantic_completed_count: 0,
      prepared_signal_count: 0,
      configured_mailbox_count: 0,
      active_owned_reply_identity_count: 0,
      unavailable_reason: null,
    }),
  }

  /**
   * The transaction head owns only the statement timeout. `plan_cache_mode` is
   * scoped to the one traffic-address read, so a read transaction must not carry it; carrying it
   * for the whole transaction made every statement of every email read plan anew (#0701/#0702 was
   * only ever about that one `DISTINCT ... LIMIT` address read).
   */
  const settingsBefore = (queries: CompiledQuery[], readFragment: string) => {
    const settingsIndex = queries.findIndex((query) => query.sql.includes('set_config'))
    expect(settingsIndex).toBeGreaterThanOrEqual(0)
    expect(queries[settingsIndex]!.sql).toContain('statement_timeout')
    expect(queries[settingsIndex]!.sql).not.toContain('plan_cache_mode')
    const readIndex = queries.findIndex((query) => query.sql.includes(readFragment))
    expect(readIndex).toBeGreaterThan(settingsIndex)
  }

  const resolvingDb = () =>
    scriptedDb((kind) =>
      kind === 'person_lookup'
        ? [
            contactRow(PERSON_A, 'Erika', 'Muster', {
              email: 'contactb81101e4@example.invalid',
            }),
          ]
        : []
    )

  it('keeps the plan-cache setting out of the ranked-search transaction head', async () => {
    const { db, queries } = recordingDb()
    const service = new EmailRetrievalGatewayService(db, emptyCoverage)

    try {
      await service.search({
        tenantId: TENANT,
        mailboxScope: OWNER_SCOPE,
        queryTerms: ['project inquiry'],
      })
      settingsBefore(queries, 'sara_email_sparse_candidate_page_lookup')
    } finally {
      await db.destroy()
    }
  })

  it('keeps the plan-cache setting out of the identity-resolution transaction head', async () => {
    const { db, queries } = resolvingDb()
    const service = new EmailRetrievalGatewayService(db)

    try {
      await service.resolveEmailIdentities({
        tenantId: TENANT,
        mailboxScope: OWNER_SCOPE,
        participants: [{ name: 'Erika Muster' }],
      })
      settingsBefore(queries, 'FROM public.contact')
    } finally {
      await db.destroy()
    }
  })

  it('keeps the plan-cache setting out of the sender-recency transaction head', async () => {
    const { db, queries } = resolvingDb()
    const service = new EmailRetrievalGatewayService(db)

    try {
      await service.senderRecency({
        tenantId: TENANT,
        userId: USER,
        participants: [{ name: 'Erika Muster' }],
      })
      settingsBefore(queries, 'FROM public.email_message em')
    } finally {
      await db.destroy()
    }
  })

  it('keeps the plan-cache setting out of the participant-thread transaction head', async () => {
    const { db, queries } = resolvingDb()
    const service = new EmailRetrievalGatewayService(db)

    try {
      await service.participantThreadRecency({
        tenantId: TENANT,
        userId: USER,
        participants: [{ name: 'Erika Muster' }],
      })
      settingsBefore(queries, 'array_agg(DISTINCT tp.role)')
    } finally {
      await db.destroy()
    }
  })
})

describe('exact email evidence backing reread', () => {
  const messageId = 'fd6e6b73-3249-4686-be24-b5d165e3322b'
  const messageRef = `email_message:${messageId}`
  const revision = '2026-07-29T14:00:00.000Z'

  it.each(['body_clean_text', 'body_text'])(
    'preserves exact %s bytes and computes the hash under current authority',
    async (field) => {
      const body = '  An exact ünicode body.\n\n'
      const { db, queries } = scriptedDb((kind) =>
        kind === 'message_detail'
          ? [
              {
                id: messageId,
                body_clean_text: field === 'body_clean_text' ? body : null,
                body_text: field === 'body_text' ? body : 'unused',
                updated_at: revision,
                source_provider: 'google',
                source_account_id: ACCOUNT_A,
                source_object_id: 'provider-message',
              },
            ]
          : []
      )
      try {
        const result = await new EmailRetrievalGatewayService(db).readMessageEvidenceBacking({
          tenantId: TENANT,
          userId: USER,
          messageRef,
        })
        expect(result).toEqual({
          bytes: new TextEncoder().encode(body),
          revision: createHash('sha256').update(JSON.stringify({source: field, body})).digest('hex'),
          contentHash: createHash('sha256').update(body).digest('hex'),
          sourceScope: `${messageRef}:google:${ACCOUNT_A}:provider-message`,
        })
        const read = queries.find((query) => query.sql.includes('em.body_clean_text'))!
        expect(read.sql).toContain('em.tenant_id =')
        expect(read.sql).toContain('"ia"."status" = \'active\'')
        expect(read.sql).toContain('ia.user_id = em.user_id')
        expect(read.sql).toContain('mr.no_ai_usage = TRUE OR mr.deleted_at IS NOT NULL')
        expect(read.parameters).toEqual(
          expect.arrayContaining([TENANT, USER, messageId, ACCOUNT_A])
        )
        expect(queries.some((query) => /\b(?:INSERT|UPDATE|DELETE)\b/.test(query.sql))).toBe(false)
      } finally {
        await db.destroy()
      }
    }
  )

  it('returns unavailable without exposing or repairing an unreadable message', async () => {
    const { db, queries } = scriptedDb()
    try {
      expect(
        await new EmailRetrievalGatewayService(db).readMessageEvidenceBacking({
          tenantId: TENANT,
          userId: USER,
          messageRef,
        })
      ).toBeNull()
      expect(queries.some((query) => /\b(?:INSERT|UPDATE|DELETE)\b/.test(query.sql))).toBe(false)
    } finally {
      await db.destroy()
    }
  })
})

describe('email.message_detail', () => {
  const MESSAGE = 'fd6e6b73-3249-4686-be24-b5d165e3322b'
  const ref = `email_message:${MESSAGE}`
  const cursorSecret = async () => 'email-detail-cursor-test-secret-long-enough'

  const detailDb = (row: Record<string, unknown> | null, labelFacts: Record<string, unknown> = {}) =>
    scriptedDb(kind => {
      if (!row) return []
      if (kind === 'message_detail') return [row]
      if (kind === 'message_attachments') return [{ message_id: row.id, inline_count: '0', attachments: [] }]
      if (kind === 'mail_labels') return [{ id: row.id, ...labelFacts }]
      return []
    })

  const messageRow = (overrides: Record<string, unknown> = {}) => ({
    id: MESSAGE,
    thread_id: '47b7ae33-4313-43e4-877d-05383f1adfab',
    subject: 'Angebot',
    from_email_norm: 'contactb81101e4@example.invalid',
    direction: 'inbound',
    body_clean_text: 'Wir brauchen das Angebot bis Freitag.',
    snippet: 'Wir brauchen das Angebot',
    quoted_text_removed: false,
    effective_at: '2026-07-29T14:00:00.000Z',
    ...overrides,
  })

  const detailService = (db: Kysely<Database>) =>
    new EmailRetrievalGatewayService(db, undefined, cursorSecret)

  it.each([
    {name: 'exact clean text', fields: {body_clean_text: '  Exact ünicode.\n', body_text: 'other'},
      source: 'body_clean_text', expected: '  Exact ünicode.\n', quoted: true},
    {name: 'nonempty plain after blank clean', fields: {body_clean_text: ' \n', body_text: '  Plain ünicode.\n'},
      source: 'body_text', expected: '  Plain ünicode.\n', quoted: false},
    {name: 'HTML-only after NULL clean/plain', fields: {body_clean_text: null, body_text: null,
      body_html: '<style>hidden-style</style><p>Hello &amp; &#252;.</p><script>hidden-script</script><blockquote>Earlier words</blockquote><p>Best regards</p>'},
      source: 'body_html', expected: 'Hello & ü.\n  Earlier words  Best regards', quoted: false},
    {name: 'HTML after whitespace clean/plain', fields: {body_clean_text: '\t', body_text: ' \n',
      body_html: '<p>Readable HTML</p>'}, source: 'body_html', expected: 'Readable HTML', quoted: false},
    {name: 'snippet after HTML without usable text', fields: {body_clean_text: '', body_text: null,
      body_html: '<script>hidden</script><p>&nbsp;</p>', snippet: 'Partial extract'},
      source: 'snippet', expected: 'Partial extract', quoted: false},
    {name: 'no usable checked text', fields: {body_clean_text: null, body_text: ' ',
      body_html: '<style>hidden</style><p>&nbsp;</p>', snippet: '\n'},
      source: 'none', expected: null, quoted: false},
  ])('keeps detail, disclosure and backing in agreement for $name', async ({fields, source, expected, quoted}) => {
    let readable = true
    const row = messageRow({body_html: '<p>Unselected HTML</p>', snippet: 'unselected snippet',
      quoted_text_removed: true, updated_at: '2026-10-18T20:00:00.000Z', source_revision: 'message-v1',
      source_provider: 'google', source_account_id: ACCOUNT_A, source_object_id: 'synthetic-source', ...fields})
    const {db, queries} = scriptedDb(kind => kind === 'message_detail' ? readable ? [row] : []
      : kind === 'message_attachments' ? [{attachments: [], inline_count: 0,
        graph_revision: 'graph-v1', source_revision: createHash('sha256').update('[]').digest('hex')}] : [])
    const service = detailService(db)
    const input = {tenantId: TENANT, userId: USER, messageRef: ref}
    try {
      const detail = await service.messageDetail(input)
      expect(detail.message).toMatchObject({body_source: source, body_preview: expected,
        quoted_text_removed: quoted, body_truncated: false, body_chars: Array.from(expected ?? '').length})
      expect(detail.status).toBe(source === 'none' || source === 'snippet' ? 'partial' : 'success')
      expect(detail.continuation_token).toBeNull()
      if (source === 'none') expect(detail.limitations.join(' ')).toContain('does not establish absence')
      const backing = await service.readMessageEvidenceBacking(input)
      if (source === 'none' || source === 'snippet') expect(backing).toBeNull()
      else {
        expect(new TextDecoder().decode(backing!.bytes)).toBe(expected)
        expect(backing!.contentHash).toBe(createHash('sha256').update(expected!).digest('hex'))
        expect(backing!.revision).toMatch(/^[a-f0-9]{64}$/)
        expect(backing!.sourceScope).toBe(`${ref}:google:${ACCOUNT_A}:synthetic-source`)
      }
      if (expected) {
        const snapshot = await service.readMessageDetailDisclosureSnapshot({...input, issued: {...detail.message}})
        expect(snapshot).toMatchObject({body_source: source, source_revision: 'message-v1',
          content_revision: detail.disclosure_receipt!.content_revision,
          original_body_authority: source === 'snippet' ? 'snippet_only' : source === 'body_html'
            ? 'stored_rendered_html' : source === 'body_text' ? 'stored_plain_text' : 'stored_cleaned_text'})
        expect(await service.readMessageDetailDisclosureSnapshot({...input,
          issued: {...detail.message, body_preview: 'Forged body text'}})).toBeNull()
        expect(await service.readMessageDetailDisclosureSnapshot({...input,
          issued: {...detail.message, body_source: 'none'}})).toBeNull()
        readable = false
        expect(await service.readMessageDetailDisclosureSnapshot({...input, issued: {...detail.message}})).toBeNull()
        expect(await service.readMessageEvidenceBacking(input)).toBeNull()
      }
      const read = queries.find(query => statementKind(query.sql) === 'message_detail')!
      expect(read.sql).toContain('em.body_text')
      expect(read.sql).toContain('em.body_html')
      expect(read.sql).toContain('em.tenant_id =')
      expect(read.sql).toContain('mr.no_ai_usage = TRUE OR mr.deleted_at IS NOT NULL')
      expect(read.parameters).toEqual(expect.arrayContaining([TENANT, USER, MESSAGE, ACCOUNT_A]))
      expect(queries.some(query => /\b(?:INSERT|UPDATE|DELETE)\b/.test(query.sql))).toBe(false)
    } finally { await db.destroy() }
  })

  it('merges the measured seven small body pages without dropping Unicode text or repeating source reads', async () => {
    const full = 'ü'.repeat(12_010) + '😀'
    const {db, queries} = detailDb(messageRow({body_clean_text: full}))
    try {
      const result = await detailService(db).messageDetail({tenantId: TENANT, userId: USER, messageRef: ref})
      expect(result.message).toMatchObject({body_preview: full, body_chars: 12_011, body_truncated: false})
      expect(result.continuation_token).toBeNull()
      expect(queries.filter(query => statementKind(query.sql) === 'message_detail')).toHaveLength(1)
    } finally { await db.destroy() }
  })

  it('preserves retained source attachment truth separately from empty local descriptors', async () => {
    const parent = { source_provider: 'microsoft', raw: { hasAttachments: true, id: 'PRIVATE_PROVIDER_ID' },
      has_attachments: false }
    const { db, queries } = detailDb(messageRow({ ...parent, subject: 'Synthetic attachment declaration',
      from_email_norm: 'sender@example.com', source_declared_attachment_presence: 'present' }))
    try {
      const result = await detailService(db).messageDetail({ tenantId: TENANT, userId: USER, messageRef: ref })
      expect(result.message).toMatchObject({ source_declared_attachment_presence: 'present',
        attachment_acquisition_status: 'unknown', attachments: [], attachments_has_more: false })
      expect(result.limitations.join(' ')).toContain('not a fresh provider check')
      expect(result.limitations.join(' ')).toContain('count, filenames, current availability and acquisition completeness remain unknown')
      expect(JSON.stringify(result)).not.toMatch(/PRIVATE_PROVIDER_ID|hasAttachments|"raw"/)
      const query = queries.find(query => statementKind(query.sql) === 'message_detail')!
      expect(query.sql).toContain("em.source_provider = 'microsoft'")
      expect(query.sql).toContain("em.raw->'hasAttachments' = 'true'::jsonb")
      expect(query.sql).toContain('em.deleted_at IS NULL')
      expect(query.sql).toContain('mr.no_ai_usage = TRUE OR mr.deleted_at IS NOT NULL')
    } finally { await db.destroy() }
  })

  it('rejects a detail continuation when the retained parent attachment declaration changes', async () => {
    let presence = 'unknown'
    const { db } = scriptedDb(kind => kind === 'message_detail' ? [messageRow({
      subject: 'Synthetic attachment declaration', from_email_norm: 'sender@example.com',
      body_clean_text: 'x'.repeat(EMAIL_MESSAGE_DETAIL_BODY_CHARS + 1),
      source_declared_attachment_presence: presence,
    })] : [])
    try {
      const service = detailService(db)
      const first = await service.messageDetail({ tenantId: TENANT, userId: USER, messageRef: ref })
      expect(first.continuation_token).toBeTruthy()
      presence = 'present'
      await expect(service.messageDetail({ tenantId: TENANT, userId: USER, messageRef: ref,
        continuationToken: first.continuation_token! })).rejects.toThrow(/stored message changed/)
    } finally { await db.destroy() }
  })

  it('projects attachment metadata and the asset bridge without attachment bytes or text', async () => {
    const attachmentId = '00000000-0000-4000-8000-000000000021'
    const assetId = '00000000-0000-4000-8000-000000000022'
    const versionId = '00000000-0000-4000-8000-000000000023'
    const { db, queries } = scriptedDb((kind) =>
      kind === 'message_detail'
        ? [messageRow({ has_attachments: false })]
        : kind === 'message_attachments'
          ? [
              {
                inline_count: '2',
                attachments: [
                  {
                    id: attachmentId,
                    filename: 'offer.pdf',
                    mime_type: 'application/pdf',
                    size_bytes: 120,
                    dam_ingest_status: 'ready',
                    asset_id: assetId,
                    asset_version_id: versionId,
                    has_extracted_text: true,
                    raw: 'DO NOT RETURN',
                    text_plain: 'DO NOT RETURN',
                  },
                ],
              },
            ]
          : []
    )
    try {
      const result = await detailService(db).messageDetail({
        tenantId: TENANT,
        userId: USER,
        messageRef: ref,
      })
      expect(result.message?.attachments).toEqual([
        {
          ref: `email_attachment:${attachmentId}`,
          filename: 'offer.pdf',
          mime_type: 'application/pdf',
          size_bytes: 120,
          dam_ingest_status: 'ready',
          asset_id: assetId,
          asset_version_id: versionId,
          asset_ref: `asset:${assetId}`,
          has_extracted_text: true,
        },
      ])
      const attachmentSql = queries.find(query => query.sql.includes('WITH message_attachments AS'))!.sql
      expect(attachmentSql).toContain('a.id AS readable_asset_id')
      expect(attachmentSql).toContain('av.id = ea.asset_version_id AND av.asset_id = ea.readable_asset_id')
      expect(attachmentSql).toContain('av.deleted_at AS version_deleted_at, av.status AS version_status')
      expect(attachmentSql).toContain("ea.version_deleted_at IS NULL AND ea.version_status <> 'deleted'")
      expect(attachmentSql).toContain('THEN ea.readable_version_id END AS asset_version_id')
      expect(attachmentSql).toContain('ea.asset_id, ea.asset_version_id, ea.has_extracted_text')
      expect(attachmentSql).toContain('asset_id, asset_version_id, has_extracted_text')
      expect(attachmentSql).toContain("vr.no_ai_usage = TRUE OR vr.deleted_at IS NOT NULL")
      expect(result.message?.inline_attachments_excluded_count).toBe(2)
      expect(result.message?.attachments_has_more).toBe(false)
      expect(JSON.stringify(result)).not.toContain('DO NOT RETURN')
      expect(result.limitations.join(' ')).toContain('2 inline')
      expect(result.limitations.join(' ')).toContain(
        'Attachment bytes and extracted text were not returned'
      )
    } finally {
      await db.destroy()
    }
  })

  it('offers a continuation when the attachment page is capped and the body fits', async () => {
    const attachments = Array.from({ length: 21 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
      filename: `file-${i}.pdf`,
      mime_type: 'application/pdf',
      size_bytes: null,
      dam_ingest_status: 'pending',
      asset_id: null,
      has_extracted_text: false,
    }))
    const { db } = scriptedDb((kind) =>
      kind === 'message_detail'
        ? [messageRow()]
        : kind === 'message_attachments'
          ? [{ inline_count: '0', attachments, source_revision: 'c'.repeat(64) }]
          : []
    )
    try {
      const result = await detailService(db).messageDetail({
        tenantId: TENANT,
        userId: USER,
        messageRef: ref,
      })
      expect(result.status).toBe('partial')
      expect(result.message?.body_truncated).toBe(false)
      expect(result.message?.attachments).toHaveLength(20)
      expect(result.message?.attachments_has_more).toBe(true)
      expect(result.message?.attachments[0]).toMatchObject({
        dam_ingest_status: 'pending',
        asset_id: null,
        asset_ref: null,
        asset_version_id: null,
        has_extracted_text: false,
      })
      expect(result.continuation_token).toEqual(expect.any(String))
      expect(result.limitations.join(' ')).toContain('reachable with the returned email_cursor')
    } finally {
      await db.destroy()
    }
  })

  it('rejects a continuation when only the paired attachment version changes', async () => {
    const attachments = Array.from({ length: 21 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
      filename: `file-${i}.pdf`,
      mime_type: 'application/pdf',
      size_bytes: null,
      dam_ingest_status: 'pending',
      asset_id: '99999999-9999-4999-8999-999999999999',
      asset_version_id: '77777777-7777-4777-8777-777777777777',
      has_extracted_text: false,
    }))
    let attachmentRead = 0
    const { db } = scriptedDb((kind) =>
      kind === 'message_detail'
        ? [messageRow()]
        : kind === 'message_attachments'
          ? [
              {
                inline_count: '0',
                attachments: attachmentRead++ === 0 ? attachments : attachments.map(attachment => ({
                  ...attachment, asset_version_id: '88888888-8888-4888-8888-888888888888',
                })),
              },
            ]
          : []
    )
    const service = detailService(db)

    try {
      const first = await service.messageDetail({ tenantId: TENANT, userId: USER, messageRef: ref })
      await expect(
        service.messageDetail({
          tenantId: TENANT,
          userId: USER,
          messageRef: ref,
          continuationToken: first.continuation_token!,
        })
      ).rejects.toThrow(/visible attachment metadata changed/)
    } finally {
      await db.destroy()
    }
  })

  it('does not query detail sidecars when the parent message is unreadable', async () => {
    const { db, kinds } = detailDb(null)
    try {
      const result = await detailService(db).messageDetail({
        tenantId: TENANT,
        userId: USER,
        messageRef: ref,
      })
      expect(result.message).toBeNull()
      expect(kinds()).not.toContain('message_attachments')
      expect(kinds()).not.toContain('mail_labels')
      expect(kinds()).not.toContain('message_pipeline')
    } finally {
      await db.destroy()
    }
  })

  it('binds issued pipeline results to the current disclosure and still accepts older detail receipts', async () => {
    const row = messageRow({ body_html: '<p>Payment is due.</p>', source_revision: 'message-v1' })
    const verdict = {
      admission: 'relevant', admission_reason: 'Payment is due', decided_stage: 3,
      kind: 'existing_business', deal_direction: 'no_deal', offer_label: null, offer_confidence: null,
      intent: {
        kind: 'existing_business', deal_direction: 'no_deal', is_inquiry: false, inquiry_confidence: 0.94,
        intent: 'other', probability: 0.95, importance_override: null, status: 'complete',
      },
    }
    const fact = {
      kind: 'invoice', amount_minor: 2145, currency: 'EUR', due_at: '2026-12-08',
      counterparty: null, reference: 'TEST-938',
    }
    let current = { id: MESSAGE, pipeline_verdict: verdict, payment_facts: [fact] }
    const { db } = scriptedDb(kind => {
      if (kind === 'message_detail') return [row]
      if (kind === 'message_attachments') return [{ message_id: MESSAGE, inline_count: 0, attachments: [], graph_revision: 'graph-v1' }]
      if (kind === 'message_pipeline') return [current]
      return []
    })
    const service = detailService(db)
    const input = { tenantId: TENANT, userId: USER, messageRef: ref }
    try {
      const { message } = await service.messageDetail(input)
      expect(message).toMatchObject({ pipeline_verdict: verdict, payment_facts: [fact] })
      const issued = { ...message }
      const check = (receipt: Record<string, unknown>) => service.readMessageDetailDisclosureSnapshot({ ...input, issued: receipt })
      await expect(check(issued)).resolves.toMatchObject({ pipeline_verdict: verdict, payment_facts: [fact] })
      await expect(check({ ...issued, pipeline_verdict: { ...verdict, admission: 'noise' } })).resolves.toBeNull()
      current = { ...current, payment_facts: [{ ...fact, due_at: '2026-12-09' }] }
      await expect(check(issued)).resolves.toBeNull()
      const { pipeline_verdict, payment_facts, ...legacy } = issued
      await expect(check(legacy)).resolves.toMatchObject({ role: 'email_detail_disclosure' })
    } finally {
      await db.destroy()
    }
  })

  it('serves the cleaned body text for a known message', async () => {
    const { db } = detailDb(messageRow())
    const service = detailService(db)

    try {
      const result = await service.messageDetail({
        tenantId: TENANT,
        userId: USER,
        messageRef: ref,
      })

      expect(result.status).toBe('success')
      expect(result.message?.body_preview).toBe('Wir brauchen das Angebot bis Freitag.')
      expect(result.message?.body_source).toBe('body_clean_text')
      expect(result.message?.body_truncated).toBe(false)
      expect(result.message?.body_chars).toBe('Wir brauchen das Angebot bis Freitag.'.length)
      expect(result.message?.ref).toBe(ref)
    } finally {
      await db.destroy()
    }
  })

  it('marks the first page of a long body partial and exposes its exact served range', async () => {
    // A cut marker without the range and a real next step still lets the caller treat the prefix as
    // the whole message. This page states both where it stopped and that unread text remains.
    const long = 'x'.repeat(EMAIL_MESSAGE_DETAIL_BODY_CHARS + 500)
    const { db } = detailDb(messageRow({ body_clean_text: long }))
    const service = detailService(db)

    try {
      const result = await service.messageDetail({
        tenantId: TENANT,
        userId: USER,
        messageRef: ref,
      })

      expect(result.status).toBe('partial')
      expect(result.message?.body_preview).toHaveLength(EMAIL_MESSAGE_DETAIL_BODY_CHARS)
      expect(result.message?.body_truncated).toBe(true)
      expect(result.message?.body_chars).toBe(EMAIL_MESSAGE_DETAIL_BODY_CHARS)
      expect(result.continuation_token).toEqual(expect.any(String))
      expect(result.limitations.join(' ')).toContain(
        `characters 1-${EMAIL_MESSAGE_DETAIL_BODY_CHARS} of ${EMAIL_MESSAGE_DETAIL_BODY_CHARS + 500}`
      )
    } finally {
      await db.destroy()
    }
  })

  it.each(['body_clean_text', 'body_html'] as const)('continues %s with the issued token and marks the terminal tail partial', async (field) => {
    const remainder = 500
    const long = 'a'.repeat(EMAIL_MESSAGE_DETAIL_BODY_CHARS) + 'b'.repeat(remainder)
    const { db } = detailDb(messageRow({body_clean_text: field === 'body_clean_text' ? long : null,
      body_html: field === 'body_html' ? `<p>${long}</p>` : null}),
      { folder_role: 'spam', gate_state: 'done', gate_decision: 'quarantine' })
    const service = detailService(db)

    try {
      const first = await service.messageDetail({ tenantId: TENANT, userId: USER, messageRef: ref })
      const result = await service.messageDetail({
        tenantId: TENANT,
        userId: USER,
        messageRef: ref,
        continuationToken: first.continuation_token!,
      })

      expect(result.status).toBe('partial')
      expect(first.message?.mail_labels).toEqual(['spam', 'quarantine'])
      expect(result.message?.mail_labels).toEqual(first.message?.mail_labels)
      expect(result.message?.body_preview).toBe('b'.repeat(remainder))
      expect(result.message?.body_truncated).toBe(false)
      expect(result.message?.body_chars).toBe(remainder)
      expect(result.continuation_token).toBeNull()
      expect(result.limitations.join(' ')).toContain(
        `characters ${EMAIL_MESSAGE_DETAIL_BODY_CHARS + 1}-${EMAIL_MESSAGE_DETAIL_BODY_CHARS + remainder} of ${EMAIL_MESSAGE_DETAIL_BODY_CHARS + remainder}`
      )
    } finally {
      await db.destroy()
    }
  })

  it('accepts an already-issued body-only email cursor', async () => {
    const long = 'a'.repeat(EMAIL_MESSAGE_DETAIL_BODY_CHARS) + 'b'.repeat(500)
    const { db } = detailDb(messageRow({ body_clean_text: long }))
    const service = detailService(db)

    try {
      const first = await service.messageDetail({ tenantId: TENANT, userId: USER, messageRef: ref })
      const [encoded] = first.continuation_token!.split('.')
      const payload = JSON.parse(Buffer.from(encoded!, 'base64url').toString('utf8')) as Record<
        string,
        unknown
      >
      delete payload.a
      delete payload.g
      const legacyBody = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
      const legacySignature = createHmac('sha256', await cursorSecret())
        .update(legacyBody)
        .digest('base64url')
      const legacyToken = `${legacyBody}.${legacySignature}`

      const result = await service.messageDetail({
        tenantId: TENANT,
        userId: USER,
        messageRef: ref,
        continuationToken: legacyToken,
      })

      expect(result.message?.body_preview).toBe('b'.repeat(500))
      expect(result.message?.body_truncated).toBe(false)
      expect(result.continuation_token).toBeNull()
    } finally {
      await db.destroy()
    }
  })

  it('rejects an edited offset instead of treating a caller-constructed position as authoritative', async () => {
    const long = 'a'.repeat(EMAIL_MESSAGE_DETAIL_BODY_CHARS) + 'b'.repeat(500)
    const { db } = detailDb(messageRow({ body_clean_text: long }))
    const service = detailService(db)

    try {
      const first = await service.messageDetail({ tenantId: TENANT, userId: USER, messageRef: ref })
      const [body, signature] = first.continuation_token!.split('.')
      const payload = JSON.parse(Buffer.from(body!, 'base64url').toString('utf8')) as {
        o: number
      }
      payload.o = 4_000
      const edited = `${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}.${signature}`

      await expect(
        service.messageDetail({
          tenantId: TENANT,
          userId: USER,
          messageRef: ref,
          continuationToken: edited,
        })
      ).rejects.toThrow(/continuation token this read issued/)
    } finally {
      await db.destroy()
    }
  })

  it.each([
    {
      drift: 'content',
      nextRow: messageRow({
        body_clean_text: 'a'.repeat(EMAIL_MESSAGE_DETAIL_BODY_CHARS) + 'changed'.repeat(100),
      }),
    },
    {
      drift: 'source',
      nextRow: messageRow({
        body_clean_text: null,
        snippet: 'a'.repeat(EMAIL_MESSAGE_DETAIL_BODY_CHARS + 500),
      }),
    },
  ])('rejects $drift drift between detail pages', async ({ nextRow }) => {
    let currentRow = messageRow({
      body_clean_text: 'a'.repeat(EMAIL_MESSAGE_DETAIL_BODY_CHARS + 500),
    })
    const { db } = scriptedDb((kind) => (kind === 'message_detail' ? [currentRow] : []))
    const service = detailService(db)

    try {
      const first = await service.messageDetail({ tenantId: TENANT, userId: USER, messageRef: ref })
      currentRow = nextRow

      await expect(
        service.messageDetail({
          tenantId: TENANT,
          userId: USER,
          messageRef: ref,
          continuationToken: first.continuation_token!,
        })
      ).rejects.toThrow(/stored message changed/)
    } finally {
      await db.destroy()
    }
  })

  it('counts and slices Unicode code points without splitting a surrogate pair', async () => {
    const long = 'a'.repeat(EMAIL_MESSAGE_DETAIL_BODY_CHARS - 1) + '😀' + 'b'.repeat(500)
    const { db } = detailDb(messageRow({ body_clean_text: long }))
    const service = detailService(db)

    try {
      const first = await service.messageDetail({ tenantId: TENANT, userId: USER, messageRef: ref })
      expect(first.message?.body_preview).toBe(
        'a'.repeat(EMAIL_MESSAGE_DETAIL_BODY_CHARS - 1) + '😀'
      )
      expect(Array.from(first.message?.body_preview ?? '')).toHaveLength(
        EMAIL_MESSAGE_DETAIL_BODY_CHARS
      )

      const second = await service.messageDetail({
        tenantId: TENANT,
        userId: USER,
        messageRef: ref,
        continuationToken: first.continuation_token!,
      })
      expect(second.message?.body_preview).toBe('b'.repeat(500))
      expect(second.message?.body_chars).toBe(500)
      expect(second.message?.body_truncated).toBe(false)
    } finally {
      await db.destroy()
    }
  })

  it('falls back to the provider snippet and discloses which text it served', async () => {
    const { db } = detailDb(messageRow({ body_clean_text: null }))
    const service = detailService(db)

    try {
      const result = await service.messageDetail({
        tenantId: TENANT,
        userId: USER,
        messageRef: ref,
      })

      expect(result.message?.body_source).toBe('snippet')
      expect(result.message?.body_preview).toBe('Wir brauchen das Angebot')
      expect(result.limitations.join(' ')).toContain('provider snippet')
    } finally {
      await db.destroy()
    }
  })

  it('9.12 exposes complete authorized HTML source links even when cleaned text omits the signature', async () => {
    const source = '<a href="https://example.test/book?one=1&amp;two=2">Robert <b>buchen</b></a>'
    const { db, queries } = detailDb(messageRow({ body_clean_text: 'Treffen wir uns.',
      body_html: source + source + '<a href="javascript:alert(1)">unsafe</a><script><a href="https://fake.test/">fake</a></script>' }))
    try {
      const result = await detailService(db).messageDetail({ tenantId: TENANT, userId: USER, messageRef: ref })
      expect(result.message?.body_preview).toBe('Treffen wir uns.')
      expect(result.message?.body_source).toBe('body_clean_text')
      expect(result.message?.source_links?.map(({url,text}) => ({url,text}))).toEqual([{ url: 'https://example.test/book?one=1&two=2', text: 'Robert buchen' }])
      expect(result.message?.source_links?.[0].owner?.email).toBe('contactb81101e4@example.invalid')
      const read = queries.find(query => statementKind(query.sql) === 'message_detail')!
      expect(read.sql).toContain('em.tenant_id =')
      expect(read.sql).toContain('mr.no_ai_usage = TRUE OR mr.deleted_at IS NOT NULL')
      expect(read.parameters).toEqual(expect.arrayContaining([TENANT, USER, MESSAGE, ACCOUNT_A]))
      expect(queries.some(query => /\b(?:INSERT|UPDATE|DELETE)\b/.test(query.sql))).toBe(false)
    } finally { await db.destroy() }
  })

  it('9.12 does not cap source links or return links for an unreadable message', async () => {
    const html = Array.from({ length: 61 }, (_, i) => `<a href='https://example.test/${i}'>Link ${i}</a>`).join('')
    const { db } = detailDb(messageRow({ body_html: html }))
    const denied = detailDb(null)
    try {
      const result = await detailService(db).messageDetail({ tenantId: TENANT, userId: USER, messageRef: ref })
      expect(result.message?.source_links).toHaveLength(61)
      expect(result.message?.source_links?.[60]).toMatchObject({ url: 'https://example.test/60', text: 'Link 60' })
      const unavailable = await detailService(denied.db).messageDetail({ tenantId: TENANT, userId: USER, messageRef: ref })
      expect(unavailable.message).toBeNull()
      expect(unavailable.status).toBe('insufficient')
    } finally { await db.destroy(); await denied.db.destroy() }
  })

  it('9.12 validates source links in the existing disclosure proof without trusting injected URLs', async () => {
    const row = messageRow({ body_html: '<a href="https://example.test/robert">Roberts Termin</a>',
      updated_at: '2026-10-18T20:00:00.000Z', source_revision: 'message-v1' })
    const { db } = scriptedDb(kind => kind === 'message_detail' ? [row]
      : kind === 'message_attachments' ? [{ attachments: [], inline_count: 0,
        graph_revision: 'graph-v1', source_revision: createHash('sha256').update('[]').digest('hex') }] : [])
    try {
      const service = detailService(db)
      const input = { tenantId: TENANT, userId: USER, messageRef: ref }
      const detail = await service.messageDetail(input)
      expect(await service.readMessageDetailDisclosureSnapshot({ ...input, issued: { ...detail.message!,
        source_links: detail.message!.source_links!.map(({url,text,...ownership}) => ({...ownership,text,url})) } })).not.toBeNull()
      expect(await service.readMessageDetailDisclosureSnapshot({ ...input, issued: { ...detail.message!,
        source_links: [{ url: 'https://injected.test/other', text: 'Roberts Termin' }] } })).toBeNull()
    } finally { await db.destroy() }
  })

  it('9.12 rejects a detail continuation when only the HTML source link changed', async () => {
    const row = messageRow({ body_clean_text: 'x'.repeat(EMAIL_MESSAGE_DETAIL_BODY_CHARS + 5),
      body_html: '<a href="https://example.test/original">Book</a>' })
    const { db } = detailDb(row)
    try {
      const service = detailService(db)
      const first = await service.messageDetail({ tenantId: TENANT, userId: USER, messageRef: ref })
      expect(first.continuation_token).toBeTruthy()
      row.body_html = '<a href="https://example.test/changed">Book</a>'
      await expect(service.messageDetail({ tenantId: TENANT, userId: USER, messageRef: ref,
        continuationToken: first.continuation_token! })).rejects.toThrow(/stored message changed/)
    } finally { await db.destroy() }
  })

  it('does not infer omitted history from an unverified legacy removal flag', async () => {
    const { db } = detailDb(messageRow({ quoted_text_removed: true }))
    const service = detailService(db)

    try {
      const result = await service.messageDetail({
        tenantId: TENANT,
        userId: USER,
        messageRef: ref,
      })
      expect(result.limitations.join(' ')).toContain('does not establish which history is absent')
      expect(result.limitations.join(' ')).not.toContain('history was removed')
    } finally {
      await db.destroy()
    }
  })

  it('reports an unknown or foreign reference as insufficient with a reason', async () => {
    // Never an empty success: "this message says nothing" and "this message is not yours to read"
    // are different answers and only one of them is true here.
    const { db } = detailDb(null)
    const service = detailService(db)

    try {
      const result = await service.messageDetail({
        tenantId: TENANT,
        userId: USER,
        messageRef: ref,
      })

      expect(result.status).toBe('insufficient')
      expect(result.message).toBeNull()
      expect(result.insufficient_reason).toContain('No message with that reference')
    } finally {
      await db.destroy()
    }
  })

  it('rejects a reference that is not an email_message ref', async () => {
    const { db } = detailDb(messageRow())
    const service = detailService(db)

    try {
      await expect(
        service.messageDetail({
          tenantId: TENANT,
          userId: USER,
          messageRef: 'email_thread:not-a-message',
        })
      ).rejects.toThrow(/email_message/)
    } finally {
      await db.destroy()
    }
  })

  it('runs on the same transaction settings as every other gateway read', async () => {
    const { db, queries } = detailDb(messageRow())
    const service = detailService(db)

    try {
      await service.messageDetail({ tenantId: TENANT, userId: USER, messageRef: ref })
      const settingsIndex = queries.findIndex((query) => query.sql.includes('set_config'))
      expect(settingsIndex).toBeGreaterThanOrEqual(0)
      expect(queries[settingsIndex]!.sql).toContain('statement_timeout')
      expect(queries[settingsIndex]!.sql).not.toContain('plan_cache_mode')
      const readIndex = queries.findIndex((query) => query.sql.includes('em.body_clean_text'))
      expect(readIndex).toBeGreaterThan(settingsIndex)
      // The detail's attachment hydration carries the named-plan marker, which is
      // what replaces the transaction-wide custom plan.
      const attachmentIndex = queries.findIndex((query) => query.sql.includes('named_plan:email_attachment_detail_v1'))
      expect(attachmentIndex).toBeGreaterThanOrEqual(0)
    } finally {
      await db.destroy()
    }
  })

  it('reports the stage timings the run row records', async () => {
    const { db } = detailDb(messageRow())
    const service = detailService(db)

    try {
      const result = await service.messageDetail({
        tenantId: TENANT,
        userId: USER,
        messageRef: ref,
      })
      expect(result.stage_timings).toEqual(
        expect.objectContaining({
          pool_wait_ms: expect.any(Number),
          query_ms: expect.any(Number),
        })
      )
    } finally {
      await db.destroy()
    }
  })
})

describe('email retrieval coverage reuses a coverage its caller already holds', () => {
  const intelligenceCoverage = {
    schema: 'sara.email-intelligence.coverage.v1' as const,
    available: true,
    measurement_status: 'measured' as const,
    message_count: 19_014,
    rspamd_scanned_count: 13_195,
    gate_completed_count: 48_960,
    semantic_completed_count: 7,
    prepared_signal_count: 512,
    configured_mailbox_count: 3,
    active_owned_reply_identity_count: 1,
    unavailable_reason: null,
  }

  it('loads its own coverage when the caller has none', async () => {
    const { db } = recordingDb()
    const getCoverageSnapshot = vi.fn(async () => intelligenceCoverage)
    const service = new EmailRetrievalGatewayService(db, { getCoverageSnapshot } as never)

    try {
      await service.getCoverageSnapshot(TENANT)
      expect(getCoverageSnapshot).toHaveBeenCalledTimes(1)
    } finally {
      await db.destroy()
    }
  })

  it('does not recompute a coverage it was handed', async () => {
    // The regression this locks: `CapabilityGraphService` loads the prepared email-intelligence
    // coverage and then, moments later in the same snapshot build, called this method, which
    // loaded an identical one. `pg_stat_statements` recorded the two as 923 intelligence-coverage
    // calls against 449 gateway calls — an exact 2:1 — and the duplicate's `email_qualification`
    // leg averaged 1,728 ms. Nothing here consumes the three counts that leg produces.
    const { db } = recordingDb()
    const getCoverageSnapshot = vi.fn(async () => intelligenceCoverage)
    const service = new EmailRetrievalGatewayService(db, { getCoverageSnapshot } as never)

    try {
      const coverage = await service.getCoverageSnapshot(TENANT, intelligenceCoverage)

      expect(getCoverageSnapshot).not.toHaveBeenCalled()
      // The handed-over values still reach the result, so the saving is not a dropped field.
      expect(coverage.prepared_signal_count).toBe(512)
      expect(coverage.configured_mailbox_count).toBe(3)
      expect(coverage.message_count).toBe(19_014)
      expect(coverage.available).toBe(true)
      expect(coverage.measurement_status).toBe('measured')
    } finally {
      await db.destroy()
    }
  })

  it('retains a measured mailbox count while marking unavailable intelligence coverage partial', async () => {
    const { db } = recordingDb()
    const service = new EmailRetrievalGatewayService(db, {
      getCoverageSnapshot: vi.fn(),
    } as never)

    try {
      const coverage = await service.getCoverageSnapshot(TENANT, {
        measurement_status: 'undetermined',
        prepared_signal_count: null,
        configured_mailbox_count: null,
      } as never)

      expect(coverage).toMatchObject({
        available: true,
        measurement_status: 'partial',
        message_count: 0,
        prepared_signal_count: null,
        configured_mailbox_count: null,
      })
    } finally {
      await db.destroy()
    }
  })

  it('reports a failed mailbox coverage query as undetermined without leaking the raw error', async () => {
    const service = new EmailRetrievalGatewayService(
      {
        selectFrom() {
          throw new Error('raw database credential and table name')
        },
      } as never,
      { getCoverageSnapshot: vi.fn(async () => ({ ...intelligenceCoverage, message_count: null })) } as never
    )

    const coverage = await service.getCoverageSnapshot(TENANT)

    expect(coverage).toMatchObject({
      available: false,
      measurement_status: 'undetermined',
      message_count: null,
      prepared_signal_count: null,
      configured_mailbox_count: null,
    })
    expect(JSON.stringify(coverage)).not.toMatch(/credential|table name/i)
  })
})

describe('Ranked sender predicates and continuation', () => {
  it('labels only the returned authorized ranked page and preserves order on continuation', async () => {
    const ids = [MESSAGE_A, THREAD_A, THREAD_B, PERSON_A]
    const { db, queries } = recordingDb(query => {
      if (statementKind(query.sql) !== 'mail_labels') return undefined
      return [
        { id: MESSAGE_A, folder_role: 'spam' },
        { id: THREAD_A, gate_state: 'done', gate_decision: 'drop' },
        { id: THREAD_B, gate_state: 'done', gate_decision: 'quarantine' },
      ].filter(row => query.parameters.some(parameter => Array.isArray(parameter) && parameter.includes(row.id)))
    })
    const loadRows = vi.spyOn(emailMessageRepository, 'loadCandidateRows').mockResolvedValue(
      ids.map((id, index) => ({ id, subject: 'Cedar', received_at: new Date(2026, 0, 4 - index) })) as never
    )
    const loadHeaders = vi.spyOn(emailMessageRepository, 'loadRawHeaders').mockResolvedValue(new Map())
    const service = new EmailRetrievalGatewayService(db, {
      getCoverageSnapshot: async () => ({ measurement_status: 'measured', prepared_signal_count: 0 }),
    } as never, async () => 'existing-test-signing-key-at-least-32-characters')
    vi.spyOn(service as any, 'loadAllCandidateIds').mockResolvedValue({
      candidates: ids.map(message_id => ({ message_id, sparse_score: 1 })),
      complete: true, pagesExamined: 1, nonAdvancingPageDetected: false,
    })
    vi.spyOn(service as any, 'loadObjectRefs').mockResolvedValue(
      new Map([[PERSON_A, { id: PERSON_A, no_ai_usage: true }]])
    )
    const input = {
      tenantId: TENANT, mailboxScope: OWNER_SCOPE, queryTerms: ['Cedar'],
      orderBy: 'newest_first' as const, resultLimit: 2,
    }
    try {
      const first = await service.search(input)
      const second = await service.search({ ...input, continuationToken: first.continuation!.token! })
      expect([...first.candidates, ...second.candidates].map(row => [row.message_id, row.mail_labels])).toEqual([
        [MESSAGE_A, ['spam']], [THREAD_A, ['drop']], [THREAD_B, ['quarantine']],
      ])
      expect(queries.filter(query => statementKind(query.sql) === 'mail_labels').map(query => query.parameters))
        .toEqual([[TENANT, [MESSAGE_A, THREAD_A]], [TENANT, [THREAD_B]]])
      expect(second.continuation?.token ?? null).toBeNull()
    } finally { loadRows.mockRestore(); loadHeaders.mockRestore(); await db.destroy() }
  })

  function rankedFixture(total = 45, named = false, mailboxes = [ACCOUNT_A]) {
    const { db, kinds } = scriptedDb(
      (kind) =>
        named && kind === 'person_lookup'
          ? [contactRow(PERSON_A, 'Casey', 'Example', { email: 'casey@example.test' })]
          : [],
      mailboxes
    )
    const service = new EmailRetrievalGatewayService(
      db,
      {
        getCoverageSnapshot: async () => ({
          measurement_status: 'measured',
          prepared_signal_count: total,
          configured_mailbox_count: 1,
        }),
      } as any,
      async () => 'existing-test-signing-key-at-least-32-characters'
    )
    const rows = Array.from({ length: total }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
      subject: `Cedar evidence ${i}`,
      from_email_norm: i % 2 ? 'casey@example.test' : 'newsletter@example.test',
      from_name: i % 2 ? 'Casey Example' : 'Cedar',
      direction: 'inbound',
      received_at: new Date(2026, 0, total - i),
      updated_at: new Date('2026-09-09T00:00:00Z'),
      source_provider: 'microsoft',
      account_email: 'owner@example.test',
      is_auto_generated: false,
      spam_state: null,
      has_attachments: false,
    }))
    let matchingOrderIds = rows.map((row) => row.id)
    const sparseScores = new Map<string, number>()
    const internals = service as any
    vi.spyOn(internals, 'loadMailboxProfiles').mockResolvedValue([])
    const loadIds = vi.spyOn(internals, 'loadCandidateIds').mockImplementation(async (input: any) =>
      rows
        .slice(input.candidateOffset, input.candidateOffset + input.candidateLimit + 1)
        .map((row) => ({
          message_id: row.id,
          sparse_score: sparseScores.get(row.id) ?? 1,
        }))
    )
    const loadWindowedIds = vi
      .spyOn(internals, 'loadWindowedCandidateIds')
      .mockImplementation(async (windowInput: any) => ({
        candidates: matchingOrderIds
          .slice(
            windowInput.candidateOffset,
            windowInput.candidateOffset + windowInput.candidateLimit + 1
          )
          .map((messageId) => ({ message_id: messageId, sparse_score: 1 })),
        window: {
          requested_per_mailbox: windowInput.newestMessagesPerMailbox,
          mailbox_count: mailboxes.length,
          examined_message_count: rows.length,
          matching_message_count: rows.length,
          oldest_message_at: rows.at(-1)?.received_at.toISOString() ?? null,
          newest_message_at: rows[0]?.received_at.toISOString() ?? null,
          fully_searched: true,
          requested_query_term_count: windowInput.queryTerms.length,
          searched_query_term_count: windowInput.queryTerms.length,
          dropped_query_term_count: 0,
          disclosure: `Searched window: newest ${windowInput.newestMessagesPerMailbox} stored, non-deleted messages authorized for AI use per mailbox across ${mailboxes.length} authorized mailbox(es).`,
        },
        membershipDigest: createHash('sha256')
          .update(rows.map((row) => row.id).join(','))
          .digest('hex'),
        matchingDigest: createHash('sha256').update(matchingOrderIds.join(',')).digest('hex'),
      }))
    vi.spyOn(internals, 'loadCandidateRows').mockImplementation(
      async (_tenant: unknown, ids: any) =>
        rows.filter((row) => ids.some((id: any) => id.message_id === row.id))
    )
    vi.spyOn(internals, 'loadObjectRefs').mockResolvedValue(new Map())
    vi.spyOn(internals, 'loadRawHeaders').mockResolvedValue(new Map())
    vi.spyOn(internals, 'loadSignals').mockResolvedValue(new Map())
    return {
      service,
      db,
      rows,
      loadIds,
      loadWindowedIds,
      kinds,
      setMatchingOrder(ids: string[]) {
        matchingOrderIds = [...ids]
      },
      setSparseScore(id: string, score: number) {
        sparseScores.set(id, score)
      },
    }
  }
  const input = {
    tenantId: TENANT,
    mailboxScope: OWNER_SCOPE,
    queryTerms: ['Cedar', 'share'],
    orderBy: 'newest_first' as const,
    resultLimit: 10,
  }

  it('reports complete coverage only after the declared per-mailbox window was fully searched and returned', async () => {
    const f = rankedFixture(8, false, [ACCOUNT_A, ACCOUNT_B])
    try {
      const result = await f.service.search({
        ...input,
        newestMessagesPerMailbox: 100,
      })

      expect(f.loadIds).not.toHaveBeenCalled()
      expect(f.loadWindowedIds).toHaveBeenCalledWith(
        expect.objectContaining({
          mailboxUserId: USER,
          sourceAccountIds: [ACCOUNT_A, ACCOUNT_B],
          newestMessagesPerMailbox: 100,
        })
      )
      expect(result.status).toBe('success')
      expect(result.coverage.window_has_more).toBe(false)
      expect(result.coverage.mailbox_window).toMatchObject({
        requested_per_mailbox: 100,
        mailbox_count: 2,
        examined_message_count: 8,
        matching_message_count: 8,
        fully_searched: true,
      })
      expect(result.retrieval.strategy).toBe('newest_mailbox_window_then_indexed_sparse_narrowing')
      expect(result.limitations.join(' ')).toContain('newest 100')
    } finally {
      await f.db.destroy()
    }
  })

  it('does not load optional tenant-wide prepared-signal coverage for a declared source window', async () => {
    const f = rankedFixture(8)
    const getCoverageSnapshot = vi.fn(async () => {
      throw new Error('optional tenant-wide aggregate timed out')
    })
    ;(f.service as any).emailIntelligence = {
      getCoverageSnapshot,
    }
    try {
      const result = await f.service.search({
        ...input,
        newestMessagesPerMailbox: 100,
      })

      expect(result.status).toBe('success')
      expect(getCoverageSnapshot).not.toHaveBeenCalled()
      expect(result.coverage.mailbox_window?.fully_searched).toBe(true)
      expect(result.coverage.prepared_email_intelligence.measurement_status).toBe('undetermined')
      expect(result.limitations.join(' ')).toContain('not fully measured')
    } finally {
      await f.db.destroy()
    }
  })

  it('keeps a fully scanned source window partial when a requested query term was dropped', async () => {
    const f = rankedFixture(8)
    try {
      const result = await f.service.search({
        ...input,
        queryTerms: ['Cedar', 'x'],
        newestMessagesPerMailbox: 100,
      })

      expect(result.status).toBe('partial')
      expect(result.coverage.mailbox_window).toMatchObject({
        fully_searched: true,
        requested_query_term_count: 2,
        searched_query_term_count: 1,
        dropped_query_term_count: 1,
      })
    } finally {
      await f.db.destroy()
    }
  })

  it('reports exact declared-window omissions when the preview budget truncates matches', async () => {
    const f = rankedFixture(25)
    try {
      const result = await f.service.search({
        ...input,
        newestMessagesPerMailbox: 100,
      })

      expect(result.candidates).toHaveLength(10)
      expect(result.status).toBe('partial')
      expect(result.coverage.window_has_more).toBe(true)
      expect(result.coverage.mailbox_window).toMatchObject({
        matching_message_count: 25,
        fully_searched: true,
      })
      expect(result.continuation?.token).toEqual(expect.any(String))
      expect(result.limitations.join(' ')).toContain('15 matching message(s)')
      expect(result.coverage.negative_claims_allowed).toBe(false)
    } finally {
      await f.db.destroy()
    }
  })

  it('keeps every continuation page partial unless that one result carries the whole match set', async () => {
    const f = rankedFixture(25)
    const query = { ...input, newestMessagesPerMailbox: 100 }
    try {
      const first = await f.service.search(query)
      const second = await f.service.search({
        ...query,
        continuationToken: first.continuation!.token!,
      })
      const terminal = await f.service.search({
        ...query,
        continuationToken: second.continuation!.token!,
      })

      expect(first.candidates).toHaveLength(10)
      expect(second.candidates).toHaveLength(10)
      expect(terminal.candidates).toHaveLength(5)
      expect(terminal.continuation?.token ?? null).toBeNull()
      expect(terminal.coverage.window_has_more).toBe(false)
      expect(terminal.status).toBe('partial')
      expect(terminal.coverage.mailbox_window?.matching_message_count).toBe(25)
      expect(terminal.limitations.join(' ')).toContain('page carries 5 of 25')
    } finally {
      await f.db.destroy()
    }
  })

  it('rejects within-batch rerank drift even when full-window membership is unchanged', async () => {
    const f = rankedFixture(25)
    const query = { ...input, newestMessagesPerMailbox: 100 }
    try {
      const first = await f.service.search(query)
      expect(first.continuation?.token).toBeTruthy()
      f.rows[5]!.received_at = new Date('1990-01-01T00:00:00.000Z')

      await expect(
        f.service.search({ ...query, continuationToken: first.continuation!.token! })
      ).rejects.toThrow(/window changed.*restart/i)
    } finally {
      await f.db.destroy()
    }
  })

  it('rejects cross-batch sparse-order drift with the same matching id set', async () => {
    const f = rankedFixture(45)
    const query = { ...input, newestMessagesPerMailbox: 100 }
    try {
      let token: string | null = null
      for (let page = 0; page < 4; page++) {
        const result = await f.service.search({
          ...query,
          ...(token ? { continuationToken: token } : {}),
        })
        token = result.continuation?.token ?? null
      }
      expect(token).toBeTruthy()
      f.setMatchingOrder([...f.rows.map((row) => row.id)].reverse())

      await expect(f.service.search({ ...query, continuationToken: token! })).rejects.toThrow(
        /window changed.*restart/i
      )
    } finally {
      await f.db.destroy()
    }
  })

  it.each([false, true])(
    'executes an exact sender predicate, name resolution=%s',
    async (named) => {
      const f = rankedFixture(45, named)
      try {
        const result = await f.service.search({
          ...input,
          newestMessagesPerMailbox: 100,
          participants: [
            named
              ? { name: 'Casey Example', role: 'sender' }
              : { email: 'Casey@Example.TEST', role: 'sender' },
          ],
        })
        expect(result.candidates).toHaveLength(10)
        expect(result.candidates.every((row) => row.sender.email === 'casey@example.test')).toBe(
          true
        )
        expect(result.resolution?.addresses).toEqual(['casey@example.test'])
        expect(result.limitations.join(' ')).toContain(
          'after the declared source window and before matching counts and candidate paging'
        )
        expect(result.coverage.negative_claims_allowed).toBe(false)
      } finally {
        await f.db.destroy()
      }
    }
  )

  it('scans all owner sparse pages, ranks exact and prefix subjects globally, and pages globally', async () => {
    const f = rankedFixture(520)
    f.rows[0]!.subject = 'Newsletter mentioning Angebote in the body'
    f.rows[1]!.subject = 'Angebote – newsletter'
    f.rows[519]!.subject = 'ANGEBOTE!'
    f.setSparseScore(f.rows[519]!.id, 0.1)
    const query = {
      tenantId: TENANT,
      mailboxScope: OWNER_SCOPE,
      queryTerms: ['angebote'],
      orderBy: 'relevance' as const,
      resultLimit: 25,
    }
    try {
      const first = await f.service.search(query)
      expect(first.candidates).toHaveLength(25)
      expect(first.candidates.slice(0, 3).map((row) => row.message_id)).toEqual([
        f.rows[519]!.id,
        f.rows[1]!.id,
        f.rows[0]!.id,
      ])
      expect(first.retrieval.strategy).toBe('owner_mailbox_full_sparse_scan')
      expect(first.coverage.sparse_candidate_scan).toEqual({
        mode: 'owner_full_sparse_scan',
        pages_examined: 2,
        candidates_found: 520,
        complete: true,
        non_advancing_page_detected: false,
      })
      expect(first.coverage.negative_claims_allowed).toBe(false)
      expect(first.coverage.window_has_more).toBe(true)
      expect(first.continuation?.token).toBeTruthy()
      const [body] = first.continuation!.token!.split('.')
      expect(JSON.parse(Buffer.from(body!, 'base64url').toString('utf8'))).toMatchObject({
        v: 2,
        m: 'owner_full_sparse_scan',
        o: 0,
        p: 25,
      })

      const second = await f.service.search({
        ...query,
        continuationToken: first.continuation!.token!,
      })
      expect(second.candidates).toHaveLength(25)
      expect(second.candidates.map((row) => row.message_id)).not.toContain(f.rows[519]!.id)
      expect(second.coverage.sparse_candidate_scan?.candidates_found).toBe(520)
      expect(f.loadIds.mock.calls.map((call) => (call[0] as any).candidateOffset)).toEqual([
        0, 500, 0, 500,
      ])
      expect(f.loadIds.mock.calls.every((call) => (call[0] as any).candidateLimit === 500)).toBe(
        true
      )
    } finally {
      await f.db.destroy()
    }
  })

  it('stops on a repeated sparse page without appending duplicates or claiming complete coverage', async () => {
    const f = rankedFixture(1_001)
    const internals = f.service as any
    f.loadIds.mockImplementation(async (input: any) => {
      const pageStart = input.candidateOffset === 0 ? 0 : 500
      return f.rows
        .slice(pageStart, pageStart + input.candidateLimit + 1)
        .map((row) => ({ message_id: row.id, sparse_score: 1 }))
    })

    try {
      const scan = await internals.loadAllCandidateIds({
        tenantId: TENANT,
        queryTerms: ['cedar'],
        sourceAccountIds: [ACCOUNT_A],
        candidateLimit: 500,
      })

      expect(f.loadIds.mock.calls.map((call) => (call[0] as any).candidateOffset)).toEqual([
        0, 500, 1_000,
      ])
      expect(scan.pagesExamined).toBe(3)
      expect(scan.candidates).toHaveLength(1_000)
      expect(new Set(scan.candidates.map((candidate: any) => candidate.message_id)).size).toBe(
        1_000
      )
      expect(scan).toMatchObject({
        complete: false,
        nonAdvancingPageDetected: true,
      })
    } finally {
      await f.db.destroy()
    }
  })

  it('rejects a signed legacy ranked cursor rather than reinterpreting candidate-window offsets', async () => {
    const f = rankedFixture()
    try {
      const payload = {
        v: 1,
        s: 'email.ranked_search',
        b: 'a'.repeat(64),
        o: 24,
        p: 0,
        c: null,
      }
      const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
      const signature = createHmac('sha256', 'existing-test-signing-key-at-least-32-characters')
        .update(body)
        .digest('base64url')

      await expect(
        f.service.search({ ...input, continuationToken: `${body}.${signature}` })
      ).rejects.toThrow(/invalid email ranked continuation token/i)
      expect(f.loadIds).not.toHaveBeenCalled()
    } finally {
      await f.db.destroy()
    }
  })

  it('does not lose sender matches after scanning the whole owner candidate set', async () => {
    const f = rankedFixture()
    f.rows.forEach((row, i) => {
      row.from_email_norm = i < 40 ? 'other@example.test' : 'casey@example.test'
    })
    const query = {
      ...input,
      participants: [{ email: 'casey@example.test', role: 'sender' as const }],
    }
    try {
      const result = await f.service.search(query)
      expect(result.candidates).toHaveLength(5)
      expect(result.candidates.every((row) => row.sender.email === 'casey@example.test')).toBe(true)
      expect(result.continuation?.token ?? null).toBeNull()
      expect(result.coverage.sparse_candidate_scan).toMatchObject({
        complete: true,
        candidates_found: 45,
      })
      expect(result.coverage.negative_claims_allowed).toBe(false)
    } finally {
      await f.db.destroy()
    }
  })

  it('rejects changed questions, tenant, tampering and changed within-window membership', async () => {
    const f = rankedFixture()
    try {
      const first = await f.service.search(input)
      const token = first.continuation?.token
      expect(token).toBeTruthy()
      for (const changed of [
        { tenantId: PERSON_B },
        { queryTerms: ['different'] },
        { resultLimit: 11 },
        { answerContract: 'explain' },
        { direction: 'outbound' as const },
        { dateRange: { from: '2026-01-01' } },
        { orderBy: 'oldest_first' as const },
        { newestMessagesPerMailbox: 100 },
        { participants: [{ email: 'someone@example.test', role: 'sender' as const }] },
      ]) {
        await expect(
          f.service.search({ ...input, ...changed, continuationToken: token! })
        ).rejects.toThrow(/different question/i)
      }
      await expect(
        f.service.search({ ...input, continuationToken: token!.slice(0, -3) + 'xxx' })
      ).rejects.toThrow(/continuation token/i)
      f.rows.reverse()
      // Changing the sparse window invalidates its digest even if the local sort happens to agree.
      await expect(f.service.search({ ...input, continuationToken: token! })).rejects.toThrow(
        /window changed.*restart/i
      )
    } finally {
      await f.db.destroy()
    }
  })

  it('binds continuation to requested terms that were dropped from the capped search terms', async () => {
    const f = rankedFixture(25)
    const query = {
      ...input,
      queryTerms: ['Cedar', 'share', 'alpha'],
      newestMessagesPerMailbox: 100,
    }
    try {
      const first = await f.service.search(query)
      expect(first.continuation?.token).toBeTruthy()

      await expect(
        f.service.search({
          ...query,
          queryTerms: ['Cedar', 'share', 'beta'],
          continuationToken: first.continuation!.token!,
        })
      ).rejects.toThrow(/different question/i)
    } finally {
      await f.db.destroy()
    }
  })

  it('binds continuation to the complete request question even when extracted terms are equal', async () => {
    const f = rankedFixture(25)
    const query = {
      ...input,
      requestQuestion: 'Which Cedar messages describe the initial delivery risk?',
      newestMessagesPerMailbox: 100,
    }
    try {
      const first = await f.service.search(query)
      expect(first.continuation?.token).toBeTruthy()

      await expect(
        f.service.search({
          ...query,
          requestQuestion: 'Which Cedar messages describe the renewal opportunity?',
          continuationToken: first.continuation!.token!,
        })
      ).rejects.toThrow(/different question/i)
    } finally {
      await f.db.destroy()
    }
  })

  it('preserves both exact addresses and discloses the final-window remainder', async () => {
    const f = rankedFixture(40)
    f.rows.forEach((row, i) => {
      row.from_email_norm = i % 2 ? 'casey@example.test' : 'casey@other.example.test'
    })
    try {
      const result = await f.service.search({
        ...input,
        participants: [
          { email: 'casey@example.test', role: 'sender' },
          { email: 'casey@other.example.test', role: 'sender' },
        ],
      })
      expect(result.resolution?.addresses.slice().sort()).toEqual([
        'casey@example.test',
        'casey@other.example.test',
      ])
      expect(new Set(result.candidates.map((row) => row.sender.email)).size).toBe(2)
      expect(result.coverage.candidate_pool_has_more).toBe(false)
      expect(result.coverage.window_has_more).toBe(true)
      expect(result.status).toBe('partial')
      expect(result.continuation?.token).toBeTruthy()
      expect(result.candidates[0]!.evidence_pack.limitations.join(' ')).toContain('body_text')
      expect(result.candidates[0]!.evidence_pack.limitations.join(' ')).toContain(
        'not message body text'
      )
    } finally {
      await f.db.destroy()
    }
  })

  it('uses a deterministic identity tie-breaker within the ranked window', async () => {
    const f = rankedFixture(20)
    f.rows.forEach((row) => {
      row.received_at = new Date('2026-01-01')
    })
    try {
      const first = await f.service.search(input)
      const second = await f.service.search({
        ...input,
        continuationToken: first.continuation!.token!,
      })
      expect([...first.candidates, ...second.candidates].map((row) => row.message_id)).toEqual(
        f.rows.map((row) => row.id).reverse()
      )
    } finally {
      await f.db.destroy()
    }
  })

  it('does not query a declared window for unresolved senders or recipient/any roles', async () => {
    const f = rankedFixture()
    try {
      await expect(
        f.service.search({
          ...input,
          newestMessagesPerMailbox: 100,
          participants: [{ name: 'Casey Example', role: 'sender' }],
        })
      ).rejects.toMatchObject({
        name: 'EmailRankedSearchUnavailableError',
        resolution: { outcome: 'unresolved' },
      })
      for (const role of ['recipient', 'any', undefined] as const)
        await expect(
          f.service.search({
            ...input,
            newestMessagesPerMailbox: 100,
            participants: [{ email: 'casey@example.test', role }],
          })
        ).rejects.toMatchObject({ name: 'EmailRankedSearchUnavailableError' })
      expect(f.loadIds).not.toHaveBeenCalled()
      expect(f.loadWindowedIds).not.toHaveBeenCalled()
    } finally {
      await f.db.destroy()
    }
  })
})

/*
 * #1292: every read runs under the acting user's own active mailboxes. The owner predicate is
 * asserted on the statement text AND its bound parameters of every statement that reads mail, so a
 * query that loses it is a failing test rather than a tenant-wide read.
 */
describe('mailbox scope: current owned or explicitly granted active mailboxes', () => {
  const ownerPredicateOnMessages = (sql: string) => {
    expect(sql).toMatch(/em\.source_account_id = ANY\(/)
    expect(sql).toContain('readable_mailbox.user_id = "em"."user_id"')
    expect(sql).toContain('readable_mailbox.tenant_id = "em"."tenant_id"')
    expect(sql).toContain('FROM public.tenant_settings mailbox_read_setting')
  }
  const ownerPredicateOnThreads = (sql: string) => {
    expect(sql).toMatch(/t\.source_account_id = ANY\(/)
    expect(sql).toContain('readable_mailbox.user_id = "t"."user_id"')
    expect(sql).toContain('readable_mailbox.tenant_id = "t"."tenant_id"')
    expect(sql).toContain('FROM public.tenant_settings mailbox_read_setting')
  }
  const erika = () => [
    contactRow(PERSON_A, 'Erika', 'Muster', { email: 'contactb81101e4@example.invalid' }),
  ]
  const message = (id: string, at: string) => ({
    id,
    thread_id: THREAD_A,
    subject: 'Angebot',
    from_email_norm: 'contactb81101e4@example.invalid',
    direction: 'inbound',
    effective_at: new Date(at),
  })

  it('looks the mailboxes up per owner, active only, in the read transaction', async () => {
    const { db, queries } = scriptedDb((kind) => (kind === 'person_lookup' ? erika() : []))
    try {
      await new EmailRetrievalGatewayService(db).senderRecency({
        tenantId: TENANT,
        userId: USER,
        participants: [{ name: 'Erika Muster' }],
      })
      const kinds = queries.map((query) => statementKind(query.sql))
      // After the transaction settings, before identity resolution reads any mailbox traffic.
      expect(kinds.indexOf('mailbox_scope')).toBeGreaterThan(kinds.indexOf('statement_timeout'))
      expect(kinds.indexOf('mailbox_scope')).toBeLessThan(kinds.indexOf('person_lookup'))
      const scope = queries.find((query) => statementKind(query.sql) === 'mailbox_scope')!
      expect(scope.sql).toContain('ia.user_id = $')
      expect(scope.sql).toContain('ia.status')
      expect(scope.parameters).toEqual([TENANT, USER, USER, 'mailbox_read_grants', USER, USER])
    } finally {
      await db.destroy()
    }
  })

  it('carries the owner predicate on the sender page, its match count and identity harvesting', async () => {
    const { db, queries } = scriptedDb(
      (kind) =>
        kind === 'person_lookup'
          ? erika()
          : kind === 'matched_total'
            ? [{ matched_total: 2 }]
            : kind === 'sender_recency'
              ? [
                  message(MESSAGE_A, '2026-07-29T14:00:33.000Z'),
                  message(THREAD_B, '2026-07-13T08:11:06.000Z'),
                ]
              : [],
      [ACCOUNT_A, ACCOUNT_B]
    )
    try {
      const result = await new EmailRetrievalGatewayService(db).senderRecency({
        tenantId: TENANT,
        userId: USER,
        participants: [{ name: 'Erika Muster' }],
        count: 1,
      })
      for (const kind of [
        'sender_recency',
        'matched_total',
        'traffic_addresses',
        'contact_link_addresses',
      ]) {
        const statement = queries.find((query) => statementKind(query.sql) === kind)
        expect(statement, kind).toBeDefined()
        if (kind === 'traffic_addresses') ownerPredicateOnThreads(statement!.sql)
        else ownerPredicateOnMessages(statement!.sql)
        expect(statement!.parameters, kind).toContain(USER)
        expect(statement!.parameters, kind).toContain(ACCOUNT_A)
        expect(statement!.parameters, kind).toContain(ACCOUNT_B)
      }
      expect(result.mailbox_scope).toMatchObject({
        kind: 'owner',
        outcome: 'scoped',
        active_mailbox_count: 2,
        effective_source_account_count: 2,
        dropped_source_account_ids: [],
      })
      expect(result.limitations.join(' ')).toContain(
        'mailboxes owned by the acting user or active ones explicitly granted for reading'
      )
    } finally {
      await db.destroy()
    }
  })

  it('carries the owner predicate on the thread scan, its match count and the reply probe', async () => {
    const { db, queries } = scriptedDb((kind) =>
      kind === 'person_lookup'
        ? erika()
        : kind === 'matched_total'
          ? [{ matched_total: 2 }]
          : kind === 'thread_recency'
            ? [THREAD_A, THREAD_B].map((id) => ({
                id,
                subject_norm: 'Angebot',
                last_message_at: new Date('2026-07-30T07:29:48.000Z'),
                message_count: 2,
                participant_roles: ['sender'],
                participant_message_count: 1,
              }))
            : []
    )
    try {
      const result = await new EmailRetrievalGatewayService(db).participantThreadRecency({
        tenantId: TENANT,
        userId: USER,
        participants: [{ name: 'Erika Muster' }],
        count: 1,
        includeReplyState: true,
      })
      ownerPredicateOnThreads(
        queries.find((query) => statementKind(query.sql) === 'thread_recency')!.sql
      )
      ownerPredicateOnThreads(
        queries.find((query) => statementKind(query.sql) === 'matched_total')!.sql
      )
      ownerPredicateOnMessages(
        queries.find((query) => statementKind(query.sql) === 'thread_reply_state')!.sql
      )
      for (const kind of ['thread_recency', 'matched_total', 'thread_reply_state']) {
        const statement = queries.find((query) => statementKind(query.sql) === kind)!
        expect(statement.parameters, kind).toContain(USER)
        expect(statement.parameters, kind).toContain(ACCOUNT_A)
      }
      expect(result.mailbox_scope.outcome).toBe('scoped')
    } finally {
      await db.destroy()
    }
  })

  it('reads one message only out of the owner mailboxes, and says so without telling whose it is', async () => {
    const { db, queries } = scriptedDb()
    try {
      const result = await new EmailRetrievalGatewayService(
        db,
        undefined,
        async () => 'email-detail-cursor-test-secret-long-enough'
      ).messageDetail({ tenantId: TENANT, userId: USER, messageRef: `email_message:${MESSAGE_A}` })
      const detail = queries.find((query) => statementKind(query.sql) === 'message_detail')!
      ownerPredicateOnMessages(detail.sql)
      expect(detail.parameters).toContain(USER)
      expect(detail.parameters).toContain(ACCOUNT_A)
      expect(result.status).toBe('insufficient')
      // "Not yours" and "does not exist" are one sentence, or the answer would confirm the other.
      expect(result.insufficient_reason).toContain("another user's mailbox")
      expect(result.insufficient_reason).toContain('unknown')
    } finally {
      await db.destroy()
    }
  })

  it('binds a detail continuation to the owner, so another user cannot continue it', async () => {
    const long = 'a'.repeat(EMAIL_MESSAGE_DETAIL_BODY_CHARS + 10)
    const { db } = scriptedDb((kind) =>
      kind === 'message_detail'
        ? [
            {
              id: MESSAGE_A,
              thread_id: THREAD_A,
              subject: 'Angebot',
              from_email_norm: 'contactb81101e4@example.invalid',
              direction: 'inbound',
              body_clean_text: long,
              snippet: null,
              quoted_text_removed: false,
              effective_at: '2026-07-29T14:00:00.000Z',
            },
          ]
        : []
    )
    const service = new EmailRetrievalGatewayService(
      db,
      undefined,
      async () => 'email-detail-cursor-test-secret-long-enough'
    )
    const ref = `email_message:${MESSAGE_A}`
    try {
      const first = await service.messageDetail({ tenantId: TENANT, userId: USER, messageRef: ref })
      expect(first.continuation_token).toBeTruthy()
      await expect(
        service.messageDetail({
          tenantId: TENANT,
          userId: OTHER_USER,
          messageRef: ref,
          continuationToken: first.continuation_token!,
        })
      ).rejects.toThrow(/acting user/)
    } finally {
      await db.destroy()
    }
  })

  it('drops a requested mailbox the user does not own and reads only the owned remainder', async () => {
    const { db, queries } = scriptedDb((kind) => (kind === 'person_lookup' ? erika() : []))
    try {
      const result = await new EmailRetrievalGatewayService(db).senderRecency({
        tenantId: TENANT,
        userId: USER,
        participants: [{ name: 'Erika Muster' }],
        sourceAccountIds: [ACCOUNT_A, ACCOUNT_B],
      })
      const read = queries.find((query) => statementKind(query.sql) === 'sender_recency')!
      expect(read.parameters).toContain(ACCOUNT_A)
      expect(read.parameters).not.toContain(ACCOUNT_B)
      expect(result.retrieval.source_account_ids).toEqual([ACCOUNT_A])
      expect(result.mailbox_scope).toMatchObject({
        outcome: 'scoped',
        effective_source_account_count: 1,
        dropped_source_account_ids: [ACCOUNT_B],
      })
      expect(result.limitations.join(' ')).toContain('1 requested source account(s)')
    } finally {
      await db.destroy()
    }
  })

  it('reads nothing when every requested mailbox is foreign, and discloses it as not-a-negative', async () => {
    const { db, kinds } = scriptedDb((kind) => (kind === 'person_lookup' ? erika() : []))
    try {
      const result = await new EmailRetrievalGatewayService(db).senderRecency({
        tenantId: TENANT,
        userId: USER,
        participants: [{ name: 'Erika Muster' }],
        sourceAccountIds: [ACCOUNT_B],
      })
      // Not an error: naming a foreign mailbox must not become a way to learn it exists.
      expect(result.status).toBe('insufficient')
      expect(result.messages).toEqual([])
      expect(result.coverage.negative_claims_allowed).toBe(false)
      expect(result.coverage.predicate_exhausted).toBe(false)
      expect(result.mailbox_scope).toMatchObject({
        outcome: 'requested_mailboxes_not_owned',
        dropped_source_account_ids: [ACCOUNT_B],
      })
      expect(result.limitations.join(' ')).toContain('not evidence that no such mail exists')
      expect(kinds()).not.toContain('person_lookup')
      expect(kinds()).not.toContain('sender_recency')
    } finally {
      await db.destroy()
    }
  })

  it('reads nothing for a user without an active mailbox, on every shape', async () => {
    const { db, kinds } = scriptedDb((kind) => (kind === 'person_lookup' ? erika() : []), [])
    const service = new EmailRetrievalGatewayService(
      db,
      undefined,
      async () => 'email-detail-cursor-test-secret-long-enough'
    )
    try {
      const sender = await service.senderRecency({
        tenantId: TENANT,
        userId: USER,
        participants: [{ name: 'Erika Muster' }],
      })
      const threads = await service.participantThreadRecency({
        tenantId: TENANT,
        userId: USER,
        participants: [{ name: 'Erika Muster' }],
      })
      const detail = await service.messageDetail({
        tenantId: TENANT,
        userId: USER,
        messageRef: `email_message:${MESSAGE_A}`,
      })
      const resolution = await service.resolveEmailIdentities({
        tenantId: TENANT,
        mailboxScope: OWNER_SCOPE,
        participants: [{ name: 'Erika Muster' }],
      })
      for (const result of [sender, threads]) {
        expect(result.status).toBe('insufficient')
        expect(result.mailbox_scope.outcome).toBe('no_active_mailbox')
        expect(result.coverage.negative_claims_allowed).toBe(false)
        expect(result.limitations.join(' ')).toContain('no mailbox available')
        expect(result.limitations.join(' ')).not.toContain('did not resolve')
      }
      expect(detail.message).toBeNull()
      expect(detail.insufficient_reason).toContain('no mailbox available')
      expect(resolution.outcome).toBe('unresolved')
      expect(new Set(kinds())).toEqual(new Set(['statement_timeout', 'mailbox_scope']))
    } finally {
      await db.destroy()
    }
  })

  it('fails closed, typed and before any statement, without an acting user', async () => {
    const { db, queries } = scriptedDb()
    const service = new EmailRetrievalGatewayService(db)
    const participants = [{ name: 'Erika Muster' }]
    try {
      for (const userId of [undefined, '', '   ', 'not-a-user']) {
        await expect(
          service.senderRecency({ tenantId: TENANT, userId: userId as never, participants })
        ).rejects.toBeInstanceOf(EmailMailboxScopeError)
        await expect(
          service.participantThreadRecency({
            tenantId: TENANT,
            userId: userId as never,
            participants,
          })
        ).rejects.toBeInstanceOf(EmailMailboxScopeError)
        await expect(
          service.messageDetail({
            tenantId: TENANT,
            userId: userId as never,
            messageRef: `email_message:${MESSAGE_A}`,
          })
        ).rejects.toBeInstanceOf(EmailMailboxScopeError)
      }
      for (const mailboxScope of [
        undefined,
        { kind: 'owner', userId: '' },
        { kind: 'tenant_wide_unscoped', reason: 'because' },
      ]) {
        await expect(
          service.search({
            tenantId: TENANT,
            mailboxScope: mailboxScope as never,
            queryTerms: ['Angebot'],
          })
        ).rejects.toBeInstanceOf(EmailMailboxScopeError)
        await expect(
          service.resolveEmailIdentities({
            tenantId: TENANT,
            mailboxScope: mailboxScope as never,
            participants,
          })
        ).rejects.toBeInstanceOf(EmailMailboxScopeError)
      }
      expect(queries).toHaveLength(0)
    } finally {
      await db.destroy()
    }
  })

  describe('ranked search', () => {
    function rankedService(
      mailboxes: string[] = [ACCOUNT_A],
      intelligenceCoverage: Record<string, unknown> = {
        measurement_status: 'measured',
        prepared_signal_count: 0,
        configured_mailbox_count: 1,
      }
    ) {
      const { db, queries } = scriptedDb(() => [], mailboxes)
      const service = new EmailRetrievalGatewayService(
        db,
        {
          getCoverageSnapshot: async () => intelligenceCoverage,
        } as never,
        async () => 'existing-test-signing-key-at-least-32-characters'
      )
      const internals = service as any
      const rows = Array.from({ length: 30 }, (_, i) => ({
        id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
        subject: `Cedar ${i}`,
        from_email_norm: 'casey@example.test',
        from_name: 'Casey',
        direction: 'inbound',
        received_at: new Date(2026, 0, 30 - i),
        updated_at: new Date('2026-09-09T00:00:00Z'),
        source_provider: 'microsoft',
        account_email: 'owner@example.test',
        is_auto_generated: false,
        spam_state: null,
        has_attachments: false,
      }))
      vi.spyOn(internals, 'loadMailboxProfiles').mockResolvedValue([])
      const loadIds = vi
        .spyOn(internals, 'loadCandidateIds')
        .mockImplementation(async (input: any) =>
          rows
            .slice(input.candidateOffset, input.candidateOffset + input.candidateLimit + 1)
            .map((row) => ({ message_id: row.id, sparse_score: 1 }))
        )
      const loadRows = vi
        .spyOn(internals, 'loadCandidateRows')
        .mockImplementation(async (_tenant: unknown, ids: any) =>
          rows.filter((row) => ids.some((id: any) => id.message_id === row.id))
        )
      vi.spyOn(internals, 'loadObjectRefs').mockResolvedValue(new Map())
      vi.spyOn(internals, 'loadRawHeaders').mockResolvedValue(new Map())
      vi.spyOn(internals, 'loadSignals').mockResolvedValue(new Map())
      return { service, db, queries, loadIds, loadRows, mailboxes }
    }
    const query = {
      tenantId: TENANT,
      mailboxScope: OWNER_SCOPE,
      queryTerms: ['Cedar'],
      resultLimit: 5,
    }

    it("hands the candidate function the owner's mailboxes, never an empty account set", async () => {
      const f = rankedService([ACCOUNT_A, ACCOUNT_B])
      try {
        const result = await f.service.search({ ...query, sourceAccountIds: [ACCOUNT_B, 'x'] })
        expect((f.loadIds.mock.calls[0]![0] as any).sourceAccountIds).toEqual([ACCOUNT_B])
        expect(f.loadRows.mock.calls[0]![2]).toEqual({ userId: USER, accountIds: [ACCOUNT_B] })
        expect(result.mailbox_scope).toMatchObject({
          outcome: 'scoped',
          dropped_source_account_ids: ['x'],
        })

        await f.service.search(query)
        expect((f.loadIds.mock.calls[1]![0] as any).sourceAccountIds).toEqual([
          ACCOUNT_A,
          ACCOUNT_B,
        ])
      } finally {
        await f.db.destroy()
      }
    })

    it('runs no candidate query and returns a disclosed partial result without a mailbox', async () => {
      const f = rankedService([])
      try {
        const result = await f.service.search({
          ...query,
          participants: [{ email: 'casey@example.test', role: 'sender' }],
        })
        expect(f.loadIds).not.toHaveBeenCalled()
        expect(result.candidates).toEqual([])
        expect(result.status).toBe('partial')
        expect(result.continuation?.token ?? null).toBeNull()
        expect(result.mailbox_scope?.outcome).toBe('no_active_mailbox')
        expect(result.limitations.join(' ')).toContain('no active connected mailbox')
      } finally {
        await f.db.destroy()
      }
    })

    it.each([
      {
        name: 'no active mailbox',
        mailboxes: [] as string[],
        sourceAccountIds: undefined,
        outcome: 'no_active_mailbox',
      },
      {
        name: 'only a foreign requested mailbox',
        mailboxes: [ACCOUNT_A],
        sourceAccountIds: [ACCOUNT_B],
        outcome: 'requested_mailboxes_not_owned',
      },
    ])('withholds tenant intelligence volumes for $name', async (fixture) => {
      const tenantOnlyCount = 987_654_321
      const f = rankedService(fixture.mailboxes, {
        schema: 'sara.email-intelligence.coverage.v1',
        available: true,
        measurement_status: 'measured',
        message_count: tenantOnlyCount,
        rspamd_scanned_count: tenantOnlyCount - 1,
        gate_completed_count: tenantOnlyCount - 2,
        semantic_completed_count: tenantOnlyCount - 3,
        prepared_signal_count: tenantOnlyCount - 4,
        configured_mailbox_count: tenantOnlyCount - 5,
        active_owned_reply_identity_count: tenantOnlyCount - 6,
        unavailable_reason: null,
      })
      try {
        const result = await f.service.search({
          ...query,
          ...(fixture.sourceAccountIds ? { sourceAccountIds: fixture.sourceAccountIds } : {}),
        })

        expect(f.loadIds).not.toHaveBeenCalled()
        expect(result.mailbox_scope?.outcome).toBe(fixture.outcome)
        expect(result.coverage.prepared_email_intelligence).toMatchObject({
          measurement_status: 'undetermined',
          message_count: null,
          rspamd_scanned_count: null,
          gate_completed_count: null,
          semantic_completed_count: null,
          prepared_signal_count: null,
          configured_mailbox_count: 0,
          active_owned_reply_identity_count: null,
        })
        expect(JSON.stringify(result.coverage.prepared_email_intelligence)).not.toContain(
          String(tenantOnlyCount)
        )
      } finally {
        await f.db.destroy()
      }
    })

    it('refuses a continuation for another user, or after the mailbox scope changed', async () => {
      const f = rankedService([ACCOUNT_A])
      try {
        const first = await f.service.search(query)
        const token = first.continuation?.token
        expect(token).toBeTruthy()
        await expect(
          f.service.search({
            ...query,
            mailboxScope: { kind: 'owner', userId: OTHER_USER },
            continuationToken: token!,
          })
        ).rejects.toThrow(/mailbox scope/)
        f.mailboxes.push(ACCOUNT_B)
        await expect(f.service.search({ ...query, continuationToken: token! })).rejects.toThrow(
          /mailbox scope/
        )
        f.mailboxes.splice(1)
        const second = await f.service.search({ ...query, continuationToken: token! })
        expect(second.candidates.length).toBeGreaterThan(0)
      } finally {
        await f.db.destroy()
      }
    })

    it('re-checks the row owner on the candidate rows it hydrates', async () => {
      const { db, queries } = scriptedDb()
      try {
        await (new EmailRetrievalGatewayService(db) as any).loadCandidateRows(
          TENANT,
          [{ message_id: MESSAGE_A, sparse_score: 1 }],
          { userId: USER, accountIds: [ACCOUNT_A] }
        )
        const statement = queries.at(-1)!
        expect(statement.sql).toContain('readable_mailbox.user_id = "em"."user_id"')
        expect(statement.sql).toContain('FROM public.tenant_settings mailbox_read_setting')
        expect(statement.sql).toContain('em.source_account_id = ANY(ARRAY[')
        expect(statement.parameters).toContain(USER)
        expect(statement.parameters).toContain(ACCOUNT_A)
      } finally {
        await db.destroy()
      }
    })
  })
})

// Review of #1292, follow-up slice: what an owner-scoped result may state, and what it leaves out.
describe('mailbox scope disclosure', () => {
  const erika = () => [
    contactRow(PERSON_A, 'Erika', 'Muster', { email: 'contactb81101e4@example.invalid' }),
  ]

  it('discloses unavailable mail sync separately while retaining stored mail', async () => {
    const lastSuccess = '2026-11-06 09:14'
    const { db, queries } = recordingDb(query => {
      switch (statementKind(query.sql)) {
        case 'mailbox_scope':
          return [
            { id: ACCOUNT_A, status: 'active', provider: 'imap', sync_unavailable: { last_success_vienna: lastSuccess } },
            { id: ACCOUNT_B, status: 'active', provider: 'imap', sync_unavailable: { last_success_vienna: lastSuccess } },
            { id: ACCOUNT_C, status: 'active', provider: 'google', sync_unavailable: { last_success_vienna: null } },
            { id: PERSON_A, status: 'active', provider: 'microsoft', sync_unavailable: null },
            { id: PERSON_B, status: 'error', provider: 'imap', name: 'sync@example.invalid', sync_unavailable: { last_success_vienna: lastSuccess } },
            // Disconnected on purpose: read, not reported as a gap.
            { id: ACCOUNT_B, status: 'revoked', provider: 'imap', sync_unavailable: null },
            { id: ACCOUNT_C, status: 'paused', provider: 'imap', sync_unavailable: null },
          ]
        case 'sender_recency':
          return [{ id: MESSAGE_A, source_account_id: ACCOUNT_A, subject: 'Stored message', direction: 'inbound',
            effective_at: '2026-11-06T08:13:00Z' }]
        default:
          return []
      }
    })
    try {
      const result = await new EmailRetrievalGatewayService(db).senderRecency({
        tenantId: TENANT, userId: USER, participants: [], dateBasis: 'ingested_at',
      })
      expect(result.messages).toEqual([expect.objectContaining({ message_id: MESSAGE_A, subject: 'Stored message' })])
      expect(result.mailbox_scope).toMatchObject({
        active_mailbox_count: 5, effective_source_account_count: 5, inactive_mailbox_count: 2,
        mail_not_connected: [{ name: 'sync@example.invalid', last_success_vienna: lastSuccess }],
        mail_sync_unavailable: [
          { provider: 'imap', count: 2, last_success_vienna: lastSuccess },
          { provider: 'google', count: 1, last_success_vienna: null },
        ],
      })
      expect(result.limitations.join(' ')).toContain('mailboxes owned by the acting user or active ones explicitly granted for reading are eligible')
      expect(result.limitations.join(' ')).not.toContain('granted for reading were read')
      const syncNotices = result.limitations.filter(line => line.startsWith('Mail sync unavailable:'))
      expect(syncNotices).toEqual([
        'Mail sync unavailable: 2 IMAP mailboxes, last successful mail sync at 2026-11-06 09:14 (Europe/Vienna).',
        'Mail sync unavailable: 1 Google mailbox, no successful mail sync is recorded.',
      ])
      expect(result.limitations).toContainEqual(expect.stringContaining(`2 of the acting user's own mailbox(es) are not connected (sync@example.invalid: no new mail since the last sync at ${lastSuccess} (Europe/Vienna))`))

      const scope = queries.find(query => statementKind(query.sql) === 'mailbox_scope')!
      expect(scope.parameters).toEqual(expect.arrayContaining([TENANT, USER]))
      expect(scope.sql).toContain('AND (NOT EXISTS (\n            SELECT 1 FROM public.integration_secret')
      // A switched on mailbox without a recent run is a gap although its secret is there.
      expect(scope.sql).toMatch(/OR ia\.heartbeat_sync_enabled AND NOT EXISTS \(\s+SELECT 1 FROM public\.sync_run progress/)
      expect(scope.sql).toContain("ia.provider = 'imap' AND secret.secret_kind IN ('password', 'app_password')")
      expect(scope.sql).toContain("ia.provider IN ('google', 'microsoft') AND secret.secret_kind = 'oauth2'")
      expect(scope.sql).toContain('secret.integration_account_id = ia.id')
      expect(scope.sql).not.toContain('secret_ciphertext')
      expect(scope.sql).toContain("to_char(sr.finished_at AT TIME ZONE 'Europe/Vienna', 'YYYY-MM-DD HH24:MI')")
      expect(scope.sql).toMatch(/sr\.tenant_id = ia\.tenant_id\s+AND sr\.user_id = ia\.user_id\s+AND sr\.integration_account_id = ia\.id\s+AND sr\.product = 'mail'\s+AND sr\.status = 'success'\s+AND sr\.error IS NULL\s+AND sr\.finished_at IS NOT NULL\s+ORDER BY sr\.finished_at DESC\s+LIMIT 1/)
    } finally {
      await db.destroy()
    }
  })

  it('reports a mailbox in error as a disclosed partial, not an exhausted population', async () => {
    const { db } = scriptedDb(
      (kind) => (kind === 'person_lookup' ? erika() : []),
      [ACCOUNT_A],
      [ACCOUNT_B]
    )
    const service = new EmailRetrievalGatewayService(db)
    try {
      const partial = await service.senderRecency({
        tenantId: TENANT,
        userId: USER,
        participants: [{ name: 'Erika Muster' }],
      })
      expect(partial.mailbox_scope).toMatchObject({
        outcome: 'scoped',
        active_mailbox_count: 2,
        inactive_mailbox_count: 1,
      })
      expect(partial.coverage.predicate_exhausted).toBe(false)
      expect(partial.coverage.negative_claims_allowed).toBe(false)
      expect(partial.limitations.join(' ')).toContain('are not connected')

      const threads = await service.participantThreadRecency({
        tenantId: TENANT,
        userId: USER,
        participants: [{ name: 'Erika Muster' }],
      })
      expect(threads.coverage.negative_claims_allowed).toBe(false)

      // Negative pole: a filter that names only the active mailbox leaves nothing out.
      const whole = await service.senderRecency({
        tenantId: TENANT,
        userId: USER,
        participants: [{ name: 'Erika Muster' }],
        sourceAccountIds: [ACCOUNT_A],
      })
      expect(whole.mailbox_scope.inactive_mailbox_count).toBe(0)
      expect(whole.coverage.predicate_exhausted).toBe(true)
      expect(whole.coverage.negative_claims_allowed).toBe(true)
      expect(whole.limitations.join(' ')).not.toContain('are not connected')
    } finally {
      await db.destroy()
    }
  })

  it('reads the stored mail of a mailbox in error when it is the one requested', async () => {
    const { db, kinds } = scriptedDb(
      (kind) => (kind === 'person_lookup' ? erika() : []),
      [ACCOUNT_A],
      [ACCOUNT_B]
    )
    try {
      const result = await new EmailRetrievalGatewayService(db).senderRecency({
        tenantId: TENANT,
        userId: USER,
        participants: [{ name: 'Erika Muster' }],
        sourceAccountIds: [ACCOUNT_B],
      })
      expect(result.mailbox_scope).toMatchObject({
        outcome: 'scoped', dropped_source_account_ids: [], inactive_mailbox_count: 1,
      })
      expect(kinds()).toContain('sender_recency')
    } finally {
      await db.destroy()
    }
  })

  function rankedWithCoverage(mailboxes: string[], inactive: string[] = []) {
    const { db } = scriptedDb(() => [], mailboxes, inactive)
    const tenantCoverage = {
      schema: 'sara.email-intelligence.coverage.v1' as const,
      available: true,
      measurement_status: 'measured' as const,
      message_count: 19_014,
      rspamd_scanned_count: 13_195,
      gate_completed_count: 48_960,
      semantic_completed_count: 7,
      prepared_signal_count: 512,
      configured_mailbox_count: 9,
      active_owned_reply_identity_count: 4,
      unavailable_reason: null,
    }
    const service = new EmailRetrievalGatewayService(
      db,
      { getCoverageSnapshot: async () => tenantCoverage } as never,
      async () => 'existing-test-signing-key-at-least-32-characters'
    )
    const internals = service as any
    vi.spyOn(internals, 'loadMailboxProfiles').mockResolvedValue([])
    vi.spyOn(internals, 'loadCandidateIds').mockResolvedValue([])
    vi.spyOn(internals, 'loadCandidateRows').mockResolvedValue([])
    vi.spyOn(internals, 'loadObjectRefs').mockResolvedValue(new Map())
    vi.spyOn(internals, 'loadRawHeaders').mockResolvedValue(new Map())
    vi.spyOn(internals, 'loadSignals').mockResolvedValue(new Map())
    return { db, service }
  }

  it("withholds the tenant's prepared-intelligence volumes from an owner-scoped search", async () => {
    const { db, service } = rankedWithCoverage([ACCOUNT_A, ACCOUNT_B])
    try {
      const result = await service.search({
        tenantId: TENANT,
        mailboxScope: OWNER_SCOPE,
        queryTerms: ['Angebot'],
      })
      expect(result.coverage.configured_mailbox_count).toBe(2)
      expect(result.coverage.prepared_email_intelligence).toMatchObject({
        message_count: null,
        rspamd_scanned_count: null,
        gate_completed_count: null,
        semantic_completed_count: null,
        prepared_signal_count: null,
        configured_mailbox_count: 2,
        active_owned_reply_identity_count: null,
      })
      const published = JSON.stringify(result)
      for (const tenantVolume of ['19014', '13195', '48960', '512']) {
        expect(published).not.toContain(tenantVolume)
      }
    } finally {
      await db.destroy()
    }
  })

  it('reports an inactive owned mailbox on the ranked search as partial', async () => {
    const { db, service } = rankedWithCoverage([ACCOUNT_A], [ACCOUNT_B])
    try {
      const result = await service.search({
        tenantId: TENANT,
        mailboxScope: OWNER_SCOPE,
        queryTerms: ['Angebot'],
      })
      expect(result.status).toBe('partial')
      expect(result.mailbox_scope?.inactive_mailbox_count).toBe(1)
      expect(result.limitations.join(' ')).toContain('are in error')
    } finally {
      await db.destroy()
    }
  })

  it.each(['opportunity_research', 'work_planner_brief', 'retrieval_fusion'])(
    'refuses the retired tenant-wide reason %s',
    async (reason) => {
      const { db, queries } = scriptedDb()
      try {
        await expect(
          new EmailRetrievalGatewayService(db).search({
            tenantId: TENANT,
            mailboxScope: { kind: 'tenant_wide_unscoped', reason } as never,
            queryTerms: ['Angebot'],
          })
        ).rejects.toBeInstanceOf(EmailMailboxScopeError)
        expect(queries).toHaveLength(0)
      } finally {
        await db.destroy()
      }
    }
  )
})

describe('email detail disclosure snapshots', () => {
  const ATTACHMENT = '55555555-5555-4555-8555-555555555555'
  const descriptor = {ref: `email_attachment:${ATTACHMENT}`, filename: 'synthetic.pdf', mime_type: 'application/pdf',
    size_bytes: 123, dam_ingest_status: 'pending', asset_id: null, asset_ref: null, asset_version_id: null, has_extracted_text: false}
  const issued = {ref: `email_message:${MESSAGE_A}`, message_id: MESSAGE_A, thread_ref: `email_thread:${THREAD_A}`,
    subject: 'Synthetic message', from_email_norm: 'sender@example.com', direction: 'inbound',
    effective_at: '2026-10-17T09:00:00.000Z', body_preview: 'Stored snippet.', body_source: 'snippet',
    body_truncated: false, body_chars: 15, quoted_text_removed: false, attachments: [descriptor],
    attachments_has_more: false, inline_attachments_excluded_count: 0}
  function fixture(allowMessage = true, attachment: Omit<typeof descriptor, 'asset_id' | 'asset_ref' | 'asset_version_id'> & {asset_id: string | null; asset_ref: string | null; asset_version_id: string | null} = descriptor, presence: 'present' | 'unknown' = 'unknown', failAttachments = false) {
    return recordingDb(query => query.sql.includes('md5(jsonb_build_array(em.id') ? allowMessage ? [{
      id: MESSAGE_A, thread_id: THREAD_A, subject: issued.subject, from_email_norm: issued.from_email_norm,
      direction: issued.direction, effective_at: issued.effective_at, body_clean_text: null,
      snippet: issued.body_preview, quoted_text_removed: false, updated_at: '2026-10-17T09:01:00Z', source_revision: 'message-v1',
      source_declared_attachment_presence: presence,
    }] : [] : query.sql.includes('WITH message_attachments AS') ? (() => { if (failAttachments) throw new Error('attachment metadata unavailable'); return [{
      attachments: [{...attachment, id: ATTACHMENT}], inline_count: 0, source_revision: 'attachment-v1', graph_revision: 'attachment-graph-v1', updated_at: '2026-10-17T09:02:00Z',
    }] })() : undefined)
  }
  it('uses the same parent/mailbox and attachment authorizers without treating snippets/descriptors as original bodies', async () => {
    const {db, queries} = fixture()
    try {
      const snapshot = await new EmailRetrievalGatewayService(db).readMessageDetailDisclosureSnapshot({tenantId: TENANT,
        userId: USER, messageRef: issued.ref, issued})
      expect(snapshot).toMatchObject({role: 'email_detail_disclosure', body_source: 'snippet',
        original_body_authority: 'snippet_only', attachment_authority: 'metadata_only',
        source_refs: [issued.ref, descriptor.ref], attachment_revision: 'attachment-v1'})
      expect(snapshot).not.toHaveProperty('body_preview')
      expect(snapshot).not.toHaveProperty('snippet')
      const message = queries.find(query => query.sql.includes('md5(jsonb_build_array(em.id'))!
      expect(message.sql).toContain('em.deleted_at IS NULL')
      expect(message.sql).toContain('mr.no_ai_usage = TRUE OR mr.deleted_at IS NOT NULL')
      expect(message.sql).toContain('integration_account')
      const attachments = queries.find(query => query.sql.includes('WITH message_attachments AS'))!
      expect(attachments.sql).toContain('ea.email_message_id =')
      expect(attachments.sql).toContain('ea.deleted_at IS NULL')
      expect(attachments.sql).toContain('ar.no_ai_usage = TRUE OR ar.deleted_at IS NOT NULL')
      expect(attachments.sql).toContain('has_extracted_text')
      expect(attachments.sql).not.toContain('LIMIT')
      expect(message.parameters).toContain(USER)
      expect(message.parameters).toContain(TENANT)
    } finally {await db.destroy()}
  })
  it('hashes message content without ingestion or processing timestamps', async () => {
    const {db, queries} = fixture()
    try {
      await new EmailRetrievalGatewayService(db).readMessageDetailDisclosureSnapshot({tenantId: TENANT,
        userId: USER, messageRef: issued.ref, issued})
      const query = queries.find(query => query.sql.includes('md5(jsonb_build_array(em.id'))!
      const revision = query.sql.match(/md5\(jsonb_build_array\(em.id[\s\S]*? AS source_revision/)![0]
      expect(revision).toContain('em.body_clean_text')
      expect(revision).toContain('em.source_account_id')
      expect(revision).not.toMatch(/ingested_at|updated_at|to_jsonb\(em\)/)
      const attachments = queries.find(query => query.sql.includes('WITH message_attachments AS'))!
      expect(attachments.sql).toContain("to_jsonb(a) - 'updated_at'")
      expect(attachments.sql).toContain("to_jsonb(av) - 'updated_at'")
      expect(attachments.sql).toContain("to_jsonb(atx) - 'updated_at'")
    } finally {await db.destroy()}
  })
  it('retains only independently authorized message evidence when attachment metadata fails', async () => {
    for (const allowMessage of [true, false]) {
      const {db} = fixture(allowMessage, descriptor, 'unknown', true)
      try {
        const snapshot = await new EmailRetrievalGatewayService(db).readMessageDetailDisclosureSnapshot({tenantId: TENANT,
          userId: USER, messageRef: issued.ref, issued, allowChanged: true})
        if (allowMessage) expect(snapshot).toMatchObject({source_refs: [issued.ref], attachment_authority: 'unavailable', attachment_metadata_unavailable: true})
        else expect(snapshot).toBeNull()
      } finally {await db.destroy()}
    }
  })
  it('keeps changed content under fresh authority while dropping revoked attachment descriptors', async () => {
    const {db} = fixture(true, {...descriptor, size_bytes: 999})
    try {
      expect(await new EmailRetrievalGatewayService(db).readMessageDetailDisclosureSnapshot({tenantId: TENANT,
        userId: USER, messageRef: issued.ref, issued: {...issued, body_preview: 'Old source body.'}, allowChanged: true}))
        .toMatchObject({source_refs: [issued.ref, descriptor.ref]})
    } finally {await db.destroy()}
  })
  it('pins disclosure to the exact attached version and rejects substituted or missing version metadata', async () => {
    const assetId = '66666666-6666-4666-8666-666666666666'
    const versionId = '77777777-7777-4777-8777-777777777777'
    const linked = {...descriptor, asset_id: assetId, asset_ref: `asset:${assetId}`, asset_version_id: versionId}
    for (const candidate of [linked, {...linked, asset_version_id: assetId},
      {...linked, asset_version_id: '88888888-8888-4888-8888-888888888888'},
      {...linked, asset_version_id: null},
      Object.fromEntries(Object.entries(linked).filter(([key]) => key !== 'asset_version_id'))]) {
      const {db} = fixture(true, linked)
      try {
        const snapshot = await new EmailRetrievalGatewayService(db).readMessageDetailDisclosureSnapshot({
          tenantId: TENANT, userId: USER, messageRef: issued.ref,
          issued: {...issued, attachments: [candidate]},
        })
        if (candidate === linked) expect(snapshot?.role).toBe('email_detail_disclosure')
        else expect(snapshot).toBeNull()
      } finally {await db.destroy()}
    }
  })
  it('validates issued attachment source truth against the current authorized parent', async () => {
    for (const presence of ['present', 'unknown'] as const) {
      const { db } = fixture(true, descriptor, presence)
      try {
        const snapshot = await new EmailRetrievalGatewayService(db).readMessageDetailDisclosureSnapshot({
          tenantId: TENANT, userId: USER, messageRef: issued.ref,
          issued: { ...issued, source_declared_attachment_presence: 'present', attachment_acquisition_status: 'unknown' },
        })
        if (presence === 'present') expect(snapshot?.role).toBe('email_detail_disclosure')
        else expect(snapshot).toBeNull()
      } finally { await db.destroy() }
    }
  })
  it('refuses denied parents, changed attachment descriptors and unissued full-body claims', async () => {
    for (const [allowMessage, attachment, candidate] of [
      [false, descriptor, issued],
      [true, {...descriptor, size_bytes: 999}, issued],
      [true, descriptor, {...issued, body_source: 'body_clean_text'}],
      [true, descriptor, {...issued, body_preview: 'Not in the stored source.'}],
      [true, descriptor, {...issued, message_id: THREAD_A}],
      [true, descriptor, {...issued, source_declared_attachment_presence: 'present'}],
      [true, descriptor, {...issued, attachment_acquisition_status: 'complete'}],
    ] as const) {
      const {db} = fixture(allowMessage, attachment)
      try {
        expect(await new EmailRetrievalGatewayService(db).readMessageDetailDisclosureSnapshot({tenantId: TENANT,
          userId: USER, messageRef: issued.ref, issued: candidate})).toBeNull()
      } finally {await db.destroy()}
    }
  })
})


describe('Question-ranked mail preserves exact participant roles', () => {
  async function run(participants: Array<{ email?: string; name?: string; role?: 'sender' | 'recipient' | 'any' }>,
    rowsForQuery?: (query: CompiledQuery) => unknown[] | undefined, extra: Partial<Parameters<EmailRetrievalGatewayService['questionRanking']>[0]> = {}) {
    const { db, queries } = recordingDb(rowsForQuery)
    const ranking = vi.spyOn(PreparedRetrievalBranchProvider.prototype, 'prepareDomainRanking')
      .mockImplementation(async input => ({ query: sql`SELECT * FROM (${input.eligibleSources}) eligible`,
        semanticAvailable: false, rankingIdentity: 'test-ranking', limitations: [] }))
    try {
      const result = await new EmailRetrievalGatewayService(db).questionRanking({
        tenantId: TENANT, userId: USER, question: 'Requested evidence', participants, ...extra,
      })
      return { result, queries, rankingCalls: ranking.mock.calls.length }
    } finally { ranking.mockRestore(); await db.destroy() }
  }

  it.each(['sender', 'recipient', 'any', undefined] as const)(
    'executes role %s without substituting a sender-only question', async role => {
      const { queries, result, rankingCalls } = await run([{ email: 'casey@example.test', role }])
      const candidate = queries.find(q => q.sql.startsWith('SELECT source_id,lexical_score'))!
      const hydration = queries.find(q => q.sql.startsWith('WITH narrowed AS MATERIALIZED'))!
      expect(rankingCalls).toBe(1)
      for (const query of [candidate, hydration]) {
        expect(query.sql).toContain('em.tenant_id=')
        expect(query.sql).toContain('em.source_account_id=ANY(')
        expect(query.parameters).toContain(ACCOUNT_A)
        expect(query.parameters).toContain('casey@example.test')
        expect(query.sql.includes('jsonb_array_elements_text')).toBe(role !== 'sender')
        if (role === 'recipient') expect(query.sql).not.toContain('em.from_email_norm=ANY(')
        else expect(query.sql).toContain('em.from_email_norm=ANY(')
      }
      expect(queries.filter(q => q.sql.includes('SELECT ia.id, ia.status'))).toHaveLength(2)
      expect(result.resolution?.requested_roles).toEqual([role ?? 'any'])
      expect(result.records).toEqual([])
    }
  )

  it('pairs each selector address with its own role in both query stages', async () => {
    const { queries } = await run([{ email: 'sender@example.test', role: 'sender' },
      { email: 'recipient@example.test', role: 'recipient' }])
    for (const query of queries.filter(q => q.sql.startsWith('SELECT source_id,lexical_score') ||
      q.sql.startsWith('WITH narrowed AS MATERIALIZED'))) {
      expect(query.sql).toMatch(/em.from_email_norm=ANY\([^)]*\) OR EXISTS/)
      // The first lookups only name the mails that hold any of the addresses. The roles decide after them, last.
      expect(query.parameters.filter(value => typeof value === 'string' && value.endsWith('@example.test')).slice(-2))
        .toEqual(['sender@example.test', 'recipient@example.test'])
    }
  })

  it('scores and loads only the page of a person list in order of time, and counts all of them', async () => {
    const ids = [1, 2, 3].map(index => `99999999-0000-4000-8000-00000000000${index}`)
    const { queries, result } = await run([{ email: 'casey@example.test', role: 'any' }], query =>
      query.sql.includes('AS effective_at') && query.sql.includes('SELECT em.id,em.body_hash,em.updated_at')
        ? ids.map((id, index) => ({ id, body_hash: id, updated_at: new Date(0), effective_at: new Date(Date.UTC(2026, 11, index + 1)), held: [] }))
        : query.sql.includes('::text AS query') ? [{ query: "'evidence'", word: '', phrase: '' }]
          : query.sql.startsWith('SELECT source_id,lexical_score') ? ids.slice(1).map(id => ({ source_id: id, lexical_score: 0, semantic_score: null, ranking_score: 0 })) : undefined,
      { orderBy: 'newest_first', page: { offset: 0, size: 2 } })
    expect(result.dated_page).toEqual({ total: 3, offset: 0 })
    // Under row security that table takes every thread of the tenant from the disk. The addresses of each header are stored apart.
    expect(queries.filter(q => q.sql.startsWith('WITH scope AS') && q.sql.includes('thread_participant'))).toEqual([])
    const later = queries.filter(q => q.sql.startsWith('SELECT source_id,lexical_score') || q.sql.includes('narrowed AS MATERIALIZED'))
    expect(later).toHaveLength(2)
    for (const query of later) {
      const named = JSON.stringify(query.parameters)
      expect(named).toContain(ids[2])
      expect(named).toContain(ids[1])
      expect(named).not.toContain(ids[0])
    }
  })

  describe('a question alone', () => {
    const id = (index: number) => `99999999-0000-4000-8000-00000000000${index}`
    const mail = (index: number, more: { score?: number; held?: string[]; noise_level?: string; passages?: number } = {}) => ({ id: id(index), body_hash: `hash-${index}`, updated_at: new Date(0),
      effective_at: new Date(Date.UTC(2026, 11, index)), noise_level: null, score: null, ...more })
    const failed = async () => { throw new Error('canceling statement due to statement timeout') }
    type Stage = ReturnType<typeof mail>[] | typeof failed
    const near = (passages = 600) => [mail(2, { score: -0.1, passages }), mail(3, { score: -0.2, passages, noise_level: 'high' }), mail(4, { score: -0.3, passages })]
    /** Mail 1 holds both words, mail 2 one. By meaning mail 2 leads, mail 3 is bulk mail. "mails" is a common word. */
    const ask = async ({ words = [mail(1, { held: ['lektorat', 'vorschau'] }), mail(2, { held: ['lektorat'] })], meaning = near(), listed = 4, vector = true, latest = [], lexemes = ['lektorat', 'mails', 'vorschau'], ...extra }:
      { words?: Stage; meaning?: Stage; latest?: Stage; listed?: number; vector?: boolean; lexemes?: string[] } & Partial<Parameters<EmailRetrievalGatewayService['questionRanking']>[0]> = {}) => {
      const embedding = vi.spyOn(PreparedEmbeddingService.prototype, 'embedQuery').mockImplementation(async () => {
        if (!vector) throw new Error('EMBEDDING_UNAVAILABLE')
        return { vector: Array(1536).fill(0.1), dimensions: 1536, provider: 'openai', model: 'text-embedding-3-small', tokenCount: 1 }
      })
      const stage = (found: Stage) => (typeof found === 'function' ? found() : found) as never
      try {
        const { queries, result } = await run([], ({ sql: text }) => text.includes('AS lexemes') ? [{ query: "'x'", word: '', phrase: '', lexemes }]
          : text.startsWith('WITH picked AS') ? [{ word: 'mails', mails: 200, sampled: 800 }]
            : text.startsWith('SELECT em.id,em.body_hash') && text.includes('LIMIT') ? stage(latest)
            : text.startsWith('WITH held AS') ? stage(words)
              : text.startsWith('WITH near AS') ? stage(meaning)
                : text.startsWith('WITH allowed AS') ? [mail(4, { score: -0.3 }), mail(3, { score: -0.4 })]
                  : text.startsWith('SELECT count(*)::int AS mails FROM (SELECT 1') ? [{ mails: listed }]
                    : text.startsWith('WITH scope AS') ? [4, 3, 2, 1].map(index => mail(index, { held: index === 1 ? ['lektorat'] : [] }))
                      : text.startsWith('SELECT ref.object_id AS id,-min(') ? [{ id: id(2), score: -0.1 }] : undefined,
        { participants: undefined, page: { offset: 0, size: 3 }, ...extra })
        const ranked = queries.find(query => query.sql.startsWith('SELECT source_id,lexical_score')) ?? queries.find(query => query.sql.includes('narrowed AS MATERIALIZED'))
        return { queries, result, embedded: embedding.mock.calls.length, page: [1, 2, 3, 4].filter(index => JSON.stringify(ranked?.parameters ?? []).includes(id(index))), said: result.limitations.join(' ') }
      } finally { embedding.mockRestore() }
    }

    it('finds its mails over the two indexes and never reads the mailbox', async () => {
      const { queries, result, page, said } = await ask()
      // An empty search term matched every mail. Each such search read all texts until its time limit.
      expect(queries.filter(query => query.sql.includes('sara_email_search_candidates_v2'))).toEqual([])
      const whole = queries.filter(({ sql: text }) => /FROM public\.email_message\b/.test(text) && !/search_vector @@|binary_quantize|em\.id\s*=\s*ANY|reference_units|last_mail\.received_at IS/.test(text))
      expect(whole.map(query => query.sql.slice(0, 120))).toEqual([])
      expect(queries.length).toBeLessThanOrEqual(19)
      expect(page).toEqual([1, 2, 4])
      expect(result.dated_page).toEqual({ total: 4, offset: 0 })
      const words = queries.find(query => query.sql.startsWith('WITH held AS'))!
      expect(words.sql).toContain("'lektorat'")
      expect(words.sql).not.toContain("'mails'")
      expect(said).toContain('searched for "lektorat", "vorschau"')
      expect(said).toContain('Too common to search: "mails"')
      expect(said).toContain('the 600 closest passages were taken')
    })

    it('asks only the own readable mail which words are common', async () => {
      const { queries } = await ask()
      const [sample] = queries.filter(query => query.sql.startsWith('WITH picked AS'))
      expect(sample!.sql).toContain('user_id=owner.user_id')
      expect(sample!.sql).toContain('mr.no_ai_usage = TRUE')
      // Statistics of the whole table would tell what other tenants write about.
      expect(queries.filter(query => /^EXPLAIN|pg_stats/.test(query.sql))).toEqual([])
    })

    it('answers with one part when the other does not finish, and says what is missing', async () => {
      const byWords = await ask({ meaning: failed })
      expect(byWords.page).toEqual([1, 2])
      expect(byWords.said).toContain('The meaning of the question could not be compared this time.')
      const byMeaning = await ask({ words: failed })
      expect(byMeaning.page).toEqual([2, 3, 4])
      expect(byMeaning.said).toContain('The search by words did not finish.')
      await expect(ask({ words: failed, meaning: failed })).rejects.toThrow('statement timeout')
    })

    it('compares every indexed mail within the filters when the index scan found too few', async () => {
      const { page, said } = await ask({ words: [], meaning: near(22) })
      expect(page).toEqual([3, 4])
      expect(said).toContain('By meaning: all 2 mails within the filters that have a meaning index were compared.')
      expect(said).not.toContain('600')
    })

    it('says that nothing was found, and that the meaning could not be compared', async () => {
      const { said, result } = await ask({ words: [], vector: false })
      expect(said).toContain('searched for "lektorat", "vorschau"')
      expect(said).toContain('The meaning of the question could not be compared this time.')
      expect(said).toContain('No mail was found that way. All mails within the filters are listed in order of time.')
      expect(said).not.toContain('no word that tells mails apart')
      expect(result.fallback).toBe(true)
      expect((await ask({ lexemes: ['mails'], vector: false })).said).toContain('the question has no word that tells mails apart')
    })

    it('gives mails with the same word score the same rank, so the closest one leads', async () => {
      const { page, result } = await ask({ words: [1, 2, 3].map(index => mail(index, { held: ['lektorat'] })),
        meaning: [3, 1, 2].map((index, at) => mail(index, { score: -at, passages: 600 })), page: { offset: 0, size: 1 } })
      expect(page).toEqual([3])
      expect(result.dated_page).toEqual({ total: 3, offset: 0 })
    })

    it('lists all mails by time when no topic was given, without a gap, a guess from the question or a vector of it', async () => {
      const latest = [4, 3, 2].map(index => mail(index)), page = { offset: 0, size: 2 }
      const asked = await ask({ lexemes: ['lektorat', 'mails'], orderBy: 'newest_first', latest, page })
      expect(asked.page).toEqual([3, 4])
      expect(asked.result.dated_page).toEqual({ total: 3, offset: 0, open: true })
      const [walk] = asked.queries.filter(({ sql: text }) => text.includes('LIMIT 3'))
      expect(walk!.sql).toMatch(/ORDER BY COALESCE\(em\.received_at,em\.sent_at,em\.ingested_at\) DESC,em\.id DESC LIMIT 3$/)
      expect(walk!.sql).not.toContain('search_vector')
      expect(asked.said).toContain('No topic was given: to get the latest on a topic, name it in topic_terms.')
      expect(asked.queries.filter(({ sql: text }) => /^WITH (held|near|picked) AS/.test(text))).toEqual([])
      expect(asked.embedded).toBe(0)
      // A long period is walked in the same way, never ordered by closeness.
      expect((await ask({ orderBy: 'newest_first', latest, page, listed: 2_001, dateRange: { from: '2026-12-01T00:00:00Z' } })).said).toContain('No topic was given')
    })

    it('orders by time only where that leaves nothing to chance', async () => {
      await expect(ask({ orderBy: 'newest_first', latest: failed })).rejects.toThrow('statement timeout')
      const period = { dateRange: { from: '2026-12-01T00:00:00Z' }, page: { offset: 0, size: 2 } }
      const dated = await ask({ orderBy: 'newest_first', ...period })
      expect(dated.page).toEqual([3, 4])
      expect(dated.said).toContain('Every mail within the filters is listed.')
      expect((await ask(period)).page).toEqual([1, 2])
      // A long period is searched like the whole mailbox.
      expect((await ask({ ...period, listed: 2_001 })).said).toContain('the 600 closest passages were taken')
    })
  })

  it('does not query or embed when no active owned mailbox exists', async () => {
    const { queries, result, rankingCalls } = await run([{ email: 'casey@example.test', role: 'any' }],
      query => query.sql.includes('SELECT ia.id, ia.status') ? [] : undefined)
    expect(rankingCalls).toBe(0)
    expect(result.readable).toBe(false)
    expect(queries.some(q => q.sql.startsWith('SELECT source_id,lexical_score'))).toBe(false)
    expect(queries.some(q => q.sql.startsWith('SELECT native.*'))).toBe(false)
  })

  it('fails closed if current mailbox ownership changes during ranking preparation', async () => {
    let mailboxReads = 0
    await expect(run([{ email: 'casey@example.test', role: 'any' }], query =>
      query.sql.includes('SELECT ia.id, ia.status')
        ? (++mailboxReads === 1 ? [{ id: ACCOUNT_A, status: 'active' }] : [{ id: ACCOUNT_B, status: 'active' }])
        : undefined)).rejects.toThrow(/Mailbox authority changed/)
  })

  it('withholds candidates if current Contact authority is revoked during preparation', async () => {
    let personReads = 0
    await expect(run([{ name: 'Casey Example', role: 'any' }], query =>
      query.sql.includes('FROM public.contact p')
        ? (++personReads === 1 ? [{ id: PERSON_A, first_name: 'Casey', last_name: 'Example',
            contacts: { email: 'casey@example.test' } }] : [])
        : undefined)).rejects.toThrow(/Current Contact authority or participant address mapping changed/)
  })

  it('rejects unknown roles before mailbox access or ranking', async () => {
    const { db, queries } = recordingDb()
    try {
      await expect(new EmailRetrievalGatewayService(db).questionRanking({ tenantId: TENANT,
        userId: USER, question: 'Requested evidence',
        participants: [{ email: 'casey@example.test', role: 'unknown' as never }],
      })).rejects.toThrow(/participant role is unsupported/)
      expect(queries).toEqual([])
    } finally { await db.destroy() }
  })

  it('rejects ambiguous current Contact identities before ranking', async () => {
    const { db, queries } = recordingDb(query => query.sql.includes('FROM public.contact') ? [
      { id: PERSON_A, first_name: 'Casey', last_name: 'Example', contacts: [] },
      { id: PERSON_B, first_name: 'Casey', last_name: 'Example', contacts: [] },
    ] : undefined)
    const ranking = vi.spyOn(PreparedRetrievalBranchProvider.prototype, 'prepareDomainRanking')
    try {
      await expect(new EmailRetrievalGatewayService(db).questionRanking({ tenantId: TENANT,
        userId: USER, question: 'Requested evidence', participants: [{ name: 'Casey Example', role: 'any' }],
      })).rejects.toThrow(/participant did not resolve unambiguously/)
      expect(ranking).not.toHaveBeenCalled()
      expect(queries.some(q => q.sql.startsWith('SELECT source_id,lexical_score'))).toBe(false)
    } finally { ranking.mockRestore(); await db.destroy() }
  })
})

describe('positive plain-term lexical candidate filtering', () => {
  async function capture(queryTerms?: string[]) {
    const { db, queries } = recordingDb()
    let captured: Parameters<PreparedRetrievalBranchProvider['prepareDomainRanking']>[0] | undefined
    const prepare = PreparedRetrievalBranchProvider.prototype.prepareDomainRanking
    const provider = new PreparedRetrievalBranchProvider(db, { embeddings: {
      embedQuery: async () => ({ vector: [0.1, 0.2, 0.3], dimensions: 3, tokenCount: 3,
        provider: 'fixture', model: 'fixture-embedding' }),
    } })
    const ranking = vi.spyOn(PreparedRetrievalBranchProvider.prototype, 'prepareDomainRanking')
      .mockImplementation(async input => { captured = input; return prepare.call(provider, input) })
    try {
      const result = await new EmailRetrievalGatewayService(db).questionRanking({
        tenantId: TENANT, userId: USER, question: 'foo OR -bar', queryTerms,
      })
      return { eligible: captured!.eligibleSources.compile(db),
        predicate: captured!.lexicalPredicate?.compile(db), result, queries }
    } finally { ranking.mockRestore(); await db.destroy() }
  }

  it('adds the same positive plain query as an internal boolean without filtering the common source population', async () => {
    const { eligible, predicate, result, queries } = await capture(['-foo OR -bar', 'Joerg'])
    expect(predicate?.sql).toBe('eligible.lexical_match')
    expect(eligible.sql).toContain('em.search_vector @@ (SELECT COALESCE(string_agg')
    expect(eligible.sql).toContain(' AS lexical_match')
    expect(eligible.sql.match(/plainto_tsquery\('simple',term.value\)/g)).toHaveLength(2)
    expect(eligible.sql).not.toContain('websearch_to_tsquery')
    const [projection, where] = eligible.sql.split('FROM public.email_message em WHERE ')
    expect(projection).toContain(' AS lexical_match')
    expect(where).not.toContain('lexical_match')
    expect(where).not.toContain('@@')
    expect(where).toContain('em.tenant_id=')
    expect(where).toContain('em.deleted_at IS NULL')
    expect(where).toContain('em.source_account_id=ANY(')
    expect(eligible.parameters.filter(value => value === '-foo OR -bar')).toHaveLength(2)
    expect(eligible.parameters.filter(value => value === 'Joerg')).toHaveLength(2)
    expect(eligible.parameters.filter(value => value === 'Jorg')).toHaveLength(2)
    const deliveredSelect = queries.find(query => query.sql.startsWith('SELECT source_id,lexical_score'))!.sql
    expect(deliveredSelect.slice(0, deliveredSelect.indexOf(' FROM ('))).not.toContain('lexical_match')
    expect(result.records).toEqual([])
  })

  it.each([undefined, [], [' a ']])('leaves fallback websearch unchanged for normalized terms %j', async queryTerms => {
    const { eligible, predicate } = await capture(queryTerms)
    expect(predicate).toBeUndefined()
    expect(eligible.sql).toContain("websearch_to_tsquery('simple',public.unaccent(")
    expect(eligible.sql).not.toContain('lexical_match')
    expect(eligible.sql).not.toContain('@@')
    expect(eligible.parameters).toContain('foo OR -bar')
  })

  it('ANDs the extra predicate only into lexical discovery while preserving semantic SQL, authority, parameters and identity', async () => {
    const { db } = recordingDb()
    const provider = new PreparedRetrievalBranchProvider(db, { embeddings: {
      embedQuery: async () => ({ vector: [0.1, 0.2, 0.3], dimensions: 3, tokenCount: 3,
        provider: 'fixture', model: 'fixture-embedding' }),
    } })
    const eligibleSources = sql`SELECT ${MESSAGE_A}::uuid AS source_id, 'email_message'::text AS object_type,
      0::float8 AS lexical_score, NULL::timestamptz AS occurred_at, true AS lexical_match
      WHERE ${TENANT}::uuid IS NOT NULL`
    const input = { tenantId: TENANT, userId: USER, domain: 'email' as const,
      question: 'Existing source question', eligibleSources }
    try {
      const baseline = await provider.prepareDomainRanking(input)
      const filtered = await provider.prepareDomainRanking({ ...input, lexicalPredicate: sql`eligible.lexical_match` })
      const before = baseline.query.compile(db), after = filtered.query.compile(db)
      const original = 'SELECT source_id, object_type FROM eligible WHERE lexical_score > 0'
      expect(after.sql).toBe(before.sql.replace(original, original + ' AND (eligible.lexical_match)'))
      expect(after.parameters).toEqual(before.parameters)
      expect(after.sql).toContain('UNION SELECT source_id, object_type FROM semantic')
      expect(after.sql).toContain('object_ref.no_ai_usage = FALSE')
      expect(after.sql).toContain('withheld.no_ai_usage = TRUE')
      expect(after.parameters).toContain('mailbox_read_grants')
      expect(after.sql).not.toContain('lexical_score > 0 OR')
      expect(filtered.rankingIdentity).toBe(baseline.rankingIdentity)
      expect(filtered.semanticAvailable).toBe(true)
      expect(filtered.limitations).toEqual(baseline.limitations)
    } finally { await db.destroy() }
  })
})


describe('authorized parent attachment source truth metadata', () => {
  it.each([true, false])('keeps parent source declaration separate from local row counts (parent readable=%s)', async readable => {
    const parent = { source_provider: 'microsoft', has_attachments: false,
      raw: { hasAttachments: true, id: 'PRIVATE_PROVIDER_ID' } }
    const { db, queries } = recordingDb(query => query.sql.includes('WITH readable_messages AS')
      ? readable ? [{ ref: `email_message:${MESSAGE_A}`, attachments: [],
          source_declared_attachment_presence: parent.raw.hasAttachments === true ? 'present' : 'unknown' }] : []
      : undefined)
    try {
      const result = await new EmailRetrievalGatewayService(db).readAttachmentMetadata({ tenantId: TENANT,
        userId: USER, recordRefs: [`email_message:${MESSAGE_A}`] })
      expect(result).toEqual(readable ? [{ ref: `email_message:${MESSAGE_A}`, has_attachments: false,
        attachment_count: 0, attachments: [], attachments_has_more: false,
        source_declared_attachment_presence: 'present', attachment_acquisition_status: 'unknown' }] : [])
      expect(JSON.stringify(result)).not.toMatch(/PRIVATE_PROVIDER_ID|hasAttachments|"raw"/)
      const query = queries.find(query => query.sql.includes('WITH readable_messages AS'))!
      expect(query.sql).toContain("em.raw->'hasAttachments' = 'true'::jsonb")
      expect(query.sql).toContain('bool_or(r.source_declared_attachment_presence')
      expect(query.sql).toContain('em.deleted_at IS NULL')
      expect(query.sql).toContain('mr.no_ai_usage = TRUE OR mr.deleted_at IS NOT NULL')
      expect(query.sql).toContain('ea.deleted_at IS NULL')
      expect(query.sql).toContain('ar.no_ai_usage = TRUE OR ar.deleted_at IS NOT NULL')
      expect(query.parameters).toContain(USER)
      expect(query.parameters).toContain(TENANT)
    } finally { await db.destroy() }
  })
})

describe('email.thread_conversation full body authority', () => {
  it.each([
    { fields: { body_clean_text: ' Clean ASMÖ ', body_text: 'Original ASMÖ ', body_html: null }, expected: 'Original ASMÖ', source: 'body_clean_text' },
    { fields: { body_clean_text: null, body_text: 'Full ASMÖ facts beyond the snippet.', body_html: null }, expected: 'Full ASMÖ facts beyond the snippet.', source: 'body_text' },
    { fields: { body_clean_text: null, body_text: null, body_html: '<p>Full ASMÖ &amp; ESG facts.</p>' }, expected: 'Full ASMÖ & ESG facts.', source: 'body_html' },
  ])('serves raw $source content in the canonical speaker view while detail keeps its legacy precedence', async ({ fields, expected, source }) => {
    const thread = '47b7ae33-4313-43e4-877d-05383f1adfab'
    const { db, queries } = recordingDb(query => {
      if (query.sql.includes('SELECT t.id, COALESCE(mt.matching_subject')) return [{ id: thread, subject: 'Topic' }]
      if (query.sql.includes('SELECT visible.* FROM')) return [{ id: MESSAGE_A, thread_id: thread,
        subject: 'Topic', from_email_norm: 'recipient@example.test', from_name: null, direction: 'inbound',
        snippet: 'Partial snippet without the required facts.', quoted_text_removed: false,
        effective_at: '2026-10-20T10:00:00Z', sent_at: null, received_at: '2026-10-20T10:00:00Z', ...fields }]
      return undefined
    })
    try {
      const result = await new EmailRetrievalGatewayService(db).threadConversation({ tenantId: TENANT, userId: USER, threadRef: `email_thread:${thread}` })
      expect(result.records).toHaveLength(1)
      expect(result.records[0]).toMatchObject({ body_source: 'speaker_view', ref: `email_message:${MESSAGE_A}`,
        thread_context:{detail_access: {domain:'email',read_mode:'detail',record_ref_field:'ref'}} })
      expect(result.records[0].body_text).toContain(expected.trim())
      expect(result.records[0]).not.toHaveProperty('source_links')
      const read = queries.find(query => query.sql.includes('SELECT visible.* FROM'))!
      expect(read.sql).toContain('em.body_text, em.body_html')
      expect(read.sql).toContain('no_ai_usage')
      expect(read.parameters).toContain(TENANT)
      expect(read.parameters).toContain(USER)
    } finally { await db.destroy() }
  })
})


describe('9.12 source links in complete conversations', () => {
  it('keeps the actual URL beside cleaned thread text and includes it in the revision', async () => {
    const thread = '47b7ae33-4313-43e4-877d-05383f1adfab'
    let url = 'https://example.test/robert/book?one=1&two=2'
    const { db } = recordingDb(query => {
      if (query.sql.includes('SELECT t.id, COALESCE(mt.matching_subject')) return [{ id: thread, subject: 'Topic' }]
      if (query.sql.includes('SELECT visible.* FROM')) return [{ id: MESSAGE_A, thread_id: thread,
        subject: 'Topic', from_email_norm: 'recipient@example.test', from_name: null, direction: 'inbound',
        body_clean_text: 'Treffen wir uns.', body_text: null, body_html: `<a href="${url.replaceAll('&', '&amp;')}">Roberts Termin</a>`,
        snippet: null, quoted_text_removed: false, effective_at: '2026-10-20T10:00:00Z', sent_at: null, received_at: null }]
      return undefined
    })
    try {
      const service = new EmailRetrievalGatewayService(db)
      const first = await service.threadConversation({ tenantId: TENANT, userId: USER, threadRef: `email_thread:${thread}` })
      expect(first.records[0]).toMatchObject({ body_source: 'speaker_view', participants: [expect.objectContaining({
        email: 'recipient@example.test', links: [expect.objectContaining({url})] })] })
      expect(first.records[0].body_text).toContain('Roberts Termin')
      expect(first.records[0]).not.toHaveProperty('source_links')
      url = 'https://example.test/changed'
      const second = await service.threadConversation({ tenantId: TENANT, userId: USER, threadRef: `email_thread:${thread}` })
      expect(second.revision).not.toBe(first.revision)
    } finally { await db.destroy() }
  })
})

describe('question ranking parallel preparation and ID-first hydration', () => {
  const embedding = { vector: [0.1, 0.2, 0.3], dimensions: 3, tokenCount: 3,
    provider: 'fixture', model: 'fixture' }
  const input = { tenantId: TENANT, userId: USER, question: 'fixture evidence', queryTerms: ['fixture'] }
  function fixture(matched = false) {
    return recordingDb(query => {
      if (query.sql.includes('::text AS query')) return [{ query: "'fixture':*" }]
      if (matched && query.sql.startsWith('SELECT source_id,lexical_score')) {
        return [{ source_id: MESSAGE_A, lexical_score: 2, ranking_score: 1 }]
      }
      return undefined
    })
  }

  it('embeds once after the checkpoint while all sparse pages advance, retaining every ID', async () => {
    const { db, queries } = fixture(true)
    const service = new EmailRetrievalGatewayService(db)
    let checkpoint = false
    let finishEmbedding!: (value: typeof embedding) => void
    const embed = vi.spyOn(PreparedEmbeddingService.prototype, 'embedQuery').mockImplementation(async args => {
      expect(checkpoint).toBe(true)
      expect(args).toEqual({ tenantId: TENANT, userId: USER, query: input.question, signal: undefined })
      return new Promise(resolve => { finishEmbedding = resolve })
    })
    const candidate = (index: number) => ({ message_id: `99999999-0000-4000-8000-${String(index).padStart(12, '0')}`, sparse_score: 1 })
    const pages = vi.spyOn(service as any, 'loadCandidateIds').mockImplementation(async (args: any) => {
      expect(embed).toHaveBeenCalledTimes(1)
      expect(checkpoint).toBe(true)
      if (args.candidateOffset === 1000) finishEmbedding(embedding)
      return Array.from({ length: args.candidateOffset === 1000 ? 1 : 501 },
        (_, i) => candidate(args.candidateOffset + i))
    })
    try {
      const result = await service.questionRanking({ ...input, onSourceCandidates: () => { checkpoint = true } })
      expect(pages.mock.calls.map(([args]: any) => args.candidateOffset)).toEqual([0, 500, 1000])
      expect(result.stage_timings.sparse_candidate_pages).toBe(3)
      expect(result.stage_timings.embedding_ms).toBeGreaterThanOrEqual(0)
      const ranking = queries.find(q => q.sql.startsWith('SELECT source_id,lexical_score'))!
      expect(ranking.parameters.some(value => typeof value === 'string' &&
        value.startsWith('[{"message_id"') && JSON.parse(value).length === 1001)).toBe(true)
      const hydration = queries.find(q => q.sql.startsWith('WITH narrowed AS MATERIALIZED'))!
      expect(hydration.sql).toContain('SELECT unnest(')
      expect(hydration.sql).toContain('CROSS JOIN LATERAL')
      expect(hydration.sql).toContain('native.id=selected.id')
      expect(hydration.sql).toContain('OFFSET 0')
      expect(hydration.sql).toContain('native.id IN(SELECT em.id')
      expect(hydration.parameters).toContain(MESSAGE_A)
      expect(hydration.parameters).toContain(USER)
      expect(hydration.sql).toContain('mr.no_ai_usage = TRUE OR mr.deleted_at IS NOT NULL')
    } finally { embed.mockRestore(); await db.destroy() }
  })

  it('retains native fallback and the existing semantic-failure limitation when embedding fails', async () => {
    const { db, queries } = fixture()
    const embed = vi.spyOn(PreparedEmbeddingService.prototype, 'embedQuery').mockRejectedValue(null)
    const service = new EmailRetrievalGatewayService(db)
    vi.spyOn(service as any, 'loadCandidateIds').mockResolvedValue([])
    try {
      const result = await service.questionRanking(input)
      expect(embed).toHaveBeenCalledTimes(1)
      expect(result.fallback).toBe(true)
      expect(result.limitations.some(value => value.startsWith('Semantic ranking was unavailable'))).toBe(true)
      const hydration = queries.find(q => q.sql.startsWith('WITH narrowed AS MATERIALIZED'))!
      expect(hydration.sql).toMatch(/WITH narrowed AS MATERIALIZED \(SELECT em.id/)
      expect(hydration.sql).not.toContain('SELECT unnest(')
      expect(hydration.sql).toContain('native.id=selected.id')
      expect(hydration.sql).toContain('OFFSET 0')
      expect(hydration.parameters).toContain(TENANT)
      expect(hydration.parameters).toContain(USER)
    } finally { embed.mockRestore(); await db.destroy() }
  })

  it.each([true, false])('does not embed for source-only=%s or an empty question', async sourceCandidatesOnly => {
    const { db } = fixture()
    const embed = vi.spyOn(PreparedEmbeddingService.prototype, 'embedQuery').mockResolvedValue(embedding)
    const service = new EmailRetrievalGatewayService(db)
    const pages = vi.spyOn(service as any, 'loadCandidateIds').mockResolvedValue([])
    try {
      await service.questionRanking({ ...input, sourceCandidatesOnly, question: sourceCandidatesOnly ? input.question : ' ' })
      expect(embed).not.toHaveBeenCalled()
      expect(pages).toHaveBeenCalledTimes(sourceCandidatesOnly ? 0 : 1)
    } finally { embed.mockRestore(); await db.destroy() }
  })

  it('passes the same cancellation signal to both branches and preserves the abort reason', async () => {
    const { db } = fixture()
    const controller = new AbortController()
    const reason = new Error('fixture cancellation')
    const embed = vi.spyOn(PreparedEmbeddingService.prototype, 'embedQuery').mockImplementation(async args => {
      expect(args.signal).toBe(controller.signal)
      return new Promise((_resolve, reject) => args.signal!.addEventListener('abort', () => reject(args.signal!.reason), { once: true }))
    })
    const service = new EmailRetrievalGatewayService(db)
    vi.spyOn(service as any, 'loadCandidateIds').mockImplementation(async (args: any) => {
      expect(args.signal).toBe(controller.signal)
      expect(embed).toHaveBeenCalledTimes(1)
      controller.abort(reason)
      args.signal.throwIfAborted()
      return []
    })
    try {
      await expect(service.questionRanking({ ...input, signal: controller.signal })).rejects.toBe(reason)
    } finally { embed.mockRestore(); await db.destroy() }
  })

  it('still refuses a non-advancing sparse population even when embedding succeeds', async () => {
    const { db, queries } = fixture()
    const embed = vi.spyOn(PreparedEmbeddingService.prototype, 'embedQuery').mockResolvedValue(embedding)
    const service = new EmailRetrievalGatewayService(db)
    vi.spyOn(service as any, 'loadCandidateIds').mockResolvedValue(
      Array.from({ length: 501 }, () => ({ message_id: MESSAGE_A, sparse_score: 1 })))
    try {
      await expect(service.questionRanking(input)).rejects.toThrow(/matching population is incomplete/)
      expect(queries.some(q => q.sql.startsWith('SELECT source_id,lexical_score'))).toBe(false)
    } finally { embed.mockRestore(); await db.destroy() }
  })
})


describe('source title metadata', () => {
  it('freshly reads only mail headers with canonical mailbox, tenant, deletion and no-AI guards', async () => {
    const { db, queries } = recordingDb(query => query.sql.includes('AS timestamp') ? [
      { id: MESSAGE_A, subject: 'Aktueller Betreff', from_name: 'Ada', from_email_norm: 'ada@example.test', timestamp: new Date('2026-10-24T07:00:00Z') },
    ] : statementKind(query.sql) === 'mail_labels' ? [{ id: MESSAGE_A, rspamd_action: 'discard' }] : undefined)
    const rows = await new EmailRetrievalGatewayService(db).readSourceTitleMetadata({
      tenantId: TENANT, userId: USER, recordRefs: [`email_message:${MESSAGE_A}`, `email_message:${THREAD_B}`],
    })
    expect(rows).toEqual([{ ref: `email_message:${MESSAGE_A}`, subject: 'Aktueller Betreff', mail_labels: ['spam'],
      sender: { name: 'Ada', email: 'ada@example.test' }, timestamp: '2026-10-24T07:00:00.000Z' }])
    expect(queries.find(query => statementKind(query.sql) === 'mail_labels')?.parameters).toEqual([TENANT, [MESSAGE_A]])
    const q = queries.find(query => query.sql.includes('AS timestamp'))!
    expect(q.sql).toContain('em.tenant_id')
    expect(q.sql).toContain('em.deleted_at IS NULL')
    expect(q.sql).toContain('public.integration_account')
    expect(q.sql).toContain('mr.no_ai_usage')
    expect(q.sql).toContain('mr.deleted_at IS NOT NULL')
    expect(q.parameters).toContain(TENANT)
    expect(q.parameters).toContain(USER)
    expect(JSON.stringify(q.parameters)).toContain(MESSAGE_A)
    const projection = q.sql.split('FROM')[0]
    expect(projection).not.toMatch(/body_text|body_html|body_clean_text|snippet|raw_headers/)
  })
  it('does not issue a mail statement for an empty title request', async () => {
    const { db, queries } = recordingDb()
    expect(await new EmailRetrievalGatewayService(db).readSourceTitleMetadata({ tenantId: TENANT, userId: USER, recordRefs: [] })).toEqual([])
    expect(queries).toHaveLength(0)
  })
})


describe('authorized lexical deadline checkpoint', () => {
  it.each([false, true])('names and counts only mails the user may read now, with AI policy, in one statement (revoked=%s)', async revoked => {
    let mailboxReads = 0
    const { db, queries } = recordingDb(query => {
      if (query.sql.includes('SELECT ia.id, ia.status')) return [{ id: revoked && ++mailboxReads > 1 ? ACCOUNT_B : ACCOUNT_A, status: 'active' }]
      if (query.sql.startsWith('SELECT (')) return [{ query: "'delivery'" }]
      if (query.sql.includes('app_current_tenant_id() tenant')) return [{ tenant: TENANT, actor: USER, needle: 'delivery' }]
      if (query.sql.includes(') AS maintained')) return [{ maintained: true }]
      // The statement that names the mails checks the mailbox itself, so a mailbox lost meanwhile names none.
      if (query.sql.startsWith('WITH hit AS')) return revoked ? [] : [{ id: MESSAGE_A, body_hash: 'a', updated_at: new Date(0), effective_at: new Date(0), hit_kinds: ['word'], matched_terms: [1] }]
      return undefined
    })
    const checkpoint = vi.fn()
    const service = new EmailRetrievalGatewayService(db)
    const ranking = vi.spyOn(PreparedRetrievalBranchProvider.prototype, 'prepareDomainRanking')
      .mockImplementation(async input => ({ query: sql`SELECT * FROM (${input.eligibleSources}) eligible`,
        semanticAvailable: false, rankingIdentity: 'test-ranking', limitations: [] }))
    try {
      const read = service.questionRanking({ tenantId: TENANT, userId: USER, question: '',
        queryTerms: ['delivery'], onExaminedCandidates: checkpoint })
      if (revoked) await expect(read).rejects.toThrow('Mailbox authority changed')
      else await read
      expect(checkpoint.mock.calls).toEqual([[revoked ? 0 : 1]])
      const naming = queries.filter(q => q.sql.startsWith('WITH hit AS'))
      expect(naming).toHaveLength(1)
      expect(naming[0].sql).toContain('em.tenant_id=')
      expect(naming[0].sql).toContain('FROM public.integration_account account')
      expect(naming[0].sql).toMatch(/no_ai_usage/)
      expect(naming[0].parameters).toContain(TENANT)
      expect(naming[0].parameters).toContain(USER)
    } finally { ranking.mockRestore(); await db.destroy() }
  })
})

describe('Mailbox facts inside one tool step', () => {
  it('serves allow and deny from one read per step, and an authority re-check still reads fresh (revoked mid-step)', async () => {
    let mailboxReads = 0
    let revoked = false
    const { db } = recordingDb(query => {
      if (query.sql.includes('SELECT ia.id, ia.status')) { mailboxReads++; return [{ id: revoked ? ACCOUNT_B : ACCOUNT_A, status: 'active' }] }
      return undefined
    })
    const service = new EmailRetrievalGatewayService(db) as any
    try {
      await withEmailMailboxFactsScope(async () => {
        const own = await service.resolveMailboxScope(db, TENANT, { kind: 'owner', userId: USER }, [])
        const ownAgain = await service.resolveMailboxScope(db, TENANT, { kind: 'owner', userId: USER }, [])
        expect(own.owner).toBeTruthy()
        expect(ownAgain).toBe(own)
        expect(mailboxReads).toBe(1)
        // A foreign requested mailbox is another key: read separately and still dropped, never read.
        const foreign = await service.resolveMailboxScope(db, TENANT, { kind: 'owner', userId: USER }, [ACCOUNT_B])
        expect(foreign.facts.dropped_source_account_ids).toEqual([ACCOUNT_B])
        expect(mailboxReads).toBe(2)
        // Access revoked during the step: shared facts keep the step's snapshot, the re-check does not.
        revoked = true
        const fresh = await service.resolveMailboxScope(db, TENANT, { kind: 'owner', userId: USER }, [], false, true)
        expect(fresh.facts.scope_digest).not.toBe(own.facts.scope_digest)
        expect(mailboxReads).toBe(3)
      })
      // A later step re-reads and sees the revocation.
      const next = await withEmailMailboxFactsScope(() => service.resolveMailboxScope(db, TENANT, { kind: 'owner', userId: USER }, []))
      expect(next.facts.scope_digest).not.toBeUndefined()
      expect(mailboxReads).toBe(4)
    } finally { await db.destroy() }
  })
})

describe('1.77 authorized speaker views', () => {
  const thread = '47b7ae33-4313-43e4-877d-05383f1adfab'
  const originalId = '66666666-6666-4666-8666-666666666666'
  const sourceOwner = '77777777-7777-4777-8777-777777777777'
  const raw = (overrides: Record<string, unknown> = {}) => ({ id: MESSAGE_A, thread_id: thread,
    user_id: sourceOwner, source_account_id: ACCOUNT_A, source_provider: 'google', source_object_id: 'synthetic-177',
    subject: 'TEST 1.77 synthetic', from_email_norm:'alice@work.invalid', from_name:'Alice', direction:'outbound',
    body_html:null, body_text:'Hello original source.\nRegards\nAlice', body_clean_text:'Legacy untouched.',
    snippet:null, quoted_text_removed:false, in_reply_to:null, references:[], message_id_header:'new@work.invalid',
    sent_at:'2026-11-04T00:00:00Z', received_at:null, ingested_at:'2026-11-04T00:01:00Z',
    effective_at:'2026-11-04T00:00:00Z', source_revision:'source-v1', ...overrides })
  const viewFor = (row: ReturnType<typeof raw>, originals: any[] = []) => projectEmailSpeakerView(segmentEmail({
    bodyHtml:row.body_html as string|null,bodyText:row.body_text as string|null,
    from:{email:row.from_email_norm as string,name:row.from_name as string},sentAt:row.sent_at as string,originals,
  }),{addressRoles:new Map()})
  function fixture(row: ReturnType<typeof raw>, originals: ReturnType<typeof raw>[] = [], threadRows: ReturnType<typeof raw>[] = [row], assessment: Record<string, unknown> | null = null) {
    let readable = true
    const fixture = recordingDb(query => {
      if (statementKind(query.sql) === 'mail_labels') return [row, ...threadRows].filter(
        (source, index, sources) => sources.findIndex(item => item.id === source.id) === index &&
          query.parameters.some(parameter => Array.isArray(parameter) && parameter.includes(source.id)))
      if(query.sql.includes('proactive_mail_assessment_page')) return readable && assessment ? [assessment] : []
      if(query.sql.includes('SELECT t.id, COALESCE(mt.matching_subject')) return [{id:thread,subject:'TEST 1.77'}]
      if(statementKind(query.sql)==='speaker_originals') return originals
      if(query.sql.includes('SELECT visible.* FROM')) return readable ? threadRows : []
      if(query.sql.includes('WITH message_attachments AS')) return [{message_id:row.id,attachments:[],inline_count:0,
        source_revision:'a'.repeat(64),graph_revision:'b'.repeat(64)}]
      if(statementKind(query.sql)==='message_detail') return readable ? [row] : []
      return undefined
    })
    return {...fixture, revoke:()=>{readable=false}}
  }
  const input = {tenantId:TENANT,userId:USER,messageRef:`email_message:${MESSAGE_A}`}

  it('9.13 exposes the current assessment on detail and binds it in the disclosure proof', () => runWithDatabaseTenantContext({ tenantId: TENANT, userId: USER }, async () => {
    const assessment = { id: MESSAGE_A, source_hash: 'a'.repeat(64), message_revision: 'v1', status: 'complete',
      important: false, urgent: false, needs_decision: false, reason: 'Kaltakquise', due_at: null, info_sent: false,
      companion: false, urgent_total: 0 }
    const {db,revoke} = fixture(raw(), [], undefined, assessment)
    const service = new EmailRetrievalGatewayService(db)
    try {
      const detail = await service.messageDetail(input)
      expect(detail.message?.assessment).toMatchObject({ status: 'complete', important: false, urgent: false,
        needs_decision: false, reason: 'Kaltakquise' })
      const issued = {...detail.message!}
      expect(await service.readMessageDetailDisclosureSnapshot({...input,issued})).not.toBeNull()
      expect(await service.readMessageDetailDisclosureSnapshot({...input,issued:{...issued,
        assessment:{...issued.assessment,important:true}}})).toBeNull()
      assessment.reason = 'Updated assessment'
      expect(await service.readMessageDetailDisclosureSnapshot({...input,issued})).toBeNull()
      revoke()
      expect((await service.messageDetail(input)).message).toBeNull()
    } finally { await db.destroy() }
  }))
  it.each([
    {email:'alice@work.invalid',role:'me'},
    {email:'test@work.invalid',role:'counterpart'},
    {email:'foreign@work.invalid',role:'counterpart'},
  ])('recalculates cached roles for $email using the viewer, including granted mailboxes',async ({email,role})=>{
    const row=raw({from_email_norm:email,body_html:'<p>Hello.</p><p>Regards</p><p>Alice <a href="https://booking.invalid/bookwithme/a">Book</a></p>'})
    const stored=viewFor(row);stored.segments.forEach(segment=>{segment.author.role='me';segment.links.forEach(link=>{link.owner.role='me'})})
    const read=vi.spyOn(EmailMessageSpeakerViewService.prototype,'readCurrent').mockResolvedValue(stored as any)
    const roles=vi.mocked(ownIdentityService.getAddressRoles).mockResolvedValue(new Map([['alice@work.invalid','own'],['test@work.invalid','test_sender']]))
    const {db}=fixture(row)
    try{
      roles.mockClear()
      const detail=await new EmailRetrievalGatewayService(db).messageDetail(input)
      expect(roles).toHaveBeenCalledTimes(1);expect(roles).toHaveBeenCalledWith(TENANT,USER)
      expect(read).toHaveBeenCalledWith(expect.objectContaining({userId:sourceOwner,sourceAccountId:ACCOUNT_A}))
      expect(detail.message?.segments?.every(segment=>segment.author.role===role)).toBe(true)
      expect(detail.message?.source_links?.[0].owners).toEqual([expect.objectContaining({email,role})])
      expect(detail.message?.body_preview).toBe('Legacy untouched.')
    }finally{read.mockRestore();roles.mockReset();roles.mockResolvedValue(new Map());await db.destroy()}
  })

  it('uses raw HTML at runtime when stored spans are corrupt and leaves legacy body evidence unchanged',async()=>{
    const row=raw({body_html:'<p>Actual visible 👩 source.</p>',body_text:null})
    const stored=viewFor(row);stored.segments[0].text_hash='f'.repeat(64)
    const read=vi.spyOn(EmailMessageSpeakerViewService.prototype,'readCurrent').mockResolvedValue(stored as any)
    const {db,queries}=fixture(row)
    try{
      const detail=await new EmailRetrievalGatewayService(db).messageDetail(input)
      expect(detail.message?.segments?.map(segment=>segment.text).join('')).toContain('Actual visible 👩 source.')
      expect(detail.message).toMatchObject({body_preview:'Legacy untouched.',body_source:'body_clean_text',speaker_source_coverage:{source:'body_html',complete:true}})
      expect(queries.some(query=>/\b(?:INSERT|UPDATE|DELETE)\b/.test(query.sql))).toBe(false)
    }finally{read.mockRestore();await db.destroy()}
  })

  it('reconsiders a same-source view when an earlier authorized original has arrived',async()=>{
    const original=raw({id:originalId,message_id_header:'old@work.invalid',body_text:'Please check the first proposal.\nWe can discuss the second topic.\nRegards\nAlice',sent_at:'2026-11-02T14:00:00Z'})
    const row=raw({from_email_norm:'ben@reply.invalid',from_name:'Ben',direction:'inbound',in_reply_to:'<old@work.invalid>',
      body_text:'Here are my answers.\nFrom: Alice <alice@work.invalid>\nDate: Mon, 02 Nov 2026 14:00:00 GMT\nPlease check the first proposal. Yes, that works.\nWe can discuss the second topic.\nRegards\nAlice'})
    const read=vi.spyOn(EmailMessageSpeakerViewService.prototype,'readCurrent').mockResolvedValue(viewFor(row) as any)
    const {db,queries}=fixture(row,[original])
    try{
      const detail=await new EmailRetrievalGatewayService(db).messageDetail(input)
      expect(detail.message?.segments?.some(segment=>segment.kind==='inline_reply'&&segment.author.email==='ben@reply.invalid'&&segment.text.includes('Yes, that works.'))).toBe(true)
      expect(detail.message?.segments?.some(segment=>segment.orig_message_id===originalId)).toBe(true)
      const originalQuery=queries.find(query=>statementKind(query.sql)==='speaker_originals')!
      expect(originalQuery.sql).toContain('thread_policy.no_ai_usage=TRUE')
      expect(originalQuery.sql).toContain('t.deleted_at IS NULL')
      expect(originalQuery.sql).toContain('mailbox_read_setting')
      expect(originalQuery.sql).toContain('mr.no_ai_usage = TRUE')
      expect(originalQuery.parameters).toContain(TENANT);expect(originalQuery.parameters).toContain(USER)
    }finally{read.mockRestore();await db.destroy()}
  })

  it('retains all owners of a shared URL and never assigns an unknown quoted link to the outer sender',async()=>{
    const url='https://booking.invalid/bookwithme/shared'
    const row=raw({from_email_norm:'ben@reply.invalid',from_name:'Ben',body_html:
      `<p>Hello.</p><p>Regards</p><p>Ben <a href="${url}">Ben booking</a></p>`+
      `<blockquote><div>From: Alice &lt;alice@work.invalid&gt;</div><p>Regards</p><p>Alice <a href="${url}">Alice booking</a></p></blockquote>`+
      '<blockquote><a href="https://booking.invalid/bookwithme/unknown">Unknown booking</a></blockquote>'})
    const {db}=fixture(row)
    try{
      vi.mocked(ownIdentityService.getAddressRoles).mockResolvedValueOnce(new Map([['alice@work.invalid','own']]))
      const detail=await new EmailRetrievalGatewayService(db).messageDetail(input)
      const shared=detail.message?.source_links?.filter(link=>link.url===url)??[]
      expect(shared).toHaveLength(2)
      for(const link of shared){
        expect(link.owner).toBeNull()
        expect(link.owners).toEqual(expect.arrayContaining([expect.objectContaining({email:'ben@reply.invalid',role:'counterpart'}),
          expect.objectContaining({email:'alice@work.invalid',role:'me'})]))
      }
      const unknown=detail.message?.source_links?.find(link=>link.url.endsWith('/unknown'))
      expect(unknown?.owners).toEqual([expect.objectContaining({email:null,role:null})])
    }finally{await db.destroy()}
  })

  it('deduplicates RFC originals by received/ingested chronology when sent dates are missing',async()=>{
    const latestId='88888888-8888-4888-8888-888888888888'
    const older=raw({id:originalId,source_object_id:'older-copy',message_id_header:'old@work.invalid',sent_at:null,
      received_at:'2026-11-02T14:00:00Z',body_text:'An independent outdated source paragraph.'})
    const latest=raw({id:latestId,source_object_id:'latest-copy',message_id_header:'old@work.invalid',sent_at:null,
      received_at:'2026-11-03T14:00:00Z',body_text:'Please check the first proposal.\nWe can discuss the second topic.\nRegards\nAlice'})
    const row=raw({from_email_norm:'ben@reply.invalid',from_name:'Ben',in_reply_to:'<old@work.invalid>',
      body_text:'From: Alice <alice@work.invalid>\nPlease check the first proposal. Yes, that works.\nWe can discuss the second topic.\nRegards\nAlice'})
    const {db}=fixture(row,[older,latest])
    try{
      const detail=await new EmailRetrievalGatewayService(db).messageDetail(input)
      expect(detail.message?.segments?.some(segment=>segment.orig_message_id===latestId)).toBe(true)
      expect(detail.message?.segments?.every(segment=>segment.orig_message_id!==originalId)).toBe(true)
    }finally{await db.destroy()}
  })

  it('does not expose a revoked or future original reference and keeps quoted source text readable',async()=>{
    const original=raw({id:originalId,body_text:'A sufficiently long original proposal.\nAnother sufficiently long original paragraph.',sent_at:'2026-11-06T00:00:00Z'})
    const row=raw({from_email_norm:'ben@reply.invalid',body_text:'From: Alice <alice@work.invalid>\nA sufficiently long original proposal.\nAnother sufficiently long original paragraph.'})
    const stored=viewFor(row,[{id:originalId,author:{email:'alice@work.invalid',name:'Alice'},bodyText:original.body_text}])
    const read=vi.spyOn(EmailMessageSpeakerViewService.prototype,'readCurrent').mockResolvedValue(stored as any)
    const {db}=fixture(row,[original])
    try{
      const detail=await new EmailRetrievalGatewayService(db).messageDetail(input)
      expect(detail.message?.segments?.every(segment=>!segment.orig_message_id)).toBe(true)
      expect(detail.message?.speaker_text).toContain('A sufficiently long original proposal.')
      expect(JSON.stringify(detail.message)).not.toContain(originalId)
    }finally{read.mockRestore();await db.destroy()}
  })

  it('rechecks the stored speaker source even when the current mail no longer references it', () => runWithDatabaseTenantContext({ tenantId: TENANT, userId: USER }, async () => {
    const original = raw({ id: originalId, message_id_header: 'old@work.invalid',
      body_text: 'Please check the first proposal.\nWe can discuss the second topic.\nRegards\nAlice',
      sent_at: '2026-11-02T14:00:00Z' })
    const row = raw({ in_reply_to: '<old@work.invalid>', direction: 'inbound', from_email_norm: 'ben@reply.invalid', from_name: 'Ben',
      body_text: 'Here are my answers.\nFrom: Alice <alice@work.invalid>\nDate: Mon, 02 Nov 2026 14:00:00 GMT\nPlease check the first proposal. Yes, that works.\nWe can discuss the second topic.\nRegards\nAlice' })
    const prior = fixture(row, [original])
    const updated = raw({ ...row, thread_id: null, in_reply_to: null, body_text: 'Updated main message.',
      source_revision: 'source-v2', triage_route: 'spam', gate_state: 'done', gate_decision: 'drop' })
    const allowed = fixture(updated, [original])
    const withheld = fixture(updated)
    try {
      const { message } = await new EmailRetrievalGatewayService(prior.db).messageDetail(input)
      expect(message?.segments?.some(segment => segment.orig_message_id === originalId)).toBe(true)
      expect(message?.mail_labels).toEqual([])
      const reopen = { ...input, issued: { ...message! }, allowChanged: true }
      expect(await new EmailRetrievalGatewayService(allowed.db).readMessageDetailDisclosureSnapshot(reopen))
        .toMatchObject({ mail_labels: ['spam', 'drop'] })
      expect(await new EmailRetrievalGatewayService(withheld.db).readMessageDetailDisclosureSnapshot(reopen)).toBeNull()
      const originalQuery = withheld.queries.find(query => query.sql.includes('UNION SELECT unnest'))!
      expect(originalQuery.parameters).toContain(originalId)
      expect(originalQuery.sql).toContain('mr.no_ai_usage = TRUE OR mr.deleted_at IS NOT NULL')
      expect(originalQuery.sql).toContain('thread_policy.no_ai_usage=TRUE OR thread_policy.deleted_at IS NOT NULL')
    } finally {
      await Promise.all([prior.db.destroy(), allowed.db.destroy(), withheld.db.destroy()])
    }
  }))

  it('binds additive text, attribution and link ownership in disclosure while retaining legacy receipts',async()=>{
    const row=raw({body_html:'<p>Hello.</p><p>Regards</p><p>Alice <a href="https://booking.invalid/bookwithme/a">Book</a></p>'})
    const {db,revoke}=fixture(row)
    const service=new EmailRetrievalGatewayService(db)
    try{
      const detail=await service.messageDetail(input);const issued=detail.message!
      expect(await service.readMessageDetailDisclosureSnapshot({...input,issued:{...issued}})).not.toBeNull()
      for(const forged of [ {...issued,speaker_text:'forged'}, {...issued,view_hash:'0'.repeat(64)},
        {...issued,segments:issued.segments!.map(segment=>({...segment,author:{...segment.author,role:'me'}}))},
        {...issued,source_links:issued.source_links!.map(link=>({...link,owner:{email:'foreign@work.invalid',role:'me'}}))} ])
        expect(await service.readMessageDetailDisclosureSnapshot({...input,issued:forged})).toBeNull()
      const legacy={...issued} as Record<string,unknown>
      for(const key of ['speaker_text','segments','view_hash','speaker_source_coverage','in_reply_to','references','message_id_header'])delete legacy[key]
      legacy.source_links=issued.source_links!.map(({url,text})=>({url,text}))
      expect(await service.readMessageDetailDisclosureSnapshot({...input,issued:legacy})).not.toBeNull()
      revoke();expect(await service.readMessageDetailDisclosureSnapshot({...input,issued:{...issued}})).toBeNull()
    }finally{await db.destroy()}
  })

  it('preserves the Format F card and lean attribution through existing oversized thread continuations',async()=>{
    const row=raw({body_text:'Unique beginning. '+ 'complete source words '.repeat(5000)+' Unique ending.',
      triage_route:'spam',gate_state:'done',gate_decision:'drop'})
    const {db}=fixture(row)
    try{
      const service=new EmailRetrievalGatewayService(db)
      const threadRead=service.threadConversation.bind(service)
      let reads=0
      vi.spyOn(service,'threadConversation').mockImplementation(async selectors=>{
        const page=await threadRead(selectors)
        // Source bytes stay identical while real query durations vary between continued reads.
        return {...page,stage_timings:{pool_wait_ms:0,resolution_ms:0,query_ms:reads++%2?100_000:1}}
      })
      const adapter=new EmailReadAdapter(service)
      const request={tenantId:TENANT,userId:USER,answerContract:'research' as const,readMode:'thread' as const,
        threadRef:`email_thread:${thread}`,participants:[],count:25,queryTerms:[]}
      let cursor:string|undefined
      const buffers=new Map<string,string>(),completed:any[]=[]
      let windows=0
      const accept=(item:any)=>{
        if(!item.content_fragment){completed.push(item);return}
        const part=item.content_fragment,key=JSON.stringify([item.ref,part.total])
        expect(part).toMatchObject({encoding:'json',offset_unit:'unicode_code_point'})
        const previous=buffers.get(key)??''
        expect(Array.from(previous).length).toBe(part.offset)
        const text=previous+part.text
        if(part.end===part.total){
          buffers.delete(key)
          const decoded=JSON.parse(text)
          if(decoded.records)decoded.records.forEach(accept)
          else accept(decoded)
        }else buffers.set(key,text)
      }
      do{
        const page=await adapter.read({...request,...(cursor?{cursor}:{})})
        page.records.forEach(accept);windows++
        expect([1,100_000]).toContain(page.meta.stage_timings?.query_ms)
        cursor=page.meta.continuation.token??undefined
      }while(cursor)
      expect(windows).toBeGreaterThan(1);expect(buffers.size).toBe(0);expect(completed).toHaveLength(1)
      const record=completed[0]
      expect(record).toMatchObject({body_source:'speaker_view',participants:[expect.objectContaining({email:'alice@work.invalid'})],
        mail_labels:['spam','drop'],
        thread_context:{detail_access:{domain:'email',read_mode:'detail',record_ref_field:'ref'}}})
      expect(record.body_text).toContain(row.body_text)
      expect(record.segments.every((segment:any)=>!('text' in segment))).toBe(true)
      const encoding=record.thread_context.segment_encoding
      expect(encoding.columns).toEqual(['kind','author_ref','start_char','end_char','low?'])
      const fullDetail=await service.messageDetail(input)
      const viewText=fullDetail.message!.segments!.map(segment=>segment.text).join('')
      let end=0
      for(const tuple of record.segments){
        expect(encoding.kinds[tuple[0]]).toBeTruthy()
        expect(tuple[2]).toBe(end)
        expect(tuple[3]).toBeGreaterThanOrEqual(tuple[2]);end=tuple[3]
      }
      expect(end).toBe(viewText.length)
      const first=await adapter.read(request)
      row.body_text += ' Actual source changed.'
      await expect(adapter.read({...request,cursor:first.meta.continuation.token!})).rejects.toThrow(/changed|earlier revision/)
    }finally{await db.destroy()}
  })

  it.each([true,false])('retains the history-removed flag only when raw source is unavailable=%s',async legacyOnly=>{
    const row=raw({body_text:legacyOnly?null:'Complete original source text.',body_html:null,
      body_clean_text:'Legacy cleaned source.',quoted_text_removed:true})
    const {db}=fixture(row)
    try{
      const page=await new EmailRetrievalGatewayService(db).threadConversation({tenantId:TENANT,userId:USER,threadRef:`email_thread:${thread}`})
      expect({...((page.records[0].thread_context as any).message_defaults),...page.records[0]}).toMatchObject({quoted_text_removed:legacyOnly,
        speaker_source_coverage:{source:legacyOnly?'legacy_clean_text':'body_text',complete:!legacyOnly}})
    }finally{await db.destroy()}
  })

  it('preserves thread relations and explicitly defers exact raw header values to the same detail form',async()=>{
    const longId='<'+ 'synthetic-original-'.repeat(20)+'@mail.invalid>'
    const previous=raw({id:originalId,message_id_header:longId,sent_at:'2026-11-02T14:00:00Z'})
    const row=raw({message_id_header:'<current@mail.invalid>',in_reply_to:longId,references:[longId,'<unresolved@mail.invalid>',longId],
      from_name:'Actual Header Name',subject:'TEST 1.77 exact subject',sent_at:'2026-11-03T20:00:00Z',
      received_at:'2026-11-03T20:00:03Z',effective_at:'2026-11-03T20:00:03Z'})
    const {db}=fixture(row,[previous],[previous,row]),service=new EmailRetrievalGatewayService(db)
    try{
      const page=await service.threadConversation({tenantId:TENANT,userId:USER,threadRef:`email_thread:${thread}`})
      const message=page.records[1],context=page.records[0].thread_context as any,h=message.headers as any[]
      expect(context.ref).toBe(`email_thread:${thread}`)
      expect(context.senders[h[0]]).toEqual([row.from_email_norm,row.from_name,row.direction])
      expect(context.subjects[h[1]]).toBe(row.subject)
      expect(h[2].map((value:any)=>value==='='?h[2][0]:value)).toEqual([row.effective_at,row.sent_at,row.received_at].map(value=>new Date(value).toISOString()))
      expect(h[3]).toBe(1);expect(h[4]).toEqual([1,'?',1])
      expect(context).not.toHaveProperty('rfc_ids')
      expect(JSON.stringify(page)).not.toContain(longId)
      expect(JSON.stringify(page)).not.toContain('<unresolved@mail.invalid>')
      expect(context.rawheaders_access).toEqual({domain:'email',read_mode:'detail',record_ref_field:'ref',fields:['in_reply_to','references','message_id_header']})
      const selector={domain:context.rawheaders_access.domain,read_mode:context.rawheaders_access.read_mode,record_ref:message[context.rawheaders_access.record_ref_field]}
      expect(selector).toEqual({domain:'email',read_mode:'detail',record_ref:input.messageRef})
      const detail=await service.messageDetail({...input,messageRef:selector.record_ref})
      expect(detail.message).toMatchObject({in_reply_to:row.in_reply_to,references:row.references,message_id_header:row.message_id_header})
      ;(row as Record<string,unknown>).references=null
      const unknown=await service.threadConversation({tenantId:TENANT,userId:USER,threadRef:`email_thread:${thread}`})
      expect((unknown.records[1].headers as any[])[4]).toBeNull()
      const unknownDetail=await service.messageDetail(input)
      expect(unknownDetail.message!.references).toBeNull()
      expect(await service.readMessageDetailDisclosureSnapshot({...input,issued:{...unknownDetail.message!}})).not.toBeNull()
      expect(await service.readMessageDetailDisclosureSnapshot({...input,issued:{...unknownDetail.message!,references:[]}})).toBeNull()
      ;(row as Record<string,unknown>).in_reply_to='<different-unresolved@mail.invalid>'
      const changed=await service.threadConversation({tenantId:TENANT,userId:USER,threadRef:`email_thread:${thread}`})
      expect((changed.records[1].headers as any[])[3]).toBe('?')
      expect(changed.revision).not.toBe(unknown.revision)
      ;(row as Record<string,unknown>).in_reply_to='<another-unresolved@mail.invalid>'
      const sameProjection=await service.threadConversation({tenantId:TENANT,userId:USER,threadRef:`email_thread:${thread}`})
      expect(sameProjection.records).toEqual(changed.records)
      expect(sameProjection.revision).not.toBe(changed.revision)
    }finally{await db.destroy()}
  })

  it('discloses incomplete source coverage when only a legacy snippet survives',async()=>{
    const row=raw({body_html:null,body_text:null,body_clean_text:null,snippet:'Only a provider extract.'})
    const {db}=fixture(row)
    try{
       const service=new EmailRetrievalGatewayService(db)
       const page=await service.threadConversation({tenantId:TENANT,userId:USER,threadRef:`email_thread:${thread}`})
      expect({...((page.records[0].thread_context as any).message_defaults),...page.records[0]}).toMatchObject({speaker_source_coverage:{source:'snippet',complete:false},has_more_body:true,body_total_chars:null})
      const encoding=(page.records[0].thread_context as any).segment_encoding
       // Compact tuples describe authored ranges; uncertain context stays in the rendered
       // text and the full detail segments, where its unknown author must remain explicit.
       expect(encoding.kinds).toEqual(['own_text','inline_reply'])
       expect(page.records[0].segments).toEqual([])
       expect(page.records[0].body_text).toContain(row.snippet)
       expect(page.records[0].body_text).toContain('Unknown author')
       expect(page.records[0].body_text).toContain('uncertain quote')
       const detail=await service.messageDetail(input)
       expect(detail.message?.segments?.map(segment=>segment.text).join('')).toBe(row.snippet)
       expect(detail.message?.segments).toEqual([expect.objectContaining({kind:'unattributed_quote',confidence:'low',
         author:expect.objectContaining({email:null,name:null,role:null})})])
      expect(page.limitations.join(' ')).toContain('unseen history is not restored')
    }finally{await db.destroy()}
  })
})


it('reads stored mail and reports the OAuth reconnect through the canonical retrieval gateway', async () => {
  const { db, queries } = recordingDb(query => query.sql.includes('SELECT ia.id, ia.status')
    ? [{ id: ACCOUNT_A, status: 'error', reconnect_required: true }] : [])
  try {
    const result = await new EmailRetrievalGatewayService(db).senderRecency({
      tenantId: TENANT, userId: USER, participants: [{ email: 'test@example.invalid' }],
    })
    expect(result.coverage.negative_claims_allowed).toBe(false)
    expect(result.limitations).toContain('Posteingang nicht verfügbar: Konto neu verbinden')
    expect(result.mailbox_scope).toMatchObject({ reconnect_required_count: 1, active_mailbox_count: 1, inactive_mailbox_count: 1 })
    expect(queries.find(q => q.sql.includes('SELECT ia.id, ia.status'))?.parameters).toEqual(expect.arrayContaining([TENANT, USER]))
  } finally { await db.destroy() }
})

describe('5.46 participant query population fence', () => {
  it('selects participant ids before provider decoding and reuses the authorized population for its count', async () => {
    const { db, queries } = recordingDb(query => query.sql.includes('AS correspondence') ? [
      { id: PERSON_A, thread_id: PERSON_A, subject: 'Newest', direction: 'inbound', effective_at: '2026-10-26T12:00:00Z', matched_total: 319 },
      { id: PERSON_B, thread_id: PERSON_B, subject: 'Probe', direction: 'outbound', effective_at: '2026-10-25T12:00:00Z', matched_total: 319 },
    ] : undefined)
    try {
      const result = await new EmailRetrievalGatewayService(db).participantRecency({ tenantId: TENANT,
        userId: USER, participants: [{ email: 'guest@example.invalid', role: 'any' }], count: 1 })
      const query = queries.find(query => query.sql.includes('AS correspondence'))!
      expect(query.sql).toContain('recency_participant_ids AS MATERIALIZED')
      expect(query.sql).toContain('recency_participant_population AS MATERIALIZED')
      expect(query.sql.indexOf('recency_participant_ids AS MATERIALIZED')).toBeLessThan(query.sql.indexOf('email_message_effective_provider_state_v1'))
      expect(query.sql).toContain('point_mail.id=selected.id LIMIT 1')
      expect(query.sql).toContain('SELECT 1 FROM recency_participant_population LIMIT')
      expect(query.sql).toContain('mr.no_ai_usage = TRUE OR mr.deleted_at IS NOT NULL')
      expect(query.sql).toContain('readable_mailbox')
      expect(query.parameters).toContain(TENANT)
      expect(query.parameters).toContain(USER)
      expect(query.parameters).toContain(EMAIL_COVERAGE_MATCH_CEILING)
      expect(result.coverage).toMatchObject({ matched_total: 319, has_more: true, returned_count: 1 })
      expect(queries.filter(query => query.sql.includes('SELECT count(*)::int AS matched_total'))).toHaveLength(0)
    } finally { await db.destroy() }
  })
})


describe('5.46 complete stored participant open threads', () => {
  const noOpenThreadJudgment = {judge:async()=>new Map()}
  const rows = [
    {id:PERSON_A,thread_id:ACCOUNT_A,subject:'Newest unanswered',effective_at:'2026-10-26T12:00:00Z',assessed_reply_state:'no_reply_detected'},
    {id:PERSON_B,thread_id:ACCOUNT_A,subject:'Older same thread',effective_at:'2026-10-25T12:00:00Z',assessed_reply_state:'no_reply_detected'},
    {id:ACCOUNT_B,thread_id:ACCOUNT_B,subject:'Confirmed reply',effective_at:'2026-10-24T12:00:00Z',assessed_reply_state:'replied_after_confirmed'},
    {id:USER,thread_id:null,subject:'Unthreaded unanswered',effective_at:'2026-10-23T12:00:00Z',assessed_reply_state:'no_reply_detected'},
    {id:TENANT,thread_id:TENANT,subject:'Probable is not no reply',effective_at:'2026-10-22T12:00:00Z',assessed_reply_state:'unknown_insufficient_coverage'},
  ]
  it('assesses the whole person population before compact thread selection, without inflating provider coverage', async () => {
    const {db,queries}=recordingDb(query=>query.sql.includes('AS assessed_reply_state') ? rows :
      query.sql.includes('SELECT ia.id, ia.status') ? [{id:ACCOUNT_A,status:'active'},{id:ACCOUNT_B,status:'error'}] : undefined)
    try {
      const result=await new EmailRetrievalGatewayService(db,undefined,undefined,noOpenThreadJudgment).participantOpenThreads({tenantId:TENANT,userId:USER,
        participants:[{email:'guest@example.invalid',role:'any'}],count:1})
      expect(result.threads).toEqual([
        {ref:`email_message:${PERSON_A}`,thread_ref:`email_thread:${ACCOUNT_A}`,subject:'Newest unanswered',
          effective_at:'2026-10-26T12:00:00.000Z',from:{name:null,email:null},direction:null,snippet:'',assessment:'not_assessed',rank_group:4},
        {ref:`email_message:${USER}`,thread_ref:null,subject:'Unthreaded unanswered',effective_at:'2026-10-23T12:00:00.000Z',
          from:{name:null,email:null},direction:null,snippet:'',assessment:'not_assessed',rank_group:4},
      ])
      expect(result).toMatchObject({unit:'2 threads from 5 examined messages',reply_state:'no_reply_detected'})
      expect(result.coverage).toMatchObject({examined_count:5,source_total:5,source_total_basis:'exact',without_reply_count:2,
        stored_population_complete:true,has_more:false,predicate_exhausted:false,negative_claims_allowed:false})
      const query=queries.find(query=>query.sql.includes('AS assessed_reply_state'))!
      // A statement works out the reply state of a part only. The parts together reach the ceiling, see the saturation case.
      expect(Number(query.parameters.at(-1))).toBeLessThan(200)
      expect(query.sql).toContain('recency_participant_population AS MATERIALIZED')
      expect(query.sql).toContain('mr.no_ai_usage = TRUE OR mr.deleted_at IS NOT NULL')
      expect(query.sql).toContain('readable_mailbox')
      expect(query.sql).toContain('assessment.source_hash=current_ref.source_hash')
      expect(query.sql).toContain('AS open_snippet')
      expect(query.parameters).toContain('same_account_thread_later_sent_to_sender')
      expect(query.sql).not.toContain('AS preview')
      expect(query.sql).not.toContain('AS has_attachments')
      expect(query.parameters).toEqual(expect.arrayContaining([TENANT,USER]))
    } finally {await db.destroy()}
  })

  it('orders all twelve representatives newest first within open state, keeping unknown and non-open last', async () => {
    const ids=Array.from({length:12},(_,index)=>`00000000-0000-4000-8000-${String(index+1).padStart(12,'0')}`)
    const judgments:Record<number,{is_open:boolean|null;kind:'decision'|'question'|'request'|'invitation'|'information'|'unknown';
      has_deadline:boolean;urgent:boolean;needs_decision:boolean}>={
      0:{is_open:true,kind:'decision',has_deadline:false,urgent:false,needs_decision:true},
      1:{is_open:true,kind:'information',has_deadline:false,urgent:false,needs_decision:false},
      2:{is_open:true,kind:'question',has_deadline:true,urgent:false,needs_decision:false},
      3:{is_open:true,kind:'request',has_deadline:true,urgent:false,needs_decision:false},
      4:{is_open:true,kind:'invitation',has_deadline:false,urgent:false,needs_decision:false},
      5:{is_open:true,kind:'information',has_deadline:false,urgent:false,needs_decision:false},
      6:{is_open:true,kind:'question',has_deadline:false,urgent:false,needs_decision:false},
      7:{is_open:true,kind:'request',has_deadline:false,urgent:false,needs_decision:false},
      8:{is_open:true,kind:'information',has_deadline:false,urgent:false,needs_decision:false},
      9:{is_open:null,kind:'unknown',has_deadline:false,urgent:false,needs_decision:false},
      10:{is_open:false,kind:'information',has_deadline:false,urgent:false,needs_decision:false},
      11:{is_open:true,kind:'information',has_deadline:false,urgent:true,needs_decision:false},
    }
    let refsJudged:string[]=[]
    const reader={judge:async({refs}:{refs:string[]})=>{refsJudged=refs;return new Map(refs.map(ref=>{
      const index=Number(ref.slice('email_message:'.length).split('-').at(-1))-1
      const value=judgments[index]!
      return [ref,{...value,reason:'test evidence',model:'test-model',assessed_at:'2026-11-05T12:00:00.000Z'}]
    }))}}
    const messages=ids.map((id,index)=>({id,thread_id:id,subject:`Message ${index+1}`,
      effective_at:new Date(Date.UTC(2026,10,5-index,12)).toISOString(),assessed_reply_state:'no_reply_detected',
      ...(index===1?{important:true,urgent:true,needs_decision:false,assessment_due_at:'2026-11-12T09:00:00Z',assessment_status:'complete'}:{})}))
    const {db}=recordingDb(query=>query.sql.includes('AS assessed_reply_state')?messages:undefined)
    try {
      const result=await new EmailRetrievalGatewayService(db,undefined,undefined,reader).participantOpenThreads({
        tenantId:TENANT,userId:USER,participants:[{email:'guest@example.invalid'}]})
      expect(result.threads.map(thread=>thread.ref)).toEqual([1,2,3,4,5,6,7,8,9,12,10,11]
        .map(index=>`email_message:${ids[index-1]}`))
      expect(result.threads.map(thread=>thread.rank_group)).toEqual([0,0,1,1,2,3,3,3,3,0,4,5])
      expect(result).toMatchObject({unit:'12 threads from 12 examined messages',reply_state:'no_reply_detected'})
      expect(refsJudged).toHaveLength(11)
      expect(refsJudged).not.toContain(`email_message:${ids[1]}`)
      expect(result.threads.find(thread=>thread.ref===`email_message:${ids[1]}`)?.assessment)
        .toMatchObject({important:true,urgent:true,needs_decision:false,due_at:'2026-11-12T09:00:00.000Z'})
    } finally {await db.destroy()}
  })

  it('judges an assessed mail that names no urgency, decision or date, so that new mails can be open, too', async () => {
    const [important,urgent,dated,settled]=Array.from({length:4},(_,index)=>`00000000-0000-4000-8000-${String(index+1).padStart(12,'0')}`)
    const mail=(id:string,day:number,facts:object)=>({id,thread_id:id,subject:'Assessed',effective_at:`2026-12-${day}T12:00:00.000Z`,assessed_reply_state:'no_reply_detected',
      important:true,urgent:false,needs_decision:false,assessment_due_at:null,assessment_status:'complete',...facts})
    let asked:string[]=[]
    const reader={judge:async({refs}:{refs:string[]})=>{asked=refs;return new Map(refs.map(ref=>[ref,{is_open:ref.endsWith(important!),kind:'question' as const,
      has_deadline:false,urgent:false,needs_decision:false,reason:'test evidence',model:'test-model',assessed_at:'2026-12-29T12:00:00.000Z'}]))}}
    const {db}=recordingDb(query=>query.sql.includes('AS assessed_reply_state')?[mail(important!,17,{}),mail(settled!,16,{important:false}),
      mail(urgent!,15,{urgent:true}),mail(dated!,14,{assessment_due_at:'2027-01-12T09:00:00Z'})]:undefined)
    try {
      const result=await new EmailRetrievalGatewayService(db,undefined,undefined,reader).participantOpenThreads({tenantId:TENANT,userId:USER,participants:[{email:'guest@example.invalid'}]})
      expect(asked).toEqual([`email_message:${important}`,`email_message:${settled}`])
      expect(result.threads.map(thread=>[thread.ref,thread.rank_group])).toEqual([[`email_message:${important}`,3],[`email_message:${urgent}`,0],
        [`email_message:${dated}`,1],[`email_message:${settled}`,5]])
    } finally {await db.destroy()}
  })

  it('keeps past invitations in their own final group even when urgent, retaining every representative', async () => {
    const ids=Array.from({length:4},(_,index)=>`00000000-0000-4000-8000-${String(index+1).padStart(12,'0')}`)
    const reader={judge:async({refs}:{refs:string[]})=>new Map(refs.map((ref,index)=>[ref,{
      is_open:index===2?null:index===1,kind:index<2?'invitation' as const:index===2?'unknown' as const:'information' as const,
      has_deadline:false,urgent:index===0,needs_decision:index===0,
      reason:index===0?'past_invitation':'test evidence',model:'test-model',
      assessed_at:'2026-11-06T12:00:00.000Z',trace_id:'test-trace',
    }]))}
    const messages=ids.map(id=>({id,thread_id:id,subject:'Invitation or information',
      effective_at:'2026-11-05T12:00:00.000Z',assessed_reply_state:'no_reply_detected'}))
    const {db}=recordingDb(query=>query.sql.includes('AS assessed_reply_state')?messages:undefined)
    try {
      const result=await new EmailRetrievalGatewayService(db,undefined,undefined,reader).participantOpenThreads({
        tenantId:TENANT,userId:USER,participants:[{email:'guest@example.invalid'}]})
      expect(result.threads.map(thread=>thread.rank_group)).toEqual([2,4,5,6])
      expect(result.threads.at(-1)?.ref).toBe(`email_message:${ids[0]}`)
      expect(result).toMatchObject({unit:'4 threads from 4 examined messages'})
    } finally {await db.destroy()}
  })

  it('never assesses a denied mailbox or upgrades a dropped selection into complete stored coverage', async () => {
    const {db,queries}=recordingDb(query=>query.sql.includes('AS assessed_reply_state') ? rows : undefined)
    const service=new EmailRetrievalGatewayService(db,undefined,undefined,noOpenThreadJudgment)
    try {
      await expect(service.participantOpenThreads({tenantId:TENANT,userId:USER,participants:[]})).rejects.toThrow(/at least one participant/)
      await expect(service.participantOpenThreads({tenantId:TENANT,userId:USER,
        participants:[{email:'guest@example.invalid',role:'invalid' as never}]})).rejects.toThrow(/unsupported participant role/)
      expect(queries).toHaveLength(0)
      const input={tenantId:TENANT,userId:USER,participants:[{email:'guest@example.invalid'}]}
      const denied=await service.participantOpenThreads({...input,sourceAccountIds:[ACCOUNT_B]})
      expect(denied.status).toBe('insufficient')
      expect(denied.threads).toEqual([])
      expect(denied.coverage).toMatchObject({examined_count:0,source_total:0,stored_population_complete:false,
        predicate_exhausted:false,negative_claims_allowed:false})
      expect(queries.some(query=>query.sql.includes('AS assessed_reply_state'))).toBe(false)
      const narrowed=await service.participantOpenThreads({...input,sourceAccountIds:[ACCOUNT_A,ACCOUNT_B]})
      expect(narrowed.threads.length).toBeGreaterThan(0)
      expect(narrowed.mailbox_scope.dropped_source_account_ids).toEqual([ACCOUNT_B])
      expect(narrowed.coverage).toMatchObject({stored_population_complete:false,predicate_exhausted:false,negative_claims_allowed:false})
    } finally {await db.destroy()}
  })

  it('keeps saturation explicit and preserves the existing keyset instead of pretending the population is complete', async () => {
    const many=Array.from({length:EMAIL_COVERAGE_MATCH_CEILING+1},(_,index)=>({...rows[0],
      id:`10000000-0000-4000-8000-${String(EMAIL_COVERAGE_MATCH_CEILING+1-index).padStart(12,'0')}`,thread_id:null,matched_total:EMAIL_COVERAGE_MATCH_CEILING}))
    const {db}=recordingDb(query=>{
      if(!query.sql.includes('AS assessed_reply_state'))return undefined
      const from=many.findIndex(row=>query.parameters.includes(row.id))+1
      return many.slice(from,from+121)
    })
    try {
      const result=await new EmailRetrievalGatewayService(db,undefined,undefined,noOpenThreadJudgment).participantOpenThreads({tenantId:TENANT,userId:USER,
        participants:[{email:'guest@example.invalid'}]})
      expect(result.coverage).toMatchObject({examined_count:EMAIL_COVERAGE_MATCH_CEILING,source_total:EMAIL_COVERAGE_MATCH_CEILING,
        source_total_basis:'bounded_floor',stored_population_complete:false,has_more:true,predicate_exhausted:false,
        negative_claims_allowed:false,continuation:{supported:true,cursor:{id:many[EMAIL_COVERAGE_MATCH_CEILING-1]!.id}}})
      expect(result.threads).toHaveLength(EMAIL_COVERAGE_MATCH_CEILING)
    } finally {await db.destroy()}
  })

  it('preserves explicit direction/time/attachments/noise/roles and refuses incompatible reply-state or draft intent', async () => {
    const {db,queries}=recordingDb()
    const service=new EmailRetrievalGatewayService(db,undefined,undefined,noOpenThreadJudgment)
    try {
      const input={tenantId:TENANT,userId:USER,participants:[{email:'guest@example.invalid',role:'recipient' as const}],
        direction:'inbound' as const,hasAttachments:false,excludeAutoGenerated:true,
        dateRange:{from:'2026-10-01T00:00:00Z',to:'2026-10-31T23:59:59Z'},orderBy:'oldest_first' as const}
      await service.participantOpenThreads(input)
      const query=queries.find(query=>query.sql.includes('AS assessed_reply_state'))!
      expect(query.sql).toContain('ORDER BY COALESCE(em.received_at, em.sent_at, em.ingested_at) ASC')
      expect(query.sql).toContain('em.is_auto_generated=false')
      expect(query.sql).toContain('NOT (')
      expect(query.sql).toContain('jsonb_array_elements_text')
      expect(query.parameters).toContain('received')
      expect(query.parameters).toContain('guest@example.invalid')
      expect(query.parameters.some(value=>value instanceof Date && value.toISOString()==='2026-10-01T00:00:00.000Z')).toBe(true)
      await expect(service.participantOpenThreads({...input,replyStates:['replied_after_confirmed']})).rejects.toThrow(/explicit different reply-state/)
      await expect(service.participantOpenThreads({...input,draftView:true})).rejects.toThrow(/Unsent drafts/)
    } finally {await db.destroy()}
  })
})

describe('Missing email search documents', () => {
  const accounts = Array.from({ length: 8 }, (_, index) => `00000000-0000-4000-8000-00000000000${index + 1}`)
  const boundary = new Date('2026-11-01T00:00:00Z')
  const emptyRows = Array.from({ length: 250 }, (_, index) => ({
    id: `30000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    headers: '', body_text: '',
  }))

  it.each([
    { requested: accounts, verified: true, hashed: true },
    { requested: accounts, verified: false, hashed: false },
    { requested: accounts.slice(1), verified: true, hashed: false },
    { requested: accounts, verified: true, hashed: false, from: boundary },
    { requested: accounts, verified: true, hashed: false, toExclusive: boundary },
    { requested: [], verified: true, hashed: true },
  ])('selects the exclusion for the verified scope and preserves the next key page (%#)', async ({
    requested, verified, hashed, from, toExclusive,
  }) => {
    const lastId = emptyRows.at(-1)!.id
    const { db, queries } = recordingDb(query => {
      if (query.sql.includes('app_current_tenant_id() tenant')) return [{ tenant: TENANT, actor: USER, needle: 'invoice' }]
      if (query.sql.includes(') AS broad')) return [{ broad: verified }]
      if (query.sql.includes('speaker ON TRUE')) return query.parameters.includes(lastId)
        ? [{ id: MESSAGE_A, headers: '', body_html: '<p>Invoice</p>' }]
        : emptyRows
      if (query.sql.includes('WITH ORDINALITY AS bodies')) return (query.parameters[0] as string[])
        .map((body, index) => ({ index: index + 1, body: body.toLowerCase() }))
      return undefined
    })
    try {
      const matches = await emailSearchMissingDocumentMatches({
        executor: db, tenantId: TENANT, userId: USER, literal: 'invoice', accounts: requested, from, toExclusive,
      })
      expect(matches).toEqual([MESSAGE_A])
      const pages = queries.filter(query => query.sql.includes('speaker ON TRUE'))
      expect(pages).toHaveLength(2)
      expect(pages[1]?.parameters).toContain(lastId)
      for (const page of pages) {
        expect(page.sql).toContain(hashed
          ? 'em.id NOT IN (SELECT d.message_id FROM public.email_workspace_visible_document d)'
          : 'NOT EXISTS (SELECT 1 FROM public.email_workspace_visible_document d WHERE d.message_id=em.id)')
        expect(page.sql).toContain('a.user_id=em.user_id')
        expect(page.sql).toContain('no_ai_usage')
      }
    } finally { await db.destroy() }
  })
})

describe('5.46 literal email text search', () => {
  const input = { tenantId: TENANT, userId: USER, question: 'Find the product invoice', queryTerms: ['product'] }
  const imported = { source_account_id: ACCOUNT_A, provider: 'imap',
    from: new Date('2026-04-26T00:00:00Z'), to: new Date('2026-11-07T00:00:00Z'), count: 42 }

  function fixture(options: {
    rows?: Array<Record<string, any>>
    mailbox?: (call: number) => unknown[]
    folders?: Array<Record<string, any>>
    countFails?: true
    onSearch?: () => void
  } = {}) {
    let mailboxCalls = 0
    const rows = options.rows ?? []
    const recorded = recordingDb(query => {
      if (statementKind(query.sql) === 'mail_labels') return rows.filter(
        row => query.parameters.some(parameter => Array.isArray(parameter) && parameter.includes(row.id)))
      if (query.sql.includes('imported_messages AS MATERIALIZED') && options.countFails) throw new Error('canceling statement due to statement timeout')
      if (query.sql.includes('imported_messages AS MATERIALIZED')) return [{ ...imported, unmapped_count: 0,
        folders: (options.folders ?? []).filter(folder => folder.source_account_id === ACCOUNT_A).map(({source_account_id, ...folder}) => ({
          ...folder, imported_count: folder.name === 'Drafts' ? null : folder.imported_count,
        })),
      }]
      if (query.sql.includes('SELECT ia.id, ia.status') && options.mailbox) return options.mailbox(++mailboxCalls)
      if (query.sql.includes('::text AS query')) return [{ query: "'product':*", word: "'product'", phrase: "'the' <-> 'product'" }]
      if (query.sql.includes('app_current_tenant_id() tenant')) return [{ tenant: TENANT, actor: USER, needle: 'product' }]
      if (query.sql.includes(') AS maintained')) return [{ maintained: true }]
      if (query.sql.startsWith('WITH hit AS')) {
        options.onSearch?.()
        return rows.map(row => ({ ...row, hit_kinds: ['word'], matched_terms: [1], full_word: row.lexical_score >= 2 }))
      }
      if (query.sql.trimStart().startsWith('SELECT source_id,lexical_score')) return rows.map(row => ({
        source_id: row.id, lexical_score: row.lexical_score, ranking_score: row.lexical_score,
        semantic_score: null, semantic_generation: null, semantic_matching_chunk: null,
      }))
      if (query.sql.startsWith('WITH eligible_ids AS MATERIALIZED')) return rows.filter(row => query.parameters.includes(row.id))
      return undefined
    })
    const service = new EmailRetrievalGatewayService(recorded.db)
    const searches = () => recorded.queries.filter(query => query.sql.startsWith('WITH hit AS')).length
    const counts = () => recorded.queries.filter(query => query.sql.includes('imported_messages AS MATERIALIZED')).length
    const embedding = vi.spyOn(PreparedEmbeddingService.prototype, 'embedQuery')
    const semantic = vi.spyOn(PreparedRetrievalBranchProvider.prototype, 'prepareDomainRanking')
    return { ...recorded, service, searches, counts, embedding, semantic,
      async close() { embedding.mockRestore(); semantic.mockRestore(); await recorded.db.destroy() } }
  }

  it('reports scoped folder metadata without turning unknown server totals or old drafts into searched correspondence', async () => {
    const f = fixture({ folders: [
      { source_account_id: ACCOUNT_A, name: 'INBOX', imported_count: 42, examined_count: 42,
        cached_server_count: 500, server_count_observed_at: new Date('2026-11-01T00:00:00Z'),
        from: imported.from, to: imported.to },
      { source_account_id: ACCOUNT_A, name: 'Sent', imported_count: 0, examined_count: 0,
        cached_server_count: null, server_count_observed_at: null, from: null, to: null },
      { source_account_id: ACCOUNT_A, name: 'Drafts', imported_count: 18, examined_count: 0,
        cached_server_count: null, server_count_observed_at: null, from: null, to: null },
    ] })
    try {
      const result = await f.service.questionRanking(input)
      expect(result.text_search?.import_window[0]).toMatchObject({ from: imported.from.toISOString(), count: 42,
        folders: [
          { name: 'INBOX', imported_count: 42, examined_count: 42, searched: true, server_count: 500,
            server_count_observed_at: '2026-11-01T00:00:00.000Z' },
          { name: 'Sent', imported_count: 0, examined_count: 0, searched: false, server_count: null },
          { name: 'Drafts', imported_count: null, examined_count: 0, searched: false, from: null, to: null },
        ] })
      const query = f.queries.find(query => query.sql.includes('imported_messages AS MATERIALIZED'))!
      expect(query.parameters).toEqual(expect.arrayContaining([TENANT, USER, [ACCOUNT_A]]))
      expect(query.sql).toContain('folder.tenant_id=')
      expect(query.sql).toContain('readable_folder_account.id=folder.source_account_id')
      expect(query.sql).toContain('readable_folder_account.tenant_id=folder.tenant_id')
      expect(query.sql).toContain('FROM readable_accounts readable_folder_account')
      expect(query.sql.match(/FROM public.integration_account removed_mail_account/g)).toHaveLength(1)
      expect(query.sql).toContain('SELECT DISTINCT source_account_id FROM imported_messages WHERE examined')
      expect(query.sql).toContain('count(DISTINCT em.id)')
      expect(query.sql).toContain('excluded_message_refs AS MATERIALIZED')
      expect(query.sql).not.toContain('UNION ALL')
      expect(query.sql).toContain('unmapped_count')
      expect(query.sql).toContain('readable_folder_account.user_id=folder.user_id')
    } finally { await f.close() }
  })

  it('returns an honest imported-window zero without embedding or mailbox fallback, under current authorization', async () => {
    const f = fixture()
    try {
      const result = await f.service.questionRanking(input)
      expect(result).toMatchObject({ readable: true, fallback: false, records: [], text_search: {
        examined_count: 42, matched_count: 0, import_window: [{ ...imported, from: imported.from.toISOString(), to: imported.to.toISOString() }],
      } })
      expect(f.embedding).not.toHaveBeenCalled()
      expect(f.semantic).not.toHaveBeenCalled()
      expect([f.searches(), f.counts()]).toEqual([1, 1])
      expect(result.limitations.join(' ')).toContain('0 matching mails of 42 authorized imported mails')
      expect(result.limitations.join(' ')).toContain('folders outside the configured import')
      expect(result.limitations.join(' ')).toContain('text_search.import_window')
      expect(result.limitations.join(' ')).not.toContain(JSON.stringify(result.text_search!.import_window))
      const count = f.queries.find(query => query.sql.includes('FROM mapped_messages em'))!
      expect(count.parameters).toContain(TENANT)
      expect(count.parameters).toContain(USER)
      expect(count.parameters).toContainEqual([ACCOUNT_A])
      expect(count.sql).toContain('WITH readable_accounts AS MATERIALIZED')
      expect(count.sql).toContain('excluded_message_refs AS MATERIALIZED')
      expect(count.sql).toContain('ia.tenant_id=em.tenant_id AND ia.user_id=em.user_id')
      expect(count.sql).toContain('mr.no_ai_usage=TRUE OR mr.deleted_at IS NOT NULL')
      expect(f.queries.some(query => query.sql.startsWith('SELECT source_id,lexical_score'))).toBe(false)
      expect(f.queries.some(query => query.sql.startsWith('WITH eligible_ids AS MATERIALIZED'))).toBe(false)
    } finally { await f.close() }
  })

  const row = (index: number, fields: Record<string, unknown>) => ({
    id: `77777777-0000-4000-8000-${String(index).padStart(12, '0')}`, body_hash: `body-${index}`,
    subject: 'TEST 5.46 product', from_email_norm: 'test@example.invalid', direction: 'inbound',
    effective_at: new Date(`2026-0${index}-01`), match_excerpt: 'product', ...fields,
  })

  it('never counts the imported mail when mails were found', async () => {
    const f = fixture({ rows: [row(1, { lexical_score: 2.2, match_subject: true })], countFails: true })
    try {
      const result = await f.service.questionRanking({ ...input, page: { offset: 0, size: 2 } })
      expect(result.records).toHaveLength(1)
      expect(result.text_search).toMatchObject({ examined_count: null, matched_count: 1, import_window: [] })
      expect(result.limitations.join(' ')).toContain('1 matching mails within the applied filters. The matches are complete.')
      expect(result.limitations.join(' ')).not.toContain('could not be counted')
      expect([f.searches(), f.counts()]).toEqual([1, 0])
    } finally { await f.close() }
  })

  it('still answers that nothing was found when the imported mail cannot be counted, and says so', async () => {
    const f = fixture({ countFails: true })
    try {
      const result = await f.service.questionRanking(input)
      expect(result).toMatchObject({ records: [], text_search: { examined_count: null, matched_count: 0, import_window: [] } })
      expect(result.limitations.join(' ')).toContain('could not be counted. That number is unknown, not zero.')
      expect(f.searches()).toBe(1)
    } finally { await f.close() }
  })

  it('does not count or load anything after a stop', async () => {
    const stop = new AbortController()
    const f = fixture({ onSearch: () => stop.abort() })
    try {
      await expect(f.service.questionRanking({ ...input, signal: stop.signal })).rejects.toThrow('This operation was aborted')
      expect(f.counts()).toBe(0)
      expect(f.queries.some(query => query.sql.startsWith('WITH eligible_ids AS MATERIALIZED'))).toBe(false)
    } finally { await f.close() }
  })

  it('withholds the result and imported counts when the mailbox authority changes', async () => {
    const f = fixture({ mailbox: call => [{ id: call === 1 ? ACCOUNT_A : ACCOUNT_B, status: 'active' }] })
    try {
      await expect(f.service.questionRanking(input)).rejects.toThrow('Mailbox authority changed')
      expect(f.counts()).toBe(0)
      expect(f.embedding).not.toHaveBeenCalled()
      expect(f.semantic).not.toHaveBeenCalled()
    } finally { await f.close() }
  })

  it('reports an unreadable scope without a text-population claim when there is no active mailbox', async () => {
    const f = fixture({ mailbox: () => [] })
    try {
      const result = await f.service.questionRanking(input)
      expect(result).toMatchObject({ readable: false, records: [] })
      expect(result.text_search).toBeUndefined()
      expect([f.searches(), f.counts()]).toEqual([0, 0])
      expect(f.embedding).not.toHaveBeenCalled()
      expect(f.semantic).not.toHaveBeenCalled()
    } finally { await f.close() }
  })

  it('pages the full ranked population before previews and revises cursors for off-page content changes', async () => {
    const prefix = row(3, { lexical_score: 0.5, match_body: true, full_word: false,
      gate_state: 'done', gate_decision: 'quarantine' })
    const whole = row(2, { lexical_score: 2.2, match_body: true, full_word: true,
      gate_state: 'done', gate_decision: 'drop' })
    const subject = row(1, { lexical_score: 2.2, match_subject: true, full_word: true, folder_role: 'spam' })
    const f = fixture({ rows: [prefix, whole, subject] })
    try {
      const first = await f.service.questionRanking({ ...input, page: { offset: 0, size: 2 } })
      const second = await f.service.questionRanking({ ...input, page: { offset: 2, size: 2 } })
      expect(first.records.map(record => record.ref)).toEqual([subject, whole].map(record => `email_message:${record.id}`))
      expect(second.records.map(record => record.ref)).toEqual([`email_message:${prefix.id}`])
      expect(first.records.map(record => record.mail_labels)).toEqual([['spam'], ['drop']])
      expect(second.records.map(record => record.mail_labels)).toEqual([['quarantine']])
      expect(first.text_search).toMatchObject({ examined_count: null, matched_count: 3, page_offset: 0 })
      expect(second.text_search).toMatchObject({ examined_count: null, matched_count: 3, page_offset: 2 })
      expect(second.revision).toBe(first.revision)
      const hydration = f.queries.filter(query => query.sql.startsWith('WITH eligible_ids AS MATERIALIZED'))
      expect(hydration).toHaveLength(2)
      // Eligibility is checked for the mails of this page, not for the whole mailbox.
      expect(hydration[0].sql).toMatch(/WHERE em\.id = ANY\(\$\d+::uuid\[\]\) AND \(/)
      expect(hydration[0].parameters).toContainEqual([subject.id, whole.id])
      expect(hydration[1].parameters).toContainEqual([prefix.id])
      expect(hydration[0].parameters).toContain(subject.id)
      expect(hydration[0].parameters).toContain(whole.id)
      expect(hydration[0].parameters).not.toContain(prefix.id)
      expect(hydration[1].parameters).toContain(prefix.id)
      expect(hydration[1].parameters).not.toContain(subject.id)
      expect(hydration[1].parameters).not.toContain(whole.id)
      prefix.body_hash = 'changed-off-page-content'
      const changed = await f.service.questionRanking({ ...input, page: { offset: 0, size: 2 } })
      expect(changed.records).toEqual(first.records)
      expect(changed.revision).not.toBe(first.revision)
    } finally { await f.close() }
  })

  // Asked for the latest, the time decides, but a mail that only holds a word start never stands before one with the whole word.
  it.each([undefined, 'oldest_first', 'newest_first'] as const)('orders by field, phrase, whole word and prefix, or in two parts by time when asked for %s', async orderBy => {
    const message = (suffix: number, at: string, lexical_score: number, evidence: Record<string, unknown>) => ({
      id: `88888888-0000-4000-8000-${String(suffix).padStart(12, '0')}`, lexical_score, full_word: lexical_score >= 2, spam: false,
      subject: 'TEST 5.46 product', from_email_norm: 'test@example.invalid', from_name: 'Test',
      effective_at: new Date(at), direction: 'inbound', match_excerpt: 'product', ...evidence,
    })
    const startOld = message(1, '2026-01-01', 0.5, { match_subject: true })
    const startNew = message(2, '2026-02-01', 0.5, { match_sender: true })
    const phrase = message(3, '2026-03-01', 2.2, { match_phrase: true, match_body: true })
    const whole = message(4, '2026-04-01', 2.2, { match_body: true })
    const prefix = message(5, '2026-05-01', 0.5, { match_body: true })
    const spam = message(6, '2026-06-01', 2.2, { match_body: true, spam: true })
    const f = fixture({ rows: [prefix, whole, spam, phrase, startNew, startOld] })
    try {
      const result = await f.service.questionRanking({ ...input, orderBy, ...(orderBy ? { page: { offset: 0, size: 10 } } : {}) })
      const expected = !orderBy ? [startNew, startOld, phrase, spam, whole, prefix]
        : orderBy === 'oldest_first' ? [phrase, whole, spam, startOld, startNew, prefix] : [whole, phrase, spam, prefix, startNew, startOld]
      expect(result.records.map(record => record.ref)).toEqual(expected.map(row => `email_message:${row.id}`))
      expect(result.records.every(record => (record.relevance as any).word_match === true)).toBe(true)
      expect(result.records.find(record => record.ref === `email_message:${startOld.id}`)?.relevance).toMatchObject({ matched_in: ['subject'], match_excerpt: 'product' })
      const said = result.limitations.join(' ')
      if (orderBy) {
        expect(said).toContain('In order of time, in two parts: first 3 mails in which a term stands as a whole word, then 3 others: word starts, parts of words, recipients. 1 recognized as spam stand last in their part.')
        expect(result.records.find(record => record.ref === `email_message:${spam.id}`)?.mail_labels).toEqual(['spam'])
        expect(f.queries.filter(query => query.sql.includes('german_stem'))).toHaveLength(1)
      } else expect(said).not.toContain('in two parts')
      // Every word search says what it did not look for, since neither meaning nor a shorter form is searched.
      expect(said).toContain('Meaning was not compared: a mail that has only a shorter form (the singular of a searched plural) or other wording is not among these.')
      expect(said).toContain('open a conversation with read_mode=thread')
      expect(f.embedding).not.toHaveBeenCalled()
      expect(f.semantic).not.toHaveBeenCalled()
    } finally { await f.close() }
  })
})


describe('5.62 named mail identities and complete-thread selectors', () => {
  it('resolves every name token from one observed authorized header address when no contact matches', async () => {
    const { db, queries } = recordingDb(query => {
      if (query.sql.includes('FROM public.contact')) return [{ id: PERSON_A,
        first_name: 'Casey', last_name: 'Unrelated', nickname: null, contacts: {} }]
      if (query.sql.includes('email_header_name_identity')) return [
        { from_name: 'Office - Example Casey', from_email_norm: 'casey@example.invalid' },
        { from_name: 'Casey Different', from_email_norm: 'different@example.invalid' }]
      return undefined
    })
    try {
      const result = await new EmailRetrievalGatewayService(db).senderRecency({ tenantId: TENANT, userId: USER,
        participants: [{ name: 'Casey Example' }] })
      expect(result.resolution).toMatchObject({ outcome: 'unambiguous', method: 'mailbox_headers',
        addresses: ['casey@example.invalid'], address_sources: ['mailbox_header'], matched_person_count: 0 })
      const query = queries.find(q => q.sql.includes('email_header_name_identity'))!
      expect(query.parameters).toContain(TENANT)
      expect(query.parameters).toContain(USER)
      expect(query.parameters).toContain('mailbox_read_grants')
      expect(query.sql).toContain('no_ai_usage = TRUE OR mr.deleted_at IS NOT NULL')
      expect(query.sql).not.toContain('em.body_text')
      expect(query.sql).not.toContain('ILIKE')
    } finally { await db.destroy() }
  })

  it('keeps multiple observed addresses ambiguous and exposes each exact address without inventing a contact', async () => {
    const { db } = recordingDb(query => query.sql.includes('email_header_name_identity') ? [
      { from_name: 'Casey Example', from_email_norm: 'a@example.invalid' },
      { from_name: 'Casey Example', from_email_norm: 'b@example.invalid' }] : undefined)
    try {
      const result = await new EmailRetrievalGatewayService(db).senderRecency({ tenantId: TENANT, userId: USER,
        participants: [{ name: 'Casey Example' }] })
      expect(result.resolution).toMatchObject({ outcome: 'ambiguous', alternatives_count: 2, addresses: [],
        alternatives: [{ email: 'a@example.invalid', display_name: 'Casey Example' },
          { email: 'b@example.invalid', display_name: 'Casey Example' }] })
      expect(result.messages).toHaveLength(0)
      expect(result.coverage.negative_claims_allowed).toBe(false)
    } finally { await db.destroy() }
  })

  it('does not resolve an unavailable exact person reference through a coincidental header name', async () => {
    const { db, queries } = recordingDb()
    try {
      const result = await new EmailRetrievalGatewayService(db).senderRecency({ tenantId: TENANT, userId: USER,
        participants: [{ person_ref: `person:${PERSON_A}` }] })
      expect(result.resolution.outcome).toBe('unresolved')
      expect(queries.some(q => q.sql.includes('email_header_name_identity'))).toBe(false)
    } finally { await db.destroy() }
  })

  it.each([true, false])('selects a complete conversation by participant without filtering its messages (match=%s)', async match => {
    const thread = '47b7ae33-4313-43e4-877d-05383f1adfab'
    const { db, queries } = recordingDb(query => {
      if (query.sql.includes('SELECT t.id, COALESCE(mt.matching_subject')) return match ? [{ id: thread, subject: 'TEST conversation' }] : []
      if (query.sql.includes('SELECT visible.* FROM')) return [MESSAGE_A, PERSON_B].map((id, i) => ({ id,
        thread_id: thread, subject: 'TEST conversation', from_email_norm: i ? 'owner@example.invalid' : 'casey@example.invalid',
        from_name: null, direction: i ? 'outbound' : 'inbound', body_text: i ? 'Owner response.' : 'Counterpart request.',
        body_clean_text: null, body_html: null, snippet: null, quoted_text_removed: false,
        effective_at: '2026-11-01T10:00:00Z', sent_at: null, received_at: '2026-11-01T10:00:00Z' }))
      return undefined
    })
    try {
      const result = await new EmailRetrievalGatewayService(db).threadConversation({ tenantId: TENANT, userId: USER,
        threadRef: `email_thread:${thread}`, participants: [{ email: 'casey@example.invalid', role: 'any' }] })
      expect(result.records).toHaveLength(match ? 2 : 0)
      const selection = queries.find(q => q.sql.includes('SELECT t.id, COALESCE(mt.matching_subject'))!
      expect(selection.sql).toContain('bool_or(visible.participant_matches)')
      expect(selection.sql).toContain('AND mt.participant_matches')
      expect(selection.parameters).toContain('casey@example.invalid')
      const messageRead = queries.find(q => q.sql.includes('SELECT visible.* FROM'))
      if (match) {
        expect(messageRead?.parameters).not.toContain('casey@example.invalid')
        expect(result.records.map(r => r.ref)).toEqual([`email_message:${MESSAGE_A}`, `email_message:${PERSON_B}`])
      } else expect(messageRead).toBeUndefined()
      expect(result.limitations.join(' ')).toContain('all authorized messages')
    } finally { await db.destroy() }
  })
})

describe('senders with the same name as a contact', () => {
  const contactId = '99999999-0000-4000-8000-000000000009'
  const OTHER_MAIL = '99999999-0000-4000-8000-00000000000a'
  const names = async (rows: Array<{ id: string; from_name: string }>, senders: object[] = [{ address: 'second@example.test', name: 'Ada Muster', messages: 7, newest_at: '2026-12-29T10:54:13.000Z', automatic: false, names: ['Ada Muster', 'second@example.test'] }]) => {
    const { db, queries } = recordingDb(query => query.sql.includes('SELECT first_name, last_name') ? [{ first_name: 'Ada', last_name: 'Muster' }]
      : query.sql.includes('email_same_name_sender') ? rows
      : query.sql.includes('AS address, (array_agg') ? senders : undefined)
    try {
      const found = await db.transaction().execute(trx => readSameNameSenders(trx, { tenantId: TENANT, contactId, knownAddresses: ['ada@example.test'], owner: { userId: USER, accountIds: [ACCOUNT_A] } },
        contactNameWords, '[\\s,-]+'))
      return { found, queries }
    } finally { await db.destroy() }
  }

  it('counts only readable mails under the full name and says when the newest came', async () => {
    const { found, queries } = await names([{ id: MESSAGE_A, from_name: 'Muster, Ada' }, { id: OTHER_MAIL, from_name: 'Muster Ada Gruber' }])
    expect(found).toEqual([{ address: 'second@example.test', name: 'Ada Muster', messages: 7, newest_at: '2026-12-29T10:54:13.000Z', shared: false }])
    const count = queries.find(query => query.sql.includes('AS address, (array_agg'))!
    expect(count.parameters).toContain(MESSAGE_A)
    expect(count.parameters).not.toContain(OTHER_MAIL)
    expect(count.sql).toContain('no_ai_usage = TRUE')
    expect(queries.find(query => query.sql.includes('email_same_name_sender'))!.sql).toContain('readable_mailbox.user_id')
  })

  it('never offers a mailing service or an address of several people as an address of the contact', async () => {
    const row = { address: 'share@example.test', name: 'Ada Muster (Docs)', messages: 1, newest_at: '2026-12-29T10:54:13.000Z', automatic: false, names: ['Ada Muster (Docs)'] }
    const shared = async (change: object) => (await names([{ id: MESSAGE_A, from_name: 'Ada Muster (Docs)' }], [{ ...row, ...change }])).found[0]!.shared
    expect(await shared({ names: ['Ada Muster (Docs)', 'Bert Gruber (Docs)'] })).toBe(true)
    expect(await shared({ automatic: true })).toBe(true)
    expect(await shared({ names: ['Ada Muster', 'A. Muster', 'share@example.test'] })).toBe(false)
  })

  it('names nobody without a match and does not count then', async () => {
    const { found, queries } = await names([])
    expect(found).toEqual([])
    expect(queries.some(query => query.sql.includes('AS address, (array_agg'))).toBe(false)
  })
})
