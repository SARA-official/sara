// Why an earlier answer is not shown to SARA. It names the kind of a source and what happened to it, never a title, a
// person or a word of the answer. It is asked only after the answer was withheld and decides nothing.
import { sql, type Kysely, type RawBuilder } from 'kysely'
import type { Database } from '../../../config/database'
import type { ChatSourceKey } from '../../../db/operations/chatSource'
import { readKnowledge } from '../../../db/repositories/knowledgeRead'

const kinds: Record<string, [string, string]> = { atomic_unit: ['a knowledge entry', 'knowledge entries'], email_message: ['a mail', 'mails'], calendar_event: ['an appointment', 'appointments'],
  task: ['a task', 'tasks'], company: ['a company', 'companies'], contact: ['a contact', 'contacts'], note: ['a note', 'notes'], asset: ['a file', 'files'] }
const typed = /^([a-z_]+):([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i

/** `lost` are the references that are no longer readable, `unchecked` counts the sources no gate could look at again. */
export async function withheldReason(db: Kysely<Database>, key: ChatSourceKey, lost: readonly string[], unchecked: number): Promise<string> {
  const refs = [...new Set(lost.map(ref => ref.replace(/^person:/, 'contact:')))]
  const ids = (kind?: string) => refs.flatMap(ref => { const [, type, id] = typed.exec(ref) ?? []; return id && (!kind || type === kind) ? [id.toLowerCase()] : [] })
  const deleted = (kind: string, table: string, when: RawBuilder<unknown> = sql`x.deleted_at IS NOT NULL`) => sql`
    SELECT ${kind + ':'} || x.id AS ref, 'deleted' AS what FROM ${sql.table('public.' + table)} x WHERE x.tenant_id = ${key.tenantId}::uuid AND x.id = ANY(${ids(kind)}::uuid[]) AND ${when}`
  const { rows } = refs.length ? await sql<{ ref: string; what: string }>`
    SELECT o.object_type || ':' || o.object_id AS ref, CASE WHEN o.deleted_at IS NOT NULL AND NOT o.no_ai_usage THEN 'deleted' ELSE 'closed' END AS what FROM public.object_ref o
    WHERE o.tenant_id = ${key.tenantId}::uuid AND o.object_id = ANY(${ids()}::uuid[]) AND (o.no_ai_usage OR o.deleted_at IS NOT NULL
      OR (o.visibility_scope <> 'tenant' AND o.owner_user_id IS DISTINCT FROM ${key.actorId}::uuid))
    UNION ALL ${deleted('task', 'task')} UNION ALL ${deleted('company', 'company')} UNION ALL ${deleted('email_message', 'email_message')} UNION ALL ${deleted('calendar_event', 'calendar_event')}
    UNION ALL ${deleted('note', 'notes', sql`(x.deleted_at IS NOT NULL OR x.status = 'deleted')`)} UNION ALL ${deleted('asset', 'assets', sql`(x.deleted_at IS NOT NULL OR x.status = 'deleted')`)}
    UNION ALL ${deleted('contact', 'contact', sql`(x.deleted_at IS NOT NULL OR EXISTS (SELECT FROM public.contact_merge_redirect m WHERE m.tenant_id = x.tenant_id AND m.source_id = x.id))`)}
    UNION ALL SELECT 'atomic_unit:' || unit.id, 'withdrawn' FROM unnest(${ids('atomic_unit')}::uuid[]) unit(id)
      CROSS JOIN LATERAL (SELECT t.next_state ${readKnowledge('transition').from} t WHERE t.tenant_id = ${key.tenantId}::uuid AND t.unit_id = unit.id ORDER BY t.unit_sequence DESC LIMIT 1) last
      WHERE last.next_state <> 'active'
  `.execute(db) : { rows: [] }
  const found = new Map<string, string>()
  // Closed says the most, so it stands before a deletion of the same source.
  for (const { ref, what } of rows) if (refs.includes(ref) && found.get(ref) !== 'closed') found.set(ref, what)
  const tally = new Map<string, number>(), add = (what: string) => tally.set(what, (tally.get(what) ?? 0) + 1)
  for (const ref of refs) {
    const what = found.get(ref), kind = ref.split(':')[0]!
    add(what && what !== 'closed' && kinds[kind] ? what + ' ' + kind : 'closed')
  }
  const said = [...tally].map(([what, amount]) => {
    if (what === 'closed') return (amount === 1 ? 'a source is' : amount + ' sources are') + ' no longer open to you'
    const [fate, kind] = what.split(' ') as [string, string]
    return (amount === 1 ? kinds[kind]![0] + ' was ' : amount + ' ' + kinds[kind]![1] + ' were ') + (fate === 'deleted' ? 'deleted' : 'withdrawn or corrected')
  })
  if (unchecked) said.push((unchecked === 1 ? 'one source' : unchecked + ' sources') + ' could not be checked again for a technical reason')
  return said.join(', ')
}
