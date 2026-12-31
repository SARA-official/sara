import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import { getDatabase, type Database } from '../config/database'
import { classifySuggestionOrigin, EmailSenderPolicyService } from './EmailSenderPolicyService'

vi.mock('../config/database', () => ({
  getDatabase: vi.fn(() => {
    throw new Error('The suggestion origin classifier must not touch the database')
  }),
}))

/**
 * Candidate 4(b) of docs/email-inbound/findings/triage-quality-2026-08-10.md: the 468 pending
 * suggestions must be reviewable, and a reviewer needs to know which rule produced each one.
 *
 * `createSuggestionFromClassification` writes a machine trace only when the classification supplied
 * no reasoning of its own, so the trace is the strong signal and free text is the fallback.
 * Measured on the owner's tenant 2026-08-13 over all 512 rows: 464 pending + 39 reviewed carry free
 * text, 4 pending carry `rule_triggered:keyword`, 5 approved carry no reasoning at all, 0 carry
 * `rule_triggered:ai`.
 */
describe('classifySuggestionOrigin', () => {
  it('reads the keyword trace the generator writes', () => {
    expect(
      classifySuggestionOrigin(
        'rule_triggered:keyword;black=newsletter|unsubscribe;white=none;mode=any;fields=subject|snippet;confidence_ok=false;ai_category_hit=false;confidence=0;min_confidence=0.8'
      )
    ).toBe('keyword_rule')
  })

  it('reads the ai trace the generator writes', () => {
    expect(
      classifySuggestionOrigin(
        'rule_triggered:ai;black=none;white=none;mode=any;fields=subject;confidence_ok=true;ai_category_hit=true;confidence=0.91;min_confidence=0.8'
      )
    ).toBe('llm_classification')
  })

  it('requires a token boundary — a trace-shaped substring does not count as the keyword rule', () => {
    expect(classifySuggestionOrigin('rule_triggered:keywords_extra;black=none')).toBe(
      'llm_classification'
    )
    expect(classifySuggestionOrigin('xrule_triggered:keyword;black=none')).toBe(
      'llm_classification'
    )
  })

  it('treats free-text reasoning as an LLM classification, because only Step B writes it', () => {
    expect(
      classifySuggestionOrigin('This is a marketing newsletter from a shopping platform.')
    ).toBe('llm_classification')
  })

  it('reports unknown when nothing was stored', () => {
    expect(classifySuggestionOrigin(null)).toBe('unknown')
    expect(classifySuggestionOrigin(undefined)).toBe('unknown')
    expect(classifySuggestionOrigin('')).toBe('unknown')
    expect(classifySuggestionOrigin('   ')).toBe('unknown')
  })
})

const backfillInput = {
  tenantId: 'owner-tenant',
  userId: 'owner',
  config: { blacklistKeywords: ['TEST newsletter'] },
}
const suggestionSelect = 'from "email_sender_policy_suggestion"'

function inboxRow(id: string, from_addr: unknown, subject = 'TEST newsletter') {
  return { id, from_addr, subject, snippet: null, body_text: null, flags: null }
}

function mockBackfillDb(
  rows: ReturnType<typeof inboxRow>[],
  respondToSuggestionQuery: (query: CompiledQuery) => unknown[] | Promise<unknown[]>
) {
  return recordingDb((query) => {
    if (query.sql.includes('from "email_message"')) return rows
    if (
      query.sql.includes('from "email_sender_policy"') ||
      query.sql.includes('from "email_sender_domain_policy"')
    ) {
      return []
    }
    return respondToSuggestionQuery(query)
  })
}

function recordingDb(respond: (query: CompiledQuery) => unknown[] | Promise<unknown[]>) {
  const driver = new DummyDriver()
  vi.spyOn(driver, 'acquireConnection').mockImplementation(async () => ({
    async executeQuery<R>(query: CompiledQuery) {
      return { rows: (await respond(query)) as R[] }
    },
    async *streamQuery() {
      throw new Error('Unexpected query stream')
    },
  }))
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  vi.mocked(getDatabase).mockReturnValue(db)
  return db
}

describe('backfillSuggestionsFromInbox', () => {
  it('batches all statuses in the current tenant and keeps source order and counts', async () => {
    const stored = [
      { tenantId: 'owner-tenant', userId: 'owner', sender_email_norm: 'pending@example.test', status: 'pending' },
      { tenantId: 'owner-tenant', userId: 'owner', sender_email_norm: 'approved@example.test', status: 'approved' },
      { tenantId: 'owner-tenant', userId: 'owner', sender_email_norm: 'rejected@example.test', status: 'rejected' },
      { tenantId: 'owner-tenant', userId: 'colleague', sender_email_norm: 'new@example.test', status: 'pending' },
      { tenantId: 'other-tenant', userId: 'owner', sender_email_norm: 'new@example.test', status: 'pending' },
    ]
    const page = [
      inboxRow('1', ''),
      inboxRow('2', [{ address: 'Pending@Example.TEST' }]),
      inboxRow('3', 'pending@example.test'),
      inboxRow('4', 'approved@example.test'),
      inboxRow('5', 'rejected@example.test'),
      inboxRow('6', 'new@example.test', 'Unclassified'),
      inboxRow('7', 'Sender <NEW@example.test>'),
      inboxRow('8', 'new@example.test'),
    ]
    const queries: CompiledQuery[] = []
    const db = mockBackfillDb(page, (query) => {
      queries.push(query)
      const [tenantId, senders, userId] = query.parameters
      if (query.sql.startsWith('select distinct "sender_email_norm"')) {
        expect(query.sql).toContain('"tenant_id" = $1 and "sender_email_norm" = any($2::text[])')
        expect(query.sql).toContain('"user_id" = $3')
        return stored.filter(
          (row) => row.tenantId === tenantId && row.userId === userId && (senders as string[]).includes(row.sender_email_norm)
        )
      }
      return []
    })

    try {
      expect(await new EmailSenderPolicyService().backfillSuggestionsFromInbox(backfillInput)).toEqual({
        scanned: page.length,
        created: 1,
      })
      const [batch, firstRead, secondRead, pendingRead, insert] = queries
      expect(queries).toHaveLength(5)
      expect(batch!.parameters).toEqual([
        backfillInput.tenantId,
        ['pending@example.test', 'approved@example.test', 'rejected@example.test', 'new@example.test'],
        backfillInput.userId,
      ])
      expect(firstRead!.sql).toBe(secondRead!.sql)
      expect(secondRead!.sql).toContain(suggestionSelect)
      expect(secondRead!.parameters).toEqual([backfillInput.tenantId, 'new@example.test', backfillInput.userId])
      expect(pendingRead!.sql).toContain('"status" = $3')
      expect(pendingRead!.parameters).toEqual([backfillInput.tenantId, 'new@example.test', 'pending', backfillInput.userId])
      expect(insert!.sql).toMatch(/^insert into "email_sender_policy_suggestion"/)
      expect(insert!.parameters.slice(0, 3)).toEqual([backfillInput.tenantId, '7', 'new@example.test'])
    } finally {
      await db.destroy()
    }
  })

  it.each(['all statuses', 'pending only'])(
    'observes a competing writer at the %s check',
    async (check) => {
      const service = new EmailSenderPolicyService()
      const sender = 'race@example.test'
      let competitorStarted = false
      let stored = false
      let insertCount = 0
      const page = [inboxRow('backfill', sender), inboxRow('repeat', sender)]
      const db = mockBackfillDb(page, async (query) => {
        if (query.sql.startsWith('select distinct "sender_email_norm"')) return []
        if (query.sql.startsWith('insert into "email_sender_policy_suggestion"')) {
          expect(query.parameters[1]).toBe('competing-writer')
          insertCount += 1
          stored = true
          return []
        }
        expect(query.sql).toContain(suggestionSelect)
        const pendingOnly = query.parameters[2] === 'pending'
        if (!competitorStarted && pendingOnly === (check === 'pending only')) {
          competitorStarted = true
          expect(
            await service.createSuggestionFromClassification({
              tenantId: backfillInput.tenantId,
              userId: backfillInput.userId,
              emailMessageId: 'competing-writer',
              senderEmailNorm: sender,
              subject: 'TEST newsletter',
              config: backfillInput.config,
            })
          ).toBe(true)
        }
        return stored ? [{ id: 'existing' }] : []
      })

      try {
        expect(await service.backfillSuggestionsFromInbox(backfillInput)).toEqual({
          scanned: 2,
          created: 0,
        })
        expect(insertCount).toBe(1)
      } finally {
        await db.destroy()
      }
    }
  )
})

describe('personal sender policies', () => {
  it.each([
    ['owner', 'exact', 'deny', 1],
    ['colleague', 'exact', 'allow', 1],
    ['owner', 'other', 'review', 2],
    ['colleague', 'other', 'deny', 2],
  ] as const)('resolves %s/%s in the receiving mailbox with no extra lookup', async (userId, local, action, calls) => {
    const queries: CompiledQuery[] = []
    const db = recordingDb(query => {
      queries.push(query)
      const owner = query.parameters.includes('owner')
      if (query.sql.includes('from "email_sender_policy"')) {
        return local === 'exact' ? [{ id: 'sender', action: owner ? 'deny' : 'allow' }] : []
      }
      return [{ id: 'domain', action: owner ? 'review' : 'deny' }]
    })
    try {
      const result = await new EmailSenderPolicyService().resolvePolicyForSender({
        tenantId: 'workspace', userId, fromAddr: `${local}@example.test`,
      })
      expect(queries).toHaveLength(calls)
      expect(queries.every(query => query.sql.includes('"user_id" = $') && query.parameters.includes(userId))).toBe(true)
      expect(result.action).toBe(action)
      expect(result.policy_id).toBe(local === 'exact' ? 'sender' : 'domain')
    } finally {
      await db.destroy()
    }
  })

  it('binds personal policy and suggestion reads, writes and counts to the same member', async () => {
    const service = new EmailSenderPolicyService()
    const member = { tenantId: 'workspace', userId: 'colleague' }
    const queries: CompiledQuery[] = []
    const db = recordingDb(query => {
      queries.push(query)
      return []
    })
    try {
      await service.listPolicies(member)
      await service.listDomainPolicies(member)
      await service.listSuggestions(member)
      await service.listSuggestionBacklog(member)
      await service.upsertPolicy({ ...member, senderEmailNorm: 'exact@example.test', action: 'allow' })
      await service.upsertDomainPolicy({ ...member, domainNorm: 'example.test', action: 'review' })
      await service.deactivateDomainPolicy({ ...member, policyId: 'foreign' })
      await service.bulkSetDomainPolicies({ ...member, domains: ['example.test'], action: 'unblock' })
      await service.createSuggestionFromClassification({
        ...member, senderEmailNorm: 'other@example.test', emailMessageId: 'message', category: 'spam', confidence: 1,
      })
      const before = queries.length
      expect(await service.reviewSuggestions({ ...member, decision: 'approve', suggestionIds: ['foreign'] }))
        .toEqual({ reviewed: 0, approved: 0, rejected: 0 })
      expect(queries.length - before).toBe(1)
      for (const query of queries) {
        expect(query.parameters).toContain(member.userId)
        expect(query.parameters).toContain(member.tenantId)
        expect(query.sql).toContain('user_id')
        if (query.sql.includes('FROM email_message')) {
          expect(query.sql).toContain('readable_mailbox')
          expect(query.sql).toContain('no_ai_usage')
          expect(query.sql).toContain('deleted_at')
        }
      }
    } finally {
      await db.destroy()
    }
  })
})

it('retains the decision without copying an inaccessible example into lists or a rule', async () => {
  const service = new EmailSenderPolicyService()
  const scope = { tenantId: 'workspace', userId: 'owner' }
  const sample = {
    id: 'item', sender_email_norm: 'sender@example.test', subject: 'TEST hidden',
    snippet: 'TEST hidden', ai_reasoning: 'TEST hidden', sender_display: 'TEST hidden',
    status: 'pending', source_readable: false, message_count: 0, domain_message_count: 0,
  }
  const db = recordingDb(query => {
    if (query.sql.includes('FROM email_message sample')) {
      if (query.sql.includes('FROM email_message em')) {
        expect(query.sql).toContain('public.email_message_correspondent_v1')
        expect(query.sql).toContain("c.role = 'from'")
      }
      return [sample]
    }
    if (query.sql.startsWith('insert into "email_sender_policy"')) {
      expect(query.parameters).not.toContain('TEST hidden')
      expect(query.parameters).toContain('Approved from suggestion queue')
      return [{ id: 'new-policy' }]
    }
    return []
  })
  try {
    expect((await service.listSuggestionBacklog(scope)).suggestions).toMatchObject([
      { id: 'item', sample_subject: null, sender_display: null, ai_reasoning: null },
    ])
    expect((await service.listSuggestions(scope)).suggestions).toMatchObject([
      { id: 'item', subject: null, snippet: null, sender_display: null, ai_reasoning: null },
    ])
    expect(await service.reviewSuggestions({ ...scope, decision: 'approve', suggestionIds: ['item'] }))
      .toEqual({ reviewed: 1, approved: 1, rejected: 0 })
  } finally {
    await db.destroy()
  }
})
