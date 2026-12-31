import type { FastifyRequest } from 'fastify'
import { sql, type Kysely } from 'kysely'
import { ContactsLinkedNotesPageSchema } from '@sara/contracts'
import { getDatabase, type Database } from '../../../config/database'
import { resolveAuthorizedContactScope } from '../read/scope/AuthorizedContactScope'
import {
  activityScope,
  boundedLimit,
  decodeActivityCursor,
  encodeActivityCursor,
  iso,
  isMissingSchema,
  sortKey,
} from './page'

type LinkedNotesPage = ReturnType<typeof ContactsLinkedNotesPageSchema.parse>

/** Notes link a contact under either entity type; both mean this person. */
export const CONTACT_NOTE_ENTITY_TYPES = ['person', 'contact'] as const

interface NoteRow {
  id: string
  title: string | null
  status: string
  pinned: boolean | null
  owner_id: string
  owner_name: string | null
  version: number | string | null
  link_types: string[] | null
  created_at: Date
  updated_at: Date
  sort_key?: string
}

export function presentLinkedNote(row: NoteRow) {
  const version = row.version === null ? null : Number(row.version)
  return {
    id: row.id,
    title: row.title ?? '',
    status: row.status,
    pinned: Boolean(row.pinned),
    version: version && version > 0 ? version : null,
    owner: { id: row.owner_id, name: row.owner_name },
    link_types: [...new Set(row.link_types ?? [])].sort(),
    created_at: iso(row.created_at)!,
    updated_at: iso(row.updated_at)!,
    href: `/notes?note=${encodeURIComponent(row.id)}`,
  }
}

/**
 * Notes linked to the contact, as one list over both link types (`person` and `contact`), each
 * note once, newest change first. Visibility is the notes domain's own list rule (`GET
 * /api/notes`: every note of the tenant that is not deleted), narrowed to the linked ones.
 */
export class ContactLinkedNotesReader {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async read(
    request: FastifyRequest,
    contactId: string,
    input: { limit?: number; cursor?: string } = {}
  ): Promise<LinkedNotesPage> {
    const scope = await resolveAuthorizedContactScope(this.db, request, contactId)
    const cursor = decodeActivityCursor('linked_notes', input.cursor)
    const limit = boundedLimit(input.limit)
    const tenantId = scope.tenantId
    const base = {
      kind: 'linked_notes' as const,
      contact_id: contactId,
      scope: activityScope(scope),
      sources: ['note_links', 'notes'],
    }
    const types = sql.join(CONTACT_NOTE_ENTITY_TYPES.map((type) => sql`${type}`))
    const linked = sql`nl.tenant_id = n.tenant_id AND nl.note_id = n.id
      AND nl.entity_type IN (${types}) AND nl.entity_id = ${contactId}::uuid`
    const predicate = sql`n.tenant_id = ${tenantId}::uuid AND n.status <> 'deleted'
      AND n.deleted_at IS NULL AND EXISTS (SELECT 1 FROM note_links nl WHERE ${linked})`
    const after = cursor
      ? sql`AND (n.updated_at, n.id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`
      : sql``
    try {
      const [total, page] = await Promise.all([
        sql<{ total: string }>`SELECT count(*)::text AS total FROM notes n
          WHERE ${predicate}`.execute(this.db),
        sql<NoteRow>`SELECT n.id, n.title, n.status::text AS status, n.pinned, n.owner_id,
            n.created_at, n.updated_at, ${sortKey(sql`n.updated_at`)} AS sort_key,
            (SELECT max(v.version_number) FROM note_versions v
              WHERE v.tenant_id = n.tenant_id AND v.note_id = n.id) AS version,
            (SELECT nullif(btrim(coalesce(up.display_name, up.full_name, '')), '')
              FROM user_profiles up
              WHERE up.tenant_id = n.tenant_id AND (up.user_id = n.owner_id OR up.id = n.owner_id)
              ORDER BY (up.user_id = n.owner_id) DESC LIMIT 1) AS owner_name,
            (SELECT array_agg(DISTINCT nl.link_type::text) FROM note_links nl WHERE ${linked})
              AS link_types
          FROM notes n
          WHERE ${predicate} ${after}
          ORDER BY n.updated_at DESC, n.id DESC LIMIT ${limit + 1}`.execute(this.db),
      ])
      const rows = page.rows.slice(0, limit)
      const last = rows.at(-1)
      return ContactsLinkedNotesPageSchema.parse({
        ...base,
        items: rows.map(presentLinkedNote),
        count: { value: Number(total.rows[0]?.total ?? 0), relation: 'exact' },
        next_cursor:
          page.rows.length > limit && last
            ? encodeActivityCursor('linked_notes', { at: last.sort_key!, id: last.id })
            : null,
        coverage: { quality: 'complete', reason_codes: [] },
      })
    } catch (error) {
      if (!isMissingSchema(error)) throw error
      return ContactsLinkedNotesPageSchema.parse({
        ...base,
        items: [],
        count: { value: null, relation: 'unknown' },
        next_cursor: null,
        coverage: { quality: 'unknown', reason_codes: ['notes_source_unavailable'] },
      })
    }
  }
}
