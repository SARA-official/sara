import { beforeEach, describe, expect, it, vi } from 'vitest'
import { PostgresQueryCompiler } from 'kysely'

const { tx, db, verifyB, integration, notify } = vi.hoisted(() => {
  const executor = { transformQuery: (query: unknown) => query, compileQuery: vi.fn(), executeQuery: vi.fn() }
  const tx = { getExecutor: () => executor }
  return {
    tx,
    db: { transaction: () => ({ execute: (run: (value: typeof tx) => unknown) => run(tx) }) },
    verifyB: vi.fn(),
    integration: { getActiveAccount: vi.fn(), getValidAccessToken: vi.fn() },
    notify: vi.fn(),
  }
})
vi.mock('../../../config/database', () => ({ getDatabase: () => db }))
vi.mock('../../ProactivePolicy', () => ({ verifiedProactiveOperationPrincipal: verifyB }))
vi.mock('../../IntegrationAccountService', () => ({ integrationAccountService: integration }))
vi.mock('../../OutboundSendService', () => ({ outboundSendService: {} }))
vi.mock('../delivery/OutboundSendNotification', () => ({ syncOutboundSendNotification: notify }))
vi.mock('../delivery/OutboundHardGateSettingService', () => ({ evaluateOutboundGateForSender: vi.fn(async () => ({ allowed: true })) }))
vi.mock('../AccountMailSignatureService', () => ({ AccountMailSignatureService: class {} }))

import { OutboundDraftService } from './OutboundDraftService'
import { runWithDatabaseTenantContext, type CanonicalAgentOperationIdentity } from '../../DatabaseTenantContext'
import { runWithHumanSendClick } from '../delivery/HumanSendApproval'

const actor = { tenantId: '00000000-0000-4000-8000-000000000001', userId: '00000000-0000-4000-8000-000000000002' }
const draftId = '00000000-0000-4000-8000-000000000003'
const accountId = '00000000-0000-4000-8000-000000000004'
const requestId = '00000000-0000-4000-8000-000000000005'
const identity: CanonicalAgentOperationIdentity = {
  ...actor, agentId: '00000000-0000-4000-8000-000000000006',
  sessionId: '00000000-0000-4000-8000-000000000007', runId: '00000000-0000-4000-8000-000000000008',
  threadId: '00000000-0000-4000-8000-000000000009', turnId: '00000000-0000-4000-8000-000000000010',
  leaseOwner: 'test-review', leaseGeneration: 1,
}
const comment = 'TEST 9.7 review-only canary'
const draft = {
  id: draftId, tenant_id: actor.tenantId, user_id: actor.userId, version: 7, state: 'draft',
  source_account_id: accountId, to_addrs: [{ email: 'sara.test_user+test097@gmail.com' }], cc_addrs: [], bcc_addrs: [],
  subject: 'TEST 9.7 review boundary', body_text: 'TEST message text stays unchanged.',
  body_html: '<p>TEST message text stays unchanged.</p>', attachments: [], reply_message_id: null,
  forward_message_id: null, thread_id: null, proposal_source_revision_id: null, contact_id: null,
  review_comment: null, review_comment_author: null, review_comment_at: null,
  created_at: new Date('2026-11-16T00:00:00Z'), updated_at: new Date('2026-11-16T00:00:00Z'),
}
const asB = <T>(run: () => T, principal = identity) => runWithDatabaseTenantContext({ ...actor, canonicalAgentOperation: principal }, run)
const execute = tx.getExecutor().executeQuery

function service() {
  return new OutboundDraftService({ resolveDefaultAccount: vi.fn(), resolveStoredMailAccount: vi.fn() })
}

beforeEach(() => {
  vi.clearAllMocks()
  tx.getExecutor().compileQuery.mockImplementation(query => new PostgresQueryCompiler().compileQuery(query))
  execute.mockReset()
  verifyB.mockResolvedValue(true)
})

describe('9.7 B review comment boundary', () => {
  it('keeps the approved version and queues unchanged message content without review metadata', async () => {
    const reviewed = { ...draft, review_comment: comment, review_comment_author: 'system_b', review_comment_at: new Date() }
    const drafts = service()
    execute.mockResolvedValueOnce({ rows: [draft] }).mockResolvedValueOnce({ rows: [reviewed] })
    const result = await asB(() => drafts.setReviewComment(actor, draftId, comment))
    expect(result).toEqual(reviewed)
    expect(result.version).toBe(draft.version)
    expect(result.body_text).toBe(draft.body_text)
    expect(result.body_html).toBe(draft.body_html)
    expect(verifyB).toHaveBeenCalledWith(tx, actor.tenantId, identity.agentId, identity)
    const [ownedQuery, commentQuery] = execute.mock.calls.map(([query]) => query)
    expect(ownedQuery.sql).toContain('FOR UPDATE')
    expect(ownedQuery.parameters).toEqual([draftId, actor.tenantId, actor.userId])
    expect(commentQuery.sql).toContain("review_comment_author = 'system_b'")
    expect(commentQuery.sql).toContain("review_comment_at = now()")
    expect(commentQuery.sql).toContain("AND state = 'draft'")
    expect(commentQuery.parameters).toEqual([comment, draftId, actor.tenantId, actor.userId])
    expect(commentQuery.sql).not.toMatch(/\bversion\s*=|\bbody_(text|html)\s*=/)

    Object.assign(drafts, {
      receipt: vi.fn(async () => null), saveReceipt: vi.fn(),
      sender: vi.fn(async () => ({ id: accountId, provider: 'google', account_email: 'sara.test_user@gmail.com' })),
    })
    integration.getActiveAccount.mockResolvedValue({ id: accountId })
    integration.getValidAccessToken.mockResolvedValue('synthetic-test-token')
    execute.mockResolvedValueOnce({ rows: [reviewed] })
      .mockResolvedValueOnce({ rows: [{ id: requestId }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ ...reviewed, state: 'queued', version: 8 }] })
    await expect(runWithDatabaseTenantContext(actor, () => runWithHumanSendClick(
      { ...actor, draftId, requestId },
      () => drafts.send(actor, draftId, { expected_version: draft.version, request_id: requestId })
    ))).resolves.toEqual({ id: requestId, draft_id: draftId, status: 'queued' })
    const inserts = execute.mock.calls.map(([query]) => query).filter(query => query.sql.includes('INSERT INTO public.outbound_send'))
    expect(inserts).toHaveLength(1)
    const send = inserts[0]!
    expect(send.sql).not.toContain('review_comment')
    expect(send.parameters).not.toContain(comment)
    expect(send.parameters).not.toContain('system_b')
    expect(send.parameters[9]).toBe(draft.body_text)
    expect(send.parameters[10]).toBe(draft.body_html)
    expect(send.parameters[13]).toBe(draft.version)
    expect(notify).toHaveBeenCalledWith({ ...actor, sendId: requestId })
  })

  it('refuses calls without the canonical background identity before database access', async () => {
    await expect(service().setReviewComment(actor, draftId, comment)).rejects.toMatchObject({ code: 'DRAFT_REVIEW_COMMENT_FORBIDDEN' })
    expect(execute).not.toHaveBeenCalled()
    expect(verifyB).not.toHaveBeenCalled()
  })

  it.each(['tenantId', 'userId'] as const)('refuses a mismatched %s before database access', async field => {
    await expect(asB(() => service().setReviewComment(actor, draftId, comment), { ...identity, [field]: draftId }))
      .rejects.toMatchObject({ code: 'SARA_DRAFT_PRINCIPAL_MISMATCH' })
    expect(execute).not.toHaveBeenCalled()
  })

  it('refuses an ordinary agent or unverified background run', async () => {
    verifyB.mockResolvedValue(false)
    await expect(asB(() => service().setReviewComment(actor, draftId, comment)))
      .rejects.toMatchObject({ code: 'DRAFT_REVIEW_COMMENT_FORBIDDEN' })
    expect(execute).not.toHaveBeenCalled()
  })

  it('hides a draft outside the authenticated tenant or user scope', async () => {
    execute.mockResolvedValueOnce({ rows: [] })
    await expect(asB(() => service().setReviewComment(actor, draftId, comment))).rejects.toMatchObject({ code: 'DRAFT_NOT_FOUND' })
    expect(execute).toHaveBeenCalledOnce()
    expect(execute.mock.calls[0]![0].parameters).toEqual([draftId, actor.tenantId, actor.userId])
  })

  it.each(['queued', 'discarded'])('refuses a %s draft without a write', async state => {
    execute.mockResolvedValueOnce({ rows: [{ ...draft, state }] })
    await expect(asB(() => service().setReviewComment(actor, draftId, comment))).rejects.toMatchObject({ code: 'DRAFT_VERSION_CONFLICT' })
    expect(execute).toHaveBeenCalledOnce()
  })

  it('refuses an empty comment', async () => {
    await expect(asB(() => service().setReviewComment(actor, draftId, '  '))).rejects.toMatchObject({ code: 'DRAFT_REVIEW_COMMENT_EMPTY' })
    expect(execute).not.toHaveBeenCalled()
  })
})
