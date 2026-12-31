import { describe, expect, it } from 'vitest'

import { createRecordingKysely, type RecordedQuery } from '../../tests/recording-kysely'
import {
  PreparedSourceChainService,
  SourceChainMailboxScopeError,
} from './PreparedSourceChainService'

const tenantId = '11111111-1111-4111-8111-111111111111'
const actor = '22222222-2222-4222-8222-222222222222'
const ownedAccount = '33333333-3333-4333-8333-333333333333'
const messageId = '44444444-4444-4444-8444-444444444444'
const attachmentId = '55555555-5555-4555-8555-555555555555'
const foreignAttachmentId = '66666666-6666-4666-8666-666666666666'
const assetId = '77777777-7777-4777-8777-777777777777'
const versionId = '88888888-8888-4888-8888-888888888888'

const messageRow = {
  id: messageId,
  internet_message_id: '<owned@example.test>',
  message_id_header: '<owned@example.test>',
  subject_normalized: 'contract',
  from_email_norm: 'sender@example.test',
  to_emails_norm: ['recipient@example.test'],
  cc_emails_norm: [],
  body_hash: 'body-hash',
  direction: 'inbound',
  sent_at: null,
  received_at: new Date('2026-09-20T10:00:00.000Z'),
  ingested_at: new Date('2026-09-20T10:01:00.000Z'),
  updated_at: new Date('2026-09-20T10:01:00.000Z'),
}

interface MailFixture {
  accounts?: string[]
  ownsMessage?: boolean
  ownedAttachmentParents?: string[]
  /** What the mail-attachment asset access statement answers. */
  assetReadable?: boolean
}

/** Answers each compiled statement by what it reads, and records every statement issued. */
function recordingService(fixture: MailFixture = {}) {
  let recorded: RecordedQuery[] = []
  const { db, queries } = createRecordingKysely((index) => {
    const statement = recorded[index]!.sql
    if (statement.includes('to_regclass')) return [{ ready: false }]
    if (statement.includes('mail_attachment.asset_id')) {
      return [{ readable: fixture.assetReadable ?? true }]
    }
    if (statement.includes('"integration_account"')) {
      return (fixture.accounts ?? [ownedAccount]).map((id) => ({ id }))
    }
    if (statement.includes('from "object_ref"')) return []
    if (statement.includes('from "email_attachment_source"')) return []
    if (statement.includes('from "email_attachment"')) {
      if (statement.includes('"email_message_id" =')) return [{ id: attachmentId }]
      if (statement.includes(' id = ANY(ARRAY[')) {
        return (fixture.ownedAttachmentParents ?? []).map((id) => ({ id }))
      }
      return [
        {
          id: attachmentId,
          email_message_id: messageId,
          filename: 'contract.pdf',
          mime_type: 'application/pdf',
          size_bytes: 100,
          asset_id: null,
          asset_version_id: null,
          dam_ingest_status: 'pending',
          source_provider: 'imap',
          source_account_id: ownedAccount,
          updated_at: messageRow.updated_at,
        },
      ]
    }
    if (statement.includes('from "email_message"')) {
      if (statement.includes('"id" !=')) return []
      if (statement.includes('"internet_message_id"')) return [messageRow]
      return fixture.ownsMessage === false ? [] : [{ id: messageId }]
    }
    if (statement.includes('from "assets"')) {
      return [
        {
          id: assetId,
          no_ai_usage: false,
          status: 'active',
          current_version: 1,
          updated_at: messageRow.updated_at,
        },
      ]
    }
    if (statement.includes('from "asset_versions"')) {
      return statement.includes('inner join "assets"')
        ? [{ asset_version_id: versionId, asset_id: assetId, no_ai_usage: false }]
        : []
    }
    if (statement.includes('from "asset_sources"')) {
      return [attachmentId, foreignAttachmentId].map((id) => ({
        source_provider: 'imap',
        source_account_id: ownedAccount,
        source_object_id: `provider-${id}`,
        source_parent_type: 'email_attachment',
        source_parent_id: id,
      }))
    }
    throw new Error(`Unexpected statement: ${statement}`)
  })
  recorded = queries
  return { service: new PreparedSourceChainService(db as never), queries, db }
}

function mailStatements(queries: readonly RecordedQuery[]): RecordedQuery[] {
  return queries.filter(
    (query) =>
      query.sql.includes('from "email_message"') || query.sql.includes('from "email_attachment"')
  )
}

describe('PreparedSourceChainService mailbox owner scope', () => {
  it("scopes the root, attachments and mirror candidates to the acting user's own mailboxes", async () => {
    const { service, queries, db } = recordingService()
    try {
      const trace = await service.trace({
        tenantId,
        userId: actor,
        startRef: `email_message:${messageId}`,
      })

      expect(trace?.edges.map((edge) => edge.to_ref)).toContain(`email_attachment:${attachmentId}`)
      expect(queries[0]!.sql).toContain('from "integration_account"')
      expect(queries[0]!.sql).toContain('"status" = $')
      expect(queries[0]!.parameters).toEqual([tenantId, actor, 'active'])
      const mail = mailStatements(queries)
      // Ownership probe, root metadata, mirror candidates, attachment list, attachment row.
      expect(mail).toHaveLength(5)
      for (const query of mail) {
        expect(query.sql).toMatch(/"email_(message|attachment)"\."user_id" = \$\d+::uuid/)
        expect(query.sql).toMatch(
          /"email_(message|attachment)"\."source_account_id" = ANY\(ARRAY\[\$\d+\]::uuid\[\]\)/
        )
        expect(query.parameters).toEqual(expect.arrayContaining([tenantId, actor, ownedAccount]))
      }
      const mirrorCandidates = mail.find((query) => query.sql.includes('"id" !='))
      expect(mirrorCandidates?.sql).toContain('"internet_message_id" =')
      expect(mirrorCandidates?.sql).toContain('"email_message"."user_id" =')
    } finally {
      await db.destroy()
    }
  })

  it("answers a message in another member's mailbox exactly like a missing one", async () => {
    const { service, queries, db } = recordingService({ ownsMessage: false })
    try {
      await expect(
        service.trace({ tenantId, userId: actor, startRef: `email_message:${messageId}` })
      ).resolves.toBeNull()
      // Only the mailbox lookup and the ownership probe ran; no message metadata was read.
      expect(queries).toHaveLength(2)
      expect(mailStatements(queries)).toHaveLength(1)
      expect(mailStatements(queries)[0]!.sql).toContain('"email_message"."user_id" =')
    } finally {
      await db.destroy()
    }
  })

  it('reads no mail for an acting user without an active mailbox and refuses as insufficient', async () => {
    const { service, queries, db } = recordingService({ accounts: [] })
    try {
      await expect(
        service.trace({ tenantId, userId: actor, startRef: `email_message:${messageId}` })
      ).rejects.toMatchObject({
        name: 'SourceChainMailboxScopeError',
        reason: 'no_active_mailbox',
      })
      expect(queries).toHaveLength(1)
      expect(queries[0]!.sql).toContain('integration_account')
    } finally {
      await db.destroy()
    }
  })

  it.each([
    ['no acting user', null],
    ['a malformed acting user', 'not-a-user'],
  ])('refuses a mail ref with %s before any statement', async (_label, userId) => {
    const { service, queries, db } = recordingService()
    try {
      const refusal = service.trace({
        tenantId,
        userId,
        startRef: `email_attachment:${attachmentId}`,
      })
      await expect(refusal).rejects.toBeInstanceOf(SourceChainMailboxScopeError)
      await expect(refusal).rejects.toMatchObject({ reason: 'no_acting_user' })
      expect(queries).toHaveLength(0)
    } finally {
      await db.destroy()
    }
  })

  it('traces an asset without an acting user and withholds its email-attachment provenance', async () => {
    const { service, queries, db } = recordingService()
    try {
      const trace = await service.trace({ tenantId, userId: null, startRef: `asset:${assetId}` })

      expect(trace).toMatchObject({ root_ref: `asset:${assetId}`, status: 'active' })
      expect(mailStatements(queries)).toHaveLength(0)
      expect(queries.some((query) => query.sql.includes('integration_account'))).toBe(false)
      expect(JSON.stringify(trace?.edges)).not.toContain('email_attachment:')
      expect(trace?.limitations).toContain(
        "Email-attachment provenance outside the acting user's own mailboxes was not read for this trace."
      )
    } finally {
      await db.destroy()
    }
  })

  it("keeps only the asset's email-attachment provenance that lies in the actor's own mailboxes", async () => {
    const { service, queries, db } = recordingService({ ownedAttachmentParents: [attachmentId] })
    try {
      const trace = await service.trace({ tenantId, userId: actor, startRef: `asset:${assetId}` })

      const provenance = trace?.edges.filter(
        (edge) => edge.edge_type === 'asset_to_email_attachment_source'
      )
      expect(provenance?.map((edge) => edge.to_ref)).toEqual([`email_attachment:${attachmentId}`])
      const probe = mailStatements(queries)
      expect(probe).toHaveLength(1)
      expect(probe[0]!.sql).toContain('"email_attachment"."user_id" =')
      expect(probe[0]!.parameters).toEqual(
        expect.arrayContaining([attachmentId, foreignAttachmentId, actor, ownedAccount])
      )
      expect(trace?.limitations).toContain(
        "Email-attachment provenance outside the acting user's own mailboxes was not read for this trace."
      )
    } finally {
      await db.destroy()
    }
  })

  function assetAccessStatements(queries: readonly RecordedQuery[]): RecordedQuery[] {
    return queries.filter((query) => query.sql.includes('mail_attachment.asset_id'))
  }

  it.each([
    ['asset', `asset:${assetId}`],
    ['asset version', `asset_version:${versionId}`],
  ])(
    "answers another member's mail-attachment %s exactly like a missing one",
    async (_label, startRef) => {
      const { service, queries, db } = recordingService({ assetReadable: false })
      try {
        await expect(service.trace({ tenantId, userId: actor, startRef })).resolves.toBeNull()
        const access = assetAccessStatements(queries)
        expect(access).toHaveLength(1)
        expect(access[0]!.sql).toContain('mail_attachment.tenant_id = $')
        // Correlated per asset: the candidate id is bound into every provenance arm.
        expect(access[0]!.sql).toMatch(/mail_attachment\.asset_id = \$\d+::uuid/)
        expect(access[0]!.sql).toMatch(/owned_attachment\.asset_id = \$\d+::uuid/)
        expect(access[0]!.sql).toContain('ON owned_message.id = owned_attachment.email_message_id')
        expect(access[0]!.sql).not.toContain('asset_id IS NOT NULL')
        expect(access[0]!.sql).toContain(
          "source_parent_type IN ('email_message', 'email_attachment')"
        )
        expect(access[0]!.sql).toContain('owned_message.user_id = $')
        expect(access[0]!.sql).toContain('COALESCE(')
        expect(access[0]!.parameters).toEqual(
          expect.arrayContaining([assetId, tenantId, actor, ownedAccount])
        )
        // Nothing below the root was read.
        expect(queries.some((query) => query.sql.includes('from "asset_sources"'))).toBe(false)
      } finally {
        await db.destroy()
      }
    }
  )

  it('treats a mail-attachment asset as unreadable without an acting user', async () => {
    const { service, queries, db } = recordingService({ assetReadable: false })
    try {
      await expect(
        service.trace({ tenantId, userId: null, startRef: `asset:${assetId}` })
      ).resolves.toBeNull()
      const access = assetAccessStatements(queries)
      expect(access).toHaveLength(1)
      expect(access[0]!.sql).not.toContain('owned_message')
    } finally {
      await db.destroy()
    }
  })
})
