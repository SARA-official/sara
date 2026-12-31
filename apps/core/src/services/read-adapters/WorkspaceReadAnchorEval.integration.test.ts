import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql, Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'

import type { Database } from '../../config/database'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../../tests/heartbeat/test-fixtures'
import { EmailRetrievalGatewayService } from '../retrieval/EmailRetrievalGatewayService'
import { computeAnswerability } from './answerability'
import { EmailReadAdapter } from './EmailReadAdapter'

/**
 * The anchor eval — the acceptance test for the whole design, against a real database.
 *
 * "Wann kam die letzte Mail von Erika?" was answered from a pool ordered by term frequency, with
 * the correct message at rank 89 of 41 examined: a confident answer 19 days wrong. Both halves of
 * the transition are asserted here, because either one alone proves nothing. A ranked shape that
 * refuses is useless if the recency shape cannot answer; a recency shape that answers is no
 * safeguard if the ranked shape still claims to.
 *
 * Two sharpenings that the eval must encode, or it asserts the opposite of what it means:
 *
 * 1. **Tenant scoping is load-bearing.** The same person exists in a second tenant here on
 *    purpose. Un-scoped, the first-name resolution finds two people, classifies `ambiguous`, and
 *    the AUTHORITATIVE assertion inverts into a false pass — the test would then be green because
 *    resolution failed, not because it worked.
 * 2. **The expected date is derived at runtime, never pinned.** It is read back from the database
 *    through the exact resolved-address predicate. A hard-coded date rots with the next message
 *    and turns this guard into a maintenance chore that gets deleted.
 */

const ANCHOR_ADDRESS = 'contactb81101e4@example.invalid'
const DECOY_ADDRESS = 'newsletter@example.test'
const TOPIC_TERM = 'angebot'

describe('workspace_read anchor eval', () => {
  let db: Kysely<Database>
  /** Its own single connection, so the tenant GUC the ranked lookup requires stays put. */
  let tenantScopedDb: Kysely<Database>
  let pool: pg.Pool
  const anchorTenant = id()
  const decoyTenant = id()
  const userId = id()
  const accountId = id()

  async function seedMessage(input: {
    tenantId: string
    from: string
    subject: string
    receivedAt: string
    account: string
  }): Promise<void> {
    await sql`
      INSERT INTO email_message (
        id, tenant_id, user_id, source_account_id, source_provider, source_object_id,
        subject, from_email_norm, from_name, received_at, direction, sync_state,
        spam_state, ai_processing_state, feed_state
      ) VALUES (
        ${id()}, ${input.tenantId}, ${userId}, ${input.account}, 'imap', ${`obj-${id()}`},
        ${input.subject}, ${input.from}, 'Fixture Sender', ${input.receivedAt}::timestamptz,
        'inbound', 'active', 'done', 'completed', 'pending'
      )
    `.execute(db)
  }

  async function seedAccount(tenantId: string, account: string): Promise<void> {
    await sql`
      INSERT INTO integration_account (
        id, tenant_id, user_id, provider, account_label, provider_account_id, account_email, status
      )
      VALUES (
        ${account}, ${tenantId}, ${userId}, 'imap', 'Fixture Mailbox', ${account},
        'owner@example.test', 'active'
      )
      ON CONFLICT (id) DO NOTHING
    `.execute(db)
  }

  async function seedContact(tenantId: string): Promise<void> {
    await sql`
      INSERT INTO contact (id, tenant_id, first_name, last_name, formality, contacts)
      VALUES (${id()}, ${tenantId}, 'Erika', 'Muster', 'unknown',
        ${JSON.stringify({ email: ANCHOR_ADDRESS })}::jsonb)
    `.execute(db)
  }

  beforeAll(async () => {
    db = createTestDb()
    pool = new pg.Pool({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL, max: 1 })
    tenantScopedDb = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) })

    for (const tenantId of [anchorTenant, decoyTenant]) {
      await ensureTenant(db, tenantId)
      await seedContact(tenantId)
    }
    const decoyAccount = id()
    await seedAccount(anchorTenant, accountId)
    await seedAccount(decoyTenant, decoyAccount)

    // The anchor's own messages, oldest to newest. The newest is the answer.
    for (const receivedAt of ['2026-05-02T09:00:00Z', '2026-06-11T09:00:00Z']) {
      await seedMessage({
        tenantId: anchorTenant,
        from: ANCHOR_ADDRESS,
        subject: `Kurze Rueckfrage zum ${TOPIC_TERM}`,
        receivedAt,
        account: accountId,
      })
    }
    await seedMessage({
      tenantId: anchorTenant,
      from: ANCHOR_ADDRESS,
      subject: 'Nachtrag ohne das Suchwort',
      receivedAt: '2026-07-29T14:00:33Z',
      account: accountId,
    })

    // The decoys are why the ranked shape gets this wrong: they repeat the topic term, so term
    // frequency ranks them above the anchor's newest message, which does not contain it at all.
    for (let index = 0; index < 6; index += 1) {
      await seedMessage({
        tenantId: anchorTenant,
        from: DECOY_ADDRESS,
        subject: `${TOPIC_TERM} ${TOPIC_TERM} ${TOPIC_TERM} Sonderaktion ${index}`,
        receivedAt: '2026-03-01T09:00:00Z',
        account: accountId,
      })
    }

    // The same human, mirrored in another tenant. Sharpening 1.
    await seedMessage({
      tenantId: decoyTenant,
      from: ANCHOR_ADDRESS,
      subject: 'Mail an einen anderen Mandanten',
      receivedAt: '2026-08-20T09:00:00Z',
      account: decoyAccount,
    })
  }, 120_000)

  afterAll(async () => {
    await cleanupTenant(db, anchorTenant)
    await cleanupTenant(db, decoyTenant)
    for (const tenantId of [anchorTenant, decoyTenant]) {
      await sql`DELETE FROM contact WHERE tenant_id = ${tenantId}`.execute(db)
      await sql`DELETE FROM tenant WHERE id = ${tenantId}`.execute(db)
    }
    await db.destroy()
    await tenantScopedDb.destroy()
  })

  /** The truth, read back through the exact predicate the shape uses. Never pinned. */
  async function expectedLatest(): Promise<string> {
    const result = await sql<{ latest: Date }>`
      SELECT max(COALESCE(received_at, sent_at, ingested_at)) AS latest
      FROM email_message
      WHERE tenant_id = ${anchorTenant}::uuid
        AND from_email_norm = ANY(ARRAY[${ANCHOR_ADDRESS}]::text[])
        AND deleted_at IS NULL
    `.execute(db)
    const latest = result.rows[0]?.latest
    expect(latest, 'the fixture must have at least one anchor message').toBeTruthy()
    return new Date(latest as unknown as string).toISOString()
  }

  it('resolves the person inside the tenant even though the same person exists in another', async () => {
    // Sharpening 1, asserted directly. If this ever returns 2, every assertion below would pass
    // for the wrong reason: ambiguous resolution refuses, and a refusal is easy to mistake for
    // correct behaviour.
    const resolution = await new EmailRetrievalGatewayService(db).resolveEmailIdentities({
      tenantId: anchorTenant,
      mailboxScope: { kind: 'owner', userId },
      participants: [{ name: 'Erika' }],
    })

    expect(resolution.outcome).toBe('unambiguous')
    expect(resolution.matched_person_count).toBe(1)
    expect(resolution.addresses).toContain(ANCHOR_ADDRESS)
  })

  it('answers the anchor question through the recency shape, authoritatively and correctly', async () => {
    const latest = await expectedLatest()
    const adapter = new EmailReadAdapter(new EmailRetrievalGatewayService(db))

    const result = await adapter.read({
      domain: 'email',
      tenantId: anchorTenant,
      userId,
      answerContract: 'fact',
      participants: [{ name: 'Erika Muster' }],
      count: 3,
      question: 'Wann kam die letzte Mail von Erika?',
    })

    expect(result.meta.answerability.executed_shape).toBe('email.sender_recency')
    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
    expect(result.meta.answerability.directive).toBeNull()
    // The date, derived from the database rather than written into this file.
    expect(result.records[0]?.effective_at).toBe(latest)
  })

  it('cannot settle the same question through the ranked shape', async () => {
    // Half (a), end to end. The ranked lookup is a tenant-checked SECURITY DEFINER function, so
    // this session carries the tenant GUC the production connection boundary would supply.
    await sql`SELECT set_config('app.tenant_id', ${anchorTenant}, false)`.execute(tenantScopedDb)
    const adapter = new EmailReadAdapter(new EmailRetrievalGatewayService(tenantScopedDb))

    const ranked = await adapter.read({
      domain: 'email',
      tenantId: anchorTenant,
      userId,
      answerContract: 'research',
      topicTerms: [TOPIC_TERM],
      count: 5,
      question: 'Wann kam die letzte Mail von Erika?',
    })

    expect(ranked.meta.answerability.executed_shape).toBe('email.ranked_search')
    // A rank pool never reaches authoritative, whatever it found.
    expect(ranked.meta.answerability.answerability).not.toBe('AUTHORITATIVE')
    expect(ranked.meta.coverage.complete_for_request).toBe(false)

    // And the reason it must not: the pool's own top row is not the answer. This is the rank-89
    // failure reproduced in miniature — the decoys repeat the search word, the newest message from
    // the person does not contain it at all, so ordering by term frequency puts the wrong message
    // first and a reader taking row one gets a date that is months off.
    const latest = await expectedLatest()
    const topRowDate = (ranked.records[0] as { timestamp?: string } | undefined)?.timestamp ?? null
    if (topRowDate !== null) {
      expect(topRowDate).not.toBe(latest)
    }
  })

  it('classifies a fact forced through the ranked shape as INSUFFICIENT', async () => {
    // The classification transition itself, on the real rule with the real executed shape and the
    // most flattering coverage a rank pool could ever have. If this flips to a confident answer,
    // the defect class is back.
    const verdict = computeAnswerability({
      answerContract: 'fact',
      executedShape: 'email.ranked_search',
      coverage: {
        has_more: false,
        predicate_exhausted: true,
        negative_claims_allowed: true,
        returned_count: 41,
      },
      resolution: { outcome: 'unambiguous', alternatives_count: 0 },
    })

    expect(verdict.answerability).toBe('INSUFFICIENT')
    expect(verdict.reason_code).toBe('dimension_mismatch_rank_pool')
    expect(verdict.directive).toContain('Do not state an answer')
  })
})
