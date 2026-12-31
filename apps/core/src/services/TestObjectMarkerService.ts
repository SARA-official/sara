import { sql, type Kysely, type Transaction } from 'kysely'
import { readTestObjectMarkers } from '../db/repositories/objectRef'
import { isTestMarker } from './lagebild/semantics'

type Executor = Kysely<any> | Transaction<any>
/** Public typed identity, not a title. Aliases only bridge existing transport vocabularies. */
export function canonicalTestObjectRef(ref: string): string {
  return ref.replace(/^(?:task_board):/, 'board:').replace(/^(?:artifacts):/, 'artifact:')
    .replace(/^(?:notifications|user_notification):/, 'notification:')
}
export async function loadTestObjectMarkers(db: Executor, tenantId: string, refs: readonly string[]): Promise<ReadonlyMap<string,string>> {
  const unique = [...new Set(refs.filter(Boolean).map(canonicalTestObjectRef))]
  if (!unique.length) return new Map()
  const result = await readTestObjectMarkers(db, tenantId, unique)
  return new Map(result.rows.map(row => [row.object_ref,row.reason]))
}
/** Predicate for the same task title, explicit marker and test-board rules used by marker loading. */
export function testTaskExclusionSql(alias: string) {
  const t = sql.ref(alias)
  return sql<boolean>`NOT (
    coalesce(left(${t}.title, 5) = 'TEST ', false)
    OR EXISTS (SELECT 1 FROM public.test_object_marker tm
      WHERE tm.tenant_id = ${t}.tenant_id AND tm.object_ref = 'task:' || ${t}.id::text)
    OR EXISTS (SELECT 1 FROM public.task_board tb
      WHERE tb.tenant_id = ${t}.tenant_id
        AND (tb.id = ${t}.board_id OR EXISTS (
          SELECT 1 FROM public.object_ref obj JOIN public.board_membership bm
            ON bm.tenant_id = obj.tenant_id AND bm.object_ref_id = obj.id
            AND bm.is_active AND bm.resolved_effect = 'include'
          WHERE obj.tenant_id = ${t}.tenant_id AND obj.object_type = 'task'
            AND obj.object_id = ${t}.id AND bm.board_id = tb.id))
        AND (left(tb.name, 5) = 'TEST ' OR EXISTS (
          SELECT 1 FROM public.test_object_marker mark
          WHERE mark.tenant_id = tb.tenant_id AND mark.object_ref = 'board:' || tb.id::text)))
  )`
}
/** Mark before the existing collapse/filter/pagination projection; retain the reversible reason. */
export async function applyTestObjectMarkers<T extends Record<string,any>>(
  db: Executor, tenantId: string, rows: readonly T[],
  refsOf: (row:T)=>string|readonly string[] = row => String(row.ref ?? ''),
): Promise<Array<T & {is_test:boolean;test_marker_reason?:string}>> {
  const refs = rows.map(row => {
    const value=refsOf(row)
    return (typeof value==='string'?[value]:value).map(canonicalTestObjectRef)
  })
  const registry=await loadTestObjectMarkers(db,tenantId,refs.flat())
  return rows.map((row,index)=> {
    const ref=refs[index].find(ref=>registry.has(ref))
    const reason=ref===undefined?undefined:registry.get(ref)
    const retainedTest=(row.is_test===true && typeof row.test_marker_reason!=='string') ||
      row.metadata?.legacy_test===true || row.legacy_test===true || row.metadata?.is_test===true ||
      ['acceptance','lane_test'].includes(row.metadata?.origin)
    const {test_marker_reason:_previousRegistryReason,...plain}=row
    return {...plain,is_test:retainedTest || isTestMarker(row.title??row.name??row.subject??row.sentence,row.calendar_name,
      ref===undefined?undefined:{objectRef:ref,registry}),...(reason===undefined?{}:{test_marker_reason:reason})} as T & {is_test:boolean;test_marker_reason?:string}
  })
}
