import { describe, expect, it, vi } from 'vitest'
import type { NativeToolCall } from '../../../services/AIService'
const mock = vi.hoisted(() => ({ resolve: vi.fn(), admit: vi.fn(), bindOwner: vi.fn(), resolveChange: vi.fn((change:unknown,_input?:unknown)=>({change,sourceVersions:{}})) }))
vi.mock('../tools/executor/capabilityTools', () => ({ resolveCatalogOperationHandles: mock.resolve }))
vi.mock('./dataChangeHandles', () => ({resolveDataChangeHandles:mock.resolveChange}))
vi.mock('./dataChangeOwnerStatement', () => ({bindDataChangeOwnerStatement:mock.bindOwner}))
vi.mock('./toolSchemaProjection', () => ({
  CHAT_EXECUTE: 'execute',
  isChatExecutionCarrier: (name: string) => name === 'execute' || name === 'capability_use',
  admitChatRecordChangeCarrier: mock.admit,
}))
import { admitChatRecordChangeCalls, hasChatRecordChangeContract, isChatCarrierAdmissionRefusal, projectChatRecordChangeRefusal } from './chatRecordChangeRuntime'
import { DataChangeRefusal } from './dataChange'

type Input = Parameters<typeof admitChatRecordChangeCalls>[1]
function fixture() {
  const trusted = { role: 'user', content: 'trusted result' }
  const untrusted = { role: 'user', content: 'untrusted user text' }
  const state = {chatToolWireCalls: new Map(), messages: [trusted, untrusted],
    messageCompactionMetadata: new WeakMap([[trusted, {provenance: 'structured_tool_result'}], [untrusted, {provenance: 'user_message'}]]), referenceStore: {marker:'same store'}} as unknown as Input['state']
  const sourceAdapter = {executeTool: vi.fn(async function(this: unknown, input) {
    expect(this).toBe(sourceAdapter)
    return JSON.stringify({input})
  })}
  const runtime = {runId:'run', sessionId:'session', dataChangeContract:false}
  const input: Input = {state, db:{} as Input['db'], tenantId:'tenant', agentId:'agent', userId:'owner',
    authorizedTools:[{name:'task_update'}, {name:'task_status_move'}],loadedTools:['known'],executeOffered:true,
    recordOperationsOnly:true,timeZone:'Europe/Vienna', sourceAdapter,buildExecutorRuntime:vi.fn(()=>runtime)}
  return {input,state,sourceAdapter,runtime,trusted,untrusted}
}
const wire = (id:string, name='execute'): NativeToolCall => ({id,name,arguments:name==='execute'
  ? {operation:'data.change',arguments:{entity:'task',reference:'id',fields:{status:'done'}}}
  : {tool_name:'operation:handle',arguments:{field:'value'}}})

describe('5.48 extracted loop admission', () => {
  it('awaits current owner binding before resolving handles with the same executor input', async () => {
    const {input} = fixture()
    const call = wire('owner')
    const order: string[] = []
    let boundInput: unknown
    mock.resolve.mockResolvedValueOnce(new Map())
    mock.bindOwner.mockImplementationOnce(async (value,executorInput,db) => {
      expect(value).toBe(call.arguments.arguments)
      expect(db).toBe(input.db)
      boundInput=executorInput
      await Promise.resolve()
      order.push('bound')
    })
    mock.resolveChange.mockImplementationOnce((value,executorInput) => {
      expect(executorInput).toBe(boundInput)
      order.push('resolved')
      return {change:value,sourceVersions:{}}
    })
    mock.admit.mockImplementationOnce(async admitted => {order.push('admitted');return [admitted]})
    await admitChatRecordChangeCalls([call],input)
    expect(order).toEqual(['bound','resolved','admitted'])
    expect(input.buildExecutorRuntime).toHaveBeenCalledTimes(1)
  })
  it('turns a failed current owner binding into a refusal before handle resolution or native admission', async () => {
    const {input} = fixture()
    mock.resolve.mockResolvedValueOnce(new Map())
    const resolutions=mock.resolveChange.mock.calls.length
    const admissions=mock.admit.mock.calls.length
    mock.bindOwner.mockRejectedValueOnce(new DataChangeRefusal('DATA_CHANGE_SOURCE_NOT_READ','Exact quotation required.'))
    const result=await admitChatRecordChangeCalls([wire('owner')],input)
    expect(result).toHaveLength(1)
    expect(result[0]?.validationError?.code).toBe('DATA_CHANGE_SOURCE_NOT_READ')
    expect(mock.resolveChange.mock.calls).toHaveLength(resolutions)
    expect(mock.admit.mock.calls).toHaveLength(admissions)
    expect(input.sourceAdapter.executeTool).not.toHaveBeenCalled()
  })
  it('preserves capture/resolve/serial-admit order, fresh trusted messages and expanded wire identities', async () => {
    const {input,state,sourceAdapter,runtime,trusted} = fixture()
    const calls = [wire('one'),wire('two','capability_use'),{id:'three',name:'calculate',arguments:{expression:'1+1'}}]
    const original = structuredClone(calls[0]!.arguments)
    const catalog = new Map([['operation:handle',{toolName:'task_update'}]])
    const order: string[] = []
    mock.resolve.mockImplementationOnce(async (scope,names) => {
      order.push('resolve')
      expect([...state.chatToolWireCalls!.keys()]).toEqual(['one','two'])
      expect(scope).toEqual({db:input.db,tenantId:'tenant',availableTools:['task_update','task_status_move'],loadedTools:['known']})
      expect(names).toEqual(['data.change','operation:handle'])
      return catalog
    })
    mock.admit.mockImplementation(async (call,admission,options) => {
      order.push(call.id)
      expect(admission).toEqual({authorizedTools:input.authorizedTools,loadedTools:['known'],executeOffered:true,
        catalogOperations:catalog,recordOperationsOnly:true})
      expect(options.timeZone).toBe('Europe/Vienna')
      if (call.id==='one') {
        expect(options.trustedResults).toEqual([trusted])
        await options.executeNative('crm_contact_enrich_from_mail',{contact_id:'contact',selections:[]})
        const next = {role:'user' as const,content:'new trusted result'}
        state.messages.push(next)
        state.messageCompactionMetadata.set(next,{provenance:'structured_tool_result'} as never)
        return [{...call,id:'one:change:1',name:'task_update'}, {...call,id:'one:change:2',name:'task_status_move'}]
      }
      expect([...state.chatToolWireCalls!.keys()]).toEqual(['one','two','one:change:1','one:change:2'])
      expect(options.trustedResults.map((message:any)=>message.content)).toEqual(['trusted result','new trusted result'])
      return [call]
    })
    const admitted = await admitChatRecordChangeCalls(calls,input)
    expect(order).toEqual(['resolve','one','two','three'])
    expect(admitted.map(call=>call.id)).toEqual(['one:change:1','one:change:2','two','three'])
    expect(sourceAdapter.executeTool).toHaveBeenCalledWith({tenantId:'tenant',agentId:'agent',userId:'owner',
      toolName:'crm_contact_enrich_from_mail',payload:{contact_id:'contact',selections:[]},referenceStore:state.referenceStore,
      runtime:{...runtime,dataChangeContract:true}})
    expect(input.buildExecutorRuntime).toHaveBeenCalledWith('one')
    expect(runtime.dataChangeContract).toBe(false)
    for (const id of ['one','one:change:1','one:change:2']) {
      expect(state.chatToolWireCalls!.get(id)).toMatchObject({tool:'execute',payload:original,resolvedDataChange:original.arguments,sourceVersions:{}})
      expect(state.chatToolWireCalls!.get(id)!.payload).not.toBe(calls[0]!.arguments)
    }
    expect(state.chatToolWireCalls!.has('three')).toBe(false)
  })
  it('evaluates live admission settings after handle resolution and again for each call', async () => {
    const {input} = fixture()
    let phase = 0
    Object.defineProperties(input, {
      executeOffered: {get:()=>phase===1}, timeZone:{get:()=>`zone-${phase}`},
      loadedTools:{get:()=>[`loaded-${phase}`]}, userId:{get:()=>`owner-${phase}`},
    })
    mock.resolve.mockImplementationOnce(async scope => {
      expect(scope.loadedTools).toEqual(['loaded-0'])
      phase=1
      return new Map()
    })
    mock.admit.mockReset().mockImplementation(async (call,admission,options) => {
      expect(admission.loadedTools).toEqual([`loaded-${phase}`])
      expect(admission.executeOffered).toBe(phase===1)
      expect(options.timeZone).toBe(`zone-${phase}`)
      await options.executeNative('crm_contact_enrich_from_mail',{selections:[]})
      phase+=1
      return [call]
    })
    await admitChatRecordChangeCalls([wire('one'),wire('two')],input)
    expect(input.sourceAdapter.executeTool).toHaveBeenNthCalledWith(1,expect.objectContaining({userId:'owner-1'}))
    expect(input.sourceAdapter.executeTool).toHaveBeenNthCalledWith(2,expect.objectContaining({userId:'owner-2'}))
  })
  it('does not admit another call after an exception or change the thrown failure', async () => {
    const {input,state} = fixture()
    const failure = new Error('exact failure')
    mock.resolve.mockResolvedValueOnce(new Map())
    mock.admit.mockReset().mockRejectedValueOnce(failure)
    await expect(admitChatRecordChangeCalls([wire('one'),wire('two')],input)).rejects.toBe(failure)
    expect(mock.admit).toHaveBeenCalledOnce()
    expect([...state.chatToolWireCalls!.keys()]).toEqual(['one','two'])
  })
})

describe('5.48 extracted flag and refusal bytes', () => {
  it.each([
    [null,'data.change',false],['','data.change',false],['call','data.query',false],['call','data.change',true],
  ])('retains the exact runtime contract predicate for %s/%s', (id,operation,expected) => {
    const change = {entity:'task',fields:{title:'TEST'}}
    const state = {chatToolWireCalls:new Map([[id as string,{tool:'execute',payload:{operation,arguments:change}}]])}
    if (expected) expect(hasChatRecordChangeContract(state,id)).toEqual({schema:'sara.data-change-observations.v1',...change})
    else expect(hasChatRecordChangeContract(state,id)).toBe(false)
    expect(hasChatRecordChangeContract({},id)).toBe(false)
  })
  it.each([
    [undefined,undefined],['CAPABILITY_NOT_LOADED_OR_AUTHORIZED',true],['DATA_CHANGE_APPROVAL_REQUIRED',true],
    ['DATA_CHANGE_',true],['SCHEMA_VALIDATION_FAILED',false],
  ])('keeps admission refusal classification for %s', (code,expected) => {
    expect(isChatCarrierAdmissionRefusal(code===undefined ? undefined : {code,message:'unchanged'})).toBe(expected)
  })
  it('preserves the exact JSON bytes and field order of a data.change refusal', () => {
    const error = {code:'DATA_CHANGE_APPROVAL_REQUIRED',message:'unchanged'}
    expect(projectChatRecordChangeRefusal('{"error_code":"SCHEMA_VALIDATION_FAILED","message":"refused"}',error))
      .toBe('{"error_code":"SCHEMA_VALIDATION_FAILED","message":"refused","outcome":"rejected","code":"DATA_CHANGE_APPROVAL_REQUIRED","what":"data.change","where":null,"id":null,"state_after":null,"transition":null}')
    expect(projectChatRecordChangeRefusal('{"outcome":"executed","message":"refused"}',error))
      .toBe('{"outcome":"rejected","message":"refused","code":"DATA_CHANGE_APPROVAL_REQUIRED","what":"data.change","where":null,"id":null,"state_after":null,"transition":null}')
    expect(()=>projectChatRecordChangeRefusal('not JSON',error)).toThrow()
  })
  it('leaves other refusal bytes untouched without attempting JSON parsing', () => {
    expect(projectChatRecordChangeRefusal('not JSON',undefined)).toBe('not JSON')
    expect(projectChatRecordChangeRefusal('not JSON',{code:'CAPABILITY_NOT_LOADED_OR_AUTHORIZED',message:'same'})).toBe('not JSON')
  })
})
