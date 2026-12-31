import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import type { Database } from '../config/database'
import type { CalendarDecisionInput } from './calendarDecisionTypes'
import { executeProviderDecision, prepareProviderDecision } from './calendarProviderDecision'

const fixture = vi.hoisted(() => ({
  provider:'microsoft', google:vi.fn(), graph:vi.fn(), write:vi.fn(), gate:vi.fn(),
}))
vi.mock('./IntegrationAccountService', () => ({integrationAccountService:{
  getActiveAccounts: async () => [{tenant_id:'tenant',user_id:'owner',id:'account',provider:fixture.provider,
    enabled_products:{calendar:true},provider_account_id:'mailbox',status:'active'}],
  getValidAccessToken: async () => 'fixture',
}}))
vi.mock('./GoogleCalendarService', () => ({googleCalendarService:{
  seriesReader:async () => fixture.google, applyDecision:fixture.write,
}}))
vi.mock('./MicrosoftCalendarService', () => ({getMicrosoftCalendarService:() => ({
  decisionSnapshot:fixture.graph,applyDecision:fixture.write,
})}))
vi.mock('./GuestAccessService', () => ({presentLogin:() => ({}),presentPersonMaySendMail:async () => true}))
vi.mock('./outbound/delivery/OutboundHardGateSettingService', () => ({evaluateOutboundGateForSender:fixture.gate}))

const mailbox = 'owner@example.test'
const graphEvent = { id:'item', iCalUId:'uid',changeKey:'key','@odata.etag':'W/"key"',isCancelled:false,
  organizer:{emailAddress:{address:mailbox}},isOrganizer:true,attendees:[],isReminderOn:false,
  start:{dateTime:'2026-12-30T10:00:00',timeZone:'UTC'},end:{dateTime:'2026-12-30T11:00:00',timeZone:'UTC'},
  originalStart:'2026-12-30T10:00:00Z', occurrenceId:'OID.series.2026-12-30',seriesMasterId:'series' }
const graphMaster = {...graphEvent,id:'series',iCalUId:'master-uid',seriesMasterId:null,originalStart:null,
  recurrence:{pattern:{type:'weekly',interval:1,daysOfWeek:['wednesday']},
    range:{type:'noEnd',recurrenceTimeZone:'W. Europe Standard Time',startDate:'2026-12-02'}}}
const graph = {calendar:{id:mailbox,owner:{address:mailbox},canEdit:true},
  occurrence:graphEvent,master:graphMaster,exceptions:[],cancelled:['2026-12-09']}
const googleEvent = { id:'item', iCalUID:'uid',etag:'key',status:'confirmed',organizer:{email:mailbox,self:true},
  start:{dateTime:'2026-12-30T11:00:00+01:00'},end:{dateTime:'2026-12-30T12:00:00+01:00'},
  originalStartTime:{dateTime:'2026-12-30T11:00:00+01:00'}, recurringEventId:'series',reminders:{useDefault:true} }
const google = { role:'owner',master:{...googleEvent,id:'series',recurringEventId:null,originalStartTime:null,
  start:{dateTime:'2026-12-02T11:00:00+01:00',timeZone:'Europe/Vienna'},recurrence:['RRULE:FREQ=WEEKLY;COUNT=8']},
  occurrence:googleEvent,exceptions:[],defaults:[{method:'popup',minutes:15},{method:'email',minutes:30}] }

function input(version = 'key'): CalendarDecisionInput {
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery:async (q: CompiledQuery) => ({ rows:q.sql.includes('integration_account') ?
      [{ provider:fixture.provider, occurrenceId:'item',uid:'uid',seriesId:'series',version,accountId:'account',
        provider_account_id:'mailbox',account_email:mailbox,containerId:'container',calendarId:mailbox,
        name:'Calendar',owner_settings:{},writable:true }] : [{id:'local',source_etag:version}] }),
  }) as never
  const db = new Kysely<Database>({ dialect:{
    createAdapter:() => new PostgresAdapter(),createDriver:() => driver,
    createIntrospector:instance => new PostgresIntrospector(instance),createQueryCompiler:() => new PostgresQueryCompiler(),
  } })
  return { db,tenantId:'tenant',userId:'owner',eventId:'local',action:'remove_copy',scope:'series' }
}
beforeEach(() => {
  vi.resetAllMocks()
  fixture.provider = 'microsoft'
  fixture.graph.mockResolvedValue(graph)
  fixture.google.mockResolvedValue(google)
  fixture.gate.mockResolvedValue({allowed:true})
})

describe('prepared provider decisions', () => {
  it.each(['key','W/"key"'])('accepts a matching native Graph version %s and dispatches one master delete', async version => {
    const request = input(version)
    const evidence = await prepareProviderDecision(request)
    expect(evidence).toMatchObject({role:'independent',zone:'UTC',notifications:'none',
      recurrence:['RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=WE'],exceptions:[{original:'2026-12-09',start:null,end:null}]})
    await executeProviderDecision({...request,evidence,idempotencyKey:'winner'})
    expect(fixture.write).toHaveBeenCalledTimes(1)
    expect(fixture.write).toHaveBeenCalledWith('fixture','restId',mailbox,'series','W/"key"','delete',{})
  })
  it.each([undefined,false])('requires explicit Graph canEdit, got %s', async canEdit => {
    fixture.graph.mockResolvedValue({...graph,calendar:{...graph.calendar,canEdit}})
    await expect(prepareProviderDecision(input())).rejects.toMatchObject({code:'FORBIDDEN'})
    expect((await prepareProviderDecision({...input(),action:'inspect'})).provider).toBe('microsoft')
  })
  it('does not authorize an unknown participant list, an invitation or a changed exception', async () => {
    const request = input()
    const evidence = await prepareProviderDecision(request)
    for (const patch of [{attendees:undefined},{isOrganizer:false},{attendees:[{emailAddress:{address:'guest@example.test'}}]}]) {
      fixture.graph.mockResolvedValue({...graph,exceptions:[{...graphEvent,...patch,id:'override'}]})
      await expect(executeProviderDecision({...request,evidence,idempotencyKey:'winner'})).rejects.toThrow()
    }
    expect(fixture.write).not.toHaveBeenCalled()
  })
  it('honors Google accessRole without canEdit and preserves non-popup defaults in the conditional PATCH',async () => {
    fixture.provider='google'
    const request = {...input(),action:'silence',scope:'occurrence'} as const
    const evidence = await prepareProviderDecision(request)
    expect(evidence).toMatchObject({reminders:1,reminderMinutes:[15],inheritsDefaults:true})
    fixture.google.mockResolvedValueOnce({...google,role:'reader'})
    await expect(executeProviderDecision({...request,evidence,idempotencyKey:'stale'})).rejects.toMatchObject({code:'FORBIDDEN'})
    expect(fixture.write).not.toHaveBeenCalled()
    await executeProviderDecision({...request,evidence,idempotencyKey:'winner'})
    expect(fixture.write).toHaveBeenCalledWith('fixture',mailbox,'item','key','none',
      {reminders:{useDefault:false,overrides:[{method:'email',minutes:30}]}})
  })
  it('never silences only part of a series when one member inherits unavailable defaults', async () => {
    fixture.provider='google'
    fixture.google.mockResolvedValue({...google,defaults:null,exceptions:[{...googleEvent,id:'override',
      reminders:{useDefault:false,overrides:[{method:'popup',minutes:10}]}}]})
    await expect(prepareProviderDecision({...input(),action:'silence'})).rejects.toMatchObject({code:'FORBIDDEN'})
    expect(fixture.write).not.toHaveBeenCalled()
  })
  it('keeps master success uncertain when a later reminder exception rejects its condition', async () => {
    fixture.provider='google'
    fixture.google.mockResolvedValue({...google,exceptions:[{...googleEvent,id:'override'}]})
    fixture.write.mockResolvedValueOnce({}).mockRejectedValueOnce({status:412})
    const request = {...input(),action:'silence'} as const
    const evidence = await prepareProviderDecision(request)
    await expect(executeProviderDecision({...request,evidence,idempotencyKey:'winner'})).resolves.toBeUndefined()
    expect(fixture.write).toHaveBeenCalledTimes(2)
  })
  it('does not declare a private invitation independent and never repeats a decline', async () => {
    fixture.provider='google'
    const invitation = {organizer:{email:'other@example.test'},privateCopy:true,
      attendees:[{self:true,email:mailbox,responseStatus:'declined'}]}
    fixture.google.mockResolvedValue({...google,master:{...google.master,...invitation},occurrence:{...googleEvent,...invitation}})
    for (const action of ['remove_copy','decline','cancel'] as const)
      await expect(prepareProviderDecision({...input(),action,sendResponse:true})).rejects.toMatchObject({code:'FORBIDDEN'})
    expect(fixture.write).not.toHaveBeenCalled()
  })
  it('applies the outbound gate before a Graph organizer cancellation',async () => {
    const attendees = [{emailAddress:{address:'guest@example.test'}}]
    fixture.graph.mockResolvedValue({...graph,master:{...graphMaster,attendees},occurrence:{...graphEvent,attendees}})
    fixture.gate.mockResolvedValue({allowed:false})
    const request = {...input(),action:'cancel'} as const
    const evidence = await prepareProviderDecision(request)
    await expect(executeProviderDecision({...request,evidence,idempotencyKey:'winner'})).rejects.toMatchObject({code:'FORBIDDEN'})
    expect(fixture.write).not.toHaveBeenCalled()
  })
})
