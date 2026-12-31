import {z} from 'zod'
import {sql,type Kysely} from 'kysely'
import {getDatabase,type Database} from '../../config/database'
import {getDatabaseTenantContext} from '../DatabaseTenantContext'
import type {LagebildScope} from '../lagebild/types'
import {writeSettingsMutationAudit} from '../../settings/SettingsAuditService'
import {OperationError} from '../../utils/errors'
import {OwnerStatementService} from '../atomic-units/OwnerStatementService'
import {proactivePatchSchema} from '../ProactivePolicy'
import {SYSTEM_C_EDITORIAL_PROMPT,SYSTEM_C_EDITORIAL_REFINEMENT} from './SystemCPrompt'

export const SYSTEM_C_SETTINGS_KEY='sara.today.system_c'
// Reuse B's exact prompt UTF-8 validation and persona field, without coupling B's agent lifecycle.
const preparationClock=z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)
const configPatchSchema=proactivePatchSchema.pick({system_prompt:true,include_sara_persona:true}).extend({preparation_from:preparationClock.optional(),preparation_to:preparationClock.optional()}).strict()
export const systemCSettingsPatchSchema=configPatchSchema.extend({owner_importance_text:z.string().max(8192).optional()}).strict()
export const systemCSettingsUpdateSchema=z.object({expected_revision:z.number().int().nonnegative(),patch:systemCSettingsPatchSchema}).strict()
export interface SystemCSettingsConfig {system_prompt:string;include_sara_persona:boolean;preparation_from:string;preparation_to:string;prompt_mode:'append'|'legacy';config_revision:number}
export interface SystemCSettings extends SystemCSettingsConfig {owner_importance_text:string}
export const systemCSettingsDefaults=()=>({system_prompt:'',include_sara_persona:true,preparation_from:'06:00',preparation_to:'23:00'})
export function normalizeSystemCSettings(value:unknown):SystemCSettingsConfig {
 const parsed=configPatchSchema.extend({config_revision:z.number().int().nonnegative(),prompt_mode:z.enum(['append','legacy']).optional()}).safeParse(value)
 const config={...systemCSettingsDefaults(),config_revision:0,...(parsed.success?parsed.data:{})}
 // Unclassified historic text is retained verbatim, never guessed to be a default copy.
 return {...config,prompt_mode:parsed.success&&parsed.data.prompt_mode?parsed.data.prompt_mode:config.system_prompt?'legacy':'append'}
}
export function systemCSettingsView(settings:SystemCSettings){return {settings,defaults:systemCSettingsDefaults(),
 default_system_prompt:SYSTEM_C_EDITORIAL_PROMPT+SYSTEM_C_EDITORIAL_REFINEMENT,
 limits:{system_prompt_bytes:32000,owner_importance_text_chars:8192}}}

/** C prompt/persona configuration; owner importance uses only the canonical owner-statement writer. */
export class SystemCSettingsService {
 constructor(private readonly db:Kysely<Database>=getDatabase()){}
 private async authorize(scope:LagebildScope,db=this.db){
  const actor=getDatabaseTenantContext()
  if(actor?.tenantId!==scope.tenantId||actor.userId!==scope.userId)throw new OperationError('Authenticated Today actor required','TODAY_USER_CONTEXT_REQUIRED',403)
  const member=await db.selectFrom('user_roles').select('user_id').where('tenant_id','=',scope.tenantId).where('user_id','=',scope.userId).where('role','in',['admin','user']).executeTakeFirst()
  if(!member)throw new OperationError('Forbidden','FORBIDDEN',403)
 }
 async readPreparationWindow(scope:LagebildScope){
  await this.authorize(scope)
  const row=await this.db.selectFrom('user_settings').select('value').where('tenant_id','=',scope.tenantId).where('user_id','=',scope.userId).where('key','=',SYSTEM_C_SETTINGS_KEY).executeTakeFirst()
  const settings=normalizeSystemCSettings(row?.value)
  return {preparation_from:settings.preparation_from,preparation_to:settings.preparation_to}
 }
 async read(scope:LagebildScope):Promise<SystemCSettings>{
  await this.authorize(scope)
  const row=await this.db.selectFrom('user_settings').select('value').where('tenant_id','=',scope.tenantId).where('user_id','=',scope.userId).where('key','=',SYSTEM_C_SETTINGS_KEY).executeTakeFirst()
  const statement=await new OwnerStatementService(this.db).getCurrentOwnerStatement({tenantId:scope.tenantId,userId:scope.userId,key:'owner_importance_text'})
  return {...normalizeSystemCSettings(row?.value),owner_importance_text:statement?.text??''}
 }
 async update(scope:LagebildScope,expectedRevision:number,patch:unknown){
  const validated=systemCSettingsUpdateSchema.parse({expected_revision:expectedRevision,patch})
  return this.db.transaction().execute(async db=>{
   await this.authorize(scope,db)
   // Like B, serialize even the first write, for which no settings row exists to lock.
   await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${scope.tenantId}:${scope.userId}:${SYSTEM_C_SETTINGS_KEY}`},0))`.execute(db)
   const row=await db.selectFrom('user_settings').select(['id','value']).where('tenant_id','=',scope.tenantId).where('user_id','=',scope.userId).where('key','=',SYSTEM_C_SETTINGS_KEY).forUpdate().executeTakeFirst()
   const current=normalizeSystemCSettings(row?.value)
   if(current.config_revision!==validated.expected_revision){
    const error=new OperationError('System C settings changed since they were loaded','SYSTEM_C_SETTINGS_STALE_REVISION',409)
    throw Object.assign(error,{current_revision:current.config_revision})
   }
   const ownerStatements=new OwnerStatementService(db)
   const ownerScope={tenantId:scope.tenantId,userId:scope.userId,key:'owner_importance_text' as const}
   const statement=await ownerStatements.getCurrentOwnerStatement(ownerScope)
   const {owner_importance_text,...configPatch}=validated.patch
   const importance=owner_importance_text!==undefined&&!owner_importance_text.trim()&&!statement?'':owner_importance_text??statement?.text??''
   // Blank is a no-op only before the first statement. The canonical capture API has no clear operation.
   if(owner_importance_text!==undefined&&!importance.trim()&&statement)
    throw new OperationError('Owner importance requires nonempty original text.','OWNER_STATEMENT_TEXT_REQUIRED_MAX_8192',400)
   const merged={...current,...configPatch,...(configPatch.system_prompt!==undefined?{prompt_mode:'append' as const}:{})},importanceChanged=importance!==(statement?.text??'')
   if(merged.preparation_from>=merged.preparation_to)throw new OperationError('Preparation window must end after it starts.','SYSTEM_C_PREPARATION_WINDOW_INVALID',400)
   if(merged.system_prompt===current.system_prompt&&merged.prompt_mode===current.prompt_mode&&merged.include_sara_persona===current.include_sara_persona&&merged.preparation_from===current.preparation_from&&merged.preparation_to===current.preparation_to&&!importanceChanged)
    return systemCSettingsView({...current,owner_importance_text:statement?.text??''})
   // The same transaction commits the canonical AU revision and the C optimistic revision together.
   const receipt=importanceChanged?await ownerStatements.upsertOwnerStatement({...ownerScope,text:importance}):null
   const next={...merged,config_revision:current.config_revision+1}
   // Composer convention: reset removes the override key; code defaults are never persisted.
   const {system_prompt,prompt_mode,...rest}=next
   const storedNext={...rest,...(system_prompt?{system_prompt,prompt_mode}:{})}
   if(row)await db.updateTable('user_settings').set({value:storedNext,updated_at:new Date()}).where('tenant_id','=',scope.tenantId).where('user_id','=',scope.userId).where('id','=',row.id).execute()
   else await db.insertInto('user_settings').values({tenant_id:scope.tenantId,user_id:scope.userId,key:SYSTEM_C_SETTINGS_KEY,value:storedNext}).execute()
   await writeSettingsMutationAudit(db,{tenantId:scope.tenantId,scope:'user',actorUserId:scope.userId,actorKind:'user',capability:'today.system_c.settings',settingKey:SYSTEM_C_SETTINGS_KEY,operation:row?'update':'create',beforeValue:row?.value,afterValue:{...storedNext,...(receipt?{owner_statement_receipt:receipt}:{})},reason:'today.system_c.settings_mutation',revision:next.config_revision})
   return systemCSettingsView({...next,owner_importance_text:importance})
  })
 }
}
