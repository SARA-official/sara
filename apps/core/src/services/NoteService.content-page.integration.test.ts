import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Kysely } from 'kysely'

import type { Database } from '../config/database'
import { createTestDb, ensureTenant, id } from '../tests/heartbeat/test-fixtures'
import { NoteService } from './NoteService'

const tenantId = id()
const ownerId = id()
const noteId = id()
const assetId = id()
const assetVersionId = id()
const markdown = 'This is a dummy note. 313'

let db: Kysely<Database>

describe('NoteService.getContentPage', () => {
  beforeAll(async () => {
    db = createTestDb()
    await ensureTenant(db, tenantId)
    const now = new Date()

    await db
      .insertInto('assets')
      .values({
        id: assetId,
        tenant_id: tenantId,
        owner_id: ownerId,
        title: 'Dummy!Note',
        description: null,
        original_filename: 'note.md',
        mime: 'text/markdown',
        size_bytes: markdown.length,
        read_only: false,
        no_ai_usage: false,
        current_version: 1,
        status: 'ready',
        created_at: now,
        updated_at: now,
      })
      .execute()
    await db
      .insertInto('asset_versions')
      .values({
        id: assetVersionId,
        asset_id: assetId,
        version_number: 1,
        storage_bucket: 'assets',
        storage_path: `tests/${assetVersionId}/note.md`,
        filename: 'note.md',
        mime: 'text/markdown',
        size_bytes: markdown.length,
        checksum: null,
        metadata: {},
        status: 'ready',
        created_by: ownerId,
        created_at: now,
        updated_at: now,
      })
      .execute()
    await db
      .insertInto('asset_text')
      .values({
        asset_version_id: assetVersionId,
        text_plain: markdown,
        text_source: 'md',
        confidence: 1,
        created_at: now,
        updated_at: now,
      })
      .execute()
    await db
      .insertInto('notes')
      .values({
        id: noteId,
        tenant_id: tenantId,
        owner_id: ownerId,
        title: 'Dummy!Note',
        status: 'active',
        pinned: false,
        note_folder_id: null,
        current_asset_id: assetId,
        current_asset_version_id: assetVersionId,
        preview_text: markdown,
        word_count: 6,
        created_at: now,
        updated_at: now,
        deleted_at: null,
      })
      .execute()
  })

  afterAll(async () => {
    await db.deleteFrom('notes').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('asset_text').where('asset_version_id', '=', assetVersionId).execute()
    await db.deleteFrom('asset_versions').where('asset_id', '=', assetId).execute()
    await db.deleteFrom('assets').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('tenant').where('id', '=', tenantId).execute()
    await db.destroy()
  })

  it('reads a bounded page with numeric substring bounds', async () => {
    const result = await new NoteService(db).getContentPage({
      tenantId,
      noteId,
      page: 1,
      pageSize: 500,
    })

    expect(result.markdown).toBe(markdown)
    expect(result.page_info).toMatchObject({
      page: 1,
      total: markdown.length,
      has_next_page: false,
    })
  })
})
