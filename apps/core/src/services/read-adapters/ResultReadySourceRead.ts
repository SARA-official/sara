import { readResultReadyArtifactDetails, agentSessionScope } from '../../db/repositories/agentSession'
import {sql,type Kysely} from 'kysely'
import type {Database} from '../../config/database'
import type {BackgroundActionObject} from './BackgroundWorkReadAdapter'
import {artifactSessionSourceRefs,readArtifactSessionReaders} from '../../artifacts/readerLineage'
import {readTodaySourceLabels} from '../today/TodaySourceProjection'

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const displayIdentifier=/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
const text=(value:unknown)=>typeof value==='string'&&value.trim()?value:null
export const isResultReadySourceRef=(ref:string)=>/^(artifact_revision|workplanner_run):[^:]+$/.test(ref)&&uuid.test(ref.split(':')[1]??'')

/** Both result-ready and prepared-sheet doors use the existing source owner's fresh ACL. */
export async function readArtifactLineageSources(db:Kysely<Database>,scope:{tenantId:string;userId:string},rows:readonly {
  id:string;causative_session_id:string|null;causative_run_id?:string|null;reader_lineage:unknown;reader_coverage?:any
}[]):Promise<Map<string,{refs:string[];limitation:string}>> {
  const candidates=new Map<string,string[]>(),notes=new Map<string,string>()
  for(const row of rows){
    // Overlapping delivery windows can carry the same immutable revision.
    if(candidates.has(row.id))continue
    const stored=row.reader_lineage as Record<string,unknown>|null
    let lineage=row.reader_lineage
    const legacy=artifactSessionSourceRefs(row.reader_lineage,row.causative_session_id).length
    let retainedLegacy=false
    if(legacy>0&&row.causative_session_id&&row.causative_run_id&&!(stored?.reader_scope==='producing_run'&&stored.run_id===row.causative_run_id)){
      const boundary=row.reader_coverage?.boundary
      const projected=await readArtifactSessionReaders(db,{tenantId:scope.tenantId,sessionId:row.causative_session_id,runId:row.causative_run_id,
        ...(boundary?.run_id===row.causative_run_id&&boundary?.session_id===row.causative_session_id&&boundary?.tenant_id===scope.tenantId&&Array.isArray(boundary.read_step_ids)?{readStepIds:boundary.read_step_ids}:{})})
      // A legacy snapshot is never replaced by an incomplete reconstruction.
      if(projected.complete)lineage=projected;else retainedLegacy=true
    }
    const refs=artifactSessionSourceRefs(lineage,row.causative_session_id)
    candidates.set(row.id,refs)
    notes.set(row.id,retainedLegacy?`Artifact lineage: producing-run reconstruction incomplete; all ${legacy} stored context refs retained; recovery location is the producing run; unavailable historical evidence is not reconstructed.`:
      (lineage as any)?.reader_scope==='producing_run'?`Artifact lineage: ${refs.length} producing-run refs; ${Math.max(0,legacy-refs.length)} prior session-context refs excluded (outside this producing-run reader scope); original B sentence unchanged. Not per-claim evidence; recovery locations are the producing run and authorized source readers; no source sentence is invented.`:
      `Artifact lineage: ${refs.length} legacy refs; producing-run boundary unavailable, no guessed reduction.`)
    if((lineage as any)?.reader_scope==='producing_run'&&((lineage as any).complete===false||Number((lineage as any).partial_reads)>0))notes.set(row.id,notes.get(row.id)+' '+String((lineage as any).limitation??'Producing-run source coverage incomplete.'))
  }
  const labels=await readTodaySourceLabels(db,scope,[...new Set([...candidates.values()].flat())])
  const allowed=new Set(labels.filter(row=>typeof row.name==='string'&&!!row.name.trim()).map(row=>row.ref))
  return new Map([...candidates].map(([id,refs])=>[id,{refs:refs.filter(ref=>allowed.has(ref)),limitation:notes.get(id)!+` ${refs.filter(ref=>!allowed.has(ref)).length} refs withheld by current owner/source admission.`}]))
}

/** Source-owned result facts for the existing background object door. Receipts are not read grants.
 * All requested identities are resolved together; no per-receipt source query or GET enrichment. */
export async function readResultReadySourceObjects(db:Kysely<Database>,scope:{tenantId:string;userId:string},refs:readonly string[]):Promise<Map<string,BackgroundActionObject>> {
  const ids=(kind:string)=>[...new Set(refs.filter(ref=>ref.startsWith(kind+':')&&isResultReadySourceRef(ref)).map(ref=>ref.split(':')[1]!))]
  const artifacts=ids('artifact_revision'),runs=ids('workplanner_run')
  const result=new Map<string,BackgroundActionObject>()
  if(artifacts.length){
    const rows=await readResultReadyArtifactDetails(agentSessionScope(scope.tenantId, db), scope.userId, artifacts)
    const lineage=await readArtifactLineageSources(db,scope,rows.rows)
    for(const row of rows.rows){
      if(!text(row.title)||displayIdentifier.test(row.title))continue
      const ref=`artifact_revision:${row.id}`
      result.set(ref,{ref,title:row.title,href:`/dam?asset=${row.asset_id}`,
        source_refs:[...new Set([...row.source_refs,...(lineage.get(row.id)?.refs??[])])],lineage_limitation:lineage.get(row.id)?.limitation,status:row.status,...(row.test_marker_reason?{is_test:true,test_marker_reason:row.test_marker_reason}:{}),...(text(row.summary)?displayIdentifier.test(row.summary!)?{result_text_withheld:'identifier' as const}:{result_text:row.summary!}:{})})
    }
  }
  if(runs.length){
    const rows=await sql<{id:string;title:string;status:string;thread_id:string;source_refs:string[]}>`
      /* result_ready_workplanner_sources */
      SELECT run.id,research.question AS title,
        CASE WHEN run.status='completed' AND run.final_result_json->>'status' IN('partial','cancelled','canceled','failed','timed_out')
          THEN run.final_result_json->>'status' ELSE run.status END AS status,thread.id AS thread_id,
        ARRAY['workplanner_run:'||run.id,'evidence_research_run:'||research.id,'chat_thread:'||thread.id]::text[] ||
          CASE WHEN research.source_message_id IS NULL THEN ARRAY[]::text[] ELSE ARRAY['chat_message:'||research.source_message_id]::text[] END AS source_refs
      FROM workplanner_run run
      JOIN evidence_research_run research ON research.tenant_id=run.tenant_id AND research.workplanner_run_id=run.id
        AND research.user_id=${scope.userId}::uuid
      JOIN chat_threads thread ON thread.tenant_id=run.tenant_id AND thread.id=research.thread_id
        AND (thread.owner_user_id=${scope.userId}::uuid OR thread.visibility='tenant')
      LEFT JOIN chat_messages request ON request.id=research.source_message_id AND request.thread_id=thread.id
      WHERE run.tenant_id=${scope.tenantId}::uuid AND run.id=ANY(${runs}::uuid[]) AND run.requested_by=${scope.userId}::uuid
        AND (research.source_message_id IS NULL OR (request.id IS NOT NULL AND request.deleted_at IS NULL AND request.ai_context_enabled AND request.superseded_by_message_id IS NULL))
        AND NOT EXISTS(SELECT 1 FROM object_ref p WHERE p.tenant_id=run.tenant_id AND (p.no_ai_usage OR p.deleted_at IS NOT NULL)
          AND ((p.object_type='workplanner_run' AND p.object_id=run.id)
            OR (p.object_type='evidence_research_run' AND p.object_id=research.id)
            OR (p.object_type='chat_thread' AND p.object_id=thread.id)
            OR (p.object_type='chat_message' AND p.object_id=research.source_message_id)))
      ORDER BY run.id,research.created_at DESC,research.id DESC
    `.execute(db)
    for(const row of rows.rows){
      const ref=`workplanner_run:${row.id}`
      if(!text(row.title)||displayIdentifier.test(row.title)||result.has(ref))continue
      result.set(ref,{ref,title:row.title,href:`/chat?conversation=${row.thread_id}`,source_refs:row.source_refs,status:row.status})
    }
  }
  return result
}
