import { sql, type Kysely } from 'kysely'
import { noteTitleOpenToAi } from './noteTitleOpenToAi'

import { getDatabase, type Database, type NoteStatus } from '../../config/database'
import { readInDatabaseTransaction } from '../../config/database-query-access'
import { truncateText } from '../../ai-employees/canonical/tools/executor/shared'
import type { NoteReadGateway, NoteReadResult, NoteWorkspaceReadInput } from './NoteReadAdapter'
import {
  COVERAGE_MATCH_COUNT_CEILING,
  ReadAdapterRequestError,
  decodeReadOffsetCursor,
  decodeReadCursor,
  encodeReadCursor,
  encodeReadOffsetCursor,
  readCursorBinding,
  readCursorStaleError,
  saturatedMatchCountLimitation,
} from './ReadAdapter'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/**
 * How much of a note's title a record carries, in characters.
 *
 * The column is unbounded; 160 is the length past which a title has stopped being an identifier and
 * started being content, and content is what `preview_text` is for.
 */
export const NOTE_TITLE_CHARS = 160

/**
 * The stored preview is carried as it stands.
 *
 * Measured on the owner tenant 2026-08-28: 17 notes, `preview_text` averaging 254 and never
 * exceeding 280 characters, because the notes pipeline writes it bounded. Re-truncating a value
 * that is already bounded at the source would only add a second, lower cap that nobody reviewed --
 * the constant is here so the assumption is visible and testable rather than implicit.
 */
export const NOTE_PREVIEW_TEXT_CHARS = 280

/**
 * The detail shape's body budget, in characters.
 *
 * A short note arrives whole. Longer current-version text is returned in exact Unicode code-point
 * pages, with an explicit note_cursor leading to every remaining character.
 */
export const NOTE_DETAIL_BODY_CHARS = 2_000

interface NoteRow {
  id: string
  title: string
  preview_text: string | null
  word_count: number | null
  status: NoteStatus
  pinned: boolean
  note_folder_id: string | null
  owner_id: string
  created_at: Date
  updated_at: Date
  current_asset_id: string | null
  current_asset_version_id: string | null
}

interface NoteTextRow extends NoteRow {
  body_length: number | null
  revision: string
}

/** Whole milliseconds since `startedAt`. Never negative, so a clock step cannot produce a lie. */
function elapsedMs(startedAt: number): number {
  return Math.max(0, Date.now() - startedAt)
}

function isoOf(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

function refUuid(input: { ref: string | undefined; prefix: string; field: string }): string {
  const raw = input.ref?.trim() ?? ''
  const expected = `${input.prefix}:<uuid>`
  const match = raw.startsWith(`${input.prefix}:`) ? raw.slice(input.prefix.length + 1) : null
  if (!match || !UUID_PATTERN.test(match)) {
    throw new ReadAdapterRequestError(
      'invalid_request',
      `workspace_read note ${input.field} must be ${expected}.`
    )
  }
  return match
}

/**
 * The preview projection for one note row: an explicit allow-list, in the #692 pattern.
 *
 * The measured shape of this table is what makes the projection trivial -- the row already IS the
 * preview. `current_asset_id` and `current_asset_version_id` are the two columns deliberately not
 * carried: they are storage addresses inside the DAM, they answer no note question, and a ref the
 * model can neither read nor pass anywhere is disclosure mass with no use.
 */
export function notePreviewRecord(row: NoteRow, userId: string): Record<string, unknown> {
  return {
    ref: `note:${row.id}`,
    title: truncateText(row.title, NOTE_TITLE_CHARS),
    preview_text: row.preview_text,
    word_count: row.word_count,
    status: row.status,
    pinned: row.pinned,
    updated_at: isoOf(row.updated_at),
    created_at: isoOf(row.created_at),
    folder_ref: row.note_folder_id ? `note_folder:${row.note_folder_id}` : null,
    owned_by_me: row.owner_id === userId,
  }
}

/**
 * What every note read is missing, said out loud whether or not it bit this time.
 *
 * Unconditional on purpose: it is a statement about the shape, not about one result, and a
 * limitation that appears only when it bites is a limitation the caller cannot plan around.
 */
function noteShapeLimitations(): string[] {
  return [
    'Search matches a literal case-insensitive phrase in readable current-version text or its note title. It is not semantic search; a missing match does not prove absence of a person or fact, and missing/partial extractions are not searched in full.',
    'Deleted notes are excluded from every note read and are not counted.',
    'Note folders are not enumerable through this surface; a folder can only be filtered by an already-known folder_ref.',
  ]
}

// Metadata-only detail stays available. Content and continuation require the exact current version to belong to this
// note's asset and remain readable on every page.
const noteTextSource = sql`public.notes n
  LEFT JOIN public.assets a ON a.id = n.current_asset_id AND a.tenant_id = n.tenant_id
    AND a.deleted_at IS NULL AND a.status <> 'deleted' AND a.no_ai_usage = FALSE
  LEFT JOIN public.asset_versions v ON v.id = n.current_asset_version_id
    AND v.asset_id = a.id AND v.deleted_at IS NULL
  LEFT JOIN public.asset_text t ON t.asset_version_id = v.id`

/**
 * Reads the workspace `notes` table directly.
 *
 * The native recency scan stays bounded. Dated changes reuse its predicate with keyset paging and
 * a whole-window count. Search and detail continuation recheck deletion, version and AI eligibility
 * in a repeatable-read snapshot and refuse changed source revisions.
 *
 * `note.recency` rides whichever of the four measured indexes the filters select --
 * `(tenant, owner, updated_at DESC)`, `(tenant, status, updated_at DESC)`,
 * `(tenant, pinned, updated_at DESC)`, `(tenant, folder, updated_at DESC)`. No new index is needed
 * and none is added.
 */
export class WorkspaceNoteReadGateway implements NoteReadGateway {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async recency(input: NoteWorkspaceReadInput): Promise<NoteReadResult> {
    return this.readRecency(input)
  }

  async recentChanges(input: NoteWorkspaceReadInput, dateRange: { from: string; to: string }): Promise<NoteReadResult> {
    return this.readRecency(input, dateRange)
  }

  private async readRecency(input: NoteWorkspaceReadInput, dateRange?: { from: string; to: string }): Promise<NoteReadResult> {
    const filters = input.filters ?? {}
    const status = filters.status ?? 'active'
    // Soft deletion is checked both ways on purpose. The table carries a `deleted_at` column AND a
    // 'deleted' status value, and the existing note read paths consult only the second -- so a row
    // stamped one way and not the other is readable today. Here neither form is readable.
    let where = sql`n.tenant_id = ${input.tenantId}::uuid
      AND n.deleted_at IS NULL
      AND n.status <> 'deleted'`
    if (filters.title) where = sql`${where} AND ${noteTitleOpenToAi} AND position(lower(${filters.title}) in lower(n.title)) > 0`
    if (status !== 'all') where = sql`${where} AND n.status = ${status}`
    if (filters.pinned_only === true) where = sql`${where} AND n.pinned = TRUE`
    if (filters.mine_only === true) where = sql`${where} AND n.owner_id = ${input.userId}::uuid`
    if (filters.folder_ref) {
      const folderId = refUuid({
        ref: filters.folder_ref,
        prefix: 'note_folder',
        field: 'note_filters.folder_ref',
      })
      where = sql`${where} AND n.note_folder_id = ${folderId}::uuid`
    }

    const claims = {
      scope: { tenantId: input.tenantId, actorId: input.userId },
      adapter: 'note', shape: 'note.recency.changes', binding: readCursorBinding({ dateRange, filters }),
    } as const
    if (dateRange) where = sql`${where} AND n.updated_at >= ${dateRange.from}::timestamptz AND n.updated_at < ${dateRange.to}::timestamptz`
    const paged = Boolean(dateRange || filters.title)
    const position = paged && input.cursor
      ? decodeReadCursor({ ...claims, token: input.cursor, field: 'note_cursor' })
      : null
    const remaining = position
      ? sql`${where} AND (n.updated_at, n.id) < (${position.at}::timestamptz, ${position.id}::uuid)`
      : where
    const count = Math.min(100, Math.max(1, input.count))
    const queryStartedAt = Date.now()
    // count + 1 is the probe: the extra row is never returned, it only establishes whether more
    // exist. A window that came back full and a window that exhausted its predicate are different
    // claims, and this is the cheapest honest way to tell them apart.
    const rows = await sql<NoteRow & { change_at?: string }>`
      SELECT n.id, n.title, n.preview_text, n.word_count, n.status, n.pinned,
             n.note_folder_id, n.owner_id, n.created_at, n.updated_at,
             n.current_asset_id, n.current_asset_version_id
             ${paged ? sql`, to_char(n.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS change_at` : sql``}
      FROM public.notes n
      WHERE ${remaining}
      ORDER BY n.updated_at DESC, n.id DESC
      LIMIT ${count + 1}
    `.execute(this.db)
    // The probe answers whether another page exists. Count the requested window before applying
    // the cursor. The undated native read keeps its existing count ceiling.
    const matchCountStartedAt = Date.now()
    const matched = await sql<{ matched: number }>`
      SELECT count(*)::int AS matched
      FROM (
        SELECT 1 FROM public.notes n
        WHERE ${where}
        ${paged ? sql`` : sql`LIMIT ${COVERAGE_MATCH_COUNT_CEILING}`}
      ) bounded
    `.execute(this.db)
    const matchCountMs = elapsedMs(matchCountStartedAt)
    const queryMs = elapsedMs(queryStartedAt)

    const hasMore = rows.rows.length > count
    const page = rows.rows.slice(0, count)
    const records = page.map(row => ({ ...notePreviewRecord(row, input.userId),
      ...(row.change_at ? { updated_at: row.change_at } : {}),
    }))
    const matchedTotal = matched.rows[0]?.matched ?? 0
    const last = page.at(-1)

    return {
      records,
      source_refs: records.map((record) => String(record.ref)),
      // The matching population, never below what was returned.
      examined_count: Math.max(matchedTotal, records.length),
      returned_count: records.length,
      has_more: hasMore,
      ...(paged ? { continuation: { supported: true,
        token: hasMore && last?.change_at ? encodeReadCursor({ ...claims, position: { at: last.change_at, id: last.id } }) : null,
      } } : {}),
      limitations: [
        ...noteShapeLimitations(),
        ...(!paged && matchedTotal >= COVERAGE_MATCH_COUNT_CEILING
          ? [saturatedMatchCountLimitation('notes')]
          : []),
        `Notes are ordered by last change, newest first${status === 'all' ? '' : `, and this read covered ${status} notes only`}.`,
      ],
      stage_timings: { query_ms: queryMs, match_count_ms: matchCountMs },
    }
  }

  async search(input: NoteWorkspaceReadInput): Promise<NoteReadResult> {
    const query = input.query?.trim()
    if (!query) throw new ReadAdapterRequestError('invalid_request', 'Note search requires query.')
    const filters = input.filters ?? {}
    const status = filters.status ?? 'active'
    const count = Math.min(100, Math.max(1, input.count))
    let where = sql`n.tenant_id = ${input.tenantId}::uuid AND n.deleted_at IS NULL
      AND n.status <> 'deleted' AND a.tenant_id = n.tenant_id AND a.deleted_at IS NULL
      AND a.status <> 'deleted' AND a.no_ai_usage = FALSE AND t.text_plain <> ''`
    if (filters.title) where = sql`${where} AND position(lower(${filters.title}) in lower(n.title)) > 0`
    if (status !== 'all') where = sql`${where} AND n.status = ${status}`
    if (filters.pinned_only) where = sql`${where} AND n.pinned = TRUE`
    if (filters.mine_only) where = sql`${where} AND n.owner_id = ${input.userId}::uuid`
    if (filters.folder_ref)
      where = sql`${where} AND n.note_folder_id = ${refUuid({
        ref: filters.folder_ref,
        prefix: 'note_folder',
        field: 'note_filters.folder_ref',
      })}::uuid`
    // position() is literal: %, _ and backslashes supplied by the caller are not SQL wildcards.
    // Several literals are still one scan. Each note then says which of them it contains, with the text around it.
    const terms = input.anyOf?.length ? [...input.anyOf] : undefined
    const contains = sql`position(lower(term.word) in lower(n.title)) > 0 OR position(lower(term.word) in lower(t.text_plain)) > 0`
    where = terms ? sql`${where} AND EXISTS (SELECT 1 FROM unnest(${terms}::text[]) AS term(word) WHERE ${contains})`
      : sql`${where} AND (position(lower(${query}) in lower(n.title)) > 0
      OR position(lower(${query}) in lower(t.text_plain)) > 0)`
    const from = sql`public.notes n
      JOIN public.assets a ON a.id = n.current_asset_id
      JOIN public.asset_versions v ON v.id = n.current_asset_version_id
        AND v.asset_id = a.id AND v.deleted_at IS NULL
      JOIN public.asset_text t ON t.asset_version_id = v.id`
    const startedAt = Date.now()
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (trx) => {
        const census = await sql<{ matched: number; revision: string }>`
        SELECT count(*)::int AS matched, md5(COALESCE(string_agg(concat_ws(':', n.id, n.updated_at, n.title, n.status,
            n.pinned, n.note_folder_id, n.owner_id, v.id, md5(t.text_plain)), ',' ORDER BY n.id), '')) AS revision
        FROM ${from} WHERE ${where}
      `.execute(trx)
        const population = census.rows[0]!
        const claims = {
          scope: { tenantId: input.tenantId, actorId: input.userId },
          adapter: 'note' as const,
          shape: 'note.literal_search',
          binding: readCursorBinding({
            query,
            ...(terms ? { anyOf: terms } : {}),
            filters: {
              status,
              pinned_only: !!filters.pinned_only,
              mine_only: !!filters.mine_only,
              folder_ref: filters.folder_ref ?? null,
              ...(filters.title ? { title: filters.title } : {}),
            },
            count,
          }),
          revision: population.revision,
        }
        const position = input.cursor
          ? decodeReadOffsetCursor({ ...claims, token: input.cursor, field: 'note_cursor' })
          : { offset: 0, character: 0 }
        if (position.character !== 0 || position.offset > population.matched) {
          throw readCursorStaleError('note_cursor', 'revision_changed')
        }
        const result = await sql<NoteRow & { source_excerpt: string; body_length: number; matched_terms: Record<string, string> | null }>`
        SELECT n.id, n.title, NULL::text AS preview_text, n.word_count, n.status, n.pinned,
          n.note_folder_id, n.owner_id, n.created_at, n.updated_at,
          n.current_asset_id, n.current_asset_version_id,
          substring(t.text_plain FROM CASE WHEN char_length(t.text_plain) <= 500 THEN 1
            ELSE greatest(1, position(lower(${query}) in lower(t.text_plain)) - 120) END
            FOR 500) AS source_excerpt, char_length(t.text_plain) AS body_length,
          ${terms ? sql`(SELECT jsonb_object_agg(term.word, substring(t.text_plain FROM greatest(1, position(lower(term.word) in lower(t.text_plain)) - 200) FOR 700))
            FROM unnest(${terms}::text[]) AS term(word) WHERE ${contains})` : sql`NULL::jsonb`} AS matched_terms
        FROM ${from} WHERE ${where}
        ORDER BY n.updated_at DESC, n.id DESC OFFSET ${position.offset} LIMIT ${count + 1}
      `.execute(trx)
        const page = result.rows.slice(0, count)
        const hasMore = result.rows.length > count
        const records = page.map((row) => ({
          ...notePreviewRecord(row, input.userId),
          source_excerpt: row.source_excerpt,
          source_excerpt_is_full_body: row.body_length <= 500,
          ...(terms ? { matched_terms: row.matched_terms } : {}),
          full_text_read: { domain: 'note', read_mode: 'detail', record_ref: `note:${row.id}` },
        }))
        return {
          records,
          source_refs: records.map((row) => String(row.ref)),
          examined_count: Math.max(0, population.matched - position.offset),
          returned_count: records.length,
          has_more: hasMore,
          predicate_exhausted: false,
          negative_claims_allowed: false,
          continuation: {
            supported: true,
            token: hasMore
              ? encodeReadOffsetCursor({
                  ...claims,
                  position: { offset: position.offset + records.length, character: 0 },
                })
              : null,
          },
          limitations: [
            ...noteShapeLimitations(),
            `Literal search covered ${status} notes with readable, nonempty current-version extracted text. Notes without readable text were excluded before matching/counting, including title matches.`,
            'Each source_excerpt is at most 500 Unicode characters near the literal match, not a summary or the complete body unless explicitly marked. Use its note detail selector and follow note_cursor for full text.',
            `Matching positions ${records.length ? position.offset + 1 : 0}-${position.offset + records.length} of ${population.matched} readable literal matches; continue the unchanged note_cursor for every matching note.`,
          ],
          stage_timings: { query_ms: elapsedMs(startedAt) },
        }
      })
  }

  /** Of these notes the ones whose text a reader still gets, by the conditions of the opened note. */
  async readableBodies(tenantId: string, refs: readonly string[]): Promise<Set<string>> {
    const ids = refs.map(ref => refUuid({ ref, prefix: 'note', field: 'record_ref' }))
    if (!ids.length) return new Set()
    const { rows } = await sql<{ ref: string }>`SELECT 'note:' || n.id AS ref FROM ${noteTextSource}
      WHERE n.tenant_id = ${tenantId}::uuid AND n.id = ANY(${ids}::uuid[]) AND n.deleted_at IS NULL AND n.status <> 'deleted'
        AND char_length(t.text_plain) > 0`.execute(this.db)
    return new Set(rows.map(row => row.ref))
  }

  async detail(input: NoteWorkspaceReadInput): Promise<NoteReadResult> {
    const noteId = refUuid({ ref: input.recordRef, prefix: 'note', field: 'record_ref' })
    const startedAt = Date.now()
    return readInDatabaseTransaction(this.db, async (trx) => {
        const source = noteTextSource
        const where = sql`n.tenant_id = ${input.tenantId}::uuid AND n.id = ${noteId}::uuid
        AND n.deleted_at IS NULL AND n.status <> 'deleted'`
        const result = await sql<NoteTextRow>`
        SELECT n.id, n.title, n.preview_text, n.word_count, n.status, n.pinned,
          n.note_folder_id, n.owner_id, n.created_at, n.updated_at,
          n.current_asset_id, n.current_asset_version_id,
          char_length(t.text_plain) AS body_length,
          md5(concat_ws(':', n.id, n.updated_at, n.current_asset_id, v.id, md5(t.text_plain))) AS revision
        FROM ${source} WHERE ${where} LIMIT 1
      `.execute(trx)
        const row = result.rows[0]
        if (!row) {
          if (input.cursor) throw readCursorStaleError('note_cursor', 'source_unavailable')
          throw new ReadAdapterRequestError(
            'not_found',
            'No readable note exists for that record_ref in this workspace: it is unknown or deleted. Nothing was read, so do not describe the note.'
          )
        }
        const claims = {
          scope: { tenantId: input.tenantId, actorId: input.userId },
          adapter: 'note' as const,
          shape: 'note.direct_lookup',
          binding: readCursorBinding({
            recordRef: input.recordRef,
            count: input.count,
            filters: input.filters ?? {},
          }),
          revision: row.revision,
        }
        const position = input.cursor
          ? decodeReadOffsetCursor({ ...claims, token: input.cursor, field: 'note_cursor' })
          : { offset: 0, character: 0 }
        const available = row.body_length !== null && row.body_length > 0
        if (
          position.offset !== 0 ||
          (input.cursor && (!available || position.character >= row.body_length!))
        ) {
          throw readCursorStaleError('note_cursor', 'source_unavailable')
        }
        const textStartedAt = Date.now()
        const body = available
          ? await sql<{ text: string }>`
        SELECT substring(t.text_plain FROM ${position.character + 1}::integer FOR ${NOTE_DETAIL_BODY_CHARS}::integer) AS text
        FROM ${source} WHERE ${where} AND v.id IS NOT NULL AND t.text_plain IS NOT NULL LIMIT 1
      `.execute(trx)
          : null
        const text = body?.rows[0]?.text ?? null
        const nextCharacter = position.character + Array.from(text ?? '').length
        const hasMore = available && nextCharacter < row.body_length!
        const record = {
          ...notePreviewRecord(row, input.userId),
          body_text: text,
          body_text_truncated: hasMore,
          body_available: available,
          body_character_offset: position.character,
          ...(!available
            ? {
                body_unavailable_reason:
                  'no extracted text is available for its current version, or that content is excluded from AI usage',
              }
            : {}),
        }
        return {
          records: [record],
          source_refs: [String(record.ref)],
          examined_count: 1,
          returned_count: 1,
          has_more: hasMore,
          predicate_exhausted: available && !hasMore && !input.cursor,
          negative_claims_allowed: available && !hasMore && !input.cursor,
          continuation: {
            supported: true,
            token: hasMore
              ? encodeReadOffsetCursor({
                  ...claims,
                  position: { offset: 0, character: nextCharacter },
                })
              : null,
          },
          limitations: [
            ...noteShapeLimitations(),
            available
              ? `Body characters ${position.character + 1}-${nextCharacter} of ${row.body_length} from this note's current version. Follow note_cursor until has_more=false; only these exact characters were returned.`
              : 'The note body was not returned; metadata preview and word_count do not establish its current content.',
            ...(input.cursor
              ? ['This continuation is a body fragment, not a complete read of the note by itself.']
              : []),
          ],
          stage_timings: { query_ms: elapsedMs(startedAt), text_ms: elapsedMs(textStartedAt) },
        }
      }, 'repeatable read')
  }
}
