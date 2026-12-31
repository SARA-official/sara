import { describe, expect, it, vi } from 'vitest'
import { StartService } from '../StartService'
import { LagebildService } from './LagebildService'
import {BriefingSettingsService} from './BriefingSettingsService'
import {BriefingInspectionService} from './BriefingInspectionService'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { START_SNAPSHOT_SECTIONS, LAGEBILD_BUILD_SECTIONS, LAGEBILD_SECTIONS } from './types'
vi.mock('../atomic-units/AtomicUnitProductionRuntime', () => ({
  getAtomicUnitProductionRuntime: vi.fn(),
}))
vi.mock('../atomic-units/KnowledgePreferenceService', () => ({
  KnowledgePreferenceService: class {},
}))
vi.mock('../../toolbroker/rollout/ToolBrokerEvaluationService', () => ({
  ToolBrokerEvaluationService: class {},
}))
vi.mock('../read-adapters/CanonicalTaskReadGateway', () => ({ CanonicalTaskReadGateway: class {} }))
const scope = {
  tenantId: '00000000-0000-4000-8000-000000000001',
  userId: '84485db2-0c69-411a-bb35-39eeb31349f1',
}
const context = { ...scope, tenantRole: 'member' as const, isPlatformAdmin: false }
function service() {
  const calls: string[] = []
  const rows = [...LAGEBILD_BUILD_SECTIONS].map((section) => ({
    section,
    as_of: new Date(),
    state: 'ready',
    stale_since: null,
    error_code: null,
    source_refs: [],
    payload: {
      items: [],
      test_items: [],
      collapsed_test_count: 0,
      source_refs: [],
      limitations: [],
      snapshot:
        section === 'start_continue'
          ? {
              dominant: { id: 'saved', kind: 'task', title: 'Saved task', href: '/tasks/saved' },
              secondary: [],
              source_status: { resume: { status: 'ready', reason: null } },
            }
          : section === 'start_workforce'
            ? { groups: [], source_status: { workforce: { status: 'empty', reason: null } } }
            : { items: [], source_status: {} },
    },
  }))
  const db = {
    selectFrom: (table: string) => {
      calls.push(table)
      const q: any = {
        select: () => q,
        selectAll: () => q,
        where: () => q,
        execute: async () => (table === 'lagebild_section' ? rows : []),
        executeTakeFirst: async () => ({}),
      }
      return q
    },
  }
  const s = new StartService(db as never)
  vi.spyOn(s as any, 'getStoredTenantState').mockResolvedValue({
    tenant_templates: {},
    default_layout_id: null,
  })
  vi.spyOn(s as any, 'getStoredUserState').mockResolvedValue({
    personal_layouts: {},
    active_layout_id: null,
    last_visit_at: null,
    resume_state: null,
  })
  return { s, calls, rows, db }
}
describe('Today stored request path', () => {
  it('reads saved content without invoking any of the eight old live readers', async () => {
    const { s, calls } = service()
    for (const name of [
      'loadWeeklyPriorities',
      'loadContinueSection',
      'loadAttentionSection',
      'loadWorkforceSection',
      'loadRecentEmailsSection',
      'loadUpcomingCalendarSection',
      'loadRecentLearningsSection',
      'loadRecentContextSection',
    ])
      vi.spyOn(s as any, name).mockImplementation(() => {
        throw Error('LIVE_SOURCE_READ')
      })
    const a = await runWithDatabaseTenantContext(context, () => s.getOverview(scope))
    expect(a.continue.dominant?.title).toBe('Saved task')
    expect(a.lagebild?.sections.map((x) => x.section)).toEqual([...LAGEBILD_SECTIONS])
    expect(calls.every((x) => ['lagebild_section', 'user_preferences'].includes(x))).toBe(true)
    expect(a.section_stamps?.start_continue.as_of).toBeTruthy()
  })
  it('omits only a stored empty background section and keeps nonempty background work in the cached view', async () => {
    const {db,rows,calls}=service()
    const stored=new LagebildService(db as never)
    const background=rows.find(row=>row.section==='background')!
    ;(background.payload as any).background={total_count:0,returned_count:0,remaining_count:0}
    const empty=await runWithDatabaseTenantContext(context,()=>stored.read(scope))
    expect(empty.sections.some(section=>section.section==='background')).toBe(false)
    ;(background.payload as any).background={total_count:1,returned_count:1,remaining_count:0}
    ;(background.payload as any).items=[{ref:'agent_session_step:synthetic',title:'Saved background task',background_outcome:'executed'}]
    const present=await runWithDatabaseTenantContext(context,()=>stored.read(scope))
    expect(present.sections.find(section=>section.section==='background')?.data?.items[0]?.title).toBe('Saved background task')
    expect(calls.every(table=>['lagebild_section','user_preferences'].includes(table))).toBe(true)
  })
  it('does not present pending cached content as an available saved task', async () => {
    const { s, rows } = service()
    rows.find((x) => x.section === 'start_continue')!.state = 'pending'
    const a = await runWithDatabaseTenantContext(context, () => s.getOverview(scope))
    expect(a.continue.dominant).toBeNull()
  })
  it('rejects saved-section builds in a different acting-user context', async () => {
    const { s } = service()
    await expect(
      runWithDatabaseTenantContext({ ...context, userId: 'different' }, () =>
        s.buildSavedSection(scope, START_SNAPSHOT_SECTIONS[0])
      )
    ).rejects.toThrow('scope mismatch')
  })
  it('keeps saved Start sections outside the approved chat Lagebild section selection', () => {
    expect(LAGEBILD_SECTIONS).toEqual(['calendar', 'tasks', 'important_mail', 'weekly_priorities', 'completed', 'background'])
    expect(LAGEBILD_BUILD_SECTIONS).toEqual([...LAGEBILD_SECTIONS, ...START_SNAPSHOT_SECTIONS, 'today'])
  })
  it('uses the canonical versioned settings path and queues the next saved hints build',async()=>{
    const load=vi.spyOn(BriefingSettingsService.prototype,'load').mockResolvedValue({version:4} as any)
    const update=vi.spyOn(BriefingSettingsService.prototype,'update').mockResolvedValue({version:5} as any)
    const rebuild=vi.spyOn(BriefingInspectionService.prototype,'rebuild').mockResolvedValue({request_id:'request',progress:{}} as any)
    const access=vi.fn(()=>{throw Error('No direct preference writer')})
    try {
      const result=await runWithDatabaseTenantContext(context,()=>
        new StartService(new Proxy({}, {get:access}) as any).setHintType(scope,'overlap',false))
      expect(result).toEqual({kind:'overlap',enabled:false})
      expect(load).toHaveBeenCalledWith(scope)
      expect(update).toHaveBeenCalledWith(scope,{expected_version:4,patch:{hint_types:{overlap:false}}},expect.any(String))
      expect(rebuild).toHaveBeenCalledWith(scope,{sections:['important_mail'],trigger:'settings',settings_version:5})
      expect(access).not.toHaveBeenCalled()
    } finally {load.mockRestore();update.mockRestore();rebuild.mockRestore()}
  })

})
