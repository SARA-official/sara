import type { Kysely } from 'kysely'
import type { Database } from '../config/database'
import { getCapabilityByModel } from '../ai-runtime/capabilities'
import type { RuntimeProfileValidationIssue } from '../ai-runtime/capabilities/validateRuntimeProfile'

/** One existing tenant-wide system profile anchors this workspace setting, irrespective of
 * whichever scoped native profile happens to answer a particular Jev workload. */
export const JEV_OUTAGE_SETTING_PROFILE_KEY = 'canonical_agent.tool_intent_normalizer'
export interface JevOutageSetting { fallback_model: string | null }
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

export function normalizeJevOutageSetting(value: unknown): JevOutageSetting {
  const model=record(value).fallback_model
  return {fallback_model: typeof model === 'string' && model.trim() ? (getCapabilityByModel(model.trim())?.model ?? model.trim()) : null}
}

/** Validation is at the existing profile persistence boundary, never inferred from prose. */
export function validateJevOutageRuntimeFlags(profileKey: string, flags: Record<string, unknown>): RuntimeProfileValidationIssue | null {
  if (!Object.prototype.hasOwnProperty.call(flags,'jev_outage')) return null
  const issue=(message:string):RuntimeProfileValidationIssue=>({code:'JEV_OUTAGE_SETTING_INVALID',severity:'error',field:'runtime_flags.jev_outage',message})
  if(profileKey!==JEV_OUTAGE_SETTING_PROFILE_KEY)return issue('The workspace Jev outage policy belongs to the canonical intent system profile.')
  const raw=flags.jev_outage
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return issue('Jev outage policy must be an object with fallback_model.')
  const value=raw as Record<string,unknown>
  if(Object.keys(value).some(key=>key!=='fallback_model')||!(value.fallback_model===null||typeof value.fallback_model==='string'))
    return issue('Jev outage policy supports only fallback_model (model or null).')
  const model=normalizeJevOutageSetting(raw).fallback_model
  if(model){
    const capability=getCapabilityByModel(model)
    if(!capability||capability.deprecated||capability.provider!=='typesafe'||capability.protocol!=='typesafe_systemone')
      return issue('Choose an available supported Jev replacement model or no replacement.')
  }
  return null
}

/** No profile resolution, defaults seeding or cross-tenant read. Failure retains no substitute. */
export async function readJevOutageSetting(db: Kysely<Database>, tenantId: string): Promise<JevOutageSetting> {
  const row=await db.selectFrom('ai_runtime_profile').select('runtime_flags')
    .where('tenant_id','=',tenantId).where('profile_key','=',JEV_OUTAGE_SETTING_PROFILE_KEY).executeTakeFirst()
  const flags=record(row?.runtime_flags)
  return validateJevOutageRuntimeFlags(JEV_OUTAGE_SETTING_PROFILE_KEY,flags) ? {fallback_model:null} : normalizeJevOutageSetting(flags.jev_outage)
}
