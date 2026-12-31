import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Kysely, sql } from 'kysely'
import type { Database } from '../../../config/database'
import { executeCanonicalAgentToolBrokerTool } from '../../../ai-employees/canonical/tools/executor/toolBrokerTools'
import { CapabilityGraphSnapshotService } from '../../../toolbroker/capabilities/CapabilityGraphSnapshotService'
import { ToolBrokerRolloutService } from '../../../toolbroker/rollout/ToolBrokerRolloutService'
import { ToolBrokerService } from '../../../toolbroker/ToolBrokerService'
import { executeCanonicalAgentTool } from '../../../ai-employees/canonical/tools/executor'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../../heartbeat/test-fixtures'

const tenantId = id()
const userId = id()
const agentId = id()
const senderAccountId = id()
const mirrorAccountId = id()
const heartbeatInstanceId = `evidence-research-test-${id()}`

let db: Kysely<Database>

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value)}::jsonb`
}

async function cleanupEvidenceRows() {
  await db
    .deleteFrom('runtime_instance_heartbeat')
    .where('instance_id', '=', heartbeatInstanceId)
    .execute()
  await db.deleteFrom('asset_processing_jobs').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('email_attachment').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('email_message').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('email_thread').where('tenant_id', '=', tenantId).execute()
  await sql`
    DELETE FROM asset_text at
    USING asset_versions av, assets a
    WHERE at.asset_version_id = av.id
      AND av.asset_id = a.id
      AND a.tenant_id = ${tenantId}
  `.execute(db)
  await sql`
    DELETE FROM asset_versions av
    USING assets a
    WHERE av.asset_id = a.id
      AND a.tenant_id = ${tenantId}
  `.execute(db)
  await db.deleteFrom('assets').where('tenant_id', '=', tenantId).execute()
}

async function setAssetExtractHeartbeat(
  enabled: boolean,
  options: { advertiseQueue?: boolean } = {}
) {
  await db
    .deleteFrom('runtime_instance_heartbeat')
    .where('instance_id', '=', heartbeatInstanceId)
    .execute()

  const now = new Date('2999-01-01T00:00:00.000Z')
  await db
    .insertInto('runtime_instance_heartbeat')
    .values({
      id: id(),
      instance_id: heartbeatInstanceId,
      runtime_role: 'core_worker',
      process_name: 'evidence-research-tool-test-worker',
      hostname: 'test',
      pid: 1,
      started_at: now,
      last_seen_at: now,
      status: 'running',
      heartbeat_enabled: true,
      queues: enabled || options.advertiseQueue ? ['queue.heartbeat.asset_extract'] : [],
      config: jsonb({
        heartbeat_asset_extract_enabled: enabled,
        heartbeat_enabled_lanes: enabled ? ['asset.extract'] : [],
      }),
      last_error_class: null,
      last_error_message_safe: null,
      stopped_at: null,
      created_at: now,
      updated_at: now,
    } as any)
    .execute()
}

async function seedBase() {
  await ensureTenant(db, tenantId)
  const accounts = [
    {
      id: senderAccountId,
      provider: 'imap',
      account_email: 'sender@example.test',
      account_label: 'Sender Mailbox',
      provider_account_id: `sender-${senderAccountId.slice(0, 8)}`,
    },
    {
      id: mirrorAccountId,
      provider: 'google',
      account_email: 'archive@example.test',
      account_label: 'Archive Mailbox',
      provider_account_id: `archive-${mirrorAccountId.slice(0, 8)}`,
    },
  ]

  for (const account of accounts) {
    await db
      .insertInto('integration_account')
      .values({
        id: account.id,
        tenant_id: tenantId,
        user_id: userId,
        provider: account.provider,
        account_email: account.account_email,
        account_label: account.account_label,
        provider_account_id: account.provider_account_id,
        status: 'active',
        enabled_products: jsonb({ mail: true }),
        capabilities: jsonb({ mail: true }),
        delta_cursor: jsonb({}),
        heartbeat_sync_enabled: true,
        next_sync_at: new Date(Date.now() - 60_000),
        next_retry_at: null,
        processing_attempts: 0,
        created_at: new Date(),
        updated_at: new Date(),
      } as any)
      .onConflict((oc) =>
        oc.column('id').doUpdateSet({
          account_email: account.account_email,
          account_label: account.account_label,
          status: 'active',
          updated_at: new Date(),
        } as any)
      )
      .execute()
  }
}

async function runEvidence(payload: Record<string, unknown>, progress?: (event: any) => void) {
  const raw = await executeCanonicalAgentTool(
    {
      tenantId,
      userId,
      agentId,
      toolName: 'evidence_research_start' as any,
      payload,
      progress,
    },
    db as any
  )
  return JSON.parse(raw)
}

async function seedAsset(options: {
  filename: string
  mime: string
  readableText?: boolean
  documentText?: string
}) {
  const now = new Date('2023-03-16T15:23:00.000Z')
  const assetId = id()
  const assetVersionId = id()
  const documentText =
    options.documentText ??
    [
      'Consulting agreement for Example Industries GmbH',
      'Auftragsbestätigung zum Angebot Nr. 2023/266',
      'The buyer confirms that the offer was received and read.',
      'Signature line: place, date, legally binding signature.',
    ].join('\n')

  await db
    .insertInto('assets')
    .values({
      id: assetId,
      tenant_id: tenantId,
      owner_id: userId,
      title: options.filename,
      description: 'Evidence research fixture',
      original_filename: options.filename,
      mime: options.mime,
      size_bytes: 2048,
      read_only: false,
      no_ai_usage: false,
      current_version: 1,
      status: 'ready',
      created_at: now,
      updated_at: now,
    } as any)
    .execute()

  await db
    .insertInto('asset_versions')
    .values({
      id: assetVersionId,
      asset_id: assetId,
      version_number: 1,
      storage_bucket: 'assets',
      storage_path: `tests/evidence-${assetId}`,
      filename: options.filename,
      mime: options.mime,
      size_bytes: 2048,
      checksum: null,
      metadata: jsonb({ source: 'test' }),
      status: 'ready',
      created_by: userId,
      created_at: now,
      updated_at: now,
    } as any)
    .execute()

  if (options.readableText !== false) {
    await db
      .insertInto('asset_text')
      .values({
        asset_version_id: assetVersionId,
        text_plain: documentText,
        text_source: options.mime === 'application/pdf' ? 'pdf_native' : 'txt',
        confidence: 0.98,
        created_at: now,
        updated_at: now,
      } as any)
      .execute()
  }

  return { assetId, assetVersionId }
}

async function seedThread(input: {
  threadId: string
  accountId: string
  provider: string
  subjectNorm?: string
  date?: Date
}) {
  const now = input.date ?? new Date('2023-03-16T15:23:00.000Z')
  await db
    .insertInto('email_thread')
    .values({
      id: input.threadId,
      tenant_id: tenantId,
      user_id: userId,
      source_provider: input.provider,
      source_account_id: input.accountId,
      source_object_id: `thread-${input.threadId}`,
      subject_norm: input.subjectNorm ?? 'please see the attachment',
      last_message_at: now,
      message_count: 1,
      source_etag: null,
      source_last_modified_at: null,
      raw: jsonb({}),
      created_at: now,
      updated_at: now,
    } as any)
    .execute()
}

async function seedMessage(input: {
  messageId: string
  threadId: string
  accountId: string
  provider: string
  direction: 'inbound' | 'outbound'
  hasAttachments: boolean
  sourceObjectId: string
  internetMessageId: string
  subject?: string
  body?: string
  date?: Date
  toAddrs?: Array<{ email: string; name?: string | null }>
  ccAddrs?: Array<{ email: string; name?: string | null }>
}) {
  const now = input.date ?? new Date('2023-03-16T15:23:00.000Z')
  const subject = input.subject ?? 'Please see the attachment'
  const body =
    input.body ?? 'Dear buyer, please see the attached consulting agreement for the project.'

  await db
    .insertInto('email_message')
    .values({
      id: input.messageId,
      tenant_id: tenantId,
      user_id: userId,
      thread_id: input.threadId,
      source_provider: input.provider,
      source_account_id: input.accountId,
      source_object_id: input.sourceObjectId,
      internet_message_id: input.internetMessageId,
      message_id_header: input.internetMessageId,
      from_addr: jsonb({ email: 'sender@example.test', name: 'Sender Person' }),
      from_email_norm: 'sender@example.test',
      from_name: 'Sender Person',
      to_addrs: jsonb(input.toAddrs ?? [{ email: 'buyer@example.test', name: 'Buyer Person' }]),
      cc_addrs: jsonb(
        input.ccAddrs ?? [
          { email: 'counsel@example.test', name: 'Counsel Person' },
          { email: 'advisor@example.test', name: 'Advisor Person' },
        ]
      ),
      bcc_addrs: jsonb([]),
      reply_to_addrs: jsonb([]),
      subject,
      snippet: body,
      body_text: body,
      body_clean_text: body,
      body_html: null,
      sent_at: now,
      received_at: now,
      direction: input.direction,
      has_attachments: input.hasAttachments,
      flags: jsonb({}),
      raw_headers: jsonb({}),
      raw: jsonb({}),
      ingested_at: now,
      updated_at: now,
    } as any)
    .execute()
}

async function seedAttachment(input: {
  attachmentId: string
  messageId: string
  accountId: string
  provider: string
  filename: string
  mime: string
  assetId: string | null
  assetVersionId: string | null
  date?: Date
}) {
  const now = input.date ?? new Date('2023-03-16T15:23:00.000Z')
  await db
    .insertInto('email_attachment')
    .values({
      id: input.attachmentId,
      tenant_id: tenantId,
      user_id: userId,
      email_message_id: input.messageId,
      source_provider: input.provider,
      source_account_id: input.accountId,
      source_object_id: `attachment-${input.attachmentId}`,
      filename: input.filename,
      mime_type: input.mime,
      size_bytes: 2048,
      asset_id: input.assetId,
      asset_version_id: input.assetVersionId,
      dam_ingest_status: input.assetId ? 'ready' : 'pending',
      dam_error: null,
      is_inline: false,
      content_id: null,
      disposition: 'attachment',
      provider_part_id: null,
      source_etag: null,
      source_last_modified_at: null,
      raw: jsonb({}),
      created_at: now,
      ingested_at: now,
      updated_at: now,
    } as any)
    .execute()
}

async function seedReadablePdfMail(
  options: { readableText?: boolean; documentText?: string; filename?: string } = {}
) {
  const ids = {
    threadId: id(),
    messageId: id(),
    attachmentId: id(),
  }
  const filename = options.filename ?? 'Consulting Agreement 2023-03-16.pdf'
  const asset = await seedAsset({
    filename,
    mime: 'application/pdf',
    readableText: options.readableText,
    documentText: options.documentText,
  })

  await seedThread({
    threadId: ids.threadId,
    accountId: senderAccountId,
    provider: 'imap',
  })
  await seedMessage({
    messageId: ids.messageId,
    threadId: ids.threadId,
    accountId: senderAccountId,
    provider: 'imap',
    direction: 'outbound',
    hasAttachments: true,
    sourceObjectId: `message-${ids.messageId}`,
    internetMessageId: `<fixture-${ids.messageId}@example.test>`,
    body: 'Dear buyer, attached is the Example Industries consulting agreement including the Auftragsbestätigung.',
  })
  await seedAttachment({
    attachmentId: ids.attachmentId,
    messageId: ids.messageId,
    accountId: senderAccountId,
    provider: 'imap',
    filename,
    mime: 'application/pdf',
    assetId: asset.assetId,
    assetVersionId: asset.assetVersionId,
  })

  return { ...ids, ...asset }
}

async function seedMirroredOfficeMail() {
  const sharedSourceObjectId = `message-id:${id()}@example.test`
  const sharedInternetMessageId = `<${id()}@example.test>`
  const outbound = {
    threadId: id(),
    messageId: id(),
  }
  const mirror = {
    threadId: id(),
    messageId: id(),
    attachmentId: id(),
  }
  const asset = await seedAsset({
    filename: 'Consulting Agreement 2023-03-16.doc',
    mime: 'application/msword',
    readableText: false,
  })

  await seedThread({
    threadId: outbound.threadId,
    accountId: senderAccountId,
    provider: 'imap',
  })
  await seedMessage({
    messageId: outbound.messageId,
    threadId: outbound.threadId,
    accountId: senderAccountId,
    provider: 'imap',
    direction: 'outbound',
    hasAttachments: false,
    sourceObjectId: sharedSourceObjectId,
    internetMessageId: sharedInternetMessageId,
  })

  await seedThread({
    threadId: mirror.threadId,
    accountId: mirrorAccountId,
    provider: 'google',
  })
  await seedMessage({
    messageId: mirror.messageId,
    threadId: mirror.threadId,
    accountId: mirrorAccountId,
    provider: 'google',
    direction: 'inbound',
    hasAttachments: true,
    sourceObjectId: sharedSourceObjectId,
    internetMessageId: sharedInternetMessageId,
  })
  await seedAttachment({
    attachmentId: mirror.attachmentId,
    messageId: mirror.messageId,
    accountId: mirrorAccountId,
    provider: 'google',
    filename: 'Consulting Agreement 2023-03-16.doc',
    mime: 'application/msword',
    assetId: asset.assetId,
    assetVersionId: asset.assetVersionId,
  })

  return { outbound, mirror, ...asset }
}

beforeAll(async () => {
  db = createTestDb()
  await seedBase()
})

beforeEach(async () => {
  await cleanupEvidenceRows()
  await seedBase()
}, 20_000)

afterAll(async () => {
  await cleanupEvidenceRows()
  await cleanupTenant(db, tenantId)
  await db.destroy()
}, 30_000)

describe('evidence_research_start', () => {
  it('builds an evidence dossier from mail, recipients, attachment, and document text', async () => {
    const seeded = await seedReadablePdfMail({})
    const progress: any[] = []

    const result = await runEvidence(
      {
        question:
          'Verify the active agreement with Example Industries and the order confirmation in synced mail.',
        entities: [
          { kind: 'company', value: 'Example Industries', role: 'document_subject' },
          { kind: 'email_address', value: 'buyer@example.test', role: 'recipient' },
          { kind: 'person', value: 'Counsel Person', role: 'participant' },
          { kind: 'person', value: 'Advisor Person', role: 'participant' },
        ],
        must_terms: ['Auftragsbestätigung', 'Example Industries'],
        any_terms: ['Consulting Agreement', 'Buyer Person'],
        direction: 'outbound',
        limits: { max_messages: 10, max_assets: 5 },
      },
      (event) => progress.push(event)
    )

    expect(result.research.status).toBe('complete')
    expect(result.research.confidence).toBe('high')
    expect(result.evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'email_send', strength: 'strong' }),
        expect.objectContaining({ type: 'email_attachment', strength: 'strong' }),
        expect.objectContaining({
          type: 'document_text',
          text_excerpt: expect.stringContaining('Auftragsbestätigung'),
        }),
      ])
    )
    expect(result.people).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ email: 'buyer@example.test', role: 'recipient' }),
        expect.objectContaining({ email: 'counsel@example.test', role: 'cc' }),
        expect.objectContaining({ email: 'advisor@example.test', role: 'cc' }),
      ])
    )
    expect(result.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          filename: 'Consulting Agreement 2023-03-16.pdf',
          readable_for_ai: true,
          needs_extraction: false,
        }),
      ])
    )
    expect(result.report_markdown).toContain('Evidence Research Dossier')
    expect(result.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'asset',
          entity_type: 'asset',
          entity_id: seeded.assetId,
          url: `/dam?asset=${seeded.assetId}`,
          title: 'Document: Consulting Agreement 2023-03-16.pdf',
          evidence_ids: expect.arrayContaining([
            expect.stringMatching(/^ev_/),
            expect.stringMatching(/^ev_/),
          ]),
        }),
      ])
    )
    expect(
      result.sources.some(
        (source: any) => source.kind === 'email_attachment' && source.entity_id === seeded.assetId
      )
    ).toBe(false)
    expect(progress.map((event) => event.progressKey)).toEqual(
      expect.arrayContaining([
        'planning',
        'searching_email',
        'checking_recipients',
        'inspecting_attachments',
        'linking_mirrors',
        'reading_documents',
        'queueing_extraction',
        'building_dossier',
      ])
    )
  })

  it('surfaces a question document term beyond the configured text cap', async () => {
    const longPrefix = 'General background for Example Industries. '.repeat(140)
    await seedReadablePdfMail({
      documentText: [
        longPrefix,
        'Auftragsbest tigung zu Angebot Nr. 2023/266',
        'The buyer confirms that the offer was received and read.',
      ].join('\n'),
    })

    const result = await runEvidence({
      question:
        'Find the mail to buyer@example.test with Consulting Agreement 2023-03-16.pdf and verify the Auftragsbestätigung.',
      entities: [
        { kind: 'company', value: 'Example Industries', role: 'document_subject' },
        { kind: 'email_address', value: 'buyer@example.test', role: 'recipient' },
      ],
      any_terms: ['Consulting Agreement 2023-03-16.pdf', 'buyer@example.test'],
      direction: 'outbound',
      limits: { max_messages: 10, max_assets: 5, max_chars_per_asset: 2_000 },
    })

    expect(result.evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'document_text',
          text_excerpt: expect.stringContaining('Auftragsbest tigung zu Angebot Nr. 2023/266'),
        }),
      ])
    )
  })

  it('does not let recent broad participant matches bury older company evidence', async () => {
    const seeded = await seedReadablePdfMail({})

    for (let index = 0; index < 14; index += 1) {
      const threadId = id()
      const messageId = id()
      const date = new Date(`2026-05-${String(10 + index).padStart(2, '0')}T10:00:00.000Z`)
      await seedThread({
        threadId,
        accountId: senderAccountId,
        provider: 'imap',
        subjectNorm: `vertrag martin ${index}`,
        date,
      })
      await seedMessage({
        messageId,
        threadId,
        accountId: senderAccountId,
        provider: 'imap',
        direction: 'outbound',
        hasAttachments: false,
        sourceObjectId: `recent-noise-${messageId}`,
        internetMessageId: `<recent-noise-${messageId}@example.test>`,
        subject: `Vertrag Martin ${index}`,
        body: 'Recent Martin contract update that is unrelated to Example Industries or the requested order confirmation.',
        date,
      })
    }

    const result = await runEvidence({
      question:
        'Wann wurde der Vertrag und die Auftragsbestätigung mit Example Industries und Martin erstellt?',
      entities: [
        { kind: 'company', value: 'Example Industries', role: 'document_subject' },
        { kind: 'person', value: 'Martin', role: 'participant' },
        { kind: 'keyword', value: 'Vertrag', role: 'document_subject' },
        { kind: 'keyword', value: 'Auftragsbestätigung', role: 'document_subject' },
      ],
      limits: { max_messages: 5, max_assets: 3 },
    })

    expect(result.evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'email_send',
          message: expect.objectContaining({ id: seeded.messageId }),
        }),
        expect.objectContaining({
          type: 'document_text',
          text_excerpt: expect.stringContaining('Auftragsbestätigung'),
        }),
      ])
    )
    expect(result.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          filename: 'Consulting Agreement 2023-03-16.pdf',
          readable_for_ai: true,
        }),
      ])
    )
  })

  it('ignores model-invented recent date ranges when the question has no date constraint', async () => {
    const seeded = await seedReadablePdfMail({})

    for (let index = 0; index < 10; index += 1) {
      const threadId = id()
      const messageId = id()
      const date = new Date(`2026-05-${String(10 + index).padStart(2, '0')}T10:00:00.000Z`)
      await seedThread({
        threadId,
        accountId: senderAccountId,
        provider: 'imap',
        subjectNorm: `recent agreement noise ${index}`,
        date,
      })
      await seedMessage({
        messageId,
        threadId,
        accountId: senderAccountId,
        provider: 'imap',
        direction: 'outbound',
        hasAttachments: true,
        sourceObjectId: `recent-date-range-noise-${messageId}`,
        internetMessageId: `<recent-date-range-noise-${messageId}@example.test>`,
        subject: `Recent Agreement Noise ${index}`,
        body: 'Recent Martin agreement update that is unrelated to Example Industries.',
        date,
        toAddrs: [{ email: 'other@example.test', name: 'Other Recipient' }],
        ccAddrs: [],
      })
      await seedAttachment({
        attachmentId: id(),
        messageId,
        accountId: senderAccountId,
        provider: 'imap',
        filename: `Recent Agreement Noise ${index}.pdf`,
        mime: 'application/pdf',
        assetId: null,
        assetVersionId: null,
        date,
      })
    }

    const result = await runEvidence({
      question:
        'Wann wurde der Vertrag und die Auftragsbestätigung mit Example Industries und Martin erstellt?',
      entities: [
        { kind: 'company', value: 'Example Industries', role: 'document_subject' },
        { kind: 'person', value: 'Martin', role: 'participant' },
        { kind: 'keyword', value: 'Vertrag', role: 'document_subject' },
        { kind: 'keyword', value: 'Auftragsbestätigung', role: 'document_subject' },
      ],
      date_range: { from: '2025-01-01T00:00:00.000Z', to: '2026-12-31T23:59:59.999Z' },
      limits: { max_messages: 5, max_assets: 3 },
    })

    expect(result.research.date_range_policy).toMatchObject({
      ignored: true,
      reason: 'question_has_no_explicit_date_constraint',
      applied: null,
    })
    expect(result.evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'email_send',
          message: expect.objectContaining({ id: seeded.messageId }),
        }),
        expect.objectContaining({
          type: 'document_text',
          text_excerpt: expect.stringContaining('Auftragsbestätigung'),
        }),
      ])
    )
  })

  it('uses company attachment anchors instead of broad person terms', async () => {
    const seeded = await seedReadablePdfMail({
      filename: 'Example Industries Vertrag 2023-03-16.pdf',
    })

    for (let index = 0; index < 40; index += 1) {
      const threadId = id()
      const messageId = id()
      const date = new Date(`2026-04-${String(1 + (index % 28)).padStart(2, '0')}T10:00:00.000Z`)
      await seedThread({
        threadId,
        accountId: senderAccountId,
        provider: 'imap',
        subjectNorm: `martin vertrag noise ${index}`,
        date,
      })
      await seedMessage({
        messageId,
        threadId,
        accountId: senderAccountId,
        provider: 'imap',
        direction: 'outbound',
        hasAttachments: true,
        sourceObjectId: `broad-person-noise-${messageId}`,
        internetMessageId: `<broad-person-noise-${messageId}@example.test>`,
        subject: `Martin Vertrag Noise ${index}`,
        body: 'Unrelated Martin contract attachment without the requested company.',
        date,
        toAddrs: [{ email: 'other@example.test', name: 'Other Recipient' }],
        ccAddrs: [],
      })
      await seedAttachment({
        attachmentId: id(),
        messageId,
        accountId: senderAccountId,
        provider: 'imap',
        filename: `Martin Vertrag Noise ${index}.pdf`,
        mime: 'application/pdf',
        assetId: null,
        assetVersionId: null,
        date,
      })
    }

    const result = await runEvidence({
      question:
        'Wann wurde der Vertrag und die Auftragsbestätigung mit Example Industries und Martin erstellt?',
      entities: [
        { kind: 'company', value: 'Example Industries', role: 'document_subject' },
        { kind: 'person', value: 'Martin', role: 'participant' },
        { kind: 'keyword', value: 'Vertrag', role: 'document_subject' },
        { kind: 'keyword', value: 'Auftragsbestätigung', role: 'document_subject' },
      ],
      any_terms: ['Example Industries', 'Martin', 'Vertrag', 'Auftragsbestätigung'],
      limits: { max_messages: 5, max_assets: 3 },
    })

    expect(result.evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'email_send',
          message: expect.objectContaining({ id: seeded.messageId }),
        }),
        expect.objectContaining({
          type: 'email_attachment',
          attachment: expect.objectContaining({ id: seeded.attachmentId }),
        }),
        expect.objectContaining({
          type: 'document_text',
          text_excerpt: expect.stringContaining('Auftragsbestätigung'),
        }),
      ])
    )
  })

  it('matches attachment document terms together with a message participant anchor', async () => {
    const targetDate = new Date('2023-03-16T15:23:00.000Z')
    const target = {
      threadId: id(),
      messageId: id(),
      attachmentId: id(),
    }
    const asset = await seedAsset({
      filename: 'Consulting Agreement 2023-03-16.doc',
      mime: 'application/msword',
      readableText: true,
      documentText: [
        'Example Industries consulting agreement background. '.repeat(80),
        'Auftragsbestätigung zu Angebot Nr. 2023/266',
        'The buyer confirms that the offer was received and read.',
        'The seller is commissioned to implement the offer.',
      ].join('\n'),
    })

    for (let index = 0; index < 16; index += 1) {
      const date = new Date(`2026-04-${String(1 + index).padStart(2, '0')}T10:00:00.000Z`)
      const threadId = id()
      const messageId = id()
      await seedThread({ threadId, accountId: senderAccountId, provider: 'imap', date })
      await seedMessage({
        messageId,
        threadId,
        accountId: senderAccountId,
        provider: 'imap',
        direction: 'outbound',
        hasAttachments: true,
        sourceObjectId: `newer-contract-noise-${messageId}`,
        internetMessageId: `<newer-contract-noise-${messageId}@example.test>`,
        subject: `Consulting Agreement Noise ${index}`,
        body: 'Unrelated recent agreement.',
        date,
        toAddrs: [{ email: 'other@example.test', name: 'Other Recipient' }],
        ccAddrs: [],
      })
      await seedAttachment({
        attachmentId: id(),
        messageId,
        accountId: senderAccountId,
        provider: 'imap',
        filename: `Consulting Agreement Noise ${index}.pdf`,
        mime: 'application/pdf',
        assetId: null,
        assetVersionId: null,
        date,
      })
    }

    for (let index = 0; index < 16; index += 1) {
      const date = new Date(`2020-04-${String(1 + index).padStart(2, '0')}T10:00:00.000Z`)
      const threadId = id()
      const messageId = id()
      await seedThread({ threadId, accountId: senderAccountId, provider: 'imap', date })
      await seedMessage({
        messageId,
        threadId,
        accountId: senderAccountId,
        provider: 'imap',
        direction: 'outbound',
        hasAttachments: true,
        sourceObjectId: `older-contract-noise-${messageId}`,
        internetMessageId: `<older-contract-noise-${messageId}@example.test>`,
        subject: `Consulting Agreement Archive ${index}`,
        body: 'Unrelated archived agreement.',
        date,
        toAddrs: [{ email: 'other@example.test', name: 'Other Recipient' }],
        ccAddrs: [],
      })
      await seedAttachment({
        attachmentId: id(),
        messageId,
        accountId: senderAccountId,
        provider: 'imap',
        filename: `Consulting Agreement Archive ${index}.pdf`,
        mime: 'application/pdf',
        assetId: null,
        assetVersionId: null,
        date,
      })
    }

    await seedThread({
      threadId: target.threadId,
      accountId: senderAccountId,
      provider: 'imap',
      date: targetDate,
    })
    await seedMessage({
      messageId: target.messageId,
      threadId: target.threadId,
      accountId: senderAccountId,
      provider: 'imap',
      direction: 'outbound',
      hasAttachments: true,
      sourceObjectId: `target-contract-${target.messageId}`,
      internetMessageId: `<target-contract-${target.messageId}@example.test>`,
      subject: 'Please see the attachment',
      body: 'Please see the attached document.',
      date: targetDate,
      toAddrs: [{ email: 'buyer@example.test', name: 'Buyer Person' }],
      ccAddrs: [],
    })
    await seedAttachment({
      attachmentId: target.attachmentId,
      messageId: target.messageId,
      accountId: senderAccountId,
      provider: 'imap',
      filename: 'Consulting Agreement 2023-03-16.doc',
      mime: 'application/msword',
      assetId: asset.assetId,
      assetVersionId: asset.assetVersionId,
      date: targetDate,
    })

    const result = await runEvidence({
      question: 'Find the consulting agreement and Auftragsbestätigung sent to buyer@example.test.',
      entities: [
        { kind: 'email_address', value: 'buyer@example.test', role: 'recipient' },
        { kind: 'keyword', value: 'agreement', role: 'document_subject' },
        { kind: 'keyword', value: 'Auftragsbestätigung', role: 'document_subject' },
      ],
      limits: { max_messages: 5, max_assets: 3 },
    })

    expect(result.evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'email_send',
          message: expect.objectContaining({ id: target.messageId }),
        }),
        expect.objectContaining({
          type: 'email_attachment',
          attachment: expect.objectContaining({ id: target.attachmentId }),
        }),
        expect.objectContaining({
          type: 'document_text',
          attachment: expect.objectContaining({ asset_version_id: asset.assetVersionId }),
          text_excerpt: expect.stringContaining('Auftragsbestätigung'),
        }),
      ])
    )
  })

  it('skips extraction queueing when asset.extract is disabled', async () => {
    await seedReadablePdfMail({ readableText: false })
    await setAssetExtractHeartbeat(false, { advertiseQueue: true })

    const result = await runEvidence({
      question: 'Find the Example Industries agreement with missing PDF text.',
      entities: [{ kind: 'company', value: 'Example Industries', role: 'document_subject' }],
      any_terms: ['Consulting Agreement', 'Auftragsbestätigung'],
      queue_extraction_if_missing: true,
      limits: { max_extraction_jobs: 1, max_assets: 5 },
    })

    expect(result.research.status).toBe('needs_extraction')
    expect(result.research.extraction_queue_status).toBe('skipped_disabled')
    expect(result.research.extraction_queue_message).toContain('Skipped extraction queueing')
    expect(result.queued_extraction_jobs).toEqual([])
    expect(result.extraction_queue).toEqual(
      expect.objectContaining({
        status: 'skipped_disabled',
        eligible_asset_count: 1,
        selected_asset_count: 1,
        planned_job_count: 2,
        queued_job_count: 0,
        asset_extract_runtime: expect.objectContaining({
          core_worker_running: true,
          asset_extract_enabled: false,
        }),
      })
    )
    expect(result.recommended_next_actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: 'enable_asset_extract_or_manual_review' }),
      ])
    )
    expect(result.report_markdown).toContain('## Extraction Queue')
    expect(result.report_markdown).toContain('skipped_disabled')

    const jobs = await db
      .selectFrom('asset_processing_jobs')
      .select(['job_type', 'status'])
      .where('tenant_id', '=', tenantId)
      .execute()
    expect(jobs).toEqual([])
  })

  it('queues capped PDF extraction jobs and deduplicates repeated research runs', async () => {
    await seedReadablePdfMail({ readableText: false })
    await setAssetExtractHeartbeat(true)

    const first = await runEvidence({
      question: 'Find the Example Industries agreement with missing PDF text.',
      entities: [{ kind: 'company', value: 'Example Industries', role: 'document_subject' }],
      any_terms: ['Consulting Agreement', 'Auftragsbestätigung'],
      queue_extraction_if_missing: true,
      limits: { max_extraction_jobs: 1, max_assets: 5 },
    })

    expect(first.research.status).toBe('needs_extraction')
    expect(first.extraction_queue).toEqual(
      expect.objectContaining({
        status: 'queued',
        eligible_asset_count: 1,
        selected_asset_count: 1,
        planned_job_count: 2,
        queued_job_count: 2,
      })
    )
    expect(first.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          filename: 'Consulting Agreement 2023-03-16.pdf',
          needs_extraction: true,
        }),
      ])
    )
    expect(first.queued_extraction_jobs.map((job: any) => job.job_type).sort()).toEqual([
      'ocr',
      'text_extract',
    ])
    expect(first.queued_extraction_jobs.every((job: any) => job.deduped === false)).toBe(true)

    const second = await runEvidence({
      question: 'Find the Example Industries agreement with missing PDF text.',
      entities: [{ kind: 'company', value: 'Example Industries', role: 'document_subject' }],
      any_terms: ['Consulting Agreement', 'Auftragsbestätigung'],
      queue_extraction_if_missing: true,
      limits: { max_extraction_jobs: 1, max_assets: 5 },
    })

    expect(second.queued_extraction_jobs.every((job: any) => job.deduped === true)).toBe(true)

    const jobs = await db
      .selectFrom('asset_processing_jobs')
      .select(['job_type', 'status'])
      .where('tenant_id', '=', tenantId)
      .orderBy('job_type', 'asc')
      .execute()
    expect(jobs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ job_type: 'ocr', status: 'pending' }),
        expect.objectContaining({ job_type: 'text_extract', status: 'pending' }),
      ])
    )
  })

  it('recovers mirrored attachment copies and does not claim unreadable Office contents', async () => {
    const seeded = await seedMirroredOfficeMail()

    const payload = {
      question:
        'Find the 2023 consulting agreement sent to buyer@example.test and verify the order confirmation.',
      entities: [
        { kind: 'company', value: 'Example Industries', role: 'document_subject' },
        { kind: 'email_address', value: 'buyer@example.test', role: 'recipient' },
        { kind: 'email_address', value: 'counsel@example.test', role: 'participant' },
        { kind: 'email_address', value: 'advisor@example.test', role: 'participant' },
        {
          kind: 'document_title',
          value: 'Consulting Agreement 2023-03-16.doc',
          role: 'document_subject',
        },
      ],
      must_terms: ['Auftragsbestätigung', 'Example Industries'],
      any_terms: ['Consulting Agreement 2023-03-16.doc', 'buyer@example.test'],
      date_range: { from: '2023-03-16T00:00:00.000Z', to: '2023-03-17T23:59:59.999Z' },
      limits: { max_messages: 10, max_assets: 5 },
    }

    const result = await runEvidence({
      ...payload,
      queue_extraction_if_missing: false,
    })

    expect(result.research.status).toBe('needs_extraction')
    expect(result.evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'email_send',
          message: expect.objectContaining({ id: seeded.outbound.messageId }),
        }),
        expect.objectContaining({ type: 'mirrored_message' }),
        expect.objectContaining({
          type: 'email_attachment',
          attachment: expect.objectContaining({
            id: seeded.mirror.attachmentId,
            asset_version_id: seeded.assetVersionId,
          }),
        }),
        expect.objectContaining({
          type: 'document_unreadable',
          attachment: expect.objectContaining({ asset_version_id: seeded.assetVersionId }),
          limitations: expect.arrayContaining([expect.stringContaining('Office document')]),
        }),
      ])
    )
    expect(result.evidence).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'document_text',
          attachment: expect.objectContaining({ asset_version_id: seeded.assetVersionId }),
        }),
      ])
    )
    expect(result.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          filename: 'Consulting Agreement 2023-03-16.doc',
          readable_for_ai: false,
          needs_extraction: true,
          asset_version_id: seeded.assetVersionId,
        }),
      ])
    )
    expect(result.recommended_next_actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: 'extract_or_review_unreadable_documents' }),
      ])
    )

    await setAssetExtractHeartbeat(true)
    const queued = await runEvidence({
      ...payload,
      queue_extraction_if_missing: true,
      limits: { max_messages: 10, max_assets: 5, max_extraction_jobs: 1 },
    })

    expect(queued.extraction_queue).toEqual(
      expect.objectContaining({
        status: 'queued',
        eligible_asset_count: 1,
        selected_asset_count: 1,
        planned_job_count: 1,
        queued_job_count: 1,
      })
    )
    expect(queued.queued_extraction_jobs).toEqual([
      expect.objectContaining({
        asset_version_id: seeded.assetVersionId,
        job_type: 'text_extract',
      }),
    ])

    const job = await db
      .selectFrom('asset_processing_jobs')
      .select(['job_type', 'payload'])
      .where('tenant_id', '=', tenantId)
      .where('asset_version_id', '=', seeded.assetVersionId)
      .executeTakeFirstOrThrow()
    expect(job.job_type).toBe('text_extract')
    expect(job.payload).toMatchObject({ source: 'docx' })
  })

  it('marks signature questions as requiring visual review instead of claiming signed state from text', async () => {
    await seedReadablePdfMail({})

    const result = await runEvidence({
      question: 'Was the Example Industries agreement signed?',
      entities: [{ kind: 'company', value: 'Example Industries', role: 'document_subject' }],
      any_terms: ['Consulting Agreement', 'signature'],
      limits: { max_assets: 5 },
    })

    expect(result.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          filename: 'Consulting Agreement 2023-03-16.pdf',
          visual_review_required: true,
        }),
      ])
    )
    expect(result.evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'document_text',
          limitations: expect.arrayContaining([
            expect.stringContaining('visual signature presence requires page-image review'),
          ]),
        }),
      ])
    )
    expect(result.recommended_next_actions).toEqual(
      expect.arrayContaining([expect.objectContaining({ action: 'visual_page_review' })])
    )
  })
})


describe('foreground Web research without a research-request gate', () => {
  it('runs the ordinary web read even when the turn carries a checked research verdict', async () => {
    const runtime = { sessionId: id(), runId: id(), chatThreadId: id(), chatTurnId: id(),
      sourceMessageId: id(), capabilityGraphSnapshotId: id(), toolBrokerSessionId: id() }
    const payload = { capability_id: 'sara.web.research', capability_version: '1.0.0',
      provider: 'sara', entity: 'web', mode: 'search', query: 'TEST digitalization grants' }
    const verdict = { schema: 'sara.chat-research-request.v1', authority: 'chat.utility',
      tenant_id: tenantId, actor_id: userId, thread_id: runtime.chatThreadId,
      turn_id: runtime.chatTurnId, source_message_id: runtime.sourceMessageId,
      status: 'checked', research_requested: true }
    const graph = vi.spyOn(CapabilityGraphSnapshotService.prototype, 'getSnapshotById')
      .mockResolvedValue({ reference: { id: runtime.capabilityGraphSnapshotId }, snapshot: {
        evidence_research: { id: 'workspace.evidence-research', version: '2.0.0',
          tool: 'connected_system_read', available: true, rollout: { execution_allowed: true } },
      } } as any)
    const rollout = vi.spyOn(ToolBrokerRolloutService.prototype, 'assertExecutionAllowed')
      .mockResolvedValue(undefined)
    // Only the external read is stubbed: privacy and prior steps use real SQL.
    const read = vi.spyOn(ToolBrokerService.prototype, 'read').mockResolvedValue({
      broker_run_id: id(), suggested_sources: [], result: { records: [] },
    } as any)
    const rollback = new Error('ROLLBACK_2184_S3_TEST_FIXTURE')
    try {
      await expect(db.transaction().execute(async trx => {
        await sql`INSERT INTO auth.users (id) VALUES (${userId}) ON CONFLICT DO NOTHING`.execute(trx)
        await sql`INSERT INTO agent (id, tenant_id, name, display_name, agent_key, role)
          VALUES (${agentId}, ${tenantId}, 'TEST 21.84', 'TEST 21.84', ${agentId}, 'communicator')`.execute(trx)
        await sql`INSERT INTO chat_threads (id, tenant_id, owner_user_id, visibility)
          VALUES (${runtime.chatThreadId}, ${tenantId}, ${userId}, 'private')`.execute(trx)
        await sql`INSERT INTO chat_messages (id, thread_id, role, content)
          VALUES (${runtime.sourceMessageId}, ${runtime.chatThreadId}, 'user', 'TEST research')`.execute(trx)
        await sql`INSERT INTO agent_session (id, tenant_id, session_type, source_entity_type, source_entity_id, agent_id)
          VALUES (${runtime.sessionId}, ${tenantId}, 'chat', 'chat_thread', ${runtime.chatThreadId}, ${agentId})`.execute(trx)
        await sql`INSERT INTO chat_turn (id, tenant_id, thread_id, user_message_id, requested_by_user_id, agent_id, agent_session_id)
          VALUES (${runtime.chatTurnId}, ${tenantId}, ${runtime.chatThreadId}, ${runtime.sourceMessageId},
            ${userId}, ${agentId}, ${runtime.sessionId})`.execute(trx)
        await sql`INSERT INTO agent_session_run (id, tenant_id, session_id, chat_turn_id, tool_scope_snapshot_json)
          VALUES (${runtime.runId}, ${tenantId}, ${runtime.sessionId}, ${runtime.chatTurnId},
            ${jsonb({ chat_research_request: verdict })})`.execute(trx)
        const invoke = async () => JSON.parse((await executeCanonicalAgentToolBrokerTool({
          input: { tenantId, userId, agentId, toolName: 'connected_system_read', payload, runtime: { ...runtime } },
          parsed: { data: payload }, db: trx,
        } as any))!)
        expect(await invoke()).not.toHaveProperty('error_code')
        expect(read).toHaveBeenCalledTimes(1)
        throw rollback
      })).rejects.toBe(rollback)
    } finally {
      read.mockRestore()
      rollout.mockRestore()
      graph.mockRestore()
    }
  })
})
