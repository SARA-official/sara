import { beforeEach, describe, expect, it, vi } from 'vitest'

const { db, integration, gmailCreate, gmailDelete, gmailGet, googleSend, graphCalls, graphGet, graphMiddleware } = vi.hoisted(
  () => ({
    // These transport fixtures own wire encoding; the actual gate/DB deny cases are
    // exercised by OutboundHardGateDispatch and the Demo TEST transaction replay.
    db: { getExecutor: () => ({ transformQuery: (query: unknown) => query,
      compileQuery: (query: unknown) => query, executeQuery: async (query: unknown) => {
        const text = JSON.stringify(query)
        if (text.includes('FROM public.outbound_send AS message')) return { rows: [{ matches: true }] }
        if (text.includes('FROM public.outbound_hard_gate_setting')) return { rows: [] }
        if (text.includes('SELECT account_email FROM public.integration_account')) return { rows: [{ account_email: 'owner@example.com' }] }
        throw new Error('Unexpected transport fixture SQL')
      } }) },
    integration: {
      getActiveAccount: vi.fn(),
      getMailDraftAccountReadiness: vi.fn(),
      getValidAccessToken: vi.fn(),
    },
    gmailCreate: vi.fn(),
    gmailDelete: vi.fn(),
    gmailGet: vi.fn(),
    googleSend: vi.fn(),
    graphCalls: [] as Array<{ method: string; path: string; body: unknown }>,
    graphGet: vi.fn(),
    graphMiddleware: [] as Array<{ path: string; maxRetries: number }>,
  })
)

vi.mock('../config/database', () => ({ getDatabase: () => db }))
vi.mock('../lib/auth', () => ({ getSupabaseServiceClient: vi.fn() }))
vi.mock('./IntegrationAccountService', () => ({
  integrationAccountService: integration,
}))
vi.mock('googleapis', () => ({
  google: {
    auth: {
      OAuth2: class {
        setCredentials = vi.fn()
      },
    },
    gmail: vi.fn(() => ({
      users: { drafts: { create: gmailCreate, delete: gmailDelete }, messages: { send: googleSend, get: gmailGet } },
    })),
  },
}))
vi.mock('@microsoft/microsoft-graph-client', () => ({
  RetryHandlerOptions: class {
    constructor(
      readonly delay: number,
      readonly maxRetries: number
    ) {}
  },
  Client: {
    initWithMiddleware: vi.fn(() => ({
      api: (path: string) => {
        const request = {
          select: () => request,
          get: () => graphGet(path),
          delete: async () => { graphCalls.push({ method: 'DELETE', path, body: undefined }) },
          middlewareOptions: (options: Array<{ maxRetries: number }>) => {
            graphMiddleware.push({ path, maxRetries: options[0]!.maxRetries })
            return request
          },
          post: async (body: unknown) => {
            graphCalls.push({ method: 'POST', path, body })
            return path.endsWith('/createReply')
              ? { id: 'graph-reply-draft', subject: 'AW: Hello' }
              : { id: 'graph-new-draft' }
          },
          patch: async (body: unknown) => {
            graphCalls.push({ method: 'PATCH', path, body })
            return {}
          },
        }
        return request
      },
    })),
  },
}))

import { simpleParser } from 'mailparser'
import { OutboundSendService, type DeleteMailboxDraftInput } from './OutboundSendService'

const approvedFixture = {
  initiated_by: 'human_click' as const, approval_hash: 'a'.repeat(64),
  draft_id: 'TEST draft', draft_version: 1, lease_owner: 'TEST lease', attempt_id: 'TEST attempt',
}

const microsoftReply = {
  sourceProvider: 'microsoft',
  providerMessageId: 'provider-message-id',
  providerThreadId: 'provider-thread-id',
  inReplyTo: '<parent@example.com>',
  references: ['<parent@example.com>'],
}

const googleReply = {
  sourceProvider: 'google',
  providerMessageId: 'gmail-message-id',
  providerThreadId: 'gmail-thread-id',
  inReplyTo: '<parent@example.com>',
  references: ['<parent@example.com>'],
}

const originalRaw = [
  'From: Max Muster <max@asmoe.example>',
  'To: owner@example.com',
  'Subject: Hello',
  'Date: Fri, 17 Oct 2026 08:15:00 +0000',
  'Message-ID: <parent@example.com>',
  'MIME-Version: 1.0',
  'Content-Type: multipart/related; boundary="rel"',
  '',
  '--rel',
  'Content-Type: multipart/alternative; boundary="alt"',
  '',
  '--alt',
  'Content-Type: text/plain; charset="UTF-8"',
  'Content-Transfer-Encoding: 8bit',
  '',
  'Liebe Grüße',
  '--alt',
  'Content-Type: text/html; charset="UTF-8"',
  '',
  '<p>Liebe Gr&uuml;&szlig;e</p><img src="cid:logo@asmoe" alt="ASMOE">',
  '--alt--',
  '--rel',
  'Content-Type: image/png; name="logo.png"',
  'Content-Transfer-Encoding: base64',
  'Content-ID: <logo@asmoe>',
  'Content-Disposition: inline; filename="logo.png"',
  '',
  Buffer.from('PNGDATA').toString('base64'),
  '--rel--',
  '',
].join('\r\n')

const draft = {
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
}

const account = {
  id: draft.source_account_id,
  account_email: 'owner@example.com',
  provider: 'google',
  enabled_products: { mail: true, contacts: false, calendar: false },
  capabilities: { mail: { send: true } },
}

function configuredService(reply: unknown = null, provider: 'google' | 'microsoft' = 'google') {
  const service = new OutboundSendService()
  integration.getActiveAccount.mockResolvedValue({ ...account, provider })
  integration.getMailDraftAccountReadiness.mockResolvedValue([
    { account: { id: account.id }, eligible: true, reason: null },
  ])
  const accessToken = vi.fn().mockResolvedValue('test-access-token')
  const replyContext = vi.fn().mockResolvedValue(reply)
  const buildMimeMessage = vi.fn().mockReturnValue('mime-message')
  Object.assign(service, { accessToken, replyContext, buildMimeMessage })
  return { service, accessToken, replyContext, buildMimeMessage }
}

describe('OutboundSendService mailbox draft transport', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    graphCalls.length = 0
    graphMiddleware.length = 0
  })

  const discardInput: DeleteMailboxDraftInput = {
    tenantId: 'tenant-id', userId: 'owner-id',
    draft: { provider: 'google', id: 'TEST/draft', account_id: account.id, account_email: account.account_email },
  }

  it('deletes only the stored Gmail draft ID in the scoped mailbox', async () => {
    const { service } = configuredService()

    await expect(service.deleteMailboxDraft(discardInput)).resolves.toBe('removed')
    expect(integration.getActiveAccount).toHaveBeenCalledWith('tenant-id', 'owner-id', 'google', account.id)
    expect(gmailDelete).toHaveBeenCalledWith({ userId: 'me', id: 'TEST/draft' }, { retry: false })
    expect(googleSend).not.toHaveBeenCalled()
  })

  it('treats a missing provider draft as already absent', async () => {
    const { service } = configuredService()
    gmailDelete.mockRejectedValueOnce({ response: { status: 404 } })

    await expect(service.deleteMailboxDraft(discardInput)).resolves.toBe('already_absent')
  })

  it('uses the Outlook Drafts folder and never deletes a non-draft message', async () => {
    const { service } = configuredService(null, 'microsoft')
    const input = { ...discardInput, draft: { ...discardInput.draft, provider: 'microsoft' as const } }
    graphGet.mockResolvedValueOnce({ isDraft: false }).mockResolvedValueOnce({ isDraft: true })

    await expect(service.deleteMailboxDraft(input)).resolves.toBe('already_absent')
    expect(graphCalls).toEqual([])
    await expect(service.deleteMailboxDraft(input)).resolves.toBe('removed')
    const path = '/me/mailFolders/drafts/messages/TEST%2Fdraft'
    expect(graphGet).toHaveBeenCalledWith(path)
    expect(graphCalls).toEqual([{ method: 'DELETE', path, body: undefined }])
  })

  it('never obtains credentials or deletes when the mailbox is outside owner scope', async () => {
    const { service, accessToken } = configuredService()
    integration.getActiveAccount.mockResolvedValueOnce(null)

    await expect(service.deleteMailboxDraft(discardInput)).rejects.toMatchObject({ code: 'SENDER_REAUTH_REQUIRED' })
    expect(accessToken).not.toHaveBeenCalled()
    expect(gmailDelete).not.toHaveBeenCalled()
  })

  it('uses Gmail drafts.create and never the Gmail send action', async () => {
    const { service, accessToken, buildMimeMessage } = configuredService()
    gmailCreate.mockResolvedValueOnce({ data: { id: 'gmail-draft-1' } })

    await expect(
      service.createMailboxDraft({
        tenantId: 'tenant-id',
        userId: 'owner-id',
        requestId: 'request-id',
        account: { id: account.id, provider: 'google' },
        draft: draft as any,
      })
    ).resolves.toEqual({ provider: 'google', id: 'gmail-draft-1' })

    expect(integration.getActiveAccount).toHaveBeenCalledWith(
      'tenant-id',
      'owner-id',
      'google',
      account.id
    )
    expect(accessToken).toHaveBeenCalledOnce()
    expect(buildMimeMessage).toHaveBeenCalledWith(expect.objectContaining({ attachments: [] }))
    expect(buildMimeMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ attemptKey: 'request-id' })
    )
    expect(gmailCreate).toHaveBeenCalledWith(
      { userId: 'me', requestBody: { message: { raw: 'bWltZS1tZXNzYWdl' } } },
      { retry: false }
    )
    expect(googleSend).not.toHaveBeenCalled()
  })

  it('creates a Microsoft message draft through /me/messages, never /sendMail', async () => {
    const { service } = configuredService(null, 'microsoft')

    await expect(
      service.createMailboxDraft({
        tenantId: 'tenant-id',
        userId: 'owner-id',
        requestId: 'request-id',
        account: { id: account.id, provider: 'microsoft' },
        draft: draft as any,
      })
    ).resolves.toEqual({ provider: 'microsoft', id: 'graph-new-draft' })

    expect(graphCalls).toHaveLength(1)
    expect(graphCalls[0]).toMatchObject({ method: 'POST', path: '/me/messages' })
    expect(graphCalls[0]?.body).toMatchObject({
      subject: 'Hello',
      toRecipients: [{ emailAddress: { address: 'recipient@example.com' } }],
    })
    expect(
      graphCalls.some((call) => call.path.includes('sendMail') || call.path.endsWith('/reply'))
    ).toBe(false)
    expect(graphMiddleware).toEqual([{ path: '/me/messages', maxRetries: 0 }])
  })

  it('creates a Microsoft reply draft whose quoted history createReply keeps untouched', async () => {
    const { service, replyContext } = configuredService(microsoftReply, 'microsoft')

    await expect(
      service.createMailboxDraft({
        tenantId: 'tenant-id',
        userId: 'owner-id',
        requestId: 'request-id',
        account: { id: account.id, provider: 'microsoft' },
        draft: {
          ...draft,
          body_text: 'Hallo\nzurueck <ok>',
          reply_message_id: '00000000-0000-4000-8000-000000000010',
        } as any,
      })
    ).resolves.toEqual({ provider: 'microsoft', id: 'graph-reply-draft' })

    expect(replyContext).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant_id: 'tenant-id',
        user_id: 'owner-id',
        source_account_id: account.id,
      })
    )
    // Same subject apart from the reply prefix: no PATCH at all, so the body is never rewritten.
    expect(graphCalls.map(({ method, path }) => [method, path])).toEqual([
      ['POST', '/me/messages/provider-message-id/createReply'],
    ])
    expect(graphCalls[0]?.body).toEqual({
      comment: 'Hallo<br>\r\nzurueck &lt;ok&gt;',
      message: {
        toRecipients: [{ emailAddress: { address: 'recipient@example.com' } }],
        ccRecipients: [],
        bccRecipients: [],
      },
    })
    expect(
      graphCalls.some((call) => call.path.endsWith('/reply') || call.path.endsWith('/sendMail'))
    ).toBe(false)
    expect(graphMiddleware).toEqual([
      { path: '/me/messages/provider-message-id/createReply', maxRetries: 0 },
    ])
  })

  it('patches only the subject of a Microsoft reply draft, never its body', async () => {
    const { service } = configuredService(microsoftReply, 'microsoft')

    await service.createMailboxDraft({
      tenantId: 'tenant-id',
      userId: 'owner-id',
      requestId: 'request-id',
      account: { id: account.id, provider: 'microsoft' },
      draft: {
        ...draft,
        subject: 'Neuer Betreff',
        body_html: '<html><body><p>SARA</p></body></html>',
        reply_message_id: '00000000-0000-4000-8000-000000000010',
      } as any,
    })

    expect(graphCalls[0]?.body).toMatchObject({ comment: '<p>SARA</p>' })
    expect(graphCalls[0]?.body).not.toHaveProperty('message.body')
    expect(graphCalls[1]).toEqual({
      method: 'PATCH',
      path: '/me/messages/graph-reply-draft',
      body: { subject: 'Neuer Betreff' },
    })
  })

  it('sanitizes outgoing Gmail quote HTML and retains original inline bytes', async () => {
    const { service } = configuredService(googleReply)
    // Use the real MIME builder for this case.
    Object.assign(service, {
      buildMimeMessage: OutboundSendService.prototype['buildMimeMessage' as never],
    })
    gmailGet.mockResolvedValueOnce({ data: { raw: Buffer.from(originalRaw).toString('base64url') } })
    gmailCreate.mockResolvedValueOnce({ data: { id: 'gmail-reply-draft' } })

    await expect(
      service.createMailboxDraft({
        tenantId: 'tenant-id',
        userId: 'owner-id',
        requestId: 'request-id',
        account: { id: account.id, provider: 'google' },
        draft: {
          ...draft,
          body_text: 'Danke!',
          reply_message_id: '00000000-0000-4000-8000-000000000010',
        } as any,
      })
    ).resolves.toEqual({ provider: 'google', id: 'gmail-reply-draft' })

    expect(gmailGet).toHaveBeenCalledWith({ userId: 'me', id: 'gmail-message-id', format: 'raw' })
    const request = gmailCreate.mock.calls[0]![0]
    expect(request.requestBody.message.threadId).toBe('gmail-thread-id')
    const mime = Buffer.from(request.requestBody.message.raw, 'base64url').toString('utf-8')
    expect(mime).toContain('In-Reply-To: <parent@example.com>')
    expect(mime).toContain('Content-Type: multipart/related;')
    expect(mime).toContain('Content-ID: <logo@asmoe>')
    expect(mime).toContain('Content-Disposition: inline; filename="logo.png"')

    const parsed = await simpleParser(Buffer.from(mime), { keepCidLinks: true })
    expect(parsed.html).toContain('Danke!')
    expect(parsed.html).toContain('<blockquote>')
    expect(parsed.html).toContain('<p>Liebe Grüße</p>')
    expect(parsed.html).not.toMatch(/<img|class=|onerror=/)
    expect(parsed.html).toContain('schrieb Max Muster &lt;max@asmoe.example&gt;:')
    expect(parsed.text).toContain('Danke!')
    expect(parsed.text).toContain('> Liebe Grüße')
    const logo = parsed.attachments.find((part) => part.cid === 'logo@asmoe')
    expect(logo?.related).toBe(true)
    expect(logo?.content.equals(Buffer.from('PNGDATA'))).toBe(true)
  })

  it('refuses a Gmail reply draft without history when the original cannot be loaded', async () => {
    const { service } = configuredService(googleReply)
    gmailGet.mockRejectedValueOnce(Object.assign(new Error('Not Found'), { code: 404 }))

    await expect(
      service.createMailboxDraft({
        tenantId: 'tenant-id',
        userId: 'owner-id',
        requestId: 'request-id',
        account: { id: account.id, provider: 'google' },
        draft: { ...draft, reply_message_id: '00000000-0000-4000-8000-000000000010' } as any,
      })
    ).rejects.toMatchObject({ code: 'REPLY_TARGET_UNAVAILABLE', retryable: false })
    expect(gmailCreate).not.toHaveBeenCalled()
  })

  it('sends a Microsoft reply with comment, never message.body', async () => {
    const service = new OutboundSendService()
    Object.assign(service, {
      getAccountRecord: vi.fn().mockResolvedValue({ ...account, provider: 'microsoft' }),
      assertSender: vi.fn(),
      accessToken: vi.fn().mockResolvedValue('test-access-token'),
      replyContext: vi.fn().mockResolvedValue(microsoftReply),
      resolveAttachmentPayloads: vi.fn().mockResolvedValue([]),
    })

    await (service as any).sendViaMicrosoft({
      ...approvedFixture,
      id: '00000000-0000-4000-8000-000000000020',
      attempt_count: 1,
      request_id: 'request-id',
      tenant_id: 'tenant-id',
      user_id: 'owner-id',
      source_account_id: account.id,
      reply_message_id: '00000000-0000-4000-8000-000000000010',
      from_addr: { email: 'owner@example.com' },
      to_addrs: [{ email: 'recipient@example.com' }],
      cc_addrs: [],
      bcc_addrs: [],
      subject: 'AW: Hello',
      body_text: 'Antwort',
      body_html: null,
      attachments: [],
    })

    expect(graphCalls).toHaveLength(1)
    expect(graphCalls[0]?.path).toBe('/me/messages/provider-message-id/reply')
    expect(graphCalls[0]?.body).toMatchObject({ comment: 'Antwort' })
    expect(graphCalls[0]?.body).not.toHaveProperty('message.body')
  })

  it('denies missing draft capability and attachments before provider egress', async () => {
    const { service } = configuredService()
    integration.getMailDraftAccountReadiness.mockResolvedValueOnce([
      {
        account: { id: account.id },
        eligible: false,
        reason: 'MAIL_DRAFT_PERMISSION_REQUIRED',
      },
    ])

    await expect(
      service.createMailboxDraft({
        tenantId: 'tenant-id',
        userId: 'owner-id',
        requestId: 'request-id',
        account: { id: account.id, provider: 'google' },
        draft: draft as any,
      })
    ).rejects.toMatchObject({ code: 'SENDER_NOT_PERMITTED' })
    expect(gmailCreate).not.toHaveBeenCalled()

    await expect(
      service.createMailboxDraft({
        tenantId: 'tenant-id',
        userId: 'owner-id',
        requestId: 'request-id',
        account: { id: account.id, provider: 'google' },
        draft: { ...draft, attachments: [{ asset_id: account.id, version: 1 }] } as any,
      })
    ).rejects.toMatchObject({ code: 'ATTACHMENT_UNAVAILABLE' })
    expect(gmailCreate).not.toHaveBeenCalled()
  })

  it('uses draft readiness rather than send or mail-sync flags', async () => {
    const { service } = configuredService()
    integration.getActiveAccount.mockResolvedValueOnce({
      ...account,
      enabled_products: { mail: false, contacts: false, calendar: true },
      capabilities: { mail: { send: false, draft: false } },
    })
    integration.getMailDraftAccountReadiness.mockResolvedValueOnce([
      { account: { id: account.id }, eligible: true, reason: null },
    ])
    gmailCreate.mockResolvedValueOnce({ data: { id: 'gmail-draft-only' } })

    await expect(
      service.createMailboxDraft({
        tenantId: 'tenant-id',
        userId: 'owner-id',
        requestId: 'request-id',
        account: { id: account.id, provider: 'google' },
        draft: draft as any,
      })
    ).resolves.toEqual({ provider: 'google', id: 'gmail-draft-only' })
    expect(gmailCreate).toHaveBeenCalledOnce()
  })
})

describe('OutboundSendService Unicode wire encoding', () => {
  const subject = 'Prüfung Größe Äpfel ß €'
  const body = 'Grüße, Öl und Äpfel – Größe ß € 😀'
  const from = { email: 'owner@example.com', name: 'Jörg Größe' }
  const to = [{ email: 'recipient@example.com', name: 'Änne Müller' }]
  const row = {
    ...approvedFixture,
    id: '00000000-0000-4000-8000-000000000020', request_id: 'unicode-request',
    attempt_count: 1, tenant_id: 'tenant-id', user_id: 'owner-id', provider: 'google',
    source_account_id: account.id, reply_message_id: null, from_addr: from, to_addrs: to,
    cc_addrs: [{ email: 'cc@example.com', name: 'Österreich' }],
    bcc_addrs: [{ email: 'bcc@example.com', name: 'Größe ß' }],
    subject, body_text: body, body_html: `<p>${body}</p>`, attachments: [],
  }
  beforeEach(() => { vi.clearAllMocks(); graphCalls.length = 0; graphMiddleware.length = 0 })
  function sender(provider: 'google' | 'microsoft', attachments: unknown[] = []) {
    const service = new OutboundSendService()
    Object.assign(service, {
      getAccountRecord: vi.fn().mockResolvedValue({ ...account, provider }),
      accessToken: vi.fn().mockResolvedValue('test-access-token'),
      replyContext: vi.fn().mockResolvedValue(null),
      resolveAttachmentPayloads: vi.fn().mockResolvedValue(attachments),
    })
    return service as any
  }
  it('round-trips the required subject, display names, UTF-8 bodies and filename through Gmail raw', async () => {
    googleSend.mockResolvedValueOnce({ data: { id: 'unicode-message' } })
    const filename = 'Prüfung Größe Äpfel ß €.txt'
    const bytes = Buffer.from([0, 255, 127, 42])
    await sender('google', [{ filename, mime: 'application/octet-stream', bytes }]).sendViaGoogle(row)
    const request = googleSend.mock.calls[0]![0]
    const wire = Buffer.from(request.requestBody.raw, 'base64url')
    const mime = wire.toString('utf8')
    expect(mime).toContain('Subject: =?UTF-8?B?')
    expect(mime).not.toMatch(/[^\x00-\x7f]/)
    expect(mime).not.toContain('Content-Transfer-Encoding: 7bit')
    const parsed = await simpleParser(wire)
    expect(parsed.subject).toBe(subject)
    expect(parsed.from?.value[0]?.name).toBe(from.name)
    expect((parsed.to as any).value[0].name).toBe(to[0]!.name)
    expect((parsed.cc as any).value[0].name).toBe('Österreich')
    expect((parsed.bcc as any).value[0].name).toBe('Größe ß')
    expect(parsed.text?.trimEnd()).toBe(body)
    expect(parsed.html).toBe(`<p>${body}</p>`)
    expect(parsed.attachments[0]?.filename).toBe(filename)
    expect(parsed.attachments[0]?.content.equals(bytes)).toBe(true)
  })
  it('folds long Unicode headers without splitting characters and retains quoted history and inline bytes', async () => {
    const longSubject = `${subject} 😀 日本語 `.repeat(30).trim()
    const filename = 'Äpfel Größe € '.repeat(12) + '.png'
    const bytes = Buffer.from('original-inline-bytes')
    const original = '<p>Ungekürzte Grüße ß € 😀</p><img src="cid:original">'
    const mime = (new OutboundSendService() as any).buildMimeMessage({
      from, to, cc: [], bcc: [], subject: longSubject, bodyText: body, bodyHtml: null,
      attachments: [], inReplyTo: '<parent@example.com>', references: ['<older@example.com>', '<parent@example.com>'],
      quoted: { attribution: 'Am Montag schrieb Jörg:', html: original, text: 'Ungekürzte Grüße ß € 😀',
        related: [{ contentId: 'original', mime: 'image/png', filename, bytes }] },
    })
    const words = mime.match(/=\?UTF-8\?B\?[^?]+\?=/g) || []
    expect(words.length).toBeGreaterThan(1)
    for (const word of words) {
      expect(Buffer.byteLength(word)).toBeLessThanOrEqual(75)
      expect(Buffer.from(word.slice(10, -2), 'base64').toString('utf8')).not.toContain('\uFFFD')
    }
    expect(mime).not.toMatch(/[^\x00-\x7f]/)
    const parsed = await simpleParser(Buffer.from(mime), { keepCidLinks: true })
    expect(parsed.subject).toBe(longSubject)
    expect(parsed.inReplyTo).toBe('<parent@example.com>')
    expect(parsed.references).toEqual(['<older@example.com>', '<parent@example.com>'])
    expect(parsed.html).toContain('<p>Ungekürzte Grüße ß € 😀</p>')
    expect(parsed.html).not.toContain('<img')
    expect(parsed.text).toContain('> Ungekürzte Grüße ß € 😀')
    const inline = parsed.attachments.find(part => part.cid === 'original')
    expect(inline?.filename).toBe(filename)
    expect(inline?.content.equals(bytes)).toBe(true)
  })
  it('keeps the same subject, names and body as Unicode JSON on the Microsoft send path', async () => {
    await sender('microsoft').sendViaMicrosoft({ ...row, provider: 'microsoft' })
    expect(graphCalls).toHaveLength(1)
    expect(graphCalls[0]?.path).toBe('/me/sendMail')
    expect(graphCalls[0]?.body).toMatchObject({ saveToSentItems: true, message: {
      subject, from: { emailAddress: { name: from.name } },
      toRecipients: [{ emailAddress: { address: to[0]!.email, name: to[0]!.name } }],
      body: { contentType: 'HTML', content: `<p>${body}</p>` },
    } })
  })
})
