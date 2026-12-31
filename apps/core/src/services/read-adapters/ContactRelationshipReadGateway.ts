import {readerGraphEdges} from '../../db/repositories/communicationRead'
import {sql,type Kysely} from 'kysely'
import type {Database} from '../../config/database'
import {getContactReadStatementTimeoutMs} from '../../config/searchTimeouts'
import {connectorContactAiVisibilityPredicate} from '../../connectors/ConnectorSourceAuthorization'
import {stableHash} from '../atomic-units/AtomicUnitStoreDomain'
import {preparedObjectMailboxAccessPredicate,resolvePreparedObjectMailboxAccess} from '../prepared-metadata/PreparedObjectReadService'
import {createSemanticSourceAdmissionService} from '../semantic-memory/admission/SemanticSourceAdmissionService'

/** Read the existing relationship facts, never infer a relationship from a name or word list. */
export async function readContactRelationships(db:Kysely<Database>,input:{
  tenantId:string;userId:string;contactId:string;signal?:AbortSignal
}):Promise<{records:Array<Record<string,unknown>>;revision:string;withheldCount:number}|null>{
  input.signal?.throwIfAborted()
  return db.transaction().setAccessMode('read only').execute(async trx=>{
    await sql`SELECT set_config('statement_timeout',${String(getContactReadStatementTimeoutMs())},true)`.execute(trx)
    const person=await sql<{id:string}>`SELECT p.id FROM contact p
      WHERE p.tenant_id=${input.tenantId}::uuid AND p.id=${input.contactId}::uuid
        AND p.deleted_at IS NULL AND ${connectorContactAiVisibilityPredicate({tenantIdColumn:'p.tenant_id',contactIdColumn:'p.id'})}
        AND NOT EXISTS(SELECT 1 FROM object_ref r WHERE r.tenant_id=p.tenant_id
          AND r.object_type='contact' AND r.object_id=p.id AND(r.deleted_at IS NOT NULL OR r.no_ai_usage))`.execute(trx)
    if(!person.rows.length)return null
    const access=await resolvePreparedObjectMailboxAccess(trx,{ ...input, use: 'reading' })
    const visible=(alias:string)=>sql`${sql.ref(alias+'.deleted_at')} IS NULL
      AND ${sql.ref(alias+'.no_ai_usage')}=false AND ${sql.ref(alias+'.visibility_scope')} IN('tenant','scope')
      AND CASE ${sql.ref(alias+'.object_type')}
        WHEN 'asset' THEN EXISTS(SELECT 1 FROM assets live_asset
          WHERE live_asset.tenant_id=${sql.ref(alias+'.tenant_id')} AND live_asset.id=${sql.ref(alias+'.object_id')}
            AND live_asset.deleted_at IS NULL AND live_asset.status<>'deleted' AND live_asset.no_ai_usage=false)
        WHEN 'asset_version' THEN EXISTS(SELECT 1 FROM asset_versions live_version
          JOIN assets live_asset ON live_asset.id=live_version.asset_id
            AND live_asset.tenant_id=${sql.ref(alias+'.tenant_id')}
          WHERE live_version.id=${sql.ref(alias+'.object_id')} AND live_version.deleted_at IS NULL
            AND live_asset.deleted_at IS NULL AND live_asset.status<>'deleted' AND live_asset.no_ai_usage=false)
        ELSE true END
      AND ${preparedObjectMailboxAccessPredicate({tenantId:alias+'.tenant_id',objectType:alias+'.object_type',
        objectId:alias+'.object_id',objectRefId:alias+'.id',sourceProvider:alias+'.source_provider'},access)}`
    const rows=await sql<Record<string,any>>`
      SELECT edge.id,edge.relationship_type,edge.relationship_label,edge.direction,
        edge.confidence,edge.confidence_score,edge.valid_from,edge.valid_to,edge.updated_at,
        edge.evidence_refs,source.id AS source_ref_id,target.id AS target_ref_id,
        source.object_type AS source_type,source.object_id AS source_id,
        target.object_type AS target_type,target.object_id AS target_id
      FROM object_relationship edge
      JOIN object_ref source ON source.tenant_id=edge.tenant_id AND source.id=edge.source_object_ref_id
      JOIN object_ref target ON target.tenant_id=edge.tenant_id AND target.id=edge.target_object_ref_id
      WHERE edge.tenant_id=${input.tenantId}::uuid AND edge.is_active=true
        AND((source.object_type='contact' AND source.object_id=${input.contactId}::uuid)
          OR(target.object_type='contact' AND target.object_id=${input.contactId}::uuid))
        AND ${visible('source')} AND ${visible('target')}
      ORDER BY edge.updated_at DESC,edge.id DESC`.execute(trx)
    const explicitIds=new Set<string>()
    const evidenceIds=new Map<string,string[]>()
    for(const row of rows.rows){
      const ids=[String(row.source_ref_id),String(row.target_ref_id)]
      for(const evidence of Array.isArray(row.evidence_refs)?row.evidence_refs:[]){
        // Only the stored canonical identity is resolved. Free-form provenance is not a ref.
        if(typeof evidence==='string'&&/^object_ref:[0-9a-f-]{36}$/i.test(evidence))ids.push(evidence.slice(11).toLowerCase())
        else if(evidence&&typeof evidence==='object'){
          for(const key of ['source_object_ref_id','target_object_ref_id'])
            if(typeof evidence[key]==='string')ids.push(evidence[key].toLowerCase())
          for(const [key,type] of [['email_attachment_id','email_attachment'],['asset_version_id','asset_version'],['object_source_id','object_source']])
            if(typeof evidence[key]==='string')ids.push(`${type}:${evidence[key].toLowerCase()}`)
        }else ids.push('unresolved')
      }
      evidenceIds.set(String(row.id),[...new Set(ids)])
      for(const id of ids)if(/^[0-9a-f-]{36}$/i.test(id))explicitIds.add(id)
    }
    const markers=[...new Set([...evidenceIds.values()].flat().filter(id=>id.includes(':')))]
    const sourceIds=markers.filter(id=>/^object_source:[0-9a-f-]{36}$/i.test(id)).map(id=>id.slice(14))
    const sourceRefs=sourceIds.length?await sql<{id:string;object_ref_id:string}>`
      SELECT source.id,source.object_ref_id FROM object_source source
      JOIN object_ref ref ON ref.tenant_id=source.tenant_id AND ref.id=source.object_ref_id
        AND ref.source_version=source.source_version AND lower(ref.source_hash)=lower(source.source_hash)
      WHERE source.tenant_id=${input.tenantId}::uuid AND source.id=ANY(${sourceIds}::uuid[])
        AND source.is_current=true`.execute(trx):{rows:[]}
    const sourceMap=new Map(sourceRefs.rows.map(row=>[`object_source:${row.id}`,row.object_ref_id]))
    for(const id of sourceMap.values())explicitIds.add(id)
    // A malformed marker stays unresolved. Only canonical UUID text could match the stored key.
    const typedMarkers=markers.flatMap(marker=>{
      const match=/^(email_attachment|asset_version):([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.exec(marker)
      return match?[{type:match[1]!,id:match[2]!}]:[]
    })
    const refs=explicitIds.size||typedMarkers.length?await sql<Record<string,any>>`SELECT ref.* FROM object_ref ref
      WHERE ref.tenant_id=${input.tenantId}::uuid
        AND ref.id IN (
          SELECT unnest(${[...explicitIds]}::uuid[])
          UNION ALL
          SELECT typed.id FROM unnest(${typedMarkers.map(row=>row.type)}::text[],${typedMarkers.map(row=>row.id)}::uuid[]) AS asked(kind,id)
          JOIN object_ref typed ON typed.tenant_id=${input.tenantId}::uuid
            AND typed.object_type=asked.kind AND typed.object_id=asked.id
        )
        AND ${visible('ref')}`.execute(trx):{rows:[]}
    const admittedRefs=new Map(refs.rows.map(row=>[String(row.id),row]))
    const markerRefs=new Map(refs.rows.map(row=>[`${row.object_type}:${row.object_id}`,String(row.id)]))
    for(const [edge,ids] of evidenceIds)evidenceIds.set(edge,[...new Set(ids.map(id=>sourceMap.get(id)??markerRefs.get(id)??id))])
    const admission=createSemanticSourceAdmissionService(trx,{ignoreHistoryWindow:true},
        {tenantId:input.tenantId,objectRefIds:[...admittedRefs.keys()]})
    const policies=new Map<string,ReturnType<typeof admission.read>>()
    const records:Array<Record<string,unknown>>=[]
    let withheldCount=0
    for(const row of rows.rows){
      input.signal?.throwIfAborted()
      const ids=evidenceIds.get(String(row.id))!
      let allowed=true
      for(const id of ids){
        if(!admittedRefs.has(id)){allowed=false;break}
        let policy=policies.get(id)
        if(!policy){policy=admission.read({tenantId:input.tenantId,userId:input.userId,objectRefId:id});policies.set(id,policy)}
        if(!(await policy)?.admitted){allowed=false;break}
      }
      if(!allowed){withheldCount++;continue}
      records.push({ref:`object_relationship:${row.id}`,source_ref:`${row.source_type}:${row.source_id}`,
        target_ref:`${row.target_type}:${row.target_id}`,relationship_type:row.relationship_type,
        label:row.relationship_label,direction:row.direction,confidence:row.confidence,
        confidence_score:row.confidence_score,valid_from:row.valid_from,valid_to:row.valid_to,updated_at:row.updated_at,
        evidence_refs:ids.filter(id=>id!==String(row.source_ref_id)&&id!==String(row.target_ref_id))
          .map(id=>{const ref=admittedRefs.get(id)!;return `${ref.object_type}:${ref.object_id}`})})
    }
    // The contact UI and knowledge reader share the same readable conversation dates.
    // They assert interaction, not friendship or another inferred personal relationship.
    const graph=await sql<Record<string,any>>`SELECT edge.id,edge.first_interaction_at,edge.last_interaction_at,
        other.id AS contact_id,other.first_name,other.last_name
      FROM (${readerGraphEdges(input)}) edge
      JOIN contact other ON other.tenant_id=edge.tenant_id
        AND other.id=(CASE WHEN edge.node_a_id=${input.contactId} THEN edge.node_b_id ELSE edge.node_a_id END)::uuid
      WHERE edge.tenant_id=${input.tenantId}::uuid AND edge.node_a_type='contact' AND edge.node_b_type='contact'
        AND(edge.node_a_id=${input.contactId} OR edge.node_b_id=${input.contactId})
        AND other.deleted_at IS NULL
        AND ${connectorContactAiVisibilityPredicate({tenantIdColumn:'other.tenant_id',contactIdColumn:'other.id'})}
        AND NOT EXISTS(SELECT 1 FROM object_ref ref WHERE ref.tenant_id=other.tenant_id
          AND ref.object_type='contact' AND ref.object_id=other.id AND(ref.deleted_at IS NOT NULL OR ref.no_ai_usage))
      ORDER BY edge.last_interaction_at DESC,edge.id DESC`.execute(trx)
    for(const row of graph.rows)records.push({ref:`participant_graph_edge:${row.id}`,
      source_ref:`person:${input.contactId}`,target_ref:`person:${row.contact_id}`,
      target_name:[row.first_name,row.last_name].filter(Boolean).join(' '),relationship_type:'recorded_interaction',
      first_interaction_at:row.first_interaction_at,last_interaction_at:row.last_interaction_at,
      evidence_scope:'readable_mail',personal_relationship_not_established:true})
    input.signal?.throwIfAborted()
    return {records,withheldCount,revision:stableHash('contact-relationships-read-v1',{records,withheldCount,
      policies:await Promise.all([...policies.values()])})}
  })
}
