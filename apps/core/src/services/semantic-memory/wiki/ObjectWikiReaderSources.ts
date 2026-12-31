import { sql, type Kysely } from 'kysely'
import type { ObjectWikiPage, WikiItem } from '@sara/contracts'
import type { Database } from '../../../config/database'
import { withPointVisibility } from '../../../db/repositories/knowledgeRead'
import {
  emailSourceKey, isAtomicContextEmailObjectType, isAtomicContextMailScopedObjectType, KyselyAtomicContextRepository,
  type AtomicContextEmailSourceRef,
} from '../../atomic-units/AtomicContextService'

/** What of the asked entries and sources exists and belongs to somebody else. */
export interface ObjectWikiClosedSources {
  readonly units: ReadonlySet<string>
  readonly refs: ReadonlySet<string>
}

export type ObjectWikiSourceAccess = (input: {
  readonly tenantId: string
  readonly userId: string
  readonly unitIds: readonly string[]
  readonly sourceRefs: readonly string[]
}) => Promise<ObjectWikiClosedSources>

/**
 * One pass over all sources of a page: collect their objects, leave out what needs no question (the
 * reader's own, and what is for the tenant and no mail), and ask the one rule about the rest: the subject rule for
 * private objects, the mailbox for mail. A source that is gone closes nothing if it was the reader's own
 * or open to the workspace; what is private to somebody else stays closed when deleted or NoAI. One closed source
 * closes its entry, as in the workspace_read gate.
 */
export function createObjectWikiSourceAccess(db: Kysely<Database>): ObjectWikiSourceAccess {
  return async ({ tenantId, userId, unitIds, sourceRefs }) => {
    const ids = [...new Set(unitIds)].filter(isUuid)
    const units = `{${ids.join(',')}}`
    const refs = JSON.stringify([...new Set(sourceRefs)].flatMap((ref) => {
      const [type, id] = ref.split(':')
      return type && id && isUuid(id) ? [{ type, id }] : []
    }))
    const read = async (trx: Kysely<Database>) => withPointVisibility(trx, async () => {
      const name = (list: string) => sql`SELECT set_config('app.knowledge_candidate_ids', ${list}, true)`.execute(trx)
      await name(units)
      const { rows } = await sql<Candidate>`
        WITH unit_ref AS MATERIALIZED (
          SELECT u.id AS unit_id, x.ref_id FROM public.atomic_unit u
            CROSS JOIN LATERAL (VALUES (u.subject_object_ref_id), (u.primary_scope_object_ref_id),
              (u.value_object_ref_id)) x(ref_id)
            WHERE u.tenant_id = ${tenantId}::uuid AND u.id = ANY(${units}::uuid[])
          UNION ALL SELECT s.unit_id, s.source_object_ref_id FROM public.atomic_unit_derivation_source s
            WHERE s.tenant_id = ${tenantId}::uuid AND s.unit_id = ANY(${units}::uuid[])
          UNION ALL SELECT e.unit_id, e.evidence_object_ref_id FROM public.atomic_unit_evidence e
            WHERE e.tenant_id = ${tenantId}::uuid AND e.unit_id = ANY(${units}::uuid[])
          -- Row security hides an entry resting on a deleted or NoAI object. Its blocked objects are asked too.
          UNION ALL SELECT b.unit_id, b.object_ref_id FROM public.atomic_unit_blocked_ref_use_v1 b
            WHERE b.tenant_id = ${tenantId}::uuid AND b.unit_id = ANY(${units}::uuid[])
          UNION ALL SELECT NULL, o.id FROM jsonb_to_recordset(${refs}::jsonb) AS a(type text, id uuid)
            JOIN public.object_ref o
              ON o.tenant_id = ${tenantId}::uuid AND o.object_type = a.type AND o.object_id = a.id
        ), wanted AS MATERIALIZED (
          SELECT ref_id, array_remove(array_agg(DISTINCT unit_id), NULL)::text[] AS units FROM unit_ref
          WHERE ref_id IS NOT NULL GROUP BY ref_id
        )
        SELECT o.id::text AS id, o.object_type, o.object_id::text AS object_id, w.units,
          o.owner_user_id IS NOT NULL AS owned, o.visibility_scope <> 'tenant' AS private,
          o.deleted_at IS NOT NULL OR o.no_ai_usage AS gone
        FROM wanted w JOIN public.object_ref o ON o.id = w.ref_id
        WHERE o.tenant_id = ${tenantId}::uuid
          AND o.owner_user_id IS DISTINCT FROM ${userId}::uuid
          AND (o.visibility_scope <> 'tenant' OR o.object_type = ANY(${`{${MAIL_TYPES.join(',')}}`}::text[]))
      `.execute(trx)
      await name('')
      if (rows.length === 0) return []
      const repository = new KyselyAtomicContextRepository(trx)
      const subjects = await repository.resolveReadableSubjects({ tenantId, userId, objectRefIds: rows.map((row) => row.id) })
      const mail: AtomicContextEmailSourceRef[] = rows.flatMap((row) => isAtomicContextMailScopedObjectType(row.object_type)
        ? [{ objectType: row.object_type, objectId: row.object_id }] : [])
      const access = mail.length ? await repository.readActorEmailSourceAccess({ tenantId, userId, refs: mail }) : undefined
      const unread = mail.filter((ref) => !access!.readable.has(emailSourceKey(ref)))
      const others = unread.length ? await mailOfOthers(trx, tenantId, userId, unread) : new Set<string>()
      const unreadMail = new Set(unread.map(emailSourceKey))
      return rows.filter((row) => {
        // Every row here belongs to somebody else or to nobody. Deleted or NoAI, what is private stays closed.
        const privateToOwner = row.private && row.owned
        if (isAtomicContextEmailObjectType(row.object_type)) {
          // Mail is its mailbox's, also when its row is gone and only the object still names the owner.
          return others.has(row.object_id) ||
            (row.owned && unreadMail.has(emailSourceKey({ objectType: row.object_type, objectId: row.object_id })))
        }
        const open = subjects.has(row.id) || (row.gone && !privateToOwner)
        return others.has(row.object_id) || !open
      })
    })
    const closed = await (db.isTransaction ? read(db) : db.transaction().execute(read))
    return {
      units: new Set(closed.flatMap((row) => row.units)),
      refs: new Set(closed.map((row) => `${row.object_type}:${row.object_id}`)),
    }
  }
}

type Candidate = {
  id: string; object_type: string; object_id: string; units: string[]; owned: boolean; private: boolean; gone: boolean
}
const MAIL_TYPES = ['email_message', 'email_thread', 'email_attachment', 'asset', 'asset_version'] as const

/** Of mail the reader's mailboxes do not give him: what exists and is somebody else's. The rest is gone. */
async function mailOfOthers(db: Kysely<Database>, tenantId: string, userId: string,
  refs: readonly AtomicContextEmailSourceRef[]): Promise<Set<string>> {
  const { rows } = await sql<{ id: string }>`
    SELECT a.id::text AS id FROM jsonb_to_recordset(${JSON.stringify(refs.map((ref) => ({ type: ref.objectType, id: ref.objectId })))}::jsonb)
      AS a(type text, id uuid)
    WHERE CASE a.type
      WHEN 'email_message' THEN EXISTS (SELECT 1 FROM public.email_message m
        WHERE m.id = a.id AND m.tenant_id = ${tenantId}::uuid AND m.user_id <> ${userId}::uuid)
      WHEN 'email_thread' THEN coalesce((SELECT bool_and(m.user_id <> ${userId}::uuid)
        FROM public.email_message m WHERE m.tenant_id = ${tenantId}::uuid AND m.thread_id = a.id), false)
      WHEN 'email_attachment' THEN EXISTS (SELECT 1 FROM public.email_attachment m
        WHERE m.id = a.id AND m.tenant_id = ${tenantId}::uuid AND m.user_id <> ${userId}::uuid)
      WHEN 'asset' THEN coalesce((SELECT bool_and(m.user_id <> ${userId}::uuid)
        FROM public.email_attachment m WHERE m.tenant_id = ${tenantId}::uuid AND m.asset_id = a.id), false)
      WHEN 'asset_version' THEN coalesce((SELECT bool_and(m.user_id <> ${userId}::uuid)
        FROM public.asset_versions v JOIN public.email_attachment m ON m.asset_id = v.asset_id
        WHERE v.id = a.id AND m.tenant_id = ${tenantId}::uuid), false)
      ELSE false END
  `.execute(db)
  return new Set(rows.map((row) => row.id))
}

export function objectWikiPageSources(page: Pick<ObjectWikiPage, 'summary' | 'sections'>) {
  const items = page.sections.flatMap((section) => section.items)
  return {
    unitIds: [...new Set([...items.flatMap((item) => item.unit_ids), ...(page.summary?.unit_ids ?? [])])],
    sourceRefs: [...new Set(items.flatMap((item) => item.sources.map((source) => source.source_ref)))],
  }
}

/** The same page in the same order, without what rests on closed sources, and the number of what was left out. */
export function pageForReader(page: ObjectWikiPage, closed: ObjectWikiClosedSources): ObjectWikiPage {
  if (closed.units.size === 0 && closed.refs.size === 0) return page
  const left = new Set<string>()
  const open = (item: WikiItem) =>
    !item.unit_ids.some((id) => closed.units.has(id)) &&
    !item.sources.some((source) => closed.refs.has(source.source_ref))
  const sections = page.sections.map((section) => ({
    ...section,
    items: section.items.filter((item) => {
      if (open(item)) return true
      // The two derived views repeat entries or list sources; they are not further entries.
      if (section.key !== 'sources' && section.key !== 'recent_changes') left.add(item.item_key)
      return false
    }),
  }))
  // A paragraph goes out only if everything it rests on is open. Without a record of that, it stays out.
  const summary = page.summary && page.summary.unit_ids.length > 0 &&
    !page.summary.unit_ids.some((id) => closed.units.has(id)) ? page.summary : null
  const entries = left.size || (page.summary && !summary ? 1 : 0)
  // The review log quotes statements of the whole page.
  const { semantic_review: _review, ...generation } = page.generation
  return {
    ...page,
    sections,
    summary,
    generation,
    ...(entries ? { left_out: { entries } } : {}),
  }
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value)
}
