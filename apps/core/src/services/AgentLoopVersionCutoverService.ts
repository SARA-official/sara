import * as agentSessionRepository from '../db/repositories/agentSession'
import { type Kysely } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from './DatabaseTenantContext'

export interface AgentLoopVersionCutoverInventory {
  idle_nonterminal_sessions: number
  active_sessions: number
  terminal_sessions_preserved: number
  eligible_tasks: number
  eligible_chats: number
  eligible_chores: number
}

export interface AgentLoopVersionCutoverReport {
  mode: 'dry-run' | 'apply'
  tenant_id: string | null
  current_version: 'canonical'
  available_tables: string[]
  before: AgentLoopVersionCutoverInventory
  applied: {
    sessions_retired: number
    tasks_migrated: number
    chats_migrated: number
    chores_migrated: number
    triggers_migrated: number
  }
  after: AgentLoopVersionCutoverInventory
}

export class AgentLoopVersionCutoverService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async reconcile(input: { apply?: boolean; tenantId?: string | null } = {}): Promise<AgentLoopVersionCutoverReport> {
    const context=getDatabaseTenantContext()
    const tenantId=input.tenantId ?? null
    const tenantIds:string[]=[]
    if(tenantId) tenantIds.push(tenantId)
    else {
      let after:string|null=null
      do { const page=await agentSessionRepository.listAgentSessionRecoveryTenantsPage({after}); tenantIds.push(...page.rows.map(row=>row.id)); after=page.next } while(after)
    }
    const tables=new Set<string>()
    let after:string|null=null
    do { const page=await agentSessionRepository.listAgentLoopVersionCutoverTablesPage({after}); for(const row of page.rows) tables.add(row.table_name); after=page.next } while(after)
    const emptyInventory=():AgentLoopVersionCutoverInventory=>({idle_nonterminal_sessions:0,active_sessions:0,terminal_sessions_preserved:0,eligible_tasks:0,eligible_chats:0,eligible_chores:0})
    const emptyApplied=():AgentLoopVersionCutoverReport['applied']=>({sessions_retired:0,tasks_migrated:0,chats_migrated:0,chores_migrated:0,triggers_migrated:0})
    const before=emptyInventory(), applied=emptyApplied(), afterInventory=emptyInventory()
    const readInventory=async(target:AgentLoopVersionCutoverInventory)=>{
      for(const id of tenantIds) {
        const row=await runWithDatabaseTenantContext({...context,tenantId:id,userId:null,tenantRole:'worker',isPlatformAdmin:false},()=>agentSessionRepository.readAgentLoopVersionCutoverInventory(agentSessionRepository.agentSessionScope(id,this.db),tables))
        for(const key of Object.keys(target) as Array<keyof AgentLoopVersionCutoverInventory>) target[key]+=row[key]
      }
    }
    await readInventory(before)
    if(input.apply) {
      // Preserve the existing all-or-nothing cutover transaction while each statement names one tenant.
      await this.db.transaction().execute(async trx=>{
        for(const id of tenantIds) {
          const row=await runWithDatabaseTenantContext({...context,tenantId:id,userId:null,tenantRole:'worker',isPlatformAdmin:false},()=>agentSessionRepository.applyAgentLoopVersionCutover({tenantId:id,trx},tables))
          for(const key of Object.keys(applied) as Array<keyof AgentLoopVersionCutoverReport['applied']>) applied[key]+=row[key]
        }
      })
      await readInventory(afterInventory)
    }
    return {mode:input.apply?'apply':'dry-run',tenant_id:tenantId,current_version:'canonical',available_tables:[...tables].sort(),before,applied,after:input.apply?afterInventory:before}
  }
}

export const agentLoopVersionCutoverService = new AgentLoopVersionCutoverService()
