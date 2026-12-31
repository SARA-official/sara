vi.mock('../delivery/OutboundSendNotification', () => ({ syncOutboundSendNotification: vi.fn(async () => undefined) }))
const revisePreview = vi.hoisted(() => vi.fn())
vi.mock('../../../ai-employees/canonical/sources/mail-compose/compose', () => ({ previewMailCompose: revisePreview }))
import { beforeEach, describe, expect, it, vi } from 'vitest'

const signature = vi.hoisted(() => vi.fn(async () => ({ body_html: '' })))
vi.mock('../AccountMailSignatureService', () => ({ AccountMailSignatureService: class { get = signature } }))
const gate = vi.hoisted(() => vi.fn())
vi.mock('../delivery/OutboundHardGateSettingService', () => ({ evaluateOutboundGateForSender: gate }))

const { tx, db, integration, mailboxTransport, threadLocks, backgroundBindings } = vi.hoisted(() => {
  const threadLocks = vi.fn()
  const tx: { executeQuery: ReturnType<typeof vi.fn>; getExecutor: () => any } = {
    executeQuery: vi.fn(),
    getExecutor: () => ({
      transformQuery: (query: unknown) => query,
      compileQuery: (query: unknown) => query,
      executeQuery: (query: any) => JSON.stringify(query).includes('FROM public.email_thread')
        ? threadLocks(query) : JSON.stringify(query).includes('SET approval_hash = public.outbound_send_approval_hash')
          ? Promise.resolve({ rows: [] }) : tx.executeQuery(query),
    }),
  }
  return {
    tx,
    threadLocks,
    backgroundBindings: vi.fn(),
    db: { transaction: () => ({ execute: (run: (value: typeof tx) => unknown) => run(tx) }) },
    integration: {
      getActiveAccount: vi.fn(),
      getActiveAccounts: vi.fn(),
      getMailDraftAccountReadiness: vi.fn(),
      getValidAccessToken: vi.fn(),
    },
    mailboxTransport: { createMailboxDraft: vi.fn(), deleteMailboxDraft: vi.fn() },
  }
})

vi.mock('../../../config/database', () => ({ getDatabase: () => db }))
vi.mock('../../IntegrationAccountService', () => ({ integrationAccountService: integration }))
vi.mock('../../OutboundSendService', () => ({ outboundSendService: mailboxTransport }))
vi.mock('../../ProactivePolicy', () => ({ readProactiveOperationBindings: backgroundBindings }))

import { runWithHumanSendClick } from '../delivery/HumanSendApproval'
import { OutboundDraftCreateSchema } from '@sara/contracts'
import { DefaultIntegrationAccountService } from '../../DefaultIntegrationAccountService'
import { classifyProviderError, DeliveryPreflightError, ProviderDispatchError } from '../delivery/providerErrors'
import { DraftError, OutboundDraftService } from './OutboundDraftService'
import { runWithDatabaseTenantContext } from '../../DatabaseTenantContext'

const id = '00000000-0000-4000-8000-000000000001'
const actor = { tenantId: id, userId: '00000000-0000-4000-8000-000000000002' }
const draft = {
  id,
  tenant_id: actor.tenantId,
  user_id: actor.userId,
  version: 1,
  state: 'draft',
  source_account_id: '00000000-0000-4000-8000-000000000003',
  to_addrs: [{ email: 'recipient@example.com' }],
  cc_addrs: [],
  bcc_addrs: [],
  subject: 'Hello',
  body_text: 'Message',
  body_html: null,
  reply_message_id: null,
  thread_id: null,
  proposal_source_revision_id: null,
  contact_id: null,
  attachments: [],
  created_at: new Date(),
  updated_at: new Date(),
} as const
const command = { expected_version: 1, request_id: '00000000-0000-4000-8000-000000000004' }

function serviceWith(
  receipt: unknown = null,
  row: unknown = draft,
  defaultMailAccountResolver?: { resolveDefaultAccount: ReturnType<typeof vi.fn> } | any
) {
  const accountResolver = defaultMailAccountResolver ?? {
    resolveDefaultAccount: vi.fn().mockResolvedValue({
      state: 'available',
      account: { id: draft.source_account_id },
    }),
  }
  const service = new OutboundDraftService(accountResolver as any)
  const getOwned = vi.fn().mockResolvedValue(row)
  const sender = vi.fn().mockResolvedValue({
    id: draft.source_account_id,
    provider: 'google',
    account_email: 'sender@example.com',
  })
  Object.assign(service, {
    receipt: vi.fn().mockResolvedValue(receipt),
    getOwned,
    sender,
  })
  return { service, getOwned, sender, defaultMailAccountResolver: accountResolver }
}

function mailboxServiceWith(
  initialSnapshot: any = null,
  resolver?: { resolveDefaultAccount: any; resolveStoredMailAccount?: any }
) {
  let snapshot = initialSnapshot
  const account = {
    id: draft.source_account_id,
    provider: 'google' as const,
    account_email: 'sender@example.com',
  }
  const defaultMailAccountResolver = resolver ?? {
    resolveDefaultAccount: vi.fn().mockResolvedValue({ state: 'available', account }),
    resolveStoredMailAccount: vi.fn().mockResolvedValue({ state: 'unset', account: null }),
  }
  defaultMailAccountResolver.resolveStoredMailAccount ??= vi
    .fn()
    .mockResolvedValue({ state: 'unset', account: null })
  integration.getMailDraftAccountReadiness.mockResolvedValue([
    { account, eligible: true, reason: null },
  ])
  const service = new OutboundDraftService(
    defaultMailAccountResolver as any,
    mailboxTransport as any
  )
  const receipt = vi.fn(async () =>
    snapshot
      ? {
          operation: 'create',
          payload_hash: 'hash',
          draft_id: draft.id,
          result_version: draft.version,
          result_snapshot: snapshot,
          outbound_send_id: null,
        }
      : null
  )
  const saveReceipt = vi.fn(
    async (_tx, _actor, _requestId, _operation, _hash, row, _sendId, value) => {
      snapshot = value ?? row
    }
  )
  const updateMailboxReceipt = vi.fn(async (_actor, _requestId, _hash, row, mailboxDraft) => {
    snapshot = { ...row, mailbox_draft: mailboxDraft }
  })
  const sender = vi.fn().mockResolvedValue(account)
  Object.assign(service, {
    receipt,
    saveReceipt,
    updateMailboxReceipt,
    sender,
    assertAttachmentsAvailable: vi.fn().mockResolvedValue(undefined),
  })
  return {
    service,
    account,
    sender,
    receipt,
    saveReceipt,
    updateMailboxReceipt,
    defaultMailAccountResolver,
    snapshot: () => snapshot,
  }
}

describe('outbound draft send boundary', () => {
  beforeEach(() => {
    gate.mockReset().mockResolvedValue({ allowed: true })
    vi.clearAllMocks()
    tx.executeQuery.mockReset()
    threadLocks.mockReset().mockResolvedValue({ rows: [{ id: 'owned-thread' }] })
    backgroundBindings.mockReset().mockResolvedValue([])
    Reflect.deleteProperty(tx, 'selectFrom')
  })

  it('replays a completed composer revision before another model call', async () => {
    const { service } = serviceWith({ result_snapshot: { ...draft, version: 2 } })
    revisePreview.mockReset()
    await expect(service.requestSaraRevision(actor, id, { ...command, instruction: 'TEST shorter' }))
      .resolves.toMatchObject({ version: 2 })
    expect(revisePreview).not.toHaveBeenCalled()
  })

  it('refuses a stale composer revision before a paid model call', async () => {
    const { service } = serviceWith(null, { ...draft, version: 2 })
    revisePreview.mockReset()
    await expect(service.requestSaraRevision(actor, id, { ...command, instruction: 'TEST shorter' }))
      .rejects.toMatchObject({ code: 'DRAFT_VERSION_CONFLICT' })
    expect(revisePreview).not.toHaveBeenCalled()
  })

  it('preserves an intervening human edit when SARA returns', async () => {
    const { service, getOwned } = serviceWith()
    getOwned.mockResolvedValueOnce(draft).mockResolvedValueOnce({ ...draft, version: 2 })
    revisePreview.mockReset().mockResolvedValue({ subject: 'TEST revised', body_text: 'TEST shorter', prompt_id: 'TEST writer' })
    await expect(service.requestSaraRevision(actor, id, { ...command, instruction: 'TEST shorter' }))
      .rejects.toMatchObject({ code: 'DRAFT_VERSION_CONFLICT' })
    expect(tx.executeQuery).not.toHaveBeenCalled()
  })

  it('9.8 normalizes a human reply-only draft to the canonical thread and locks it before insert', async () => {
    const threadId = '00000000-0000-4000-8000-000000000032'
    const query = { select: vi.fn(), where: vi.fn(), executeTakeFirst: vi.fn().mockResolvedValue({ thread_id: threadId, source_account_id: draft.source_account_id }) }
    query.select.mockReturnValue(query); query.where.mockReturnValue(query)
    Object.assign(tx, { selectFrom: vi.fn().mockReturnValue(query) })
    const { service } = serviceWith()
    Object.assign(service, { saveReceipt: vi.fn(), assertAttachmentsAvailable: vi.fn() })
    tx.executeQuery.mockResolvedValue({ rows: [{ ...draft, thread_id: threadId }] })
    await expect(service.create(actor, { request_id: command.request_id,
      source_account_id: draft.source_account_id, reply_message_id: id })).resolves.toMatchObject({ thread_id: threadId })
    expect(threadLocks).toHaveBeenCalledOnce()
    expect(JSON.stringify(threadLocks.mock.calls[0][0])).toContain('FOR UPDATE')
    expect(threadLocks.mock.invocationCallOrder[0]).toBeLessThan(tx.executeQuery.mock.invocationCallOrder[0])
    expect(JSON.stringify(tx.executeQuery.mock.calls[0][0])).toContain(threadId)
    expect(backgroundBindings).not.toHaveBeenCalled()
  })

  it('refuses a reply account change before signature, credentials or draft writes', async () => {
    const query = { select: vi.fn(), where: vi.fn(), executeTakeFirst: vi.fn().mockResolvedValue({
      source_account_id: draft.source_account_id,
    }) }
    query.select.mockReturnValue(query); query.where.mockReturnValue(query)
    Object.assign(tx, { selectFrom: vi.fn().mockReturnValue(query) })
    const { service } = serviceWith(null, { ...draft, reply_message_id: id, thread_id: id })
    await expect(service.patch(actor, id, { ...command,
      source_account_id: '00000000-0000-4000-8000-000000000099' })).rejects.toMatchObject({
      code: 'REPLY_ACCOUNT_MISMATCH', statusCode: 409, details: { reason_code: 'reply_leaves_thread' },
    })
    expect(tx.executeQuery).not.toHaveBeenCalled()
    expect(integration.getValidAccessToken).not.toHaveBeenCalled()
  })

  it('9.8 rejects a supplied thread that does not match the human reply source before any insert', async () => {
    const query = { select: vi.fn(), where: vi.fn(), executeTakeFirst: vi.fn().mockResolvedValue({ thread_id: id }) }
    query.select.mockReturnValue(query); query.where.mockReturnValue(query)
    Object.assign(tx, { selectFrom: vi.fn().mockReturnValue(query) })
    const { service } = serviceWith()
    await expect(service.create(actor, { request_id: command.request_id, reply_message_id: id,
      thread_id: '00000000-0000-4000-8000-000000000032' })).rejects.toMatchObject({ code: 'REPLY_INVALID' })
    expect(threadLocks).not.toHaveBeenCalled()
    expect(tx.executeQuery).not.toHaveBeenCalled()
  })

  it('9.8 refuses a second B mailbox draft under the thread lock before a provider attempt', async () => {
    const threadId = '00000000-0000-4000-8000-000000000032'
    const query = { select: vi.fn(), where: vi.fn(), executeTakeFirst: vi.fn().mockResolvedValue({
      id, thread_id: threadId, source_account_id: draft.source_account_id, from_email_norm: 'owner@example.com', subject: 'TEST 9.8',
    }) }
    query.select.mockReturnValue(query); query.where.mockReturnValue(query)
    Object.assign(tx, { selectFrom: vi.fn().mockReturnValue(query) })
    const { service, saveReceipt } = mailboxServiceWith()
    backgroundBindings.mockResolvedValue([{ userId: actor.userId }])
    tx.executeQuery.mockResolvedValue({ rows: [{ id }] })
    await expect(runWithDatabaseTenantContext({ ...actor, canonicalAgentOperation: {
      ...actor, agentId: id, sessionId: id, runId: id, threadId: id, turnId: id, leaseOwner: 'test', leaseGeneration: 1,
    } }, () => service.createInMailbox(actor, { request_id: command.request_id, reply_message_id: id,
      body_text: 'TEST 9.8 reply' }))).rejects.toMatchObject({ code: 'PROACTIVE_THREAD_DRAFT_EXISTS',
      details: { existing_draft_id: id, thread_id: threadId } })
    expect(threadLocks).toHaveBeenCalledOnce()
    expect(threadLocks.mock.invocationCallOrder[0]).toBeLessThan(tx.executeQuery.mock.invocationCallOrder[0])
    expect(JSON.stringify(tx.executeQuery.mock.calls[0][0])).toContain('draft.thread_id IS NULL')
    expect(backgroundBindings).toHaveBeenCalledWith(tx, expect.objectContaining({ tenantId: actor.tenantId, userId: actor.userId }))
    expect(saveReceipt).not.toHaveBeenCalled()
    expect(mailboxTransport.createMailboxDraft).not.toHaveBeenCalled()
  })

  it('creates one provider draft only after the pending receipt is persisted', async () => {
    const { service, snapshot, saveReceipt } = mailboxServiceWith()
    const input = {
      request_id: command.request_id,
      to_addrs: [{ email: 'recipient@example.com' }],
      subject: 'Hello',
      body_text: 'Message',
    }
    tx.executeQuery.mockResolvedValueOnce({ rows: [draft] })
    mailboxTransport.createMailboxDraft.mockImplementationOnce(async () => {
      expect(snapshot()?.mailbox_draft).toMatchObject({ state: 'attempt_started' })
      return { provider: 'google', id: 'gmail-draft-1' }
    })

    await expect(service.createInMailbox(actor, input)).resolves.toMatchObject({
      draft,
      account_selection_reason: 'only_draft_capable_account',
      provider_draft: {
        provider: 'google',
        id: 'gmail-draft-1',
        account_id: draft.source_account_id,
        account_email: 'sender@example.com',
      },
      state: 'created',
    })

    expect(saveReceipt).toHaveBeenCalledOnce()
    expect(mailboxTransport.createMailboxDraft).toHaveBeenCalledOnce()
    expect(snapshot()?.mailbox_draft).toMatchObject({
      state: 'created',
      id: 'gmail-draft-1',
      account_selection_reason: 'only_draft_capable_account',
    })
  })

  it('replays a stored provider reference without calling the provider again', async () => {
    const existing = {
      ...draft,
      mailbox_draft: {
        state: 'created',
        provider: 'microsoft',
        id: 'graph-draft-8',
        account_id: draft.source_account_id,
        account_email: 'sender@example.com',
        account_selection_reason: 'stored_default',
      },
    }
    const resolver = {
      resolveDefaultAccount: vi.fn(),
      resolveStoredMailAccount: vi.fn().mockResolvedValue({
        state: 'available',
        account: { id: '00000000-0000-4000-8000-000000000088' },
      }),
    }
    const { service, defaultMailAccountResolver } = mailboxServiceWith(existing, resolver)

    await expect(
      service.createInMailbox(actor, { request_id: command.request_id })
    ).resolves.toMatchObject({
      provider_draft: { provider: 'microsoft', id: 'graph-draft-8' },
      account_selection_reason: 'stored_default',
      state: 'replayed',
    })
    expect(mailboxTransport.createMailboxDraft).not.toHaveBeenCalled()
    expect(defaultMailAccountResolver.resolveStoredMailAccount).not.toHaveBeenCalled()
    expect(integration.getMailDraftAccountReadiness).not.toHaveBeenCalled()
    expect(tx.executeQuery).not.toHaveBeenCalled()
  })

  it('marks a legacy successful receipt unknown instead of guessing its selection reason', async () => {
    const existing = {
      ...draft,
      mailbox_draft: {
        state: 'created',
        provider: 'microsoft',
        id: 'graph-legacy-draft',
        account_id: draft.source_account_id,
        account_email: 'sender@example.com',
      },
    }
    const resolver = {
      resolveDefaultAccount: vi.fn(),
      resolveStoredMailAccount: vi.fn().mockResolvedValue({ state: 'unset', account: null }),
    }
    const { service } = mailboxServiceWith(existing, resolver)

    await expect(
      service.createInMailbox(actor, { request_id: command.request_id })
    ).resolves.toMatchObject({
      provider_draft: { id: 'graph-legacy-draft' },
      account_selection_reason: 'unknown',
      state: 'replayed',
    })
    expect(resolver.resolveStoredMailAccount).not.toHaveBeenCalled()
    expect(mailboxTransport.createMailboxDraft).not.toHaveBeenCalled()
  })

  it('uses the selected reply mailbox before explicit or default sender resolution', async () => {
    const replyMessageId = '00000000-0000-4000-8000-000000000011'
    const replyThreadId = '00000000-0000-4000-8000-000000000012'
    const replyAccountId = '00000000-0000-4000-8000-000000000013'
    const query = {
      select: vi.fn(),
      where: vi.fn(),
      executeTakeFirst: vi.fn().mockResolvedValue({
        id: replyMessageId,
        thread_id: replyThreadId,
        source_account_id: replyAccountId,
        from_email_norm: 'author@example.com',
        from_name: 'Original Sender',
        from_addr: { email: 'author@example.com', name: 'Original Sender' },
        subject: 'Hello',
      }),
    }
    query.select.mockReturnValue(query)
    query.where.mockReturnValue(query)
    Object.assign(tx, { selectFrom: vi.fn().mockReturnValue(query) })
    const resolver = { resolveDefaultAccount: vi.fn() }
    const { service, sender } = mailboxServiceWith(null, resolver)
    sender.mockResolvedValue({
      id: replyAccountId,
      provider: 'google',
      account_email: 'reply@example.com',
    })
    integration.getMailDraftAccountReadiness.mockResolvedValueOnce([
      {
        account: {
          id: replyAccountId,
          provider: 'google',
          account_email: 'reply@example.com',
          account_label: 'Reply mailbox',
        },
        eligible: true,
        reason: null,
      },
    ])
    tx.executeQuery.mockResolvedValueOnce({
      rows: [
        {
          ...draft,
          source_account_id: replyAccountId,
          reply_message_id: replyMessageId,
          thread_id: replyThreadId,
          to_addrs: [{ email: 'author@example.com', name: 'Original Sender' }],
          subject: 'Re: Hello',
          body_text: 'Reply',
        },
      ],
    })
    mailboxTransport.createMailboxDraft.mockResolvedValueOnce({
      provider: 'google',
      id: 'gmail-reply-draft',
    })

    const created = await service.createInMailbox(actor, {
      request_id: command.request_id,
      reply_message_id: replyMessageId,
      source_account_id: draft.source_account_id,
      body_text: 'Reply',
    })

    expect(created.account_selection_reason).toBe('reply_mailbox')
    expect(sender).toHaveBeenCalledWith(tx, actor, replyAccountId, true)
    expect(resolver.resolveDefaultAccount).not.toHaveBeenCalled()
    expect(mailboxTransport.createMailboxDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        account: { id: replyAccountId, provider: 'google' },
        draft: expect.objectContaining({
          reply_message_id: replyMessageId,
          thread_id: replyThreadId,
          to_addrs: [{ email: 'author@example.com', name: 'Original Sender' }],
          subject: 'Re: Hello',
        }),
      })
    )
  })

  it('reports the actual stored mail default as the selection reason', async () => {
    const storedDefault = {
      id: '00000000-0000-4000-8000-000000000028',
      provider: 'google' as const,
      account_email: 'saved-default@example.com',
      account_label: 'Saved default',
    }
    const resolver = {
      resolveDefaultAccount: vi.fn(),
      resolveStoredMailAccount: vi.fn().mockResolvedValue({
        state: 'available',
        account: { id: storedDefault.id },
      }),
    }
    const { service, sender } = mailboxServiceWith(null, resolver)
    integration.getMailDraftAccountReadiness.mockResolvedValueOnce([
      { account: storedDefault, eligible: true, reason: null },
    ])
    sender.mockResolvedValue(storedDefault)
    tx.executeQuery.mockResolvedValueOnce({
      rows: [{ ...draft, source_account_id: storedDefault.id }],
    })
    mailboxTransport.createMailboxDraft.mockResolvedValueOnce({
      provider: 'google',
      id: 'gmail-saved-default',
    })

    const created = await service.createInMailbox(actor, {
      request_id: command.request_id,
      to_addrs: [{ email: 'recipient@example.com' }],
      subject: 'Hello',
      body_text: 'Message',
    })

    expect(created).toMatchObject({
      account_selection_reason: 'stored_default',
      provider_draft: { account_id: storedDefault.id, account_email: storedDefault.account_email },
    })
    expect(resolver.resolveStoredMailAccount).toHaveBeenCalledOnce()
    expect(resolver.resolveDefaultAccount).not.toHaveBeenCalled()
  })

  it('reports an explicit account id as a user selection', async () => {
    const { service, defaultMailAccountResolver } = mailboxServiceWith()
    tx.executeQuery.mockResolvedValueOnce({ rows: [draft] })
    mailboxTransport.createMailboxDraft.mockResolvedValueOnce({
      provider: 'google',
      id: 'gmail-explicit-account',
    })

    const created = await service.createInMailbox(actor, {
      request_id: command.request_id,
      source_account_id: draft.source_account_id,
      to_addrs: [{ email: 'recipient@example.com' }],
      subject: 'Hello',
      body_text: 'Message',
    })

    expect(created.account_selection_reason).toBe('explicit_user_selection')
    expect(defaultMailAccountResolver.resolveStoredMailAccount).not.toHaveBeenCalled()
  })

  it('preserves explicitly requested reply recipients and subject', async () => {
    const replyMessageId = '00000000-0000-4000-8000-000000000021'
    const replyThreadId = '00000000-0000-4000-8000-000000000022'
    const replyAccountId = '00000000-0000-4000-8000-000000000023'
    const query = {
      select: vi.fn(),
      where: vi.fn(),
      executeTakeFirst: vi.fn().mockResolvedValue({
        id: replyMessageId,
        thread_id: replyThreadId,
        source_account_id: replyAccountId,
        from_email_norm: 'author@example.com',
        subject: 'Original',
      }),
    }
    query.select.mockReturnValue(query)
    query.where.mockReturnValue(query)
    Object.assign(tx, { selectFrom: vi.fn().mockReturnValue(query) })
    const { service, sender } = mailboxServiceWith(null, { resolveDefaultAccount: vi.fn() })
    sender.mockResolvedValue({
      id: replyAccountId,
      provider: 'google',
      account_email: 'reply@example.com',
    })
    integration.getMailDraftAccountReadiness.mockResolvedValueOnce([
      {
        account: {
          id: replyAccountId,
          provider: 'google',
          account_email: 'reply@example.com',
          account_label: 'Reply mailbox',
        },
        eligible: true,
        reason: null,
      },
    ])
    tx.executeQuery.mockResolvedValueOnce({
      rows: [
        {
          ...draft,
          source_account_id: replyAccountId,
          reply_message_id: replyMessageId,
          thread_id: replyThreadId,
          to_addrs: [{ email: 'explicit@example.com' }],
          subject: 'Re: Explicit subject',
          body_text: 'Reply',
        },
      ],
    })
    mailboxTransport.createMailboxDraft.mockResolvedValueOnce({
      provider: 'google',
      id: 'draft-id',
    })

    await service.createInMailbox(actor, {
      request_id: command.request_id,
      reply_message_id: replyMessageId,
      source_account_id: draft.source_account_id,
      to_addrs: [{ email: 'explicit@example.com' }],
      subject: 'Re: Explicit subject',
      body_text: 'Reply',
    })

    expect(mailboxTransport.createMailboxDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        account: { id: replyAccountId, provider: 'google' },
        draft: expect.objectContaining({
          to_addrs: [{ email: 'explicit@example.com' }],
          subject: 'Re: Explicit subject',
          thread_id: replyThreadId,
        }),
      })
    )
  })

  it('never retries an unknown provider outcome for the same request', async () => {
    const { service, snapshot } = mailboxServiceWith()
    const input = {
      request_id: command.request_id,
      to_addrs: [{ email: 'recipient@example.com' }],
      subject: 'Hello',
      body_text: 'Message',
    }
    tx.executeQuery.mockResolvedValueOnce({ rows: [draft] })
    mailboxTransport.createMailboxDraft.mockRejectedValueOnce(new Error('connection reset'))

    await expect(service.createInMailbox(actor, input)).rejects.toMatchObject({
      code: 'MAIL_DRAFT_OUTCOME_UNKNOWN',
      statusCode: 409,
    })
    expect(snapshot()?.mailbox_draft.state).toBe('unknown')
    await expect(service.createInMailbox(actor, input)).rejects.toMatchObject({
      code: 'MAIL_DRAFT_OUTCOME_UNKNOWN',
    })
    expect(mailboxTransport.createMailboxDraft).toHaveBeenCalledOnce()
  })

  it('keeps a may-have-been-accepted provider result unknown and exposes no false reason', async () => {
    const { service, snapshot } = mailboxServiceWith()
    const input = {
      request_id: command.request_id,
      to_addrs: [{ email: 'recipient@example.com' }],
      subject: 'Hello',
      body_text: 'Message',
    }
    tx.executeQuery.mockResolvedValueOnce({ rows: [draft] })
    mailboxTransport.createMailboxDraft.mockRejectedValueOnce(
      new ProviderDispatchError({
        kind: 'server_error',
        code: 'PROVIDER_REJECTED',
        retryAfterSeconds: null,
        httpStatus: 500,
        mayHaveBeenAccepted: true,
        retryable: false,
      })
    )

    await expect(service.createInMailbox(actor, input)).rejects.toMatchObject({
      code: 'MAIL_DRAFT_OUTCOME_UNKNOWN',
      details: { reason: 'PROVIDER_OUTCOME_UNKNOWN' },
    })
    expect(snapshot()?.mailbox_draft).toMatchObject({
      state: 'unknown',
      reason: 'PROVIDER_OUTCOME_UNKNOWN',
    })
    await expect(service.createInMailbox(actor, input)).rejects.toMatchObject({
      code: 'MAIL_DRAFT_OUTCOME_UNKNOWN',
      details: { reason: 'PROVIDER_OUTCOME_UNKNOWN' },
    })
    expect(mailboxTransport.createMailboxDraft).toHaveBeenCalledOnce()
  })

  it('persists a safe typed reason for definite preflight failures', async () => {
    const { service, snapshot } = mailboxServiceWith()
    const input = {
      request_id: command.request_id,
      to_addrs: [{ email: 'recipient@example.com' }],
      subject: 'Hello',
      body_text: 'Message',
    }
    tx.executeQuery.mockResolvedValueOnce({ rows: [draft] })
    mailboxTransport.createMailboxDraft.mockRejectedValueOnce(
      new DeliveryPreflightError(
        'SENDER_REAUTH_REQUIRED',
        'provider detail must stay private',
        false
      )
    )

    await expect(service.createInMailbox(actor, input)).rejects.toMatchObject({
      code: 'MAIL_DRAFT_NOT_CREATED',
      details: { reason: 'SENDER_REAUTH_REQUIRED' },
    })
    expect(snapshot()?.mailbox_draft).toMatchObject({
      state: 'not_created',
      reason: 'SENDER_REAUTH_REQUIRED',
    })
    expect(JSON.stringify(snapshot())).not.toContain('provider detail must stay private')
    await expect(service.createInMailbox(actor, input)).rejects.toMatchObject({
      code: 'MAIL_DRAFT_NOT_CREATED',
      details: { reason: 'SENDER_REAUTH_REQUIRED' },
    })
    expect(mailboxTransport.createMailboxDraft).toHaveBeenCalledOnce()
  })

  it('soft-discards only the unchanged staged version after a definite no-create result', async () => {
    const service = new OutboundDraftService({
      resolveDefaultAccount: async () => ({ state: 'unset', account: null }),
      resolveStoredMailAccount: async () => ({ state: 'unset', account: null }),
    })
    const discarded = { ...draft, state: 'discarded' as const, version: draft.version + 1 }
    const queries: unknown[] = []
    tx.executeQuery.mockImplementation(async (query: unknown) => {
      queries.push(query)
      return queries.length === 1 ? { rows: [discarded] } : { numAffectedRows: 1n, rows: [] }
    })

    const testSeam = service as unknown as {
      updateMailboxReceipt(
        actorContext: typeof actor,
        requestId: string,
        hash: string,
        draftRow: typeof draft,
        receipt: {
          state: 'not_created'
          provider: 'google'
          account_id: string
          account_email: string
          reason: 'SENDER_REAUTH_REQUIRED'
        }
      ): Promise<void>
    }
    await testSeam.updateMailboxReceipt(actor, command.request_id, 'hash', draft, {
      state: 'not_created',
      provider: 'google',
      account_id: draft.source_account_id,
      account_email: 'sender@example.com',
      reason: 'SENDER_REAUTH_REQUIRED',
    })

    const discardUpdate = JSON.stringify(queries[0])
    expect(discardUpdate).toContain("SET state = 'discarded'")
    expect(discardUpdate).toContain("AND state = 'draft'")
    expect(discardUpdate).toContain('AND version =')
    expect(discardUpdate).toContain(draft.id)
    expect(discardUpdate).toContain(actor.tenantId)
    expect(discardUpdate).toContain(actor.userId)
    expect(JSON.stringify(queries[1]).toLowerCase()).toContain('mailbox_draft')
    expect(JSON.stringify(queries[1])).toContain('SENDER_REAUTH_REQUIRED')
  })

  it('does not reissue a provider call from a persisted attempt_started marker', async () => {
    const started = {
      ...draft,
      mailbox_draft: {
        state: 'attempt_started',
        provider: 'google',
        account_id: draft.source_account_id,
        account_email: 'sender@example.com',
      },
    }
    const { service } = mailboxServiceWith(started)

    await expect(
      service.createInMailbox(actor, {
        request_id: command.request_id,
        to_addrs: [{ email: 'recipient@example.com' }],
        subject: 'Hello',
        body_text: 'Message',
      })
    ).rejects.toMatchObject({ code: 'MAIL_DRAFT_OUTCOME_UNKNOWN' })
    expect(mailboxTransport.createMailboxDraft).not.toHaveBeenCalled()
    expect(tx.executeQuery).not.toHaveBeenCalled()
  })

  it('enriches the owner-scoped draft read from its durable mailbox receipt', async () => {
    const mailboxDraft = {
      state: 'created',
      provider: 'google',
      id: 'gmail-draft-1',
      account_id: draft.source_account_id,
      account_email: 'sender@example.com',
    }
    const { service } = mailboxServiceWith()
    Object.assign(service, { getOwned: vi.fn().mockResolvedValue(draft) })
    tx.executeQuery.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({
      rows: [{ result_snapshot: { ...draft, mailbox_draft: mailboxDraft } }],
    })

    await expect(service.get(actor, draft.id)).resolves.toMatchObject({
      ...draft,
      mailbox_draft: mailboxDraft,
    })
  })

  it('returns eligible account choices instead of guessing when no default is resolvable', async () => {
    const resolver = {
      resolveDefaultAccount: vi.fn(),
      resolveStoredMailAccount: vi.fn().mockResolvedValue({ state: 'unset', account: null }),
    }
    const { service } = mailboxServiceWith(null, resolver)
    integration.getMailDraftAccountReadiness.mockResolvedValueOnce([
      {
        account: {
          id: draft.source_account_id,
          provider: 'google',
          account_email: 'one@example.com',
          account_label: 'Work',
        },
        eligible: true,
        reason: null,
      },
      {
        account: {
          id: '00000000-0000-4000-8000-000000000009',
          provider: 'microsoft',
          account_email: 'two@example.com',
          account_label: 'Personal',
        },
        eligible: true,
        reason: null,
      },
      {
        account: {
          id: '00000000-0000-4000-8000-000000000010',
          provider: 'google',
          account_email: 'calendar-only@example.com',
          account_label: 'Calendar only',
        },
        eligible: false,
        reason: 'MAIL_DRAFT_UNSUPPORTED',
      },
    ])

    await expect(
      service.createInMailbox(actor, {
        request_id: command.request_id,
        to_addrs: [{ email: 'recipient@example.com' }],
        subject: 'Hello',
        body_text: 'Message',
      })
    ).rejects.toMatchObject({
      code: 'MAIL_DRAFT_ACCOUNT_REQUIRED',
      details: {
        action: 'choose_mail_account',
        accounts: [
          { id: draft.source_account_id, email: 'one@example.com', provider: 'google' },
          {
            id: '00000000-0000-4000-8000-000000000009',
            email: 'two@example.com',
            provider: 'microsoft',
          },
        ],
      },
    })
    expect(tx.executeQuery).not.toHaveBeenCalled()
    expect(mailboxTransport.createMailboxDraft).not.toHaveBeenCalled()
  })

  it('uses the sole draft-capable account even when sending and mail sync are disabled', async () => {
    const resolver = {
      resolveDefaultAccount: vi.fn(),
      resolveStoredMailAccount: vi.fn().mockResolvedValue({ state: 'unset', account: null }),
    }
    const { service, sender } = mailboxServiceWith(null, resolver)
    const draftOnly = {
      id: '00000000-0000-4000-8000-000000000019',
      provider: 'microsoft',
      account_email: 'draft-only@example.com',
      account_label: 'Draft only',
    }
    integration.getMailDraftAccountReadiness.mockResolvedValueOnce([
      { account: draftOnly, eligible: true, reason: null },
      {
        account: {
          id: '00000000-0000-4000-8000-000000000020',
          provider: 'google',
          account_email: 'calendar-contact-only@example.com',
          account_label: 'Calendar and contacts only',
        },
        eligible: false,
        reason: 'MAIL_DRAFT_UNSUPPORTED',
      },
    ])
    sender.mockResolvedValue(draftOnly)
    tx.executeQuery.mockResolvedValueOnce({ rows: [{ ...draft, source_account_id: draftOnly.id }] })
    mailboxTransport.createMailboxDraft.mockResolvedValueOnce({
      provider: 'microsoft',
      id: 'graph-draft-only',
    })

    const created = await service.createInMailbox(actor, {
      request_id: command.request_id,
      to_addrs: [{ email: 'recipient@example.com' }],
      subject: 'Hello',
      body_text: 'Message',
    })
    expect(created).toMatchObject({
      account_selection_reason: 'only_draft_capable_account',
      provider_draft: { provider: 'microsoft', id: 'graph-draft-only', account_id: draftOnly.id },
    })
    expect(created).not.toHaveProperty('accounts')
    expect(sender).toHaveBeenCalledWith(tx, actor, draftOnly.id, true)
    expect(resolver.resolveDefaultAccount).not.toHaveBeenCalled()
    expect(mailboxTransport.createMailboxDraft).toHaveBeenCalledWith(
      expect.objectContaining({ account: { id: draftOnly.id, provider: 'microsoft' } })
    )
  })

  it('returns a fixed settings path and does not stage when no draft-capable account exists', async () => {
    const resolver = {
      resolveDefaultAccount: vi.fn(),
      resolveStoredMailAccount: vi.fn().mockResolvedValue({ state: 'unset', account: null }),
    }
    const { service } = mailboxServiceWith(null, resolver)
    integration.getMailDraftAccountReadiness.mockResolvedValueOnce([
      {
        account: { id: draft.source_account_id },
        eligible: false,
        reason: 'MAIL_DRAFT_PERMISSION_REQUIRED',
      },
    ])

    await expect(
      service.createInMailbox(actor, {
        request_id: command.request_id,
        to_addrs: [{ email: 'recipient@example.com' }],
        subject: 'Hello',
        body_text: 'Message',
      })
    ).rejects.toMatchObject({
      code: 'MAIL_DRAFT_NO_CAPABLE_ACCOUNT',
      statusCode: 409,
      details: { settings_path: '/settings/integrations#your-accounts' },
    })
    expect(tx.executeQuery).not.toHaveBeenCalled()
    expect(mailboxTransport.createMailboxDraft).not.toHaveBeenCalled()
  })

  it('does not switch away from a stored default that is not draft capable', async () => {
    const resolver = {
      resolveDefaultAccount: vi.fn(),
      resolveStoredMailAccount: vi.fn().mockResolvedValue({
        state: 'available',
        account: { id: draft.source_account_id },
      }),
    }
    const { service } = mailboxServiceWith(null, resolver)
    integration.getMailDraftAccountReadiness.mockResolvedValueOnce([
      {
        account: { id: draft.source_account_id },
        eligible: false,
        reason: 'MAIL_DRAFT_PERMISSION_REQUIRED',
      },
      {
        account: {
          id: '00000000-0000-4000-8000-000000000018',
          provider: 'google',
          account_email: 'other@example.com',
          account_label: 'Other account',
        },
        eligible: true,
        reason: null,
      },
    ])

    await expect(
      service.createInMailbox(actor, {
        request_id: command.request_id,
        to_addrs: [{ email: 'recipient@example.com' }],
        subject: 'Hello',
        body_text: 'Message',
      })
    ).rejects.toMatchObject({
      code: 'MAIL_DRAFT_PERMISSION_REQUIRED',
      message: 'Für dieses Konto fehlt die E-Mail-Berechtigung',
      details: { settings_path: '/settings/integrations#your-accounts' },
    })
    expect(tx.executeQuery).not.toHaveBeenCalled()
    expect(mailboxTransport.createMailboxDraft).not.toHaveBeenCalled()
  })

  it('does not fall back to a default when the reply message is unavailable', async () => {
    const query = {
      select: vi.fn(),
      where: vi.fn(),
      executeTakeFirst: vi.fn().mockResolvedValue(undefined),
    }
    query.select.mockReturnValue(query)
    const whereCalls: unknown[][] = []
    query.where.mockImplementation((...args: unknown[]) => {
      whereCalls.push(args)
      return query
    })
    Object.assign(tx, { selectFrom: vi.fn().mockReturnValue(query) })
    const { service, defaultMailAccountResolver } = mailboxServiceWith()

    await expect(
      service.createInMailbox(actor, {
        request_id: command.request_id,
        reply_message_id: id,
        thread_id: id,
        to_addrs: [{ email: 'recipient@example.com' }],
        subject: 'Re: Hello',
        body_text: 'Reply',
      })
    ).rejects.toMatchObject({ code: 'REPLY_TARGET_UNAVAILABLE' })

    expect(whereCalls).toEqual(
      expect.arrayContaining([
        ['id', '=', id],
        ['tenant_id', '=', actor.tenantId],
        ['user_id', '=', actor.userId],
        ['deleted_at', 'is', null],
      ])
    )
    expect(defaultMailAccountResolver.resolveDefaultAccount).not.toHaveBeenCalled()
    expect(mailboxTransport.createMailboxDraft).not.toHaveBeenCalled()
  })

  it('pins the authenticated user’s validated default sender when a new draft omits one', async () => {
    const { service, sender, defaultMailAccountResolver } = serviceWith()
    vi.spyOn(service as any, 'assertAttachmentsAvailable').mockResolvedValue(undefined)
    Object.assign(service, { saveReceipt: vi.fn() })
    tx.executeQuery.mockResolvedValue({ rows: [draft] })

    await expect(service.create(actor, { request_id: command.request_id })).resolves.toEqual(draft)

    expect(defaultMailAccountResolver.resolveDefaultAccount).toHaveBeenCalledWith(
      actor.tenantId,
      actor.userId,
      'mail'
    )
    expect(sender).toHaveBeenCalledWith(tx, actor, draft.source_account_id)
  })

  it('pins the sole eligible mail account when no preference is saved', async () => {
    const soleMailAccount = {
      id: draft.source_account_id,
      tenant_id: actor.tenantId,
      user_id: actor.userId,
      provider: 'google',
      account_email: 'sender@example.com',
      account_label: 'Primary sender',
      status: 'active',
      enabled_products: { calendar: false, mail: true },
      capabilities: { mail: { send: true } },
    }
    const defaultMailAccountResolver = new DefaultIntegrationAccountService({
      store: {
        read: vi.fn(async () => null),
        patch: vi.fn(async () => undefined),
      },
      listActiveAccounts: vi.fn(async () => [soleMailAccount as any]),
    })
    const { service, sender } = serviceWith(null, draft, defaultMailAccountResolver)
    vi.spyOn(service as any, 'assertAttachmentsAvailable').mockResolvedValue(undefined)
    Object.assign(service, { saveReceipt: vi.fn() })
    tx.executeQuery.mockResolvedValue({ rows: [draft] })

    await expect(service.create(actor, { request_id: command.request_id })).resolves.toEqual(draft)

    expect(sender).toHaveBeenCalledWith(tx, actor, soleMailAccount.id)
  })

  it.each(['unset', 'unavailable'] as const)(
    'asks for a sender and offers to save the choice when the default is %s',
    async (state) => {
      const { service, defaultMailAccountResolver } = serviceWith()
      defaultMailAccountResolver.resolveDefaultAccount.mockResolvedValue({ state, account: null })

      await expect(service.create(actor, { request_id: command.request_id })).rejects.toMatchObject(
        {
          code: 'DEFAULT_MAIL_ACCOUNT_REQUIRED',
          statusCode: 409,
          details: {
            action: 'choose_or_save_default',
            settings_path: '/account/connections#default-accounts',
            state,
          },
        }
      )
      expect(tx.executeQuery).not.toHaveBeenCalled()
    }
  )

  it('preserves an explicitly named sender instead of resolving the default', async () => {
    const explicit = '00000000-0000-4000-8000-000000000099'
    const { service, sender, defaultMailAccountResolver } = serviceWith()
    vi.spyOn(service as any, 'assertAttachmentsAvailable').mockResolvedValue(undefined)
    Object.assign(service, { saveReceipt: vi.fn() })
    tx.executeQuery.mockResolvedValue({ rows: [{ ...draft, source_account_id: explicit }] })

    await service.create(actor, { request_id: command.request_id, source_account_id: explicit })

    expect(defaultMailAccountResolver.resolveDefaultAccount).not.toHaveBeenCalled()
    expect(sender).toHaveBeenCalledWith(tx, actor, explicit)
  })

  it('refuses a direct non-click send before receipts, credentials, or queue insertion', async () => {
    const { service, getOwned, sender } = serviceWith()
    await expect(service.send(actor, id, command)).rejects.toMatchObject({
      code: 'OUTBOUND_BLOCKED', details: { reason_code: 'human_click_required' },
    })
    expect(getOwned).not.toHaveBeenCalled()
    expect(sender).not.toHaveBeenCalled()
    expect(tx.executeQuery).not.toHaveBeenCalled()
    expect(integration.getValidAccessToken).not.toHaveBeenCalled()
  })

  it('returns the same queued job for a same-request retry without another preflight', async () => {
    const { service, getOwned, sender } = serviceWith({ outbound_send_id: id })
    await expect(runWithHumanSendClick({ ...actor, draftId: id, requestId: command.request_id }, () => service.send(actor, id, command))).resolves.toEqual({
      id,
      draft_id: id,
      status: 'queued',
    })
    expect(getOwned).not.toHaveBeenCalled()
    expect(sender).not.toHaveBeenCalled()
    expect(tx.executeQuery).not.toHaveBeenCalled()
  })

  it('5.48 prepares an unsent draft and queues exactly that version once after the human send command', async () => {
    const approvalDraft = { ...draft, id: '00000000-0000-4000-8000-000000000008',
      subject: 'TEST 5.48 approval', body_text: 'TEST draft remains unsent until the human send command.' }
    const { service, getOwned } = serviceWith(null, approvalDraft)
    const saveReceipt = vi.fn()
    Object.assign(service, {
      saveReceipt,
      assertAttachmentsAvailable: vi.fn().mockResolvedValue(undefined),
    })
    tx.executeQuery.mockResolvedValueOnce({ rows: [approvalDraft] })

    const prepared = await service.create(actor, {
      request_id: '00000000-0000-4000-8000-000000000005',
      source_account_id: draft.source_account_id,
      to_addrs: [...draft.to_addrs],
      subject: approvalDraft.subject,
      body_text: approvalDraft.body_text,
    })
    const queueWrites = () => tx.executeQuery.mock.calls.filter(
      ([query]) => JSON.stringify(query).includes('INSERT INTO public.outbound_send')
    )
    expect(prepared.id).toBe(approvalDraft.id)
    expect(queueWrites()).toHaveLength(0)
    expect(integration.getValidAccessToken).not.toHaveBeenCalled()

    integration.getActiveAccount.mockResolvedValue({ id: draft.source_account_id })
    integration.getValidAccessToken.mockResolvedValue('synthetic-unit-token')
    tx.executeQuery
      .mockResolvedValueOnce({ rows: [{ id: command.request_id }] })
      .mockResolvedValueOnce({ rows: [{ ...approvalDraft, state: 'queued', version: 2 }] })
    const sent = await runWithHumanSendClick({ ...actor, draftId: prepared.id, requestId: command.request_id }, () => service.send(actor, prepared.id, command))
    expect(sent).toEqual({ id: command.request_id, draft_id: prepared.id, status: 'queued' })
    expect(getOwned).toHaveBeenCalledWith(tx, actor, prepared.id, true)
    expect(queueWrites()).toHaveLength(1)
    expect(JSON.stringify(queueWrites()[0])).toContain(prepared.id)
    expect(saveReceipt).toHaveBeenLastCalledWith(
      tx, actor, command.request_id, 'send', expect.any(String),
      expect.objectContaining({ id: prepared.id, state: 'queued', version: 2 }), command.request_id
    )

    vi.mocked((service as any).receipt).mockResolvedValue({ outbound_send_id: sent.id })
    await expect(runWithHumanSendClick({ ...actor, draftId: prepared.id, requestId: command.request_id }, () => service.send(actor, prepared.id, command))).resolves.toEqual(sent)
    expect(queueWrites()).toHaveLength(1)
    expect(integration.getValidAccessToken).toHaveBeenCalledOnce()
  })

  it('answers a hard gate refusal with 409 before credentials or queue insertion and retains the draft', async () => {
    gate.mockResolvedValue({ allowed: false, reason_code: 'recipient_not_own', offending: ['x@example.invalid'] })
    const { service, sender } = serviceWith()
    await expect(runWithHumanSendClick({ ...actor, draftId: id, requestId: command.request_id }, () => service.send(actor, id, command))).rejects.toMatchObject({
      code: 'OUTBOUND_BLOCKED', statusCode: 409,
      details: { reason_code: 'recipient_not_own', offending: ['x@example.invalid'] },
    })
    expect(sender).not.toHaveBeenCalled()
    expect(integration.getValidAccessToken).not.toHaveBeenCalled()
    expect(tx.executeQuery).not.toHaveBeenCalled()
    expect(draft.state).toBe('draft')
  })

  it('rejects a stale draft version before credentials or queue insertion', async () => {
    const { service } = serviceWith(null, { ...draft, version: 2 })
    await expect(runWithHumanSendClick({ ...actor, draftId: id, requestId: command.request_id }, () => service.send(actor, id, command))).rejects.toMatchObject({
      code: 'DRAFT_VERSION_CONFLICT',
      statusCode: 409,
    })
    expect(integration.getValidAccessToken).not.toHaveBeenCalled()
    expect(tx.executeQuery).not.toHaveBeenCalled()
  })

  it('rejects an unauthorized sender and client supplied from address', async () => {
    expect(
      OutboundDraftCreateSchema.safeParse({
        request_id: command.request_id,
        from_addr: { email: 'forged@example.com' },
      }).success
    ).toBe(false)
    const { service, sender } = serviceWith()
    sender.mockRejectedValue(new DraftError('SENDER_NOT_PERMITTED', 403, 'Sender not permitted'))
    await expect(runWithHumanSendClick({ ...actor, draftId: id, requestId: command.request_id }, () => service.send(actor, id, command))).rejects.toMatchObject({
      code: 'SENDER_NOT_PERMITTED',
      statusCode: 403,
    })
    expect(tx.executeQuery).not.toHaveBeenCalled()
  })

  it('rejects a dead OAuth grant before inserting an outbound job', async () => {
    const { service } = serviceWith()
    integration.getActiveAccount.mockResolvedValue({ id: draft.source_account_id })
    integration.getValidAccessToken.mockRejectedValue(new Error('refresh token revoked'))
    await expect(runWithHumanSendClick({ ...actor, draftId: id, requestId: command.request_id }, () => service.send(actor, id, command))).rejects.toMatchObject({
      code: 'SENDER_RECONNECT_REQUIRED',
      statusCode: 409,
    })
    expect(integration.getValidAccessToken).toHaveBeenCalledOnce()
    expect(tx.executeQuery).not.toHaveBeenCalled()
  })

  it('10.72 copies the second stored alternative into exactly the next human draft version', async () => {
    const optionSetId = '00000000-0000-4000-8000-000000001072'
    const alternatives = [
      { label: 'Decline', subject: 'TEST 10.72 decline', body_text: 'TEST: I cannot attend.' },
      { label: 'Ask first', subject: 'TEST 10.72 question', body_text: 'TEST: Could you clarify the request?\nThank you.' },
    ]
    const selected = alternatives[1]!
    const { service } = serviceWith()
    const saveReceipt = vi.fn()
    Object.assign(service, { saveReceipt, assertAttachmentsAvailable: vi.fn() })
    tx.executeQuery.mockResolvedValueOnce({ rows: [{ target_version: 1, alternatives }] })
      .mockResolvedValueOnce({ rows: [{ ...draft, version: 2, subject: selected.subject, body_text: selected.body_text }] })

    await expect(service.patch(actor, id, { ...command, option_set_id: optionSetId, alternative_index: 1 }))
      .resolves.toMatchObject({ version: 2, subject: selected.subject, body_text: selected.body_text })

    expect(tx.executeQuery).toHaveBeenCalledTimes(2)
    const [read, update] = tx.executeQuery.mock.calls.map(([query]) => JSON.stringify(query))
    expect(read).toContain('public.decision_option_set')
    for (const value of [optionSetId, actor.tenantId, actor.userId, id]) expect(read).toContain(value)
    expect(update).toContain('version = version + 1')
    expect(update).toContain(JSON.stringify(selected.subject))
    expect(update).toContain(JSON.stringify(selected.body_text))
    expect(update).not.toContain(alternatives[0]!.body_text)
    expect(saveReceipt).toHaveBeenCalledWith(tx, actor, command.request_id, 'patch', expect.any(String),
      expect.objectContaining({ version: 2, body_text: selected.body_text }), null,
      expect.objectContaining({ previous_version: draft }))
    expect(mailboxTransport.createMailboxDraft).not.toHaveBeenCalled()
  })

  it('10.72 rejects client text supplied with an alternative instead of persisting it', async () => {
    const { service } = serviceWith()
    await expect(service.patch(actor, id, { ...command,
      option_set_id: '00000000-0000-4000-8000-000000001072', alternative_index: 1,
      body_text: 'TEST untrusted replacement text',
    })).rejects.toMatchObject({ code: 'INVALID_DRAFT_OPTION', statusCode: 400 })
    expect(tx.executeQuery).not.toHaveBeenCalled()
    expect(signature).not.toHaveBeenCalled()
  })

  it.each([-1, 2, 0.5])('10.72 rejects invalid alternative index %s without a draft write', async alternative_index => {
    const { service } = serviceWith()
    tx.executeQuery.mockResolvedValue({ rows: [{ target_version: 1,
      alternatives: [{ label: 'Decline', subject: 'TEST 10.72', body_text: 'TEST: I cannot attend.' }] }] })
    await expect(service.patch(actor, id, { ...command,
      option_set_id: '00000000-0000-4000-8000-000000001072', alternative_index,
    })).rejects.toMatchObject({ code: 'INVALID_DRAFT_OPTION', statusCode: 400 })
    expect(tx.executeQuery.mock.calls.every(([query]) => !JSON.stringify(query).includes('UPDATE public.outbound_draft'))).toBe(true)
    expect(signature).not.toHaveBeenCalled()
  })

  it('10.72 scopes the option lookup to the authenticated foreign tenant and returns 404', async () => {
    const foreignActor = { tenantId: '00000000-0000-4000-8000-000000000081', userId: actor.userId }
    const { service } = serviceWith(null, { ...draft, tenant_id: foreignActor.tenantId })
    // The owned draft check is a separate boundary; no option belongs to this actor and target.
    tx.executeQuery.mockResolvedValue({ rows: [] })
    await expect(service.patch(foreignActor, id, { ...command,
      option_set_id: '00000000-0000-4000-8000-000000001072', alternative_index: 1,
    })).rejects.toMatchObject({ code: 'DRAFT_OPTION_NOT_FOUND', statusCode: 404 })
    expect(tx.executeQuery).toHaveBeenCalledOnce()
    const lookup = JSON.stringify(tx.executeQuery.mock.calls[0]![0])
    expect(lookup).toContain('tenant_id=')
    expect(lookup).toContain(foreignActor.tenantId)
    expect(lookup).toContain('user_id=')
    expect(lookup).toContain(foreignActor.userId)
    expect(lookup).toContain('target_id=')
    expect(signature).not.toHaveBeenCalled()
  })

  it('answers a concurrent autosave from an older tab with a conflict, not an overwrite', async () => {
    const { service, getOwned } = serviceWith(null, { ...draft, version: 3 })
    await expect(
      service.patch(actor, id, { ...command, expected_version: 2, subject: 'Older tab' })
    ).rejects.toMatchObject({ code: 'DRAFT_VERSION_CONFLICT', statusCode: 409 })
    expect(getOwned).toHaveBeenCalledWith(expect.anything(), actor, id, true)
    expect(tx.executeQuery).not.toHaveBeenCalled()
  })

  it('does not patch a draft that is already queued for sending', async () => {
    const { service } = serviceWith(null, { ...draft, state: 'queued' })
    await expect(
      service.patch(actor, id, { ...command, subject: 'Late edit' })
    ).rejects.toMatchObject({
      code: 'DRAFT_VERSION_CONFLICT',
    })
    expect(tx.executeQuery).not.toHaveBeenCalled()
  })

  it.each(['create', 'patch'] as const)(
    'rejects an unavailable attachment at %s acceptance before persisting the draft',
    async (operation) => {
      const { service } = serviceWith()
      const unavailable = new DraftError(
        'ATTACHMENT_UNAVAILABLE',
        422,
        'Attachment is not ready or authorized'
      )
      const assertion = vi
        .spyOn(service as any, 'assertAttachmentsAvailable')
        .mockRejectedValue(unavailable)
      const attachments = [{ asset_id: id, version: 1 }]

      const result =
        operation === 'create'
          ? service.create(actor, { request_id: command.request_id, attachments })
          : service.patch(actor, id, { ...command, attachments })

      await expect(result).rejects.toMatchObject({
        code: 'ATTACHMENT_UNAVAILABLE',
        statusCode: 422,
      })
      expect(assertion).toHaveBeenCalledWith(expect.anything(), actor, attachments, false)
      expect(tx.executeQuery).not.toHaveBeenCalled()
    }
  )

  it('revalidates attachment readiness when an accepted draft is queued', async () => {
    const attachments = [{ asset_id: id, version: 1 }]
    const { service } = serviceWith(null, { ...draft, attachments })
    const assertion = vi
      .spyOn(service as any, 'assertAttachmentsAvailable')
      .mockRejectedValue(
        new DraftError('ATTACHMENT_UNAVAILABLE', 422, 'Attachment is not ready or authorized')
      )

    await expect(runWithHumanSendClick({ ...actor, draftId: id, requestId: command.request_id }, () => service.send(actor, id, command))).rejects.toMatchObject({
      code: 'ATTACHMENT_UNAVAILABLE',
    })
    expect(assertion).toHaveBeenCalledWith(expect.anything(), actor, attachments, true)
    expect(integration.getValidAccessToken).not.toHaveBeenCalled()
  })

  it('uses the canonical internal backing fence and gives no existence oracle', async () => {
    const whereCalls: unknown[][] = []
    const query = {
      innerJoin: vi.fn(),
      select: vi.fn(),
      where: vi.fn(),
      $if: vi.fn(),
      executeTakeFirst: vi.fn().mockResolvedValue(undefined),
    }
    query.innerJoin.mockReturnValue(query)
    query.select.mockReturnValue(query)
    query.where.mockImplementation((...args: unknown[]) => {
      whereCalls.push(args)
      return query
    })
    query.$if.mockImplementation(
      (condition: boolean, apply: (candidate: typeof query) => typeof query) =>
        condition ? apply(query) : query
    )
    const scopedTx = { selectFrom: vi.fn().mockReturnValue(query) }
    const { service } = serviceWith()

    await expect(
      (service as any).assertAttachmentsAvailable(
        scopedTx,
        actor,
        [{ asset_id: id, version: 1 }],
        false
      )
    ).rejects.toMatchObject({
      code: 'ATTACHMENT_UNAVAILABLE',
      message: 'Attachment is not ready or authorized',
    })

    const fence = whereCalls.find((args) => args.length === 1)?.[0] as {
      toOperationNode: () => unknown
    }
    expect(JSON.stringify(fence.toOperationNode())).toContain(
      'sara.asset.internal-tool-broker-result.v1'
    )
  })

  const saraIdentity = { ...actor, agentId: '00000000-0000-4000-8000-000000000011',
    sessionId: id, runId: id, threadId: id, turnId: id, leaseOwner: 'test', leaseGeneration: 1 }
  const saraPrincipal = { schema: 'sara.draft-operation.v1', tenant_id: actor.tenantId, user_id: actor.userId, agent_id: saraIdentity.agentId,
    session_id: id, run_id: id }
  const inSara = <T>(run: () => T) => runWithDatabaseTenantContext({ ...actor, canonicalAgentOperation: saraIdentity }, run)

  const providerCopy = {
    state: 'created', provider: 'google', id: 'TEST-provider-draft',
    account_id: draft.source_account_id, account_email: 'sender@example.com',
  }
  const discarded = { ...draft, state: 'discarded', version: 2 }

  function discardService(creator?: typeof saraPrincipal) {
    const { service, getOwned } = serviceWith()
    const saveReceipt = vi.fn()
    Object.assign(service, { saveReceipt })
    tx.executeQuery
      .mockResolvedValueOnce({ rows: [discarded] })
      .mockResolvedValueOnce({ rows: [{ result_snapshot: { ...draft, sara_created_by: creator, mailbox_draft: providerCopy } }] })
    return { service, saveReceipt, getOwned }
  }

  it.each(['removed', 'already_absent'] as const)('discards the SARA mailbox draft when the provider result is %s', async state => {
    const { service, saveReceipt, getOwned } = discardService(saraPrincipal)
    mailboxTransport.deleteMailboxDraft.mockResolvedValueOnce(state)

    const result = await service.discard(actor, id, command)

    expect(result).toEqual({ ...discarded, mailbox_draft_discard: { state } })
    expect(getOwned).toHaveBeenCalledWith(tx, actor, id, true)
    const createReceiptQuery = JSON.stringify(tx.executeQuery.mock.calls[1][0])
    expect(createReceiptQuery).toContain(actor.tenantId)
    expect(createReceiptQuery).toContain(actor.userId)
    expect(createReceiptQuery).toContain("operation = 'create'")
    expect(mailboxTransport.deleteMailboxDraft).toHaveBeenCalledOnce()
    expect(mailboxTransport.deleteMailboxDraft).toHaveBeenCalledWith({ ...actor, draft: providerCopy })
    expect(saveReceipt).toHaveBeenCalledWith(tx, actor, command.request_id, 'discard', expect.any(String), discarded, null, result)
  })

  it.each([undefined, { ...saraPrincipal, user_id: 'another-owner' }])('discards only the local copy without a matching SARA creation receipt', async creator => {
    const { service } = discardService(creator)

    await expect(service.discard(actor, id, command)).resolves.toEqual(discarded)
    expect(mailboxTransport.deleteMailboxDraft).not.toHaveBeenCalled()
  })

  it('keeps the local discard and replays the reported provider failure for the same request', async () => {
    const { service, saveReceipt } = discardService(saraPrincipal)
    const outcome = classifyProviderError('google', { response: { status: 403 } })
    mailboxTransport.deleteMailboxDraft.mockRejectedValueOnce(new ProviderDispatchError(outcome))
    const error = {
      code: 'MAILBOX_DRAFT_DISCARD_FAILED', statusCode: 502,
      message: 'The draft was discarded in SARA. The mailbox draft remains.',
      details: { state: 'discarded', version: 2, reason: 'PROVIDER_REJECTED',
        mailbox_draft_discard: { state: 'failed', mailbox_draft_state: 'remains', provider_status: 403 } },
    }

    await expect(service.discard(actor, id, command)).rejects.toMatchObject(error)
    const snapshot = saveReceipt.mock.calls[0][7]
    vi.spyOn(service as any, 'receipt').mockResolvedValue({ result_snapshot: snapshot })
    await expect(service.discard(actor, id, command)).rejects.toMatchObject(error)
    expect(mailboxTransport.deleteMailboxDraft).toHaveBeenCalledOnce()
    expect(saveReceipt).toHaveBeenCalledOnce()
  })

  it('9.8 refuses SARA patch of a human-created draft before sender or update side effects', async () => {
    const { service, sender } = serviceWith()
    tx.executeQuery.mockResolvedValue({ rows: [] })
    await expect(inSara(() => service.patch(actor, id, { ...command, body_text: 'New facts' })))
      .rejects.toMatchObject({ code: 'SARA_DRAFT_NOT_OWNED', statusCode: 403 })
    expect(sender).not.toHaveBeenCalled()
    expect(tx.executeQuery).toHaveBeenCalledOnce()
    const scope = JSON.stringify(tx.executeQuery.mock.calls[0][0])
    expect(scope).toContain(actor.tenantId)
    expect(scope).toContain(actor.userId)
    expect(scope).toContain(id)
    expect(scope).not.toContain('UPDATE public.outbound_draft')
  })

  it('9.8 preserves a human edit of a SARA-created draft and asks before changing it', async () => {
    const { service, sender } = serviceWith(null, { ...draft, version: 2, body_text: 'Owner wording' })
    tx.executeQuery.mockResolvedValue({ rows: [
      { request_id: command.request_id, operation: 'create', result_version: 1, result_snapshot: { ...draft, sara_created_by: saraPrincipal, sara_operation: saraPrincipal } },
      { operation: 'patch', result_version: 2, result_snapshot: { ...draft, version: 2, body_text: 'Owner wording' } },
    ] })
    await expect(inSara(() => service.patch(actor, id, { ...command, expected_version: 2, body_text: 'New facts' })))
      .rejects.toMatchObject({ code: 'SARA_DRAFT_HUMAN_EDITED', details: { draft_id: id, draft_version: 2 } })
    expect(sender).not.toHaveBeenCalled()
    expect(tx.executeQuery).toHaveBeenCalledOnce()
  })

  it('9.8 patches the same SARA draft and preserves the prior body and revision reason in its receipt', async () => {
    const { service } = serviceWith()
    const saveReceipt = vi.fn()
    Object.assign(service, { saveReceipt, assertAttachmentsAvailable: vi.fn() })
    tx.executeQuery
      .mockResolvedValueOnce({ rows: [{ operation: 'create', result_version: 1,
        result_snapshot: { ...draft, sara_created_by: saraPrincipal, sara_operation: saraPrincipal } }] })
      .mockResolvedValueOnce({ rows: [{ ...draft, version: 2, body_text: 'New facts' }] })
    await expect(inSara(() => service.patch(actor, id, { ...command, body_text: 'New facts' })))
      .resolves.toMatchObject({ id, version: 2, body_text: 'New facts' })
    expect(saveReceipt).toHaveBeenCalledWith(tx, actor, command.request_id, 'patch', expect.any(String),
      expect.objectContaining({ id, version: 2 }), null, expect.objectContaining({
        previous_version: expect.objectContaining({ id, version: 1, body_text: 'Message' }),
        revision_reason: 'new facts in thread/calendar',
      }))
  })

  it('9.8 accepts historical creator evidence only when draft and action IDs both match the canonical receipt', async () => {
    const { service } = serviceWith()
    Object.assign(service, { saveReceipt: vi.fn(), assertAttachmentsAvailable: vi.fn() })
    tx.executeQuery
      .mockResolvedValueOnce({ rows: [{ request_id: command.request_id, operation: 'create', result_version: 1, result_snapshot: draft }] })
      .mockResolvedValueOnce({ rows: [{ action_id: id, result_json: { tool_result: JSON.stringify({ draft_id: id, action_log_id: id }) } }] })
      .mockResolvedValueOnce({ rows: [{ ...draft, version: 2 }] })
    await expect(inSara(() => service.patch(actor, id, { ...command, body_text: 'New facts' })))
      .resolves.toMatchObject({ id, version: 2 })
  })

  it.each([
    { draft_id: id, action_log_id: 'different' },
    { draft_id: 'different', action_log_id: id },
  ])('9.8 refuses a historical receipt with mismatching evidence %j', async output => {
    const { service, sender } = serviceWith()
    tx.executeQuery
      .mockResolvedValueOnce({ rows: [{ request_id: command.request_id, operation: 'create', result_version: 1, result_snapshot: draft }] })
      .mockResolvedValueOnce({ rows: [{ action_id: id, result_json: { tool_result: JSON.stringify(output) } }] })
    await expect(inSara(() => service.patch(actor, id, { ...command, body_text: 'New facts' })))
      .rejects.toMatchObject({ code: 'SARA_DRAFT_NOT_OWNED' })
    expect(sender).not.toHaveBeenCalled()
  })

  it.each(['create', 'createInMailbox', 'patch'] as const)('9.8 refuses disabled B draft %s before persistence/provider work', async operation => {
    const { service, sender } = serviceWith()
    backgroundBindings.mockResolvedValue([{ userId: actor.userId, settings: { prepare_mail_drafts: false } }])
    const request = operation === 'patch'
      ? () => service.patch(actor, id, { ...command, body_text: 'New facts' })
      : () => service[operation](actor, { request_id: command.request_id, subject: 'Hello', body_text: 'New facts' })
    await expect(inSara(request)).rejects.toMatchObject({ code: 'PROACTIVE_MAIL_DRAFTS_DISABLED', statusCode: 403 })
    expect(sender).not.toHaveBeenCalled()
    expect(tx.executeQuery).not.toHaveBeenCalled()
    expect(mailboxTransport.createMailboxDraft).not.toHaveBeenCalled()
  })

  it('9.8 records new SARA creator identity only from the server context, never the draft content', async () => {
    const { service } = serviceWith()
    Object.assign(service, { assertAttachmentsAvailable: vi.fn() })
    tx.executeQuery.mockResolvedValueOnce({ rows: [draft] }).mockResolvedValueOnce({ rows: [] })
    await inSara(() => service.create(actor, { request_id: command.request_id,
      source_account_id: draft.source_account_id, subject: 'Hello', body_text: 'Message' }))
    const createReceipt = JSON.stringify(tx.executeQuery.mock.calls[1][0])
    expect(createReceipt).toContain('sara_created_by')
    expect(createReceipt).toContain(saraIdentity.agentId)
    expect(createReceipt).toContain(actor.userId)
  })
  it('9.12 replays the same SARA revision after the draft version advanced', async () => {
    const { service } = serviceWith()
    const after = { ...draft, version: 2, body_text: 'New facts' }
    const receipt = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ result_snapshot: after })
    const saveReceipt = vi.fn()
    Object.assign(service, { receipt, saveReceipt, assertAttachmentsAvailable: vi.fn() })
    tx.executeQuery
      .mockResolvedValueOnce({ rows: [{ operation: 'create', result_version: 1,
        result_snapshot: { ...draft, sara_created_by: saraPrincipal, sara_operation: saraPrincipal } }] })
      .mockResolvedValueOnce({ rows: [after] })
    await inSara(() => service.patch(actor, id, { ...command, body_text: 'New facts' }))
    await expect(inSara(() => service.patch(actor, id, { ...command, expected_version: 2, body_text: 'New facts' })))
      .resolves.toMatchObject({ id, version: 2 })
    expect(receipt.mock.calls[0][4]).toBe(receipt.mock.calls[1][4])
    expect(saveReceipt).toHaveBeenCalledOnce()
  })

})
