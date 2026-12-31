import { readHeartbeatTenantRolloutGate } from '../heartbeat/rollout'
import { buildConnectorFetchEligibilityQuery } from '../heartbeat/lanes/connectorFetchLane'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../config/database'
import type { PipelineFinding } from '../services/NotificationService'
import { readIntegrationProductSyncHealth, integrationSyncSilenceMinutes,
  INTEGRATION_SYNC_SILENCE_DEFAULT_MINUTES } from '../services/IntegrationProductSyncHealth'

export const MAIL_SYNC_SILENCE_SECONDS = INTEGRATION_SYNC_SILENCE_DEFAULT_MINUTES * 60
export const MAIL_SYNC_OVERDUE_SECONDS = 2 * 60 * 60
export { integrationSyncSilenceMinutes }

// Existing notification delivery selects the German base and the English locale entry.
const syncAlarmCopy = {
  de: {
    products: {mail:'Mail',calendar:'Kalender',contacts:'Kontakte'},
    title: (product:string,since:string,account:string,code:string) => `${product}-Abruf seit ${since} ohne Erfolg (Konto ${account}): ${code}`,
    body: (product:string,since:string,minutes:number) => `Letzter erfolgreicher ${product}-Abgleich, bei noch keinem Erfolg Kontoanlage: ${since}. Prüfung nach ${minutes} Minuten, rund um die Uhr.`,
    noCode: 'kein Fehlercode erfasst', overdueTitle:'Mail-Abgleich überfällig',
    overdueBody:(account:string)=>`Für das Mailkonto „${account}“ ist der eingeschaltete Abgleich seit mehr als zwei Stunden fällig. Neue Mails können fehlen.`,
  },
  en: {
    products: {mail:'Mail',calendar:'Calendar',contacts:'Contacts'},
    title: (product:string,since:string,account:string,code:string) => `${product} fetch unsuccessful since ${since} (account ${account}): ${code}`,
    body: (product:string,since:string,minutes:number) => `Last successful ${product} sync, or account creation if none: ${since}. Checked after ${minutes} minutes, at all hours.`,
    noCode: 'no error code recorded', overdueTitle:'Mail sync overdue',
    overdueBody:(account:string)=>`Sync for account “${account}” has been due for more than two hours. New mail may be missing.`,
  },
}

/** The existing five-minute monitor owns delivery, deduplication and recovery, at all hours. */
export async function observeMailSyncSilence(
  db: Kysely<Database>, tenantId: string, now = new Date(),
  tenantGate = readHeartbeatTenantRolloutGate(),
): Promise<{ findings: PipelineFinding[]; measuredCodes: string[] }> {
  const measuredCodes=['mail_sync_silence','mail_sync_overdue']
  if (tenantGate.defaultDenied || (tenantGate.tenantAllowlist.size > 0 && !tenantGate.tenantAllowlist.has(tenantId))) {
    return {findings:[],measuredCodes}
  }
  const rows=await readIntegrationProductSyncHealth(db,{tenantId},now)
  const findings:PipelineFinding[]=[]
  const staleAccounts=new Set<string>()
  for(const row of rows){
    const health=row.health!
    if(!health.alarm_active) continue
    const since=health.last_success_at ?? new Date(row.account_created_at).toISOString()
    staleAccounts.add(row.integration_account_id)
    const label=(row.account_label ?? row.account_email ?? row.integration_account_id).replace(/\s+/g,' ').trim()
    const text=(locale:'de'|'en')=>{
      const copy=syncAlarmCopy[locale]
      const when=new Intl.DateTimeFormat(locale==='de'?'de-AT':'en-GB',{
        timeZone:'Europe/Vienna',day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23',
      }).format(new Date(since))
      return {title:copy.title(copy.products[row.product],when,label,health.error_code ?? copy.noCode),
        body:copy.body(copy.products[row.product],since,health.alarm_after_minutes)}
    }
    findings.push({code:'mail_sync_silence',
      key:`mail_sync_silence:${row.integration_account_id}:${row.product}:${since}`,
      ...text('de'),translations:{en:text('en')}})
  }
  // A discovery stall remains distinct from product progress; avoid duplicate account alarms.
  const cutoff=new Date(now.getTime()-MAIL_SYNC_OVERDUE_SECONDS*1000)
  const overdue=await buildConnectorFetchEligibilityQuery(db,now)
    .where('tenant_id','=',tenantId)
    .where(sql<boolean>`last_heartbeat_error->>'code' IS DISTINCT FROM 'TENANT_NOT_ADMITTED'`)
    .where(sql<boolean>`COALESCE(next_retry_at,next_sync_at)<${cutoff}`).execute()
  for(const account of overdue){
    if(staleAccounts.has(account.id)) continue
    findings.push({code:'mail_sync_overdue',key:`mail_sync_overdue:${account.id}`,
      title:syncAlarmCopy.de.overdueTitle,body:syncAlarmCopy.de.overdueBody(account.account_label),
      translations:{en:{title:syncAlarmCopy.en.overdueTitle,body:syncAlarmCopy.en.overdueBody(account.account_label)}}})
  }
  // Observation failures propagate and cannot falsely resolve an open product episode.
  return {findings,measuredCodes}
}
