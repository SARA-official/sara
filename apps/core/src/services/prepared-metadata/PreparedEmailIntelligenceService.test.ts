import {
  type CompiledQuery,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import type { Database } from '../../config/database'
import {
  PreparedEmailIntelligenceService,
  deriveNoiseProfile,
  deriveReplyState,
} from './PreparedEmailIntelligenceService'

describe('PreparedEmailIntelligenceService signal derivation', () => {
  it('demotes high-noise messages for opportunity research without removing forensic visibility', () => {
    const profile = deriveNoiseProfile({
      spam_state: 'done',
      rspamd_score: 9,
      rspamd_required_score: 6,
      rspamd_action: 'reject',
      rspamd_scanned_at: new Date('2026-07-09T10:00:00.000Z'),
      is_auto_generated: false,
      raw_headers: { 'List-Unsubscribe': '<mailto:unsubscribe@example.test>' },
      gate_decision: 'quarantine',
    })

    expect(profile.noise_level).toBe('high')
    expect(profile.policy_recommendation.opportunity_research).toBe('demote')
    expect(profile.policy_recommendation.forensic_research).toBe(
      'retain_as_possible_false_positive'
    )
    expect(profile.reasons).toContain('mailing_list_or_bulk_header_present')
  })

  it('returns a confirmed reply only for an exact thread/header relation', () => {
    const state = deriveReplyState({
      has_thread: true,
      thread_confidence: 'provider',
      exact_reply_found: true,
      cross_account_candidate_found: true,
      source_account_covered: true,
      all_owned_identities_covered: true,
      configured_identity_count: 2,
      active_owned_identity_count: 2,
      accounts_missing_coverage: 0,
      outbound_probe_truncated: false,
    })

    expect(state.state).toBe('replied_after_confirmed')
    expect(state.negative_claim_allowed).toBe(false)
  })

  it('does not turn incomplete cross-account coverage into a no-reply claim', () => {
    const state = deriveReplyState({
      has_thread: true,
      thread_confidence: 'provider',
      exact_reply_found: false,
      cross_account_candidate_found: false,
      source_account_covered: true,
      all_owned_identities_covered: false,
      configured_identity_count: 3,
      active_owned_identity_count: 3,
      accounts_missing_coverage: 2,
      outbound_probe_truncated: false,
    })

    expect(state.state).toBe('partial_cross_account_coverage')
    expect(state.negative_claim_allowed).toBe(false)
  })

  it('retains a provider-threading caveat instead of claiming no reply', () => {
    const state = deriveReplyState({
      has_thread: true,
      thread_confidence: 'heuristic',
      exact_reply_found: false,
      cross_account_candidate_found: false,
      source_account_covered: true,
      all_owned_identities_covered: true,
      configured_identity_count: 1,
      active_owned_identity_count: 1,
      accounts_missing_coverage: 0,
      outbound_probe_truncated: false,
    })

    expect(state.state).toBe('provider_threading_unreliable')
    expect(state.negative_claim_allowed).toBe(false)
  })
})

describe('PreparedEmailIntelligenceService coverage truth', () => {
  it('reports an unavailable schema as undetermined rather than measured zero', async () => {
    const service = new PreparedEmailIntelligenceService({} as never)
    Reflect.set(service, 'isSchemaReady', vi.fn().mockResolvedValue(false))

    await expect(service.getCoverageSnapshot('tenant-1')).resolves.toMatchObject({
      available: false,
      measurement_status: 'undetermined',
      message_count: null,
      rspamd_scanned_count: null,
      gate_completed_count: null,
      semantic_completed_count: null,
      prepared_signal_count: null,
      configured_mailbox_count: null,
      active_owned_reply_identity_count: null,
    })
  })
})

// Review of #1292: opportunity research enriches its candidates through this lookup, so the lookup
// takes the requester and reads a message only out of their own mail when it is given one.
describe('PreparedEmailIntelligenceService.lookupMessage mailbox owner', () => {
  const OWNER = '55555555-5555-4555-8555-555555555555'
  const MESSAGE = '44444444-4444-4444-8444-444444444444'

  function recordingService() {
    const queries: CompiledQuery[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () =>
      ({
        executeQuery: async (query: CompiledQuery) => {
          queries.push(query)
          return { rows: [] }
        },
        // eslint-disable-next-line require-yield
        streamQuery: async function* () {
          throw new Error('not used')
        },
      }) as never
    const db = new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (kysely) => new PostgresIntrospector(kysely),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
    const service = new PreparedEmailIntelligenceService(db)
    vi.spyOn(service, 'isSchemaReady').mockResolvedValue(true)
    const messageQuery = () => queries.find((query) => query.sql.includes('from "email_message"'))
    return { db, service, messageQuery }
  }

  it("filters the message to the owner's mail when an owner is given", async () => {
    const { db, service, messageQuery } = recordingService()
    try {
      await expect(
        service.lookupMessage({ tenantId: 'tenant', messageId: MESSAGE, mailboxOwnerUserId: OWNER })
      ).resolves.toBeNull()
      expect(messageQuery()?.sql).toContain('"user_id" = $')
      expect(messageQuery()?.parameters).toContain(OWNER)
    } finally {
      await db.destroy()
    }
  })

  it('leaves the owner predicate off for a caller that names none', async () => {
    const { db, service, messageQuery } = recordingService()
    try {
      await service.lookupMessage({ tenantId: 'tenant', messageId: MESSAGE })
      expect(messageQuery()?.sql).not.toContain('"user_id"')
    } finally {
      await db.destroy()
    }
  })
})
