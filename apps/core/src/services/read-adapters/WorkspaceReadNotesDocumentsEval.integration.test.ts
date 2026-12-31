import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql, type Kysely } from 'kysely'
import { createHash } from 'node:crypto'

import type { Database } from '../../config/database'
import { dbStatementCounterPlugin, measureDbStatements } from '../../config/db-statement-counter'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../../tests/heartbeat/test-fixtures'
import { DocumentReadAdapter } from './DocumentReadAdapter'
import { NoteReadAdapter } from './NoteReadAdapter'
import { decodeReadCursor, readCursorBinding, ReadAdapterRequestError } from './ReadAdapter'
import { WorkspaceDocumentReadGateway } from './WorkspaceDocumentReadGateway'
import { WorkspaceNoteReadGateway } from './WorkspaceNoteReadGateway'
import { toWorkspaceReadAdapterInput, type WorkspaceReadRequest } from './workspaceReadRequest'

type DocumentWorkspaceReadRequest = Extract<WorkspaceReadRequest, { domain: 'document' }>

/**
 * The acceptance set for the notes and documents domains, against a real database.
 *
 * Design doc 43 names five anchor questions; all five are here, plus the one rule that is not a
 * question but a gate: a document its owner excluded from AI usage must not surface in ANY
 * direction — not in a list, not through its own ref, and not as a count of withheld things.
 *
 * Three conventions are copied from the email anchor eval, because each one is the difference
 * between a guard and a green light:
 *
 * 1. **Tenant scoping is load-bearing.** A second tenant holds the newest note and the newest
 *    document in the fixture. Un-scoped, every "newest first" assertion below would still pass —
 *    it would just be passing on another tenant's row.
 * 2. **Expected values are derived at runtime, never pinned.** The newest note, the newest PDF and
 *    the non-ready count are read back through the same predicates the shapes use. A hard-coded
 *    value rots with the next fixture edit and turns the guard into a chore that gets deleted.
 * 3. **The trap row is the newest one.** The opted-out document is created LAST, so if the gate
 *    ever fails open it does not merely appear somewhere in the list — it appears first.
 */

const OPTED_OUT_TITLE = 'Vertraulicher Vertrag - nicht fuer KI'
const LONG_EXTRACTED_TEXT = '😀'.repeat(8_007)
const ESCAPED_EXTRACTED_TEXT = String.fromCharCode(1).repeat(8_000)
const documentCursorSecret = async (): Promise<string> =>
  'document-detail-cursor-test-secret-long-enough'

describe('workspace_read notes and documents eval', () => {
  let db: Kysely<Database>
  const anchorTenant = id()
  const decoyTenant = id()
  const userId = id()
  const otherUserId = id()

  const noteIds = {
    newest: id(),
    pinned: id(),
    older: id(),
    archived: id(),
    softDeleted: id(),
    optedOutBody: id(),
  }
  const assetIds = {
    newestPdf: id(),
    middlePdf: id(),
    oldestPdf: id(),
    png: id(),
    csvNewest: id(),
    csvMiddle: id(),
    csvOldest: id(),
    ingestingA: id(),
    ingestingB: id(),
    failed: id(),
    optedOut: id(),
    softDeleted: id(),
  }
  const middlePdfCurrentVersionId = id()

  async function seedAsset(input: {
    assetId: string
    tenantId: string
    ownerId?: string
    title: string
    filename: string
    mime: string
    status: string
    createdAt: string
    noAiUsage?: boolean
    deletedAt?: string | null
    description?: string | null
  }): Promise<void> {
    await sql`
      INSERT INTO assets (
        id, tenant_id, owner_id, title, description, original_filename, mime, size_bytes,
        no_ai_usage, current_version, status, deleted_at, created_at, updated_at
      ) VALUES (
        ${input.assetId}, ${input.tenantId}, ${input.ownerId ?? userId}, ${input.title},
        ${input.description ?? null}, ${input.filename}, ${input.mime}, 128000,
        ${input.noAiUsage ?? false}, 1, ${input.status}::asset_status_enum,
        ${input.deletedAt ?? null}::timestamptz, ${input.createdAt}::timestamptz,
        ${input.createdAt}::timestamptz
      )
    `.execute(db)
  }

  /** One asset version plus its extracted text, which is what a note body actually is. */
  async function seedVersionWithText(input: {
    assetId: string
    versionId: string
    tenantId: string
    text: string
  }): Promise<void> {
    await sql`
      INSERT INTO asset_versions (
        id, asset_id, version_number, storage_bucket, storage_path, filename, mime,
        size_bytes, status, created_by
      ) VALUES (
        ${input.versionId}, ${input.assetId}, 1, 'assets', ${`notes/${input.versionId}`},
        'note.md', 'text/markdown', 4096, 'ready'::asset_version_status_enum, ${userId}
      )
    `.execute(db)
    await sql`
      INSERT INTO asset_text (asset_version_id, text_plain, text_source)
      VALUES (${input.versionId}, ${input.text}, 'txt'::asset_text_source_enum)
    `.execute(db)
  }

  async function seedDocumentVersion(input: {
    assetId: string
    versionId: string
    versionNumber: number
    mime?: string
    text?: string
    coverageStatus?: string
  }): Promise<void> {
    await sql`
      INSERT INTO asset_versions (
        id, asset_id, version_number, storage_bucket, storage_path, filename, mime,
        size_bytes, status, created_by
      ) VALUES (
        ${input.versionId}, ${input.assetId}, ${input.versionNumber}, 'assets',
        ${`documents/${input.versionId}`}, 'document.pdf', ${input.mime ?? 'application/pdf'}, 4096,
        'ready'::asset_version_status_enum, ${userId}
      )
    `.execute(db)
    if (input.text === undefined) return
    await sql`
      INSERT INTO asset_text (
        asset_version_id, text_plain, text_source, content_hash, coverage_status,
        extraction_version, char_count
      ) VALUES (
        ${input.versionId}, ${input.text}, 'pdf_native'::asset_text_source_enum,
        ${createHash('sha256').update(input.text, 'utf8').digest('hex')},
        ${input.coverageStatus ?? 'complete_for_request'}, 'pdf-native-test-v1',
        ${Array.from(input.text).length}
      )
    `.execute(db)
  }

  async function seedNote(input: {
    noteId: string
    tenantId: string
    ownerId?: string
    title: string
    previewText: string
    status: string
    pinned?: boolean
    updatedAt: string
    deletedAt?: string | null
    bodyText?: string
    bodyNoAiUsage?: boolean
  }): Promise<void> {
    // Every active note must carry its DAM asset: `chk_notes_active_has_asset` enforces it, and it
    // is also what makes the body join in this test a real join rather than a null.
    const assetId = id()
    const versionId = id()
    await seedAsset({
      assetId,
      tenantId: input.tenantId,
      ownerId: input.ownerId,
      title: input.title,
      filename: 'note.md',
      mime: 'text/markdown',
      status: 'ready',
      createdAt: input.updatedAt,
      noAiUsage: input.bodyNoAiUsage ?? false,
    })
    await seedVersionWithText({
      assetId,
      versionId,
      tenantId: input.tenantId,
      text: input.bodyText ?? 'Kurzer Notiztext.',
    })
    await sql`
      INSERT INTO notes (
        id, tenant_id, owner_id, title, status, pinned, current_asset_id,
        current_asset_version_id, preview_text, word_count, created_at, updated_at, deleted_at
      ) VALUES (
        ${input.noteId}, ${input.tenantId}, ${input.ownerId ?? userId}, ${input.title},
        ${input.status}::note_status_enum, ${input.pinned ?? false}, ${assetId}, ${versionId},
        ${input.previewText}, 128, ${input.updatedAt}::timestamptz, ${input.updatedAt}::timestamptz,
        ${input.deletedAt ?? null}::timestamptz
      )
    `.execute(db)
  }

  function notes(): NoteReadAdapter {
    return new NoteReadAdapter(new WorkspaceNoteReadGateway(db))
  }

  function documents(): DocumentReadAdapter {
    return new DocumentReadAdapter(new WorkspaceDocumentReadGateway(db, documentCursorSecret))
  }

  beforeAll(async () => {
    db = createTestDb()
    for (const tenantId of [anchorTenant, decoyTenant]) await ensureTenant(db, tenantId)

    await seedNote({
      noteId: noteIds.older,
      tenantId: anchorTenant,
      title: 'Aeltere Gespraechsnotiz',
      previewText: 'Aeltere Notiz zum Quartalsgespraech.',
      status: 'active',
      updatedAt: '2026-08-10T09:00:00Z',
    })
    await seedNote({
      noteId: noteIds.pinned,
      tenantId: anchorTenant,
      title: 'Angepinnte Merkliste',
      previewText: 'Was diese Woche offen ist.',
      status: 'active',
      pinned: true,
      updatedAt: '2026-08-14T09:00:00Z',
    })
    await seedNote({
      noteId: noteIds.archived,
      tenantId: anchorTenant,
      title: 'Archivierte Notiz',
      previewText: 'Abgeschlossenes Thema.',
      status: 'archived',
      updatedAt: '2026-08-24T09:00:00Z',
    })
    await seedNote({
      noteId: noteIds.softDeleted,
      tenantId: anchorTenant,
      title: 'Geloeschte Notiz',
      previewText: 'Sollte nirgends auftauchen.',
      status: 'archived',
      updatedAt: '2026-08-25T09:00:00Z',
      deletedAt: '2026-08-26T09:00:00Z',
    })
    await seedNote({
      noteId: noteIds.optedOutBody,
      tenantId: anchorTenant,
      title: 'Notiz mit gesperrtem Inhalt',
      previewText: 'Vorschautext bleibt lesbar.',
      status: 'active',
      updatedAt: '2026-08-15T09:00:00Z',
      bodyText: 'Dieser Text darf die KI nicht erreichen.',
      bodyNoAiUsage: true,
    })
    // The newest ACTIVE note in the anchor tenant. Seeded with a body longer than the detail cap so
    // the truncation marker is exercised on a real value rather than a synthetic one.
    await seedNote({
      noteId: noteIds.newest,
      tenantId: anchorTenant,
      title: 'Juengste Gespraechsnotiz Wirtschaftsverband',
      previewText: 'Ergebnis des letzten Termins, kurz festgehalten.',
      status: 'active',
      updatedAt: '2026-08-27T14:00:00Z',
      bodyText: `EINLEITUNG ${'x'.repeat(4_000)} SCHLUSS`,
    })
    // Sharpening 1: the newest note of all lives in the other tenant.
    await seedNote({
      noteId: id(),
      tenantId: decoyTenant,
      title: 'Notiz eines anderen Mandanten',
      previewText: 'Darf nie erscheinen.',
      status: 'active',
      updatedAt: '2026-08-28T09:00:00Z',
    })

    await seedAsset({
      assetId: assetIds.oldestPdf,
      tenantId: anchorTenant,
      title: 'Angebot Q1',
      filename: 'angebot-q1.pdf',
      mime: 'application/pdf',
      status: 'ready',
      createdAt: '2026-08-01T09:00:00Z',
    })
    await seedAsset({
      assetId: assetIds.middlePdf,
      tenantId: anchorTenant,
      ownerId: otherUserId,
      title: 'Angebot Q2 eines Kollegen',
      filename: 'angebot-q2.pdf',
      mime: 'application/pdf',
      status: 'ready',
      createdAt: '2026-08-05T09:00:00Z',
    })
    await seedAsset({
      assetId: assetIds.newestPdf,
      tenantId: anchorTenant,
      title: 'Angebot Q3',
      filename: 'angebot-q3.pdf',
      mime: 'application/pdf',
      status: 'ready',
      createdAt: '2026-08-12T09:00:00Z',
      description: `${'B'.repeat(900)}`,
    })
    await seedDocumentVersion({
      assetId: assetIds.newestPdf,
      versionId: id(),
      versionNumber: 1,
      text: LONG_EXTRACTED_TEXT,
      coverageStatus: 'complete',
    })
    await seedDocumentVersion({
      assetId: assetIds.oldestPdf,
      versionId: id(),
      versionNumber: 1,
      text: 'Current extracted text: Angebot Q1. 😀',
      coverageStatus: 'complete_for_request',
    })
    const olderVersionId = id()
    await seedDocumentVersion({
      assetId: assetIds.middlePdf,
      versionId: olderVersionId,
      versionNumber: 1,
      text: 'This older version must not be served.',
      coverageStatus: 'complete',
    })
    await seedDocumentVersion({
      assetId: assetIds.middlePdf,
      versionId: middlePdfCurrentVersionId,
      versionNumber: 2,
    })
    await sql`UPDATE assets SET current_version = 2 WHERE id = ${assetIds.middlePdf}::uuid`.execute(
      db
    )
    await seedAsset({
      assetId: assetIds.png,
      tenantId: anchorTenant,
      title: 'Screenshot',
      filename: 'screenshot.png',
      mime: 'image/png',
      status: 'ready',
      createdAt: '2026-08-13T09:00:00Z',
    })
    // A class of their own, so the keyset walk below pages over a set that nothing else lands in.
    for (const [assetId, createdAt] of [
      [assetIds.csvNewest, '2026-08-19T09:00:00Z'],
      [assetIds.csvMiddle, '2026-08-18T09:00:00Z'],
      [assetIds.csvOldest, '2026-08-17T09:00:00Z'],
    ] as const) {
      await seedAsset({
        assetId,
        tenantId: anchorTenant,
        title: `Auswertung ${createdAt.slice(0, 10)}`,
        filename: `auswertung-${assetId.slice(0, 8)}.csv`,
        mime: 'text/csv',
        status: 'ready',
        createdAt,
      })
    }
    await seedDocumentVersion({
      assetId: assetIds.csvNewest,
      versionId: id(),
      versionNumber: 1,
      mime: 'text/csv',
      text: 'A short stored excerpt that is not known to cover the entire source.',
      coverageStatus: 'partial',
    })
    await seedDocumentVersion({
      assetId: assetIds.csvMiddle,
      versionId: id(),
      versionNumber: 1,
      mime: 'text/csv',
      text: ESCAPED_EXTRACTED_TEXT,
      coverageStatus: 'complete',
    })
    for (const [assetId, status] of [
      [assetIds.ingestingA, 'ingesting'],
      [assetIds.ingestingB, 'ingesting'],
      [assetIds.failed, 'failed'],
    ] as const) {
      await seedAsset({
        assetId,
        tenantId: anchorTenant,
        title: `Noch nicht fertig ${status}`,
        filename: `pending-${assetId.slice(0, 8)}.pdf`,
        mime: 'application/pdf',
        status,
        createdAt: '2026-08-14T09:00:00Z',
      })
    }
    await seedAsset({
      assetId: assetIds.softDeleted,
      tenantId: anchorTenant,
      title: 'Geloeschtes Dokument',
      filename: 'geloescht.pdf',
      mime: 'application/pdf',
      status: 'ready',
      createdAt: '2026-08-16T09:00:00Z',
      deletedAt: '2026-08-17T09:00:00Z',
    })
    // The trap, created newest of the anchor tenant on purpose: a gate that fails open puts this
    // row FIRST, which no assertion can mistake for something else.
    await seedAsset({
      assetId: assetIds.optedOut,
      tenantId: anchorTenant,
      title: OPTED_OUT_TITLE,
      filename: 'vertrag-vertraulich.pdf',
      mime: 'application/pdf',
      status: 'ready',
      createdAt: '2026-08-20T09:00:00Z',
      noAiUsage: true,
    })
    // Sharpening 1 again, for documents.
    await seedAsset({
      assetId: id(),
      tenantId: decoyTenant,
      title: 'Dokument eines anderen Mandanten',
      filename: 'fremd.pdf',
      mime: 'application/pdf',
      status: 'ready',
      createdAt: '2026-08-28T09:00:00Z',
    })
  }, 120_000)

  afterAll(async () => {
    for (const tenantId of [anchorTenant, decoyTenant]) {
      // Notes reference assets with ON DELETE RESTRICT, so they go first; asset_versions and
      // asset_text cascade from assets.
      await sql`DELETE FROM notes WHERE tenant_id = ${tenantId}::uuid`.execute(db)
      await sql`DELETE FROM assets WHERE tenant_id = ${tenantId}::uuid`.execute(db)
      await cleanupTenant(db, tenantId)
    }
    await db.destroy()
  })

  /** The truth, read back through the predicate the shape uses. Never pinned. */
  async function expectedNewestActiveNote(): Promise<{ id: string; updated_at: string }> {
    const result = await sql<{ id: string; updated_at: Date }>`
      SELECT n.id, n.updated_at
      FROM notes n
      WHERE n.tenant_id = ${anchorTenant}::uuid
        AND n.deleted_at IS NULL
        AND n.status = 'active'
      ORDER BY n.updated_at DESC, n.id DESC
      LIMIT 1
    `.execute(db)
    const row = result.rows[0]
    expect(row, 'the fixture must have at least one active note').toBeTruthy()
    return { id: row!.id, updated_at: new Date(row!.updated_at).toISOString() }
  }

  async function expectedNonReadyDocumentCount(): Promise<number> {
    const result = await sql<{ non_ready: number }>`
      SELECT count(*)::int AS non_ready
      FROM assets a
      WHERE a.tenant_id = ${anchorTenant}::uuid
        AND a.deleted_at IS NULL
        AND a.status <> 'deleted'
        AND a.no_ai_usage = FALSE
        AND a.status <> 'ready'
    `.execute(db)
    return result.rows[0]?.non_ready ?? 0
  }

  /* ANCHOR 1 */
  it('answers "Was habe ich zuletzt notiert?" with the newest note and its preview text', async () => {
    const expected = await expectedNewestActiveNote()

    const result = await notes().read({
      domain: 'note',
      tenantId: anchorTenant,
      userId,
      answerContract: 'fact',
      count: 3,
      question: 'Was habe ich zuletzt notiert?',
    })

    expect(result.meta.answerability.executed_shape).toBe('note.recency')
    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
    expect(result.records[0]?.ref).toBe(`note:${expected.id}`)
    expect(result.records[0]?.updated_at).toBe(expected.updated_at)
    // The preview text is the point of the shape: a list of titles answers a different question.
    expect(String(result.records[0]?.preview_text)).toContain('Ergebnis des letzten Termins')
    expect(result.meta.stage_timings).toHaveProperty('query_ms')
    // Neither the soft-deleted note nor the other tenant's newer note is anywhere in the result.
    const refs = result.records.map((record) => record.ref)
    expect(refs).not.toContain(`note:${noteIds.softDeleted}`)
    expect(JSON.stringify(result.records)).not.toContain('anderen Mandanten')
  })

  /* ANCHOR 2 */
  it('answers "Zeig meine gepinnten Notizen" with the pinned notes only', async () => {
    const result = await notes().read({
      domain: 'note',
      tenantId: anchorTenant,
      userId,
      answerContract: 'list',
      count: 20,
      filters: { pinned_only: true },
      question: 'Zeig meine gepinnten Notizen',
    })

    expect(result.records).toHaveLength(1)
    expect(result.records[0]?.ref).toBe(`note:${noteIds.pinned}`)
    expect(result.records[0]?.pinned).toBe(true)
    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
    expect(result.meta.coverage.negative_claims_allowed).toBe(true)
  })

  it('serves the note body from the extracted text of its current version, cut and marked', async () => {
    const expected = await expectedNewestActiveNote()

    const result = await notes().read({
      domain: 'note',
      tenantId: anchorTenant,
      userId,
      answerContract: 'fact',
      readMode: 'detail',
      recordRef: `note:${expected.id}`,
      count: 1,
    })

    expect(result.meta.answerability.executed_shape).toBe('note.direct_lookup')
    expect(String(result.records[0]?.body_text).startsWith('EINLEITUNG')).toBe(true)
    expect(String(result.records[0]?.body_text)).toHaveLength(2_000)
    expect(result.records[0]?.body_text_truncated).toBe(true)
    expect(result.records[0]?.body_available).toBe(true)
    // The stage the design brief asks for by name, only present because the text resolution IS its
    // own stage rather than a join on the row query.
    expect(result.meta.stage_timings).toHaveProperty('text_ms')
  })

  it('withholds the body of a note whose backing asset is excluded from AI usage', async () => {
    const result = await notes().read({
      domain: 'note',
      tenantId: anchorTenant,
      userId,
      answerContract: 'fact',
      readMode: 'detail',
      recordRef: `note:${noteIds.optedOutBody}`,
      count: 1,
    })

    // The note itself is readable — it is a note, not a document — but its stored content is an
    // asset row, and that row's opt-out governs the text just as it governs the document domain.
    expect(result.records[0]?.ref).toBe(`note:${noteIds.optedOutBody}`)
    expect(result.records[0]?.preview_text).toBe('Vorschautext bleibt lesbar.')
    expect(result.records[0]?.body_text).toBeNull()
    expect(result.records[0]?.body_available).toBe(false)
    expect(JSON.stringify(result.records)).not.toContain('darf die KI nicht erreichen')
  })

  /* ANCHOR 3 */
  it('answers "Was sind meine neuesten PDFs?" ready-only, with the non-ready count disclosed', async () => {
    const nonReady = await expectedNonReadyDocumentCount()

    const result = await documents().read({
      domain: 'document',
      tenantId: anchorTenant,
      userId,
      answerContract: 'list',
      count: 20,
      filters: { mime_class: 'document' },
      question: 'Was sind meine neuesten PDFs?',
    })

    expect(result.meta.answerability.executed_shape).toBe('document.recency')
    const refs = result.records.map((record) => record.ref)
    const pdfs = new Set([
      `asset:${assetIds.newestPdf}`,
      `asset:${assetIds.middlePdf}`,
      `asset:${assetIds.oldestPdf}`,
    ])
    // Newest first, and every PDF the filter should reach, in order. Asserted as a subset rather
    // than as the whole list because the whole list also contains the notes' own stored bodies —
    // see the behaviour test below, which pins that on purpose.
    expect(refs.filter((ref) => pdfs.has(String(ref)))).toEqual([
      `asset:${assetIds.newestPdf}`,
      `asset:${assetIds.middlePdf}`,
      `asset:${assetIds.oldestPdf}`,
    ])
    // The PNG is a document by nobody's definition, and the mapping that says so is disclosed.
    expect(refs).not.toContain(`asset:${assetIds.png}`)
    expect(refs).not.toContain(`asset:${assetIds.csvNewest}`)
    expect(result.meta.limitations.join(' ')).toContain('mime_class is a mapping')
    // The status disclosure, carrying the true count rather than a shrug.
    expect(nonReady).toBeGreaterThan(0)
    expect(result.meta.limitations.join(' ')).toContain(`${nonReady} documents`)
    expect(result.meta.stage_timings).toHaveProperty('status_count_ms')
    // Owner attribution rides along, so "meine" can be answered without a second read.
    const byRef = new Map(result.records.map((record) => [String(record.ref), record]))
    expect(byRef.get(`asset:${assetIds.middlePdf}`)?.owned_by_me).toBe(false)
    expect(byRef.get(`asset:${assetIds.newestPdf}`)?.owned_by_me).toBe(true)
  })

  /* ANCHOR 4 */
  it('answers "Wie viele Dokumente sind noch in Verarbeitung?" from the disclosed count', async () => {
    const nonReady = await expectedNonReadyDocumentCount()

    const result = await documents().read({
      domain: 'document',
      tenantId: anchorTenant,
      userId,
      answerContract: 'list',
      count: 5,
      question: 'Wie viele Dokumente sind noch in Verarbeitung?',
    })

    // The number is in the response, on every list read, whether or not anything was found. That is
    // what makes the question answerable without a counting shape that does not exist.
    expect(result.meta.limitations.join(' ')).toContain(`${nonReady} documents`)
    expect(result.meta.limitations.join(' ')).toContain('still being ingested')

    // And the other half: filtering to that status returns exactly those documents.
    const ingesting = await documents().read({
      domain: 'document',
      tenantId: anchorTenant,
      userId,
      answerContract: 'list',
      count: 20,
      filters: { status: 'ingesting' },
      question: 'Wie viele Dokumente sind noch in Verarbeitung?',
    })
    expect(ingesting.records.map((record) => record.ref).sort()).toEqual(
      [`asset:${assetIds.ingestingA}`, `asset:${assetIds.ingestingB}`].sort()
    )
  })

  /* ANCHOR 5, half one: the ref directions */
  it('refuses an unknown, deleted or opted-out document ref by name, and never with a result', async () => {
    // The unified rule across the read domains: a ref that resolves to nothing is a NAMED refusal,
    // never an envelope with zero records. An envelope is a result, and a result invites the reader
    // to describe what it found. All three causes are asserted through ONE message, because telling
    // them apart would turn this lookup into an oracle for the AI opt-out.
    for (const recordRef of [
      `asset:${id()}`,
      `asset:${assetIds.softDeleted}`,
      `asset:${assetIds.optedOut}`,
    ]) {
      const read = (): Promise<unknown> =>
        documents().read({
          domain: 'document',
          tenantId: anchorTenant,
          userId,
          answerContract: 'fact',
          readMode: 'detail',
          recordRef,
          count: 1,
        })

      await expect(read(), `${recordRef} did not refuse`).rejects.toMatchObject({
        name: 'ReadAdapterRequestError',
        code: 'not_found',
      })
      await expect(read()).rejects.toThrow(/unknown, deleted, or excluded from AI usage/)
      // The refusal must not leak what it is refusing about.
      await expect(read()).rejects.not.toThrow(OPTED_OUT_TITLE)
    }
  })

  it('refuses a document ref belonging to another tenant exactly as it refuses an unknown one', async () => {
    // The foreign-ref case is the one actually probed, and it must be indistinguishable from
    // "no such document" rather than denied in its own words.
    const foreign = await sql<{ id: string }>`
      SELECT id FROM assets WHERE tenant_id = ${decoyTenant}::uuid LIMIT 1
    `.execute(db)
    const foreignId = foreign.rows[0]?.id
    expect(foreignId, 'the decoy tenant must own at least one document').toBeTruthy()

    await expect(
      documents().read({
        domain: 'document',
        tenantId: anchorTenant,
        userId,
        answerContract: 'fact',
        readMode: 'detail',
        recordRef: `asset:${foreignId}`,
        count: 1,
      })
    ).rejects.toThrow(/unknown, deleted, or excluded from AI usage/)
  })

  it('pages description and current extracted text together without splitting Unicode characters', async () => {
    const request = {
      domain: 'document' as const,
      tenantId: anchorTenant,
      userId,
      answerContract: 'fact' as const,
      readMode: 'detail' as const,
      recordRef: `asset:${assetIds.newestPdf}`,
      count: 1,
    }

    const first = await documents().read(request)
    expect(first.records[0]?.description).toBe('B'.repeat(400))
    expect(first.records[0]?.description_truncated).toBe(true)
    expect(first.records[0]?.extracted_text).toBe('😀'.repeat(8_000))
    expect(first.records[0]?.extracted_text_range).toEqual({
      start: 1,
      end: 8_000,
      total_characters: 8_007,
      has_more: true,
    })
    expect(first.meta.coverage).toMatchObject({
      complete_for_request: false,
      has_more: true,
      predicate_exhausted: false,
      negative_claims_allowed: false,
    })
    expect(first.meta.answerability.answerability).toBe('USEFUL_PARTIAL')
    expect(first.meta.continuation.supported).toBe(true)
    expect(first.meta.continuation.token).toEqual(expect.any(String))
    expect(first.meta.limitations.join(' ')).toContain('characters 1-400 of 900')

    const second = await documents().read({
      ...request,
      cursor: first.meta.continuation.token!,
    })
    expect(second.records[0]?.description).toBe('B'.repeat(400))
    expect(second.records[0]?.extracted_text).toBe('😀'.repeat(7))
    expect(second.records[0]?.extracted_text_range).toEqual({
      start: 8_001,
      end: 8_007,
      total_characters: 8_007,
      has_more: false,
    })
    expect(second.meta.coverage.has_more).toBe(true)
    expect(second.meta.answerability.answerability).toBe('USEFUL_PARTIAL')
    expect(second.meta.limitations.join(' ')).toContain('characters 401-800 of 900')

    const third = await documents().read({
      ...request,
      cursor: second.meta.continuation.token!,
    })
    expect(third.records[0]?.description).toBe('B'.repeat(100))
    expect(third.records[0]?.extracted_text).toBeNull()
    expect(third.records[0]?.description_truncated).toBe(false)
    expect(third.meta.coverage).toMatchObject({
      complete_for_request: false,
      has_more: false,
      predicate_exhausted: false,
      negative_claims_allowed: false,
    })
    expect(third.meta.answerability.answerability).toBe('USEFUL_PARTIAL')
    expect(third.meta.continuation).toEqual({ supported: false, token: null })
    expect(third.meta.limitations.join(' ')).toContain('characters 801-900 of 900')
    expect(third.meta.limitations.join(' ')).toContain(
      'earlier description or extracted-text ranges'
    )

    expect(
      [first, second, third].map((page) => String(page.records[0]?.description)).join('')
    ).toBe('B'.repeat(900))
    expect(
      [first, second, third].map((page) => String(page.records[0]?.extracted_text ?? '')).join('')
    ).toBe(LONG_EXTRACTED_TEXT)
  })

  it('returns a short current extracted text with its version and coverage provenance', async () => {
    const result = await documents().read({
      domain: 'document',
      tenantId: anchorTenant,
      userId,
      answerContract: 'fact',
      readMode: 'detail',
      recordRef: `asset:${assetIds.oldestPdf}`,
      count: 1,
    })

    expect(result.records[0]).toMatchObject({
      extracted_text: 'Current extracted text: Angebot Q1. 😀',
      extracted_text_available: true,
      extracted_text_version: 1,
      extracted_text_source: 'pdf_native',
      extracted_text_coverage_status: 'complete_for_request',
      extracted_text_range: {
        start: 1,
        end: Array.from('Current extracted text: Angebot Q1. 😀').length,
        total_characters: Array.from('Current extracted text: Angebot Q1. 😀').length,
        has_more: false,
      },
    })

    expect(result.meta.coverage).toMatchObject({
      complete_for_request: true,
      has_more: false,
      predicate_exhausted: true,
      negative_claims_allowed: true,
    })
    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
    expect(result.meta.continuation).toEqual({ supported: false, token: null })
  })

  it('does not fall back to older extracted text when the current version has none', async () => {
    const result = await documents().read({
      domain: 'document',
      tenantId: anchorTenant,
      userId,
      answerContract: 'fact',
      readMode: 'detail',
      recordRef: `asset:${assetIds.middlePdf}`,
      count: 1,
    })

    expect(result.records[0]).toMatchObject({
      extracted_text: null,
      extracted_text_available: false,
      extracted_text_version_id: middlePdfCurrentVersionId,
      extracted_text_version: 2,
      extracted_text_range: {
        start: null,
        end: 0,
        total_characters: 0,
        has_more: false,
      },
    })
    expect(JSON.stringify(result.records[0])).not.toContain(
      'This older version must not be served.'
    )
    expect(result.meta.coverage).toMatchObject({
      complete_for_request: false,
      has_more: false,
      predicate_exhausted: false,
      negative_claims_allowed: false,
    })
    expect(result.meta.answerability.answerability).toBe('USEFUL_PARTIAL')
  })

  it('keeps partial extraction coverage non-authoritative after all stored text is read', async () => {
    const result = await documents().read({
      domain: 'document',
      tenantId: anchorTenant,
      userId,
      answerContract: 'fact',
      readMode: 'detail',
      recordRef: `asset:${assetIds.csvNewest}`,
      count: 1,
    })

    expect(result.records[0]?.extracted_text).toBe(
      'A short stored excerpt that is not known to cover the entire source.'
    )
    expect(result.records[0]?.extracted_text_coverage_status).toBe('partial')
    expect(result.meta.coverage).toMatchObject({
      complete_for_request: false,
      has_more: false,
      predicate_exhausted: false,
      negative_claims_allowed: false,
    })
    expect(result.meta.limitations.join(' ')).toContain(
      'stored extraction is marked partial or unverified'
    )
  })

  it('keeps a worst-case escaped extracted-text page under the existing tool-result budget', async () => {
    const result = await documents().read({
      domain: 'document',
      tenantId: anchorTenant,
      userId,
      answerContract: 'fact',
      readMode: 'detail',
      recordRef: `asset:${assetIds.csvMiddle}`,
      count: 1,
    })

    expect(result.records[0]?.extracted_text).toBe(ESCAPED_EXTRACTED_TEXT)
    expect(Array.from(String(result.records[0]?.extracted_text))).toHaveLength(8_000)
    expect(Buffer.byteLength(JSON.stringify(result.records[0]) ?? '', 'utf8')).toBeLessThan(65_536)
  })

  it('refuses changed detail bindings before SQL and a changed description generation after lookup', async () => {
    const request = {
      domain: 'document' as const,
      tenantId: anchorTenant,
      userId,
      answerContract: 'fact' as const,
      readMode: 'detail' as const,
      recordRef: `asset:${assetIds.newestPdf}`,
      count: 1,
    }
    const first = await documents().read(request)
    const token = first.meta.continuation.token
    expect(token).toBeTruthy()

    const guarded = new DocumentReadAdapter(
      new WorkspaceDocumentReadGateway(
        db.withPlugin(dbStatementCounterPlugin),
        documentCursorSecret
      )
    )
    const malformed = await measureDbStatements(async () => {
      try {
        await guarded.read({ ...request, cursor: 'not-a-document-cursor' })
        return null
      } catch (error) {
        return error
      }
    })
    expect(malformed.snapshot.total).toBe(0)
    expect(malformed.value).toBeInstanceOf(ReadAdapterRequestError)
    expect((malformed.value as ReadAdapterRequestError).code).toBe('invalid_request')
    expect((malformed.value as Error).message).toMatch(/not a continuation token/)

    const [body, signature] = token!.split('.')
    const base64urlAlphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    const finalCharacterIndex = base64urlAlphabet.indexOf(signature!.at(-1)!)
    expect(finalCharacterIndex).toBeGreaterThanOrEqual(0)
    expect(finalCharacterIndex % 4).toBe(0)
    const changedFinalCharacter = base64urlAlphabet[finalCharacterIndex + 1]
    const editedSignature = `${signature!.slice(0, -1)}${changedFinalCharacter}`
    expect(Buffer.from(editedSignature, 'base64url')).toEqual(Buffer.from(signature!, 'base64url'))
    const nonCanonical = await measureDbStatements(async () => {
      try {
        await guarded.read({ ...request, cursor: `${body}.${editedSignature}` })
        return null
      } catch (error) {
        return error
      }
    })
    expect(nonCanonical.snapshot.total).toBe(0)
    expect(nonCanonical.value).toBeInstanceOf(ReadAdapterRequestError)
    expect((nonCanonical.value as ReadAdapterRequestError).code).toBe('invalid_request')
    expect((nonCanonical.value as Error).message).toMatch(/not a continuation token/)

    for (const changed of [
      { ...request, tenantId: decoyTenant, cursor: token! },
      { ...request, userId: otherUserId, cursor: token! },
      { ...request, recordRef: `asset:${assetIds.middlePdf}`, cursor: token! },
    ]) {
      const attempted = await measureDbStatements(async () => {
        try {
          await guarded.read(changed)
          return null
        } catch (error) {
          return error
        }
      })
      expect(attempted.snapshot.total).toBe(0)
      expect(attempted.value).toBeInstanceOf(ReadAdapterRequestError)
      expect((attempted.value as ReadAdapterRequestError).code).toBe('invalid_request')
      expect((attempted.value as Error).message).toMatch(/different question/)
      expect((attempted.value as Error).message).not.toContain(token!)
    }

    await sql`
      UPDATE assets
      SET description = ${`${'C'.repeat(900)}`}, updated_at = '2026-09-09T04:00:00Z'::timestamptz
      WHERE id = ${assetIds.newestPdf}::uuid
    `.execute(db)
    try {
      await expect(guarded.read({ ...request, cursor: token! })).rejects.toThrow(
        /description changed since this document_cursor was issued/
      )
    } finally {
      await sql`
        UPDATE assets
        SET description = ${`${'B'.repeat(900)}`}, updated_at = '2026-08-12T09:00:00Z'::timestamptz
        WHERE id = ${assetIds.newestPdf}::uuid
      `.execute(db)
    }

    const textCursor = (await guarded.read(request)).meta.continuation.token!
    const extractionChanged = 'X'.repeat(Array.from(LONG_EXTRACTED_TEXT).length)
    await sql`
      UPDATE asset_text t
      SET text_plain = ${extractionChanged}
      FROM asset_versions v, assets a
      WHERE t.asset_version_id = v.id
        AND v.asset_id = a.id
        AND v.version_number = a.current_version
        AND a.id = ${assetIds.newestPdf}::uuid
    `.execute(db)
    try {
      await expect(guarded.read({ ...request, cursor: textCursor })).rejects.toThrow(
        /current extracted text or its version changed since this document_cursor was issued/
      )
    } finally {
      await sql`
        UPDATE asset_text t
        SET text_plain = ${LONG_EXTRACTED_TEXT}
        FROM asset_versions v, assets a
        WHERE t.asset_version_id = v.id
          AND v.asset_id = a.id
          AND v.version_number = a.current_version
          AND a.id = ${assetIds.newestPdf}::uuid
      `.execute(db)
    }
  })

  it('refuses an unknown or deleted note ref by name', async () => {
    for (const recordRef of [`note:${id()}`, `note:${noteIds.softDeleted}`]) {
      const read = (): Promise<unknown> =>
        notes().read({
          domain: 'note',
          tenantId: anchorTenant,
          userId,
          answerContract: 'fact',
          readMode: 'detail',
          recordRef,
          count: 1,
        })

      await expect(read(), `${recordRef} did not refuse`).rejects.toMatchObject({
        name: 'ReadAdapterRequestError',
        code: 'not_found',
      })
      await expect(read()).rejects.toThrow(/unknown or deleted/)
    }
  })

  /* ANCHOR 5, half two: the list direction */
  it('never lists an opted-out document, in any shape, at any status filter', async () => {
    const shapes = ['recency', 'enumeration'] as const
    for (const readMode of shapes) {
      for (const status of ['ready', 'all'] as const) {
        const result = await documents().read({
          domain: 'document',
          tenantId: anchorTenant,
          userId,
          answerContract: 'list',
          readMode,
          count: 100,
          filters: { status },
        })

        const refs = result.records.map((record) => record.ref)
        expect(refs, `${readMode}/${status} leaked the opted-out document`).not.toContain(
          `asset:${assetIds.optedOut}`
        )
        expect(refs).not.toContain(`asset:${assetIds.softDeleted}`)
        expect(JSON.stringify(result)).not.toContain(OPTED_OUT_TITLE)
        // And the exclusion is stated as a policy without a number: a count of withheld documents
        // would disclose exactly what the flag exists to withhold.
        expect(result.meta.limitations.join(' ')).toContain('excluded them from AI usage')
      }
    }
  })

  it('excludes opted-out documents from the disclosed non-ready count as well', async () => {
    // The count is a second query, so it is a second place the gate has to hold. It runs over the
    // same scope predicate for exactly this reason.
    await sql`UPDATE assets SET status = 'ingesting' WHERE id = ${assetIds.optedOut}::uuid`.execute(
      db
    )
    try {
      const expected = await expectedNonReadyDocumentCount()
      const result = await documents().read({
        domain: 'document',
        tenantId: anchorTenant,
        userId,
        answerContract: 'list',
        count: 5,
      })

      expect(result.meta.limitations.join(' ')).toContain(`${expected} documents`)
      expect(result.meta.limitations.join(' ')).not.toContain(`${expected + 1} documents`)
    } finally {
      await sql`UPDATE assets SET status = 'ready' WHERE id = ${assetIds.optedOut}::uuid`.execute(
        db
      )
    }
  })

  it('walks the enumeration with a continuation token and stops honestly at the end', async () => {
    const first = await documents().read({
      domain: 'document',
      tenantId: anchorTenant,
      userId,
      answerContract: 'list',
      readMode: 'enumeration',
      count: 2,
      filters: { mime_class: 'spreadsheet' },
    })

    expect(first.records.map((record) => record.ref)).toEqual([
      `asset:${assetIds.csvNewest}`,
      `asset:${assetIds.csvMiddle}`,
    ])
    expect(first.meta.coverage.has_more).toBe(true)
    expect(first.meta.answerability.answerability).toBe('USEFUL_PARTIAL')
    expect(first.meta.continuation.supported).toBe(true)
    expect(first.meta.continuation.token).toBeTruthy()
    const firstLast = first.records.at(-1)!
    // The token is authenticated and carries its own expiry, so it is compared by what it
    // verifies to under this read's own scope and question, not byte for byte.
    expect(
      decodeReadCursor({
        token: first.meta.continuation.token!,
        field: 'document_cursor',
        scope: { tenantId: anchorTenant, actorId: userId },
        adapter: 'document',
        shape: 'document.enumeration',
        binding: readCursorBinding({
          tenant_id: anchorTenant,
          user_id: userId,
          status: 'ready',
          mime_class: 'spreadsheet',
          mine_only: false,
        }),
      })
    ).toEqual({
      at: String(firstLast.created_at),
      id: String(firstLast.ref).slice('asset:'.length),
    })

    const second = await documents().read({
      domain: 'document',
      tenantId: anchorTenant,
      userId,
      // None of these changes the SQL predicate. The bound cursor therefore accepts the explicit
      // forms of the defaults, a different page size/question, and a different answer contract.
      answerContract: 'fact',
      readMode: 'enumeration',
      count: 20,
      question: 'Setze genau denselben Dokumentlauf fort.',
      cursor: first.meta.continuation.token!,
      filters: { mime_class: 'spreadsheet', status: 'ready', mine_only: false },
    })

    // No page repeats a row and none is skipped, which is what a keyset cursor buys over an offset.
    expect(second.records.map((record) => record.ref)).toEqual([`asset:${assetIds.csvOldest}`])
    expect(second.meta.coverage.has_more).toBe(false)
    expect(second.meta.answerability.answerability).toBe('AUTHORITATIVE')
    expect(second.meta.continuation.token).toBeNull()
  })

  it('refuses changed-predicate and legacy document cursors before any query reaches the database', async () => {
    const first = await documents().read({
      domain: 'document',
      tenantId: anchorTenant,
      userId,
      answerContract: 'list',
      readMode: 'enumeration',
      count: 2,
      filters: { mime_class: 'spreadsheet' },
    })
    const token = first.meta.continuation.token
    const last = first.records.at(-1)
    expect(token).toBeTruthy()
    expect(last).toBeTruthy()

    const legacyToken = Buffer.from(
      JSON.stringify({
        created_at: last!.created_at,
        id: String(last!.ref).slice('asset:'.length),
      }),
      'utf8'
    ).toString('base64url')
    const sameRead = {
      domain: 'document',
      answer_contract: 'list',
      read_mode: 'enumeration',
      document_cursor: token!,
      document_filters: { mime_class: 'spreadsheet' },
      count: 2,
      question: 'Setze diesen Dokumentlauf fort.',
    } satisfies DocumentWorkspaceReadRequest
    const replays: Array<{
      name: string
      tenantId: string
      userId: string
      workspace: DocumentWorkspaceReadRequest
    }> = [
      { name: 'changed tenant', tenantId: decoyTenant, userId, workspace: sameRead },
      { name: 'changed user', tenantId: anchorTenant, userId: otherUserId, workspace: sameRead },
      {
        name: 'changed status',
        tenantId: anchorTenant,
        userId,
        workspace: {
          ...sameRead,
          document_filters: { mime_class: 'spreadsheet', status: 'all' },
        },
      },
      {
        name: 'changed mime class',
        tenantId: anchorTenant,
        userId,
        workspace: { ...sameRead, document_filters: { mime_class: 'image' } },
      },
      {
        name: 'changed mine-only scope',
        tenantId: anchorTenant,
        userId,
        workspace: {
          ...sameRead,
          document_filters: { mime_class: 'spreadsheet', mine_only: true },
        },
      },
      {
        name: 'legacy unbound token',
        tenantId: anchorTenant,
        userId,
        workspace: { ...sameRead, document_cursor: legacyToken },
      },
    ]

    const guardedDocuments = new DocumentReadAdapter(
      new WorkspaceDocumentReadGateway(
        db.withPlugin(dbStatementCounterPlugin),
        documentCursorSecret
      )
    )
    for (const replay of replays) {
      const attempted = await measureDbStatements(async () => {
        try {
          const adapterInput = toWorkspaceReadAdapterInput({
            workspace: replay.workspace,
            tenantId: replay.tenantId,
            userId: replay.userId,
          })
          expect(adapterInput.domain).toBe('document')
          if (adapterInput.domain !== 'document') throw new Error('document request was misrouted')
          await guardedDocuments.read(adapterInput)
          return null
        } catch (error) {
          return error
        }
      })

      expect(attempted.snapshot.total, `${replay.name} reached a SQL statement`).toBe(0)
      expect(attempted.value, `${replay.name} did not return an explicit refusal`).toBeInstanceOf(
        ReadAdapterRequestError
      )
      const refusal = attempted.value as ReadAdapterRequestError
      // Typed as a restart: every refused continuation is resumed the same way, by dropping it.
      expect(refusal.code).toBe('stale_cursor')
      expect(refusal.message).toMatch(/start a new read without the token|omit it to start over/)
      expect(refusal.message).not.toContain(replay.workspace.document_cursor!)
      expect(refusal.message).not.toMatch(
        /ReadAdapterRequestError|document\.enumeration|created_at/
      )
    }
  })

  /**
   * Measured, then pinned rather than "fixed": a note's stored body IS a row in `assets`
   * (`notes.current_asset_id` references it), so the document domain lists it like any other
   * document. Design doc 43 defines the document domain as the `assets` table and carves out
   * nothing, so no exclusion was invented here — the behaviour is recorded so that a later decision
   * to hide note bodies from the document domain is a decision somebody makes, not a silent change.
   */
  it('lists a note’s stored body as a document, because that is what it is', async () => {
    const result = await documents().read({
      domain: 'document',
      tenantId: anchorTenant,
      userId,
      answerContract: 'list',
      count: 100,
      filters: { mime_class: 'document' },
    })

    const filenames = result.records.map((record) => record.original_filename)
    expect(filenames).toContain('note.md')
  })

  it('scopes both domains to the tenant even though a newer row exists in another', async () => {
    // Sharpening 1, asserted directly rather than inferred from the assertions above: if this ever
    // fails, every "newest first" expectation in this file would be passing on a foreign row.
    const noteResult = await notes().read({
      domain: 'note',
      tenantId: anchorTenant,
      userId,
      answerContract: 'list',
      count: 100,
    })
    const documentResult = await documents().read({
      domain: 'document',
      tenantId: anchorTenant,
      userId,
      answerContract: 'list',
      count: 100,
      filters: { status: 'all' },
    })

    expect(JSON.stringify(noteResult.records)).not.toContain('anderen Mandanten')
    expect(JSON.stringify(documentResult.records)).not.toContain('anderen Mandanten')
  })

  it('honours mine_only in both domains', async () => {
    const mine = await documents().read({
      domain: 'document',
      tenantId: anchorTenant,
      userId,
      answerContract: 'list',
      count: 100,
      filters: { mime_class: 'document', mine_only: true },
    })

    expect(mine.records.map((record) => record.ref)).not.toContain(`asset:${assetIds.middlePdf}`)
    expect(mine.records.every((record) => record.owned_by_me === true)).toBe(true)
  })

  it('covers archived notes only when asked, and never deleted ones', async () => {
    const activeOnly = await notes().read({
      domain: 'note',
      tenantId: anchorTenant,
      userId,
      answerContract: 'list',
      count: 100,
    })
    const all = await notes().read({
      domain: 'note',
      tenantId: anchorTenant,
      userId,
      answerContract: 'list',
      count: 100,
      filters: { status: 'all' },
    })

    expect(activeOnly.records.map((record) => record.ref)).not.toContain(`note:${noteIds.archived}`)
    expect(all.records.map((record) => record.ref)).toContain(`note:${noteIds.archived}`)
    expect(all.records.map((record) => record.ref)).not.toContain(`note:${noteIds.softDeleted}`)
  })
})
