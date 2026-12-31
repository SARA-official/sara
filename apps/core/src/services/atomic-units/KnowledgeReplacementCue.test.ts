import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { judgeKnowledgeReplacementCue, KNOWLEDGE_REPLACEMENT_CUE_THRESHOLD } from './KnowledgeReplacementCue'

const state=vi.hoisted(()=>({native:vi.fn(),trace:vi.fn()}))
vi.mock('../../ai-runtime/gateway/AIModelGateway',()=>({AIModelGateway:class{evaluateNativeIntent=state.native}}))
vi.mock('../../ai-runtime/traces/AICallTraceService',()=>({AICallTraceService:class{record=state.trace}}))

const input={tenantId:'tenant',userId:'owner',runId:'pass-run',threadId:'own-thread',sourceRef:'u0',
  entryValue:'Die Testfirma wurde 2021 gegründet.',sourceQuote:'Nein, 2021, merk dir das.',
  currentMessage:'Nein, 2021, merk dir das.',targetValue:{type:'string',value:'Die Testfirma wurde 2019 gegründet.'}}
const completed=(choice:string,confidence=.99)=>({status:'completed',model:'jev-test',trace_id:'native-trace',
  answers:{replacement_cue:{type:'choice',choice,confidence}}})
const unavailable=()=>({status:'unavailable',reason:'disabled',trace_id:'native-trace'})

beforeEach(()=>{
  state.native.mockReset();state.trace.mockReset().mockResolvedValue('logged')
  vi.spyOn(console,'info').mockImplementation(()=>{})
})
afterEach(()=>vi.restoreAllMocks())

describe('per-entry native replacement cue',()=>{
  it.each(['correction','change_of_state'] as const)('accepts a confident native %s and supplies exact entry/source/target context',async kind=>{
    state.native.mockResolvedValue(completed(kind))
    const result=await judgeKnowledgeReplacementCue({} as never,input)
    expect(result).toMatchObject({correctionCue:true,kind,source:'jev',confidence:.99,traceId:'native-trace'})
    expect(state.native.mock.calls[0]?.[0]).toMatchObject({
      state:{entry_value:input.entryValue,source_quote:input.sourceQuote,current_owner_message:input.currentMessage,
        current_relevant_span:input.currentMessage,target_value:input.targetValue},
      runtime_context:{tenant_id:input.tenantId,user_id:input.userId,thread_id:input.threadId,trace_id:input.runId,run_id:input.runId,
        metadata:{utility:'knowledge_replacement_cue',origin_run_id:input.runId,source_ref:'u0'}},
    })
    expect(state.trace).toHaveBeenCalledOnce()
    expect(state.trace.mock.calls[0]?.[0]).toMatchObject({provider:'typesafe',protocol:'typesafe_systemone',
      response_summary:{kind,source:'jev',threshold:KNOWLEDGE_REPLACEMENT_CUE_THRESHOLD}})
    const logged=JSON.stringify(state.trace.mock.calls[0]?.[0])
    expect(logged).not.toContain('Testfirma')
    expect(logged).not.toContain('Nein, 2021')
    expect(console.info).toHaveBeenCalledOnce()
  })
  it.each([0,.89])('does not override completed low-confidence Jev (%s) with a matching word',async confidence=>{
    state.native.mockResolvedValue(completed('correction',confidence))
    await expect(judgeKnowledgeReplacementCue({} as never,input)).resolves.toMatchObject({
      correctionCue:false,kind:'neither',source:'jev',confidence})
    expect(state.trace.mock.calls[0]?.[0].response_summary).toMatchObject({native_choice:'correction',kind:'neither',source:'jev'})
  })
  it('accepts the configured threshold inclusively',async()=>{
    state.native.mockResolvedValue(completed('change_of_state',KNOWLEDGE_REPLACEMENT_CUE_THRESHOLD))
    await expect(judgeKnowledgeReplacementCue({} as never,input)).resolves.toMatchObject({correctionCue:true,kind:'change_of_state',source:'jev'})
  })
  it('honours native neither even when the text contains a correction word',async()=>{
    state.native.mockResolvedValue(completed('neither'))
    await expect(judgeKnowledgeReplacementCue({} as never,input)).resolves.toMatchObject({correctionCue:false,kind:'neither',source:'jev'})
  })
  it('provides context for a current keep/correction pointing to an older assistant source',async()=>{
    state.native.mockResolvedValue(completed('correction'))
    const prior={...input,sourceQuote:'Die Testfirma wurde 2019 gegründet.',currentMessage:'Nein, das Gründungsjahr ist 2021. Merk dir das.'}
    await expect(judgeKnowledgeReplacementCue({} as never,prior)).resolves.toMatchObject({kind:'correction',source:'jev'})
    expect(state.native.mock.calls[0]?.[0].state).toMatchObject({source_quote:prior.sourceQuote,
      current_owner_message:prior.currentMessage,target_value:prior.targetValue})
  })
  it('keeps independent entries as separate native judgements, even in one turn',async()=>{
    state.native.mockResolvedValueOnce(completed('correction')).mockResolvedValueOnce(completed('neither'))
    const currentMessage='Korrektur: Die Testfirma wurde 2021 gegründet. Nora hat eine zweite Mailadresse test@example.test.'
    const first=await judgeKnowledgeReplacementCue({} as never,{...input,currentMessage,sourceQuote:'Die Testfirma wurde 2021 gegründet.'})
    const second=await judgeKnowledgeReplacementCue({} as never,{...input,currentMessage,sourceQuote:'Nora hat eine zweite Mailadresse test@example.test.',entryValue:'Nora hat eine zweite Mailadresse test@example.test.'})
    expect(first).toMatchObject({correctionCue:true,kind:'correction'})
    expect(second).toMatchObject({correctionCue:false,kind:'neither',source:'jev'})
    expect(first.inputHash).not.toBe(second.inputHash)
    expect(state.native.mock.calls[1]?.[0].state.current_relevant_span).toBe('Nora hat eine zweite Mailadresse test@example.test.')
    expect(state.trace).toHaveBeenCalledTimes(2)
  })
})

describe('unavailable native Jev: no word fallback, one retry, then neither',()=>{
  it.each([
    'Nein, 2021, merk dir das.',
    'Korrektur: Die Testfirma wurde 2021 gegründet.',
    'Die Firma heißt jetzt Nordlicht.',
    'Nora verwendet Moco nicht mehr.',
    'Nora has moved to Graz.',
  ])('never infers a cue from words when Jev stays unavailable: %s',async currentMessage=>{
    state.native.mockResolvedValue(unavailable())
    const result=await judgeKnowledgeReplacementCue({} as never,{...input,currentMessage,sourceQuote:currentMessage,entryValue:currentMessage})
    expect(result).toMatchObject({correctionCue:false,kind:'neither',source:'unavailable',fallbackReason:'disabled'})
    expect(result).not.toHaveProperty('confidence')
    expect(state.native).toHaveBeenCalledTimes(2)
    expect(state.trace.mock.calls[0]?.[0]).toMatchObject({provider:'local',protocol:'local',model:'jev-unavailable',
      response_summary:{kind:'neither',source:'unavailable',fallback_reason:'disabled'}})
    expect(console.info).toHaveBeenCalledOnce()
  })
  it('retries once and uses the Jev verdict when the retry succeeds',async()=>{
    state.native.mockRejectedValueOnce(new Error('provider unavailable')).mockResolvedValueOnce(completed('correction'))
    await expect(judgeKnowledgeReplacementCue({} as never,input)).resolves.toMatchObject({
      correctionCue:true,kind:'correction',source:'jev'})
    expect(state.native).toHaveBeenCalledTimes(2)
  })
  it('does not retry after a completed judgment',async()=>{
    state.native.mockResolvedValue(completed('neither'))
    await judgeKnowledgeReplacementCue({} as never,input)
    expect(state.native).toHaveBeenCalledOnce()
  })
  it('keeps hash-only process evidence even when trace persistence is disabled',async()=>{
    state.native.mockResolvedValue(unavailable())
    state.trace.mockResolvedValue(null)
    const result=await judgeKnowledgeReplacementCue({} as never,input)
    expect(result).toMatchObject({source:'unavailable',kind:'neither'})
    expect(console.info).toHaveBeenCalledWith('[Knowledge replacement cue]',expect.objectContaining({
      run_id:input.runId,input_hash:result.inputHash,source:'unavailable',kind:'neither',fallback_reason:'disabled',
    }))
    expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toContain('Nein, 2021')
    expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toContain('Testfirma')
  })
  it('records provider_error after actual native provider failures',async()=>{
    state.native.mockRejectedValue(new Error('provider unavailable'))
    await expect(judgeKnowledgeReplacementCue({} as never,input)).resolves.toMatchObject({
      correctionCue:false,kind:'neither',source:'unavailable',fallbackReason:'provider_error'})
    expect(state.trace).toHaveBeenCalledOnce()
    expect(console.info).toHaveBeenCalledOnce()
  })
})
