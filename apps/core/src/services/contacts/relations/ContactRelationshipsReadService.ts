import { readerGraphEdges } from '../../../db/repositories/communicationRead'
import type { FastifyRequest } from 'fastify'
import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../../../config/database'
import { resolveAuthorizedContactScope } from '../read/scope/AuthorizedContactScope'

export type RelationshipKind = 'person' | 'graph' | 'company' | 'hat' | 'initiative' | 'project'

export interface ContactRelationship {
  relation_id: string
  source_system: RelationshipKind
  authority: 'explicit' | 'derived'
  direction: 'outgoing' | 'incoming' | 'undirected'
  target_ref: { type: string; id: string; href: string }
  target_name: string
  role: string | null
  weight: number | null
  influence: number | null
  notes: string | null
  valid_from: string | null
  valid_to: string | null
  is_current: boolean | null
  is_primary: boolean | null
  confidence: number | null
  evidence_refs: string[]
  capabilities: string[]
  /** Stored-row version for rows that carry one (`expected_version` on their writes). */
  version: string | null
  /** Employment rows only: the link's own fields, dates as stored (`YYYY-MM-DD`). */
  employment: {
    department: string | null
    email: string | null
    phone: string | null
    started_on: string | null
    ended_on: string | null
  } | null
}

/** Relation writes need a writing tenant role, as contact merges and label assignment do. */
export function canWriteRelations(request: FastifyRequest): boolean {
  const role = request.tenantRole ?? request.user?.tenant_role
  return role === 'admin' || role === 'user'
}

/**
 * `initiative_stakeholder` has only the `privileged_only` row-security policy until the app-role
 * policy migration is applied (ProjectMem 1214, V20260919194000). Until then Core's role reads no
 * rows there and "no initiatives" would be a false zero, so the read reports the source as
 * unreadable. Measured from the catalog on every read, so it clears itself once the policy exists.
 */
const initiativeStakeholderReadable = sql<{ readable: boolean }>`SELECT EXISTS (
    SELECT 1 FROM pg_catalog.pg_policies
    WHERE schemaname = 'public' AND tablename = 'initiative_stakeholder'
      AND policyname <> 'privileged_only'
      AND (current_user = ANY (roles) OR 'public' = ANY (roles))
  ) AS readable`

/**
 * Page-level writes: which relations can be added to this contact by this principal.
 * `initiative.assign` is offered only while Core can actually see and write
 * `initiative_stakeholder` (see `initiativeStakeholderReadable`), so the form is never opened
 * against a table the request cannot reach.
 */
export const RELATION_ADD_ACTIONS = ['company.assign', 'hat.assign', 'person.create'] as const
export const INITIATIVE_ADD_ACTION = 'initiative.assign' as const

interface RelationRow {
  relation_id: string
  source_system: RelationshipKind
  authority: 'explicit' | 'derived'
  direction: 'outgoing' | 'incoming' | 'undirected'
  target_type: string
  target_id: string
  target_name: string
  role: string | null
  weight: number | null
  influence: number | null
  notes: string | null
  valid_from: Date | null
  valid_to: Date | null
  is_current: boolean | null
  is_primary: boolean | null
  confidence: number | null
  evidence_id: string | null
  sort_at: Date
  version?: string | null
  department?: string | null
  link_email?: string | null
  link_phone?: string | null
  started_on?: string | null
  ended_on?: string | null
}

/**
 * The writes each explicit row offers when the principal may write this contact. Every one targets
 * the row's source owner by its original ID; an incoming person edge is the same stored edge seen
 * from the other side, so edit/remove act on that edge, never on an inverse copy. Derived graph
 * edges offer none.
 *
 * An initiative participation is edited and ended through the initiative's own intent registry
 * (`initiative.stakeholder.upsert` / `.remove`), which touches only this contact's row — so the
 * row offers them even when the initiative itself is archived: a past participation can still be
 * corrected, only joining a new archived initiative is refused.
 */
function writeCapabilities(row: RelationRow): string[] {
  if (row.authority !== 'explicit') return []
  switch (row.source_system) {
    case 'person':
      return ['edit', 'remove']
    case 'company':
      return row.is_current === false ? ['edit', 'remove'] : ['edit', 'end', 'remove']
    case 'hat':
      return ['edit', row.is_current === false ? 'reactivate' : 'deactivate', 'remove']
    case 'initiative':
      return ['edit', 'remove']
    case 'project':
      return ['remove']
    default:
      return []
  }
}

const href: Record<RelationshipKind, (id: string) => string> = {
  person: (id) => `/contacts/${id}`,
  graph: (id) => `/contacts/${id}`,
  company: (id) => `/companies/${id}`,
  hat: (id) => `/hats/${id}`,
  initiative: (id) => `/initiatives/${id}`,
  project: (id) => `/projects/${id}`,
}

export function presentRelationship(row: RelationRow, writable = false): ContactRelationship {
  return {
    relation_id: row.relation_id,
    source_system: row.source_system,
    authority: row.authority,
    direction: row.direction,
    target_ref: {
      type: row.target_type,
      id: row.target_id,
      href: href[row.source_system](row.target_id),
    },
    target_name: row.target_name,
    role: row.role,
    weight: row.weight,
    influence: row.influence,
    notes: row.notes,
    valid_from: row.valid_from?.toISOString() ?? null,
    valid_to: row.valid_to?.toISOString() ?? null,
    is_current: row.is_current,
    is_primary: row.is_primary,
    confidence: row.confidence,
    evidence_refs: row.evidence_id ? [`interaction:${row.evidence_id}`] : [],
    // Inverse display and inferred graph edges never become a source to inspect.
    capabilities: [
      ...(row.authority === 'explicit' && row.direction !== 'incoming' ? ['inspect_source'] : []),
      ...(writable ? writeCapabilities(row) : []),
    ],
    version: row.version ?? null,
    employment:
      row.source_system === 'company'
        ? {
            department: row.department ?? null,
            email: row.link_email ?? null,
            phone: row.link_phone ?? null,
            started_on: row.started_on ?? null,
            ended_on: row.ended_on ?? null,
          }
        : null,
  }
}

export class RelationshipCursorError extends Error {}

interface Cursor {
  at: string
  source: RelationshipKind
  id: string
}

function decodeCursor(value: string | undefined): Cursor | null {
  if (!value) return null
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
    if (!parsed || typeof parsed !== 'object') throw new Error('invalid')
    const item = parsed as Record<string, unknown>
    if (
      typeof item.at !== 'string' ||
      Number.isNaN(Date.parse(item.at)) ||
      typeof item.id !== 'string' ||
      !/^[0-9a-f-]{36}$/i.test(item.id) ||
      typeof item.source !== 'string' ||
      !(item.source in href)
    )
      throw new Error('invalid')
    return { at: item.at, source: item.source as RelationshipKind, id: item.id }
  } catch {
    throw new RelationshipCursorError('invalid_cursor')
  }
}

function encodeCursor(row: RelationRow): string {
  return Buffer.from(
    JSON.stringify({
      at: row.sort_at.toISOString(),
      source: row.source_system,
      id: row.relation_id,
    })
  ).toString('base64url')
}

/** A presentation union only: every mutable relation retains its source owner and ID. */
export class ContactRelationshipsReadService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async read(
    request: FastifyRequest,
    contactId: string,
    input: { limit?: number; cursor?: string } = {}
  ) {
    const scope = await resolveAuthorizedContactScope(this.db, request, contactId)
    const cursor = decodeCursor(input.cursor)
    const limit = Math.max(1, Math.min(100, Math.trunc(input.limit ?? 30)))
    const tenantId = scope.tenantId
    const links = sql`
      SELECT r.id AS relation_id, 'person'::text AS source_system, 'explicit'::text AS authority,
        CASE WHEN r.contact_id = ${contactId}::uuid THEN 'outgoing' ELSE 'incoming' END AS direction,
        'contact'::text AS target_type, p.id::text AS target_id,
        trim(concat_ws(' ', p.first_name, p.last_name)) AS target_name,
        r.type AS role, r.weight, NULL::integer AS influence, r.notes,
        NULL::timestamptz AS valid_from, NULL::timestamptz AS valid_to,
        NULL::boolean AS is_current, NULL::boolean AS is_primary,
        NULL::double precision AS confidence, r.source_interaction_id::text AS evidence_id,
        r.created_at AS sort_at,
        to_char(r.updated_at at time zone 'UTC', 'YYYYMMDDHH24MISSUS') AS version,
        NULL::text AS department, NULL::text AS link_email, NULL::text AS link_phone,
        NULL::text AS started_on, NULL::text AS ended_on
      FROM contact_relation r
      JOIN contact source_person ON source_person.id = r.contact_id
        AND source_person.tenant_id = r.tenant_id AND source_person.deleted_at IS NULL
      JOIN contact p ON p.id = CASE
        WHEN r.contact_id = ${contactId}::uuid THEN r.related_contact_id ELSE r.contact_id END
        AND p.tenant_id = ${tenantId}::uuid AND p.deleted_at IS NULL
      WHERE r.tenant_id = ${tenantId}::uuid
        AND (r.contact_id = ${contactId}::uuid OR r.related_contact_id = ${contactId}::uuid)
      UNION ALL
      SELECT g.id, 'graph', 'derived', 'undirected', 'contact', p.id::text,
        trim(concat_ws(' ', p.first_name, p.last_name)), NULL::text,
        NULL::double precision, NULL::integer, NULL::text,
        g.first_interaction_at, g.last_interaction_at, NULL::boolean, NULL::boolean,
        NULL::double precision, NULL::text, g.last_interaction_at,
        NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text
      FROM (${readerGraphEdges({ tenantId, userId: scope.principalId, contactId })}) g
      JOIN contact source_person ON source_person.id = g.node_a_id::uuid
        AND source_person.tenant_id = g.tenant_id AND source_person.deleted_at IS NULL
      JOIN contact p ON p.id = (CASE
        WHEN g.node_a_id = ${contactId} THEN g.node_b_id ELSE g.node_a_id END)::uuid
        AND p.tenant_id = ${tenantId}::uuid AND p.deleted_at IS NULL
      WHERE g.tenant_id = ${tenantId}::uuid
        AND g.node_a_type = 'contact' AND g.node_b_type = 'contact'
        AND (g.node_a_id = ${contactId} OR g.node_b_id = ${contactId})
      UNION ALL
      SELECT pc.id, 'company', 'explicit', 'outgoing', 'company', c.id::text, c.name,
        pc.role_title, NULL::double precision, NULL::integer, NULL::text,
        pc.started_at::timestamptz, pc.ended_at::timestamptz,
        pc.is_current, pc.is_primary, NULL::double precision, NULL::text, pc.created_at,
        to_char(pc.updated_at at time zone 'UTC', 'YYYYMMDDHH24MISSUS'),
        pc.department, pc.email, pc.phone, pc.started_at::text, pc.ended_at::text
      FROM contact_company pc
      JOIN contact source_person ON source_person.id = pc.contact_id AND source_person.tenant_id = pc.tenant_id
        AND source_person.deleted_at IS NULL
      JOIN company c ON c.id = pc.company_id AND c.tenant_id = pc.tenant_id
      WHERE pc.tenant_id = ${tenantId}::uuid AND pc.contact_id = ${contactId}::uuid
      UNION ALL
      SELECT ph.hat_id, 'hat', 'explicit', 'outgoing', 'hat', h.id::text, h.name,
        ph.role_in_context, NULL::double precision, NULL::integer, NULL::text,
        ph.created_at, NULL::timestamptz, ph.is_active, ph.is_primary,
        NULL::double precision, NULL::text, ph.created_at,
        NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text
      FROM contact_hats ph
      JOIN contact source_person ON source_person.id = ph.contact_id AND source_person.tenant_id = ph.tenant_id
        AND source_person.deleted_at IS NULL
      JOIN hats h ON h.id = ph.hat_id AND h.tenant_id = ph.tenant_id
      WHERE ph.tenant_id = ${tenantId}::uuid AND ph.contact_id = ${contactId}::uuid
      UNION ALL
      SELECT i.id, 'initiative', 'explicit', 'outgoing', 'initiative', i.id::text, i.name,
        s.role, NULL::double precision, s.influence, s.note,
        NULL::timestamptz, NULL::timestamptz, (i.archived_at IS NULL), NULL::boolean,
        NULL::double precision, NULL::text, i.created_at,
        NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text
      FROM initiative_stakeholder s
      JOIN contact source_person ON source_person.id = s.person_id AND source_person.tenant_id = ${tenantId}::uuid
        AND source_person.deleted_at IS NULL
      JOIN initiative i ON i.id = s.initiative_id
        AND i.tenant_id = ${tenantId}::uuid
      WHERE s.person_id = ${contactId}::uuid
      UNION ALL
      SELECT pp.id, 'project', 'explicit', 'outgoing', 'project', p.id::text, p.name,
        pp.role, pp.involvement, NULL::integer, NULL::text,
        NULL::timestamptz, NULL::timestamptz, NULL::boolean, NULL::boolean,
        NULL::double precision, NULL::text, pp.created_at,
        NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text
      FROM contact_project pp
      JOIN contact source_person ON source_person.id = pp.contact_id AND source_person.tenant_id = pp.tenant_id
        AND source_person.deleted_at IS NULL
      JOIN project p ON p.id = pp.project_id AND p.tenant_id = pp.tenant_id
      WHERE pp.tenant_id = ${tenantId}::uuid AND pp.contact_id = ${contactId}::uuid
    `
    const predicate = cursor
      ? sql`WHERE (sort_at, source_system, relation_id) <
      (${cursor.at}::timestamptz, ${cursor.source}, ${cursor.id}::uuid)`
      : sql``
    const [countResult, pageResult, contactState, stakeholders] = await Promise.all([
      // The total and the same total split by source, in one statement over the same CTE. The
      // tab shows a count per section; counting the loaded rows in the browser would make every
      // section's number a lower bound as soon as the collection pages (C070).
      sql<{
        total: string
        by_source: Record<string, number> | null
      }>`WITH links AS (${links})
        SELECT count(*)::text AS total,
          (SELECT jsonb_object_agg(source_system, n)
             FROM (SELECT source_system, count(*)::int AS n FROM links GROUP BY source_system) g)
            AS by_source
        FROM links`.execute(this.db),
      sql<RelationRow>`WITH links AS (${links}) SELECT * FROM links ${predicate}
        ORDER BY sort_at DESC, source_system DESC, relation_id DESC LIMIT ${limit + 1}`.execute(
        this.db
      ),
      sql<{ deleted_at: Date | null }>`SELECT deleted_at FROM contact
        WHERE tenant_id = ${tenantId}::uuid AND id = ${contactId}::uuid`.execute(this.db),
      initiativeStakeholderReadable.execute(this.db),
    ])
    const rows = pageResult.rows.slice(0, limit)
    const hasMore = pageResult.rows.length > limit
    // Relation writes need a writing role and an active contact (a trashed one is read-only).
    const writable =
      canWriteRelations(request) &&
      contactState.rows.length > 0 &&
      !contactState.rows[0]!.deleted_at
    const stakeholdersReadable = stakeholders.rows[0]?.readable === true
    return {
      items: rows.map((row) => presentRelationship(row, writable)),
      /** Relations this principal can add to the contact; empty when it cannot write. */
      actions: writable
        ? [...RELATION_ADD_ACTIONS, ...(stakeholdersReadable ? [INITIATIVE_ADD_ACTION] : [])]
        : [],
      /** Queried sources whose rows Core cannot see: their absence here means "unknown". */
      unreadable_sources: stakeholders.rows[0]?.readable ? [] : ['initiative_stakeholder'],
      count: Number(countResult.rows[0]?.total ?? 0),
      /** The same count per source system, so each section states its own exact number. */
      count_by_source: countResult.rows[0]?.by_source ?? {},
      next_cursor: hasMore ? encodeCursor(rows[rows.length - 1]!) : null,
      coverage: hasMore ? ('partial' as const) : ('complete' as const),
      scope: {
        tenant_id: scope.tenantId,
        principal_id: scope.principalId,
        permission_revision: scope.permissionRevision,
      },
      sources: [
        'person_relation',
        'participant_graph_edge',
        'person_company',
        'person_hats',
        'initiative_stakeholder',
        'person_project',
      ],
    }
  }
}
