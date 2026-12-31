import type { FastifyRequest } from 'fastify'
import { sql, type Kysely } from 'kysely'
import { ContactsLinkedRecordsPageSchema } from '@sara/contracts'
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

type LinkedRecordsPage = ReturnType<typeof ContactsLinkedRecordsPageSchema.parse>

/** Record kinds this read can name and open, each checked in the caller's tenant. */
export const RESOLVABLE_RECORD_TYPES = [
  'company',
  'contact',
  'person',
  'initiative',
  'task',
] as const

interface LinkedRecordRow {
  id: string
  relationship_type: string
  label: string | null
  direction: 'outgoing' | 'incoming'
  target_type: string
  target_id: string
  target_name: string | null
  source_method: string | null
  confidence: string | null
  confidence_score: string | number | null
  valid_from: Date | null
  valid_to: Date | null
  evidence_count: string | number
  created_at: Date
  sort_key?: string
}

function targetHref(type: string, id: string): string | null {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null
  if (type === 'company') return `/companies/${id}`
  if (type === 'contact' || type === 'person') return `/contacts/${id}`
  if (type === 'task') return `/tasks/${id}`
  return null
}

export function presentLinkedRecord(row: LinkedRecordRow) {
  return {
    id: row.id,
    relationship_type: row.relationship_type,
    label: row.label,
    direction: row.direction,
    target: {
      type: row.target_type,
      id: row.target_id,
      name: row.target_name,
      href: targetHref(row.target_type, row.target_id),
    },
    source_method: row.source_method,
    confidence: row.confidence,
    confidence_score: row.confidence_score === null ? null : Number(row.confidence_score),
    valid_from: iso(row.valid_from),
    valid_to: iso(row.valid_to),
    evidence_count: Number(row.evidence_count),
    created_at: iso(row.created_at)!,
  }
}

/**
 * The contact's dynamic linked records: active `object_relationship` rows with the contact on
 * either side, separate from the maintained CRM relationships. A linked record is shown when
 * the principal may see it (`object_ref` visible to the tenant, or theirs) and it is of a kind
 * this read can open in the caller's tenant; visible links of other kinds are counted per kind
 * in `unresolved`, never listed with a name.
 */
export class ContactLinkedRecordsReader {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async read(
    request: FastifyRequest,
    contactId: string,
    input: { limit?: number; cursor?: string } = {}
  ): Promise<LinkedRecordsPage> {
    const scope = await resolveAuthorizedContactScope(this.db, request, contactId)
    const cursor = decodeActivityCursor('linked_records', input.cursor)
    const limit = boundedLimit(input.limit)
    const tenantId = scope.tenantId
    const base = {
      kind: 'linked_records' as const,
      contact_id: contactId,
      scope: activityScope(scope),
      sources: ['object_relationship', 'object_ref'],
    }
    const resolvable = sql.join(RESOLVABLE_RECORD_TYPES.map((type) => sql`${type}`))
    const links = sql`
      refs AS (
        SELECT id FROM object_ref
        WHERE tenant_id = ${tenantId}::uuid AND object_type IN ('contact', 'person')
          AND object_id = ${contactId}::uuid AND deleted_at IS NULL
      ),
      links AS (
        SELECT r.id, r.relationship_type,
          coalesce(nullif(btrim(r.relationship_label), ''), d.label) AS label,
          CASE WHEN r.source_object_ref_id IN (SELECT id FROM refs) THEN 'outgoing' ELSE 'incoming' END
            AS direction,
          other.object_type AS target_type, other.object_id::text AS target_id,
          r.source_method, r.confidence, r.confidence_score, r.valid_from, r.valid_to,
          (CASE WHEN jsonb_typeof(r.evidence_refs) = 'array'
             THEN jsonb_array_length(r.evidence_refs) ELSE 0 END
           + coalesce(cardinality(r.verified_snippet_ids), 0)) AS evidence_count,
          r.created_at,
          CASE other.object_type
            WHEN 'company' THEN (SELECT c.name FROM company c
              WHERE c.id = other.object_id AND c.tenant_id = ${tenantId}::uuid)
            WHEN 'initiative' THEN (SELECT i.name FROM initiative i
              WHERE i.id = other.object_id AND i.tenant_id = ${tenantId}::uuid)
            WHEN 'task' THEN (SELECT coalesce(t.title, '') FROM task t
              WHERE t.id = other.object_id AND t.tenant_id = ${tenantId}::uuid AND t.deleted_at IS NULL)
            ELSE (SELECT trim(concat_ws(' ', p.first_name, p.last_name)) FROM contact p
              WHERE p.id = other.object_id AND p.tenant_id = ${tenantId}::uuid
                AND p.deleted_at IS NULL AND other.object_type IN ('contact', 'person'))
          END AS target_name
        FROM object_relationship r
        JOIN object_ref other ON other.tenant_id = r.tenant_id AND other.id = CASE
          WHEN r.source_object_ref_id IN (SELECT id FROM refs) THEN r.target_object_ref_id
          ELSE r.source_object_ref_id END
        LEFT JOIN relationship_type_definition d ON d.relationship_type = r.relationship_type
        WHERE r.tenant_id = ${tenantId}::uuid AND r.is_active = true
          AND (r.source_object_ref_id IN (SELECT id FROM refs)
            OR r.target_object_ref_id IN (SELECT id FROM refs))
          AND other.deleted_at IS NULL
          AND (other.visibility_scope = 'tenant' OR other.owner_user_id = ${scope.principalId}::uuid)
      ),
      shown AS (
        SELECT * FROM links WHERE target_type IN (${resolvable}) AND target_name IS NOT NULL
      )`
    const after = cursor
      ? sql`WHERE (created_at, id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`
      : sql``
    try {
      const [total, unresolved, page] = await Promise.all([
        sql<{ total: string }>`WITH ${links} SELECT count(*)::text AS total FROM shown`.execute(
          this.db
        ),
        sql<{ object_type: string; count: string }>`WITH ${links}
          SELECT target_type AS object_type, count(*)::text AS count FROM links
          WHERE NOT (target_type IN (${resolvable}) AND target_name IS NOT NULL)
          GROUP BY target_type ORDER BY target_type`.execute(this.db),
        sql<LinkedRecordRow>`WITH ${links}
          SELECT *, ${sortKey(sql`created_at`)} AS sort_key FROM shown ${after}
          ORDER BY created_at DESC, id DESC LIMIT ${limit + 1}`.execute(this.db),
      ])
      const rows = page.rows.slice(0, limit)
      const last = rows.at(-1)
      const hidden = unresolved.rows.map((row) => ({
        object_type: row.object_type,
        count: Number(row.count),
      }))
      return ContactsLinkedRecordsPageSchema.parse({
        ...base,
        items: rows.map(presentLinkedRecord),
        count: { value: Number(total.rows[0]?.total ?? 0), relation: 'exact' },
        next_cursor:
          page.rows.length > limit && last
            ? encodeActivityCursor('linked_records', { at: last.sort_key!, id: last.id })
            : null,
        // Links of kinds this read cannot open exist beside the list: not the whole picture.
        coverage: hidden.length
          ? { quality: 'partial', reason_codes: ['record_kinds_not_listed'] }
          : { quality: 'complete', reason_codes: [] },
        unresolved: hidden,
      })
    } catch (error) {
      if (!isMissingSchema(error)) throw error
      return ContactsLinkedRecordsPageSchema.parse({
        ...base,
        items: [],
        count: { value: null, relation: 'unknown' },
        next_cursor: null,
        coverage: { quality: 'unknown', reason_codes: ['linked_records_source_unavailable'] },
        unresolved: [],
      })
    }
  }
}
