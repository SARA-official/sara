import { createHash } from 'node:crypto'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { EmailMessageSpeakerViewService } from '../EmailMessageSpeakerViewService'
import { projectEmailSpeakerView } from '../EmailMessageSpeakerView'
import { segmentEmail } from '../EmailThreadSegmenter'
import { createRecordingKysely } from '../../tests/recording-kysely'

import {
  chatMessageSourcePayload,
  hashCanonicalJson,
  type CanonicalChatMessagePayloadRow,
} from '../chat/ChatAtomicUnitSourceRegistrationService'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import {
  PreparedChunkService,
  preparedChunkGenerationMatches,
  EMAIL_SPEAKER_CHUNKER,
} from './PreparedChunkService'

const TENANT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const USER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const MESSAGE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const THREAD_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const OBJECT_REF_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'

type ChatRow = CanonicalChatMessagePayloadRow & {
  superseded_by_message_id: string | null
  thread_owner_user_id: string
  thread_visibility: 'private' | 'tenant'
  thread_is_archived: boolean
}

function chatRow(overrides: Partial<ChatRow> = {}): ChatRow {
  return {
    id: MESSAGE_ID,
    thread_id: THREAD_ID,
    role: 'user',
    content: '  Merke dies\r\n\r\nund auch das.  ',
    reasoning_content: null,
    agent_session_id: null,
    agent_session_run_id: null,
    chat_turn_id: null,
    ai_context_enabled: true,
    ai_context_toggled_at: null,
    ai_context_toggled_by: null,
    created_at: new Date('2026-10-20T10:00:00.000Z'),
    superseded_by_message_id: null,
    thread_owner_user_id: USER_ID,
    thread_visibility: 'private',
    thread_is_archived: true,
    ...overrides,
  }
}

function fakeDb(messages: ChatRow[], email?: Record<string, unknown>) {
  const inserted: Array<Record<string, unknown>> = []
  let messageRead = 0
  let rowId = 0
  let writeLocks = 0
  const sourceHash = hashCanonicalJson(chatMessageSourcePayload(messages[0]))
  const objectRef = {
    id: OBJECT_REF_ID,
    object_type: email ? 'email_message' : 'chat_message',
    object_id: MESSAGE_ID,
    owner_user_id: USER_ID,
    creator_user_id: USER_ID,
    source_provider: 'sara-chat',
    source_hash: sourceHash,
    source_identity: null,
  }

  const selectBuilder = (table: string) => {
    const builder: any = {
      select: () => builder,
      innerJoin: () => builder,
      where: () => builder,
      forUpdate: () => {
        writeLocks += 1
        return builder
      },
      forNoKeyUpdate: () => {
        writeLocks += 1
        return builder
      },
      executeTakeFirst: async () =>
        table === 'object_ref'
          ? objectRef
          : table === 'object_ref as ref' && email?.policyAllowed === false
            ? undefined
            : table === 'email_message'
              ? email
              : messages[Math.min(messageRead++, messages.length - 1)],
    }
    return builder
  }
  const updateBuilder = () => {
    const builder: any = {
      set: () => builder,
      where: () => builder,
      execute: async () => [],
    }
    return builder
  }
  const insertBuilder = () => {
    let values: Record<string, unknown> = {}
    const builder: any = {
      values: (next: Record<string, unknown>) => {
        values = next
        return builder
      },
      onConflict: () => builder,
      returning: () => builder,
      executeTakeFirstOrThrow: async () => {
        inserted.push(values)
        rowId += 1
        return {
          id: `ffffffff-ffff-4fff-8fff-${String(rowId).padStart(12, '0')}`,
          chunk_hash: values.chunk_hash,
          chunk_index: values.chunk_index,
        }
      },
    }
    return builder
  }
  const sqlDb = createRecordingKysely(() => [{ id: 'active-mailbox' }]).db
  const db: any = {
    getExecutor: () => sqlDb.getExecutor(),
    selectFrom: (table: string) => selectBuilder(table),
    updateTable: () => updateBuilder(),
    insertInto: () => insertBuilder(),
    transaction: () => ({ execute: async (run: (trx: any) => Promise<unknown>) => run(db) }),
  }
  return { db, inserted, sourceHash, getWriteLocks: () => writeLocks }
}

describe('PreparedChunkService chat source chunks', () => {
  it('uses the persisted source owner for worker preparation without an interactive user', async () => {
    const fixture = fakeDb([chatRow()])
    const result = await runWithDatabaseTenantContext(
      { tenantId: TENANT_ID, userId: null, tenantRole: 'worker' },
      () =>
        new PreparedChunkService(fixture.db).prepare({
          tenantId: TENANT_ID,
          objectRefId: OBJECT_REF_ID,
          sourceHash: fixture.sourceHash,
        })
    )
    expect(result.chunkCount).toBe(1)
    expect(fixture.inserted[0].owner_kind).toBe('source')
  })

  it.each(['user', 'assistant'] as const)(
    'writes the archived short %s message as an exact current source substring',
    async (role) => {
      const message = chatRow({ role })
      const fixture = fakeDb([message, message, message])

      const result = await runWithDatabaseTenantContext(
        { tenantId: TENANT_ID, userId: USER_ID, tenantRole: 'user' },
        () =>
          new PreparedChunkService(fixture.db).prepare({
            tenantId: TENANT_ID,
            objectRefId: OBJECT_REF_ID,
            sourceHash: fixture.sourceHash,
          })
      )

      expect(result).toMatchObject({ chunkCount: 1, sourceChars: message.content!.length })
      expect(fixture.inserted).toHaveLength(1)
      expect(fixture.inserted[0]).toMatchObject({
        owner_kind: 'source',
        chunk_kind: 'source',
        chunk_text: message.content,
        chunk_hash: createHash('sha256').update(message.content!).digest('hex'),
        source_hash: fixture.sourceHash,
      })
      expect(fixture.getWriteLocks()).toBe(1)
    }
  )

  it('keeps long chat chunks on exact UTF-16-safe source substrings', async () => {
    const content = `${'a'.repeat(1_599)}😀${'b'.repeat(220)}`
    const message = chatRow({ content })
    const fixture = fakeDb([message, message, message])

    await runWithDatabaseTenantContext(
      { tenantId: TENANT_ID, userId: USER_ID, tenantRole: 'user' },
      () =>
        new PreparedChunkService(fixture.db).prepare({
          tenantId: TENANT_ID,
          objectRefId: OBJECT_REF_ID,
          sourceHash: fixture.sourceHash,
        })
    )

    expect(fixture.inserted.length).toBeGreaterThan(1)
    for (const row of fixture.inserted) {
      const chunk = String(row.chunk_text)
      expect(content).toContain(chunk)
      expect(Buffer.from(chunk, 'utf8').toString('utf8')).toBe(chunk)
      expect(row.chunk_hash).toBe(createHash('sha256').update(chunk).digest('hex'))
    }
  })

  it('rejects a message edit observed by the transaction fence without writing stale chunks', async () => {
    const before = chatRow()
    const after = chatRow({ content: 'Geänderter Inhalt' })
    const fixture = fakeDb([before, before, after])

    await expect(
      runWithDatabaseTenantContext(
        { tenantId: TENANT_ID, userId: USER_ID, tenantRole: 'user' },
        () =>
          new PreparedChunkService(fixture.db).prepare({
            tenantId: TENANT_ID,
            objectRefId: OBJECT_REF_ID,
            sourceHash: fixture.sourceHash,
          })
      )
    ).rejects.toThrow('STALE_SOURCE_HASH')
    expect(fixture.inserted).toEqual([])
    expect(fixture.getWriteLocks()).toBe(1)
  })

  it('rejects text read from a different message version even if the original version returns', async () => {
    const before = chatRow()
    const fixture = fakeDb([before, chatRow({ content: 'Zwischenzeitlich geändert' }), before])
    await expect(
      runWithDatabaseTenantContext(
        { tenantId: TENANT_ID, userId: USER_ID, tenantRole: 'user' },
        () =>
          new PreparedChunkService(fixture.db).prepare({
            tenantId: TENANT_ID,
            objectRefId: OBJECT_REF_ID,
            sourceHash: fixture.sourceHash,
          })
      )
    ).rejects.toThrow('STALE_SOURCE_HASH')
    expect(fixture.inserted).toEqual([])
  })

  it('rejects a superseded chat message before reading or writing source text', async () => {
    const fixture = fakeDb([
      chatRow({ superseded_by_message_id: '11111111-1111-4111-8111-111111111111' }),
    ])

    await expect(
      runWithDatabaseTenantContext(
        { tenantId: TENANT_ID, userId: USER_ID, tenantRole: 'user' },
        () =>
          new PreparedChunkService(fixture.db).prepare({
            tenantId: TENANT_ID,
            objectRefId: OBJECT_REF_ID,
            sourceHash: fixture.sourceHash,
          })
      )
    ).rejects.toThrow('POLICY_SOURCE_UNAVAILABLE')
    expect(fixture.inserted).toEqual([])
  })

  it('rejects a private chat owned by another actor', async () => {
    const fixture = fakeDb([
      chatRow({ thread_owner_user_id: '22222222-2222-4222-8222-222222222222' }),
    ])

    await expect(
      runWithDatabaseTenantContext(
        { tenantId: TENANT_ID, userId: USER_ID, tenantRole: 'user' },
        () =>
          new PreparedChunkService(fixture.db).prepare({
            tenantId: TENANT_ID,
            objectRefId: OBJECT_REF_ID,
            sourceHash: fixture.sourceHash,
          })
      )
    ).rejects.toThrow('POLICY_SOURCE_UNAVAILABLE')
    expect(fixture.inserted).toEqual([])
  })
})

describe('PreparedChunkService email speaker projection', () => {
  afterEach(() => vi.restoreAllMocks())

  const mail = {
    id: MESSAGE_ID,
    user_id: USER_ID,
    speaker_source_hash: 'raw-hash',
    source_account_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab',
    source_provider: 'imap',
    source_object_id: 'test-mail',
    thread_id: THREAD_ID,
    in_reply_to: null,
    references: [],
    sent_at: new Date('2026-11-03T10:00:00Z'),
    received_at: null,
    ingested_at: null,
    language: 'de',
  }
  const prepare = (db: any, sourceHash: string) =>
    runWithDatabaseTenantContext({ tenantId: TENANT_ID, userId: USER_ID, tenantRole: 'user' }, () =>
      new PreparedChunkService(db).prepare({
        tenantId: TENANT_ID,
        objectRefId: OBJECT_REF_ID,
        sourceHash,
      })
    )
  const metadata = (row: Record<string, unknown>) =>
    JSON.parse((row.metadata_json as any).toOperationNode().parameters[0].value)
  function installView(view: ReturnType<typeof storedView>) {
    vi.spyOn(EmailMessageSpeakerViewService.prototype, 'project').mockResolvedValue(view)
    return vi.spyOn(EmailMessageSpeakerViewService.prototype, 'readCurrent').mockResolvedValue(view)
  }
  function storedView() {
    const segmented = segmentEmail({
      bodyHtml:
        '<p>Neue Antwort. 😀</p><blockquote><p>Von: Ada &lt;ada@own.invalid&gt;</p><p>Alte Frage?</p></blockquote><p>Weiterer eigener Text.</p>',
      from: { email: 'bea@other.invalid', name: 'Bea' },
      sentAt: '2026-11-03T10:00:00Z',
    })
    const view = projectEmailSpeakerView(segmented, {
      addressRoles: new Map([['ada@own.invalid', 'own']]),
    })
    return {
      ...view,
      id: 'view-1',
      email_message_id: MESSAGE_ID,
      source_hash: 'raw-hash',
      segments: view.segments.map((segment, index) => ({ ...segment, id: `segment-${index}` })),
    }
  }

  it('chunks each full segment with live author roles and exact view spans; missing original quotes remain searchable context', async () => {
    const segmented = segmentEmail({
      bodyHtml: `<p>${'Neue Antwort 😀 '.repeat(260)}</p><blockquote><p>Von: Ada &lt;ada@own.invalid&gt;</p><p>Alte Frage?</p></blockquote>`,
      from: { email: 'bea@other.invalid', name: 'Bea' },
      sentAt: '2026-11-03T10:00:00Z',
    })
    const base = projectEmailSpeakerView(segmented, {
      addressRoles: new Map([['ada@own.invalid', 'own']]),
    })
    const view = {
      ...base,
      id: 'long-view',
      email_message_id: MESSAGE_ID,
      source_hash: 'raw-hash',
      segments: base.segments.map((segment, index) => ({
        ...segment,
        id: `long-segment-${index}`,
      })),
    }
    installView(view)
    vi.spyOn(EmailMessageSpeakerViewService.prototype, 'loadOriginals').mockResolvedValue({
      addressRoles: new Map([['bea@other.invalid', 'own']]),
      originals: [],
    })
    const fixture = fakeDb([chatRow()], mail)
    await prepare(fixture.db, fixture.sourceHash)
    expect(fixture.inserted.length).toBeGreaterThan(
      view.segments.filter((segment) => segment.text.length).length
    )
    for (const row of fixture.inserted) {
      const meta = metadata(row)
      const segment = view.segments[meta.segment_index]
      expect(row.source_text_segment_id).toBeNull()
      expect(row.source_hash).toBe(fixture.sourceHash)
      expect(row.chunk_text).toBe(view.view_text.slice(meta.chunk_start_char, meta.chunk_end_char))
      expect(meta).toMatchObject({
        email_message_segment_id: segment.id,
        speaker_view_hash: view.view_hash,
        author_email: segment.author.email,
        sent_at: segment.sent_at,
        segment_start_char: segment.start_char,
        segment_end_char: segment.end_char,
        speaker_segments_version: view.segments_version,
      })
      expect(meta.author_role).toBe(
        segment.author.email === 'bea@other.invalid' ? 'me' : 'counterpart'
      )
      if (segment.quoted) expect(meta.evidence_eligibility).toBe('context_only')
    }
    expect(fixture.inserted.some((row) => String(row.chunk_text).includes('Alte Frage'))).toBe(true)
  })

  it('omits a quote only while its linked original remains admitted', async () => {
    const view = storedView()
    view.segments = view.segments.map((s) => ({
      ...s,
      orig_message_id: s.quoted ? 'original-mail' : null,
      confidence: 'high' as const,
    }))
    installView(view)
    const originals = vi
      .spyOn(EmailMessageSpeakerViewService.prototype, 'loadOriginals')
      .mockResolvedValue({
        addressRoles: new Map(),
        originals: [
          {
            id: 'original-mail',
            author: { email: 'ada@own.invalid', name: 'Ada' },
            sentAt: null,
            bodyText: 'Alte Frage?',
          },
        ],
      })
    const admitted = fakeDb([chatRow()], mail)
    const first = await prepare(admitted.db, admitted.sourceHash)
    expect(admitted.inserted.every((row) => !String(row.chunk_text).includes('Alte Frage'))).toBe(
      true
    )
    originals.mockResolvedValue({ addressRoles: new Map(), originals: [] })
    const revoked = fakeDb([chatRow()], mail)
    const second = await prepare(revoked.db, revoked.sourceHash)
    expect(revoked.inserted.some((row) => String(row.chunk_text).includes('Alte Frage'))).toBe(true)
    expect(first.outputFingerprint).not.toBe(second.outputFingerprint)
  })

  it('retains modified linked quotes as context and changes generation only for changed derivations', async () => {
    const view = storedView()
    view.segments = view.segments.map((s) => ({
      ...s,
      orig_message_id: s.quoted ? 'original-mail' : null,
      confidence: 'high' as const,
      edit: s.quoted ? ('modified' as const) : null,
    }))
    installView(view)
    const roles = vi
      .spyOn(EmailMessageSpeakerViewService.prototype, 'loadOriginals')
      .mockResolvedValue({
        addressRoles: new Map(),
        originals: [
          {
            id: 'original-mail',
            author: { email: 'ada@own.invalid', name: 'Ada' },
            sentAt: null,
            bodyText: 'Alte Frage?',
          },
        ],
      })
    const fixture = fakeDb([chatRow()], mail)
    const first = await prepare(fixture.db, fixture.sourceHash)
    const repeated = await prepare(fixture.db, fixture.sourceHash)
    expect(first.outputFingerprint).toBe(repeated.outputFingerprint)
    const quote = fixture.inserted.find((row) => String(row.chunk_text).includes('Alte Frage'))!
    expect(metadata(quote).evidence_eligibility).toBe('context_only')
    const oldGeneration = metadata(quote).speaker_generation
    roles.mockResolvedValue({
      addressRoles: new Map([['bea@other.invalid', 'own']]),
      originals: [],
    })
    const changed = await prepare(fixture.db, fixture.sourceHash)
    expect(changed.outputFingerprint).not.toBe(first.outputFingerprint)
    const newGeneration = metadata(fixture.inserted[fixture.inserted.length - 1]).speaker_generation
    expect(
      preparedChunkGenerationMatches(
        'email_message',
        { chunker: EMAIL_SPEAKER_CHUNKER, speaker_generation: oldGeneration },
        newGeneration
      )
    ).toBe(false)
    expect(
      preparedChunkGenerationMatches(
        'email_message',
        { chunker: 'prepared-chunker.v2.complete' },
        newGeneration
      )
    ).toBe(false)
    expect(
      preparedChunkGenerationMatches('asset', { chunker: 'prepared-chunker.v2.complete' }, null)
    ).toBe(true)
  })

  it('keeps one original context reference when all content is an admitted duplicate', async () => {
    const base = projectEmailSpeakerView(
      segmentEmail({ bodyText: 'Alte Frage?', from: { email: 'ada@own.invalid', name: 'Ada' } }),
      { addressRoles: new Map() }
    )
    const view = {
      ...base,
      id: 'quote-only-view',
      email_message_id: MESSAGE_ID,
      source_hash: 'raw-hash',
      segments: base.segments.map((segment) => ({
        ...segment,
        id: 'quote-segment',
        kind: 'quoted' as const,
        quoted: true,
        confidence: 'high' as const,
        orig_message_id: 'original-mail',
      })),
    }
    installView(view)
    vi.spyOn(EmailMessageSpeakerViewService.prototype, 'loadOriginals').mockResolvedValue({
      addressRoles: new Map(),
      originals: [
        {
          id: 'original-mail',
          author: { email: 'ada@own.invalid', name: 'Ada' },
          bodyText: 'Alte Frage?',
        },
      ],
    })
    const fixture = fakeDb([chatRow()], mail)
    expect((await prepare(fixture.db, fixture.sourceHash)).chunkCount).toBe(1)
    expect(fixture.inserted[0].chunk_text).toBe('Alte Frage?')
    expect(metadata(fixture.inserted[0])).toMatchObject({
      evidence_eligibility: 'context_only',
      reference_only: true,
      all_content_already_in_original: true,
    })
  })

  it('uses the actual source owner after the existing shared-mailbox authorization and denies before reading a rejected source', async () => {
    const view = storedView()
    const read = installView(view)
    vi.spyOn(EmailMessageSpeakerViewService.prototype, 'loadOriginals').mockResolvedValue({
      addressRoles: new Map(),
      originals: [],
    })
    const allowed = fakeDb([chatRow()], mail)
    const sharedActor = '99999999-9999-4999-8999-999999999999'
    await runWithDatabaseTenantContext(
      { tenantId: TENANT_ID, userId: sharedActor, tenantRole: 'user' },
      () =>
        new PreparedChunkService(allowed.db).prepare({
          tenantId: TENANT_ID,
          objectRefId: OBJECT_REF_ID,
          sourceHash: allowed.sourceHash,
        })
    )
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER_ID, sourceAccountId: mail.source_account_id })
    )
    read.mockClear()
    const denied = fakeDb([chatRow()], { ...mail, policyAllowed: false })
    await expect(prepare(denied.db, denied.sourceHash)).rejects.toThrow('POLICY_SOURCE_UNAVAILABLE')
    expect(read).not.toHaveBeenCalled()
    expect(denied.inserted).toHaveLength(0)
  })

  it('refreshes stale attribution through the fenced speaker writer before creating chunks', async () => {
    const oldView = storedView()
    const fresh = { ...storedView(), id: 'new-view', segments_hash: 'new-attribution-hash' }
    const read = installView(oldView)
    vi.mocked(EmailMessageSpeakerViewService.prototype.project).mockResolvedValue(fresh)
    vi.spyOn(EmailMessageSpeakerViewService.prototype, 'loadOriginals').mockResolvedValue({
      addressRoles: new Map(),
      originals: [],
    })
    const persist = vi
      .spyOn(EmailMessageSpeakerViewService.prototype, 'persistCurrentSource')
      .mockImplementation(async () => {
        read.mockResolvedValue(fresh)
        return { id: fresh.id, view_hash: fresh.view_hash }
      })
    const fixture = fakeDb([chatRow()], mail)
    await prepare(fixture.db, fixture.sourceHash)
    expect(persist).toHaveBeenCalledOnce()
    expect(persist).toHaveBeenCalledWith(
      expect.objectContaining({
        emailId: MESSAGE_ID,
        userId: USER_ID,
        sourceHash: 'raw-hash',
        view: fresh,
      })
    )
    expect(fixture.inserted.every((row) => metadata(row).speaker_view_id === fresh.id)).toBe(true)
  })

  it('deduplicates an exact signature only for the same author and thread, retaining the full immutable view', async () => {
    const signature = 'Liebe Grüße\nBea\nhttps://booking.invalid/termin'
    const base = projectEmailSpeakerView(
      segmentEmail({
        bodyText: `Neue Antwort.\n\n${signature}`,
        from: { email: 'bea@other.invalid', name: 'Bea' },
      }),
      { addressRoles: new Map() }
    )
    const view = {
      ...base,
      id: 'signature-view',
      email_message_id: MESSAGE_ID,
      source_hash: 'raw-hash',
      segments: base.segments.map((segment, index) => ({
        ...segment,
        id: `signature-segment-${index}`,
      })),
    }
    expect(view.segments.some((segment) => segment.kind === 'signature')).toBe(true)
    installView(view)
    const originals = vi
      .spyOn(EmailMessageSpeakerViewService.prototype, 'loadOriginals')
      .mockResolvedValue({
        addressRoles: new Map(),
        originals: [
          {
            id: 'prior-mail',
            author: { email: 'bea@other.invalid', name: 'Bea' },
            bodyText: `Früherer Text.\n\n${signature}`,
          },
        ],
      })
    const sameAuthor = fakeDb([chatRow()], mail)
    await prepare(sameAuthor.db, sameAuthor.sourceHash)
    expect(
      sameAuthor.inserted.some((row) => String(row.chunk_text).includes('booking.invalid'))
    ).toBe(false)
    expect(view.view_text).toContain('https://booking.invalid/termin')
    expect(metadata(sameAuthor.inserted[0]).full_text_view_id).toBe(view.id)
    originals.mockResolvedValue({
      addressRoles: new Map(),
      originals: [
        {
          id: 'prior-mail',
          author: { email: 'ada@own.invalid', name: 'Ada' },
          bodyText: `Früherer Text.\n\n${signature}`,
        },
      ],
    })
    const otherAuthor = fakeDb([chatRow()], mail)
    await prepare(otherAuthor.db, otherAuthor.sourceHash)
    expect(
      otherAuthor.inserted.some((row) => String(row.chunk_text).includes('booking.invalid'))
    ).toBe(true)
  })

  it('rejects missing/corrupt views without falling back to a cleaned mail body', async () => {
    const read = vi
      .spyOn(EmailMessageSpeakerViewService.prototype, 'readCurrent')
      .mockResolvedValue(null)
    const fixture = fakeDb([chatRow()], { ...mail, body_text: 'Legacy flattened text' })
    await expect(prepare(fixture.db, fixture.sourceHash)).rejects.toThrow(
      'OUTPUT_MISSING_EMAIL_SPEAKER_VIEW'
    )
    read.mockResolvedValue({ ...storedView(), view_hash: 'broken' })
    await expect(prepare(fixture.db, fixture.sourceHash)).rejects.toThrow(
      'OUTPUT_MISSING_EMAIL_SPEAKER_VIEW'
    )
    expect(fixture.inserted).toHaveLength(0)
  })
})
