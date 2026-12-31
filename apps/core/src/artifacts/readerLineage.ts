import { normalizeLegacyToolName } from '@sara/contracts'
import { agentSessionScope, getArtifactProducingRun, listArtifactProducingReadStepsPage } from '../db/repositories/agentSession'
import { sql, type Kysely, type Transaction } from 'kysely'
import type { Database } from '../config/database'

export interface ArtifactSessionReaderSources {
  schema: 'sara.artifact-session-readers.v1'
  session_id: string
  run_id?: string
  reader_scope?: 'producing_run'
  /** Completeness of the stored reference projection, not of the underlying searches. */
  complete?: boolean
  partial_reads?: number
  source_refs: string[]
  web_sources: Array<{ title: string; url: string }>
  basis: 'persisted_session_reference_snapshots_and_live_store' | 'persisted_run_read_results_and_current_turn_store'
  limitation: string
}

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const refPattern = /^[a-z][a-z_]*:[^\s:]+$/

/** Reader context, not a model-selected list of per-claim citations. No title matching. */
export function collectArtifactSessionReaders(sessionId: string, entries: Array<{ kind: string; source: unknown }>): ArtifactSessionReaderSources {
  const refs = new Set<string>(), web = new Map<string, { title: string; url: string }>()
  for (const entry of entries) {
    const source = record(entry.source)
    if (entry.kind === 'workspace') {
      // The store calls reader-returned records purpose=result as well. The actual reader
      // tool, rather than that display purpose, distinguishes them from generated output.
      if (!['workspace_read', 'connected_system_read', 'evidence_research_start', 'uconnector_connection_action'].includes(normalizeLegacyToolName(String(source.tool)))) continue
      const candidates = [...(typeof source.entity_type === 'string' && typeof source.entity_id === 'string'
        ? [refPattern.test(source.entity_id) ? source.entity_id : `${source.entity_type}:${source.entity_id}`] : []),
        ...(Array.isArray(source.evidence_ids) ? source.evidence_ids : [])]
      for (const ref of candidates) if (typeof ref === 'string' && refPattern.test(ref)) refs.add(ref)
    } else if (entry.kind === 'web' && typeof source.title === 'string' && typeof source.url === 'string') {
      try {
        const url = new URL(source.url)
        if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password)
          web.set(source.url, { title: source.title, url: source.url })
      } catch { /* Invalid source metadata grants no source identity. */ }
    }
  }
  return {
    schema: 'sara.artifact-session-readers.v1', session_id: sessionId,
    source_refs: [...refs].sort(), web_sources: [...web.values()].sort((a, b) => a.url.localeCompare(b.url)),
    basis: 'persisted_session_reference_snapshots_and_live_store',
    limitation: 'Session reader context, not per-claim citations. Existing reader snapshots may omit references; original read results remain the complete recovery path.',
  }
}

/** Only reads actually executed by this producing run, never hydrated session snapshots. */
export async function readArtifactSessionReaders(db: Kysely<Database> | Transaction<Database>, scope: {
  tenantId: string; sessionId: string; runId?: string | null; readStepIds?: string[]
}, live?: { currentTurnWorkspaceSources?: unknown[]; currentTurnWebSources?: unknown[] }): Promise<ArtifactSessionReaderSources> {
  const entries: Array<{kind:string;source:unknown}> = []
  let gaps=0,partialReads=0
  const present = scope.runId ? Boolean(await getArtifactProducingRun(agentSessionScope(scope.tenantId, db), scope.sessionId, scope.runId)) : false
  const rows: Awaited<ReturnType<typeof listArtifactProducingReadStepsPage>>['rows'] = []
  if (scope.runId) {
    let after: string | null = null
    do {
      const page = await listArtifactProducingReadStepsPage(agentSessionScope(scope.tenantId, db), { sessionId: scope.sessionId, runId: scope.runId, readStepIds: scope.readStepIds }, { after })
      rows.push(...page.rows)
      after = page.next
    } while (after)
  }
  if(scope.readStepIds&&rows.length!==new Set(scope.readStepIds).size)gaps+=Math.max(1,scope.readStepIds.length-rows.length)
  for(const row of rows){
    if(row.result_status!=='success')continue // A durable failed read is known, not a missing snapshot.
    let output:Record<string,unknown>
    try{output=record(typeof row.tool_result==='string'?JSON.parse(row.tool_result):row.tool_result)}catch{gaps++;continue}
    if(output.error_code||output.error||output.success===false)continue // Failed reads grant no source identity.
    const result=output.result&&typeof output.result==='object'?record(output.result):output
    const provenance=record(result.provenance),coverage=record(result.coverage)
    if(coverage.status==='partial'||coverage.has_more===true||coverage.complete_for_request===false)partialReads++
    if(result.status==='error'||result.status==='failed')continue
    if(Array.isArray(provenance.source_refs)){
      for(const ref of provenance.source_refs)if(typeof ref==='string'&&refPattern.test(ref))entries.push({kind:'workspace',source:{tool:'connected_system_read',entity_type:ref.split(':')[0],entity_id:ref}})
    } else if(!(Array.isArray(result.records)&&result.records.length===0))gaps++
    for(const source of Array.isArray(output.suggested_sources)?output.suggested_sources:[]){
      const value=record(source)
      entries.push({kind:typeof value.url==='string'&&!value.entity_id?'web':'workspace',source:{...value,tool:'connected_system_read'}})
    }
  }
  entries.push(...(live?.currentTurnWorkspaceSources??[]).map(source=>({kind:'workspace',source})),
    ...(live?.currentTurnWebSources??[]).map(source=>({kind:'web',source})))
  const collected=collectArtifactSessionReaders(scope.sessionId,entries)
  return {...collected,...(scope.runId?{run_id:scope.runId}:{}),reader_scope:'producing_run',complete:present&&gaps===0,partial_reads:partialReads,
    basis:'persisted_run_read_results_and_current_turn_store',
    limitation:`Producing-run reader context only, not per-claim evidence. ${rows.length} stored read steps; ${gaps} read results without reconstructable source provenance; ${partialReads} reads reported partial coverage (their continuation remains necessary; missing results are unknown). Recovery location: the producing run and authorized original-source readers; missing historical evidence stays unknown. The original B sentence is preserved separately. No prior session history is implied.`}
}

/** Legacy revisions have no lineage; a stored list is never a read grant. */
export function artifactSessionSourceRefs(value: unknown, sessionId: string | null): string[] {
  const lineage = record(value)
  if (lineage.schema !== 'sara.artifact-session-readers.v1' || !sessionId || lineage.session_id !== sessionId) return []
  return Array.isArray(lineage.source_refs) ? [...new Set(lineage.source_refs.filter((ref): ref is string =>
    typeof ref === 'string' && refPattern.test(ref)))] : []
}
