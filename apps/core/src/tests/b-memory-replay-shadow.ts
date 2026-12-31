import { execFileSync } from 'node:child_process'
import { getDatabaseTenantContext } from '../services/DatabaseTenantContext'
import pg from 'pg'
import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type DatabaseConnection, type Driver } from 'kysely'
import type { Database } from '../config/database'
let pool: pg.Pool | undefined
/** One explicitly scoped bootstrap read of the already identified historical job. No keys. */
export function readBootstrap(sql:string):any[]{
 const output=execFileSync('docker',['exec','sara-demo-db-1','psql','-U','supabase_admin','-d','postgres','-At','-c',`BEGIN READ ONLY; SELECT coalesce(jsonb_agg(row_to_json(r)),'[]'::jsonb) FROM (${sql}) r; COMMIT;`],{encoding:'utf8',maxBuffer:8*1024*1024,timeout:20000})
 return JSON.parse(output.slice(output.indexOf('['),output.lastIndexOf(']')+1))
}
/** Existing Demo connection, server-enforced read-only even if a caller misclassifies SQL. */
export async function readDemo(sql: string, parameters: readonly unknown[]=[]): Promise<any[]> {
 if(!pool){
  const value=process.env.DATABASE_URL
  if(!value)throw Error('REPLAY_DEMO_DATABASE_URL_REQUIRED')
  const url=new URL(value)
  if(!['127.0.0.1','localhost'].includes(url.hostname)||url.port!=='55322')throw Error('REPLAY_DEMO_DATABASE_PIN_REQUIRED')
  pool=new pg.Pool({connectionString:value,options:'-c default_transaction_read_only=on',max:1})
 }
 const client=await pool.connect()
 try{
  await client.query('BEGIN READ ONLY')
  await client.query("SET LOCAL statement_timeout='20s'")
  const actor=getDatabaseTenantContext()
  if(!actor?.tenantId||!actor.userId||actor.isPlatformAdmin)throw Error('REPLAY_OWNER_CONTEXT_REQUIRED')
  await client.query("select set_config('app.tenant_id',$1,true),set_config('app.user_id',$2,true),set_config('app.tenant_role',$3,true),set_config('app.is_platform_admin','false',true)",[actor.tenantId,actor.userId,actor.tenantRole??'user'])
  const result=await client.query(sql,[...parameters])
  await client.query('COMMIT')
  return result.rows
 }catch(error){
  await client.query('ROLLBACK').catch(()=>{})
  console.warn('[B replay SQL]',{database_code:(error as any).code,template:sql.slice(0,160)})
  throw Object.assign(new Error('REPLAY_READ_FAILED'),{code:'REPLAY_READ_FAILED',database_code:(error as any).code})
 }finally{client.release()}
}
export async function closeDemoReads(){const current=pool;pool=undefined;await current?.end()}
export function createShadowDatabase() {
 const tables=new Map<string,any[]>(), counts={reads:0,shadowWrites:0,shadowLocks:0}
 let historicalSource:any
 const connection:DatabaseConnection={
  async executeQuery<R>(compiled){
   // Canonical revision reads carry leading SQL comments. Classification must see the
   // statement; forwarded reads still execute inside a server-enforced READ ONLY transaction.
   const sql=compiled.sql.replace(/^(?:\s+|\/\*[\s\S]*?\*\/|--[^\n]*(?:\n|$))+/u,'').trim(),p=compiled.parameters
   if(/^select\b|^with\b/i.test(sql)){
    counts.reads++
    if(counts.reads%20===0)console.info('[B replay]',{reads:counts.reads,shadowWrites:counts.shadowWrites})
    if(historicalSource&&sql.includes('from "chat_turn" as "turn"'))return{rows:[historicalSource] as R[]}
    const table=/from "([a-z_]+)"/.exec(sql)?.[1]
    const shadow=(tables.get(table??'')??[]).filter(row=>p.includes(row.id)||p.includes(row.run_id))
    if(shadow.length)return{rows:shadow.map(row=>table==='agent_session_run'?{...row,source_entity_type:'chat_thread',source_entity_id:historicalSource?.thread_id}:row) as R[]}
    if(/\bpg_(?:try_)?advisory_(?:xact_)?lock\b/i.test(sql)){counts.shadowLocks++;return{rows:[{}] as R[]}}
    const unlocked=sql.replace(/\bfor\s+(?:no key update|key share|update|share)(?:\s+of\s+[\w"., ]+)?(?:\s+nowait|\s+skip locked)?/gi,'')
    if(unlocked!==sql)counts.shadowLocks++
    return{rows:await readDemo(unlocked,p) as R[]}
   }
   const inserted=/^insert into "([a-z_]+)" \(([^)]+)\) values \(([^)]+)\)/i.exec(sql)
   if(inserted){
    counts.shadowWrites++
    const columns=[...inserted[2].matchAll(/"([a-z_]+)"/g)].map(m=>m[1])
    const values=inserted[3].split(',').map(v=>v.trim())
    const row=Object.fromEntries(columns.map((col,index)=>{const param=/^\$(\d+)/.exec(values[index]);return[col,param?p[Number(param[1])-1]:null]}))
    for(const key of ['metadata','metrics_json','result_json','tool_scope_snapshot_json'])if(typeof row[key]==='string'){try{row[key]=JSON.parse(row[key])}catch{}}
    const rows=tables.get(inserted[1])??[];rows.push(row);tables.set(inserted[1],rows)
    return{rows:sql.includes('returning')?[row] as R[]:[],numAffectedRows:1n}
   }
   if(/^update "(agent_session|prepared_job)"/.test(sql)){
    counts.shadowWrites++
    return{rows:sql.includes('returning')?[{id:'b08688cc-339d-464b-89df-891aa3b4402a'}] as R[]:[],numAffectedRows:1n}
   }
   // Unknown writes stop locally; never forward a mutation, DDL, or transaction-control statement.
   throw Object.assign(new Error('REPLAY_UNHANDLED_SHADOW_WRITE'),{code:'REPLAY_UNHANDLED_SHADOW_WRITE'})
  },async *streamQuery(){throw Error('REPLAY_STREAM_NOT_SUPPORTED')}
 }
 const driver:Driver={init:async()=>{},acquireConnection:async()=>connection,beginTransaction:async()=>{},commitTransaction:async()=>{},rollbackTransaction:async()=>{},releaseConnection:async()=>{},destroy:async()=>{}}
 const db=new Kysely<Database>({dialect:{createAdapter:()=>new PostgresAdapter(),createDriver:()=>driver,createIntrospector:d=>new PostgresIntrospector(d),createQueryCompiler:()=>new PostgresQueryCompiler()}})
 return{db,tables,counts,setHistoricalSource:(value:any)=>{historicalSource=value}}
}
