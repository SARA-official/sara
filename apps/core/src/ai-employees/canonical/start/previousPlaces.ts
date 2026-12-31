// Sources of an answer that are a place or a page of the app and no record: calendars, the rows of a board, routines and
// help articles. Each one is asked at the gate of its own reader. What no reader confirms is not readable.
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import type { ChatSourceKey } from '../../../db/operations/chatSource'

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
const place = new RegExp(`^(?:(?:calendar|routine|automation_run):${uuid}|board_record:${uuid}:${uuid}|product_help:[^@:\\s"]+@[1-9]\\d*:(?:de|en))$`)
export const isPlace = (ref: string) => place.test(ref)

export async function readablePlaces(db: Kysely<Database>, key: Pick<ChatSourceKey, 'tenantId' | 'actorId' | 'threadId'>, refs: readonly string[]): Promise<Set<string>> {
  const readable = new Set<string>(), scope = { tenantId: key.tenantId, userId: key.actorId }
  const of = (kind: string) => refs.filter(ref => ref.startsWith(kind + ':') && isPlace(ref))
  const calendars = of('calendar'), rows = of('board_record').map(ref => ({ ref, board: 'board:' + ref.split(':')[1], row: ref.split(':')[2]! })), help = of('product_help')
  const routines = [...of('routine'), ...of('automation_run')]
  if (calendars.length) {
    // The conditions of the list of calendars, inside this transaction. The list itself also looks up the default account on a second connection.
    const { calendarActiveSql } = await import('../../../services/CalendarOwnerSettings')
    const { rows: found } = await sql<{ id: string }>`SELECT ec.id FROM public.external_container ec LEFT JOIN public.integration_account ia ON ia.id = ec.source_account_id
      WHERE ec.tenant_id = ${key.tenantId}::uuid AND ec.user_id = ${key.actorId}::uuid AND ec.id = ANY(${calendars.map(ref => ref.split(':')[1])}::uuid[])
        AND ec.product = 'calendar' AND ec.deleted_at IS NULL AND (ia.status = 'active' OR ec.source_provider = 'sara') AND ${calendarActiveSql('ec')}`.execute(db)
    for (const { id } of found) readable.add('calendar:' + id)
  }
  if (rows.length) {
    // A row names its record through the shared list of objects. The board and the record behind the row both have to be open.
    const { readNameableRecords } = await import('../../../db/operations/chatRecordRights')
    const objects = await db.selectFrom('object_ref').select(['id', 'object_type', 'object_id']).where('tenant_id', '=', key.tenantId).where('id', 'in', rows.map(({ row }) => row)).execute()
    const behind = new Map(objects.map(object => [object.id, object.object_type + ':' + object.object_id]))
    const named = await readNameableRecords(db, key, [...new Set([...rows.map(({ board }) => board), ...behind.values()])], 'board')
    for (const { ref, board, row } of rows) if (named.has(board) && named.has(behind.get(row) ?? '')) readable.add(ref)
  }
  if (routines.length) {
    const { readRoutineSources } = await import('../../../services/read-adapters/RoutineReadAdapter')
    for (const ref of (await readRoutineSources(db, scope, routines)).keys()) readable.add(ref)
  }
  if (help.length) {
    const { PRODUCT_HELP_CATALOGUE, getProductHelpArticleByRef } = await import('@sara/contracts')
    for (const ref of help) {
      const [article, revision] = ref.split('@')
      if (getProductHelpArticleByRef(PRODUCT_HELP_CATALOGUE, article!)?.syncRevision === Number(revision!.split(':')[0])) readable.add(ref)
    }
  }
  return readable
}
