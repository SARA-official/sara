import { createQueryId, PostgresQueryCompiler, type RawBuilder } from 'kysely'
import {describe,expect,it,vi} from 'vitest'
import {ensureFixedRuleNumber, fixedRuleIsCurrent, fixedRuleReceiptFields, readChatMemoryPassReceipt, readRecordedChatMemoryPass, readStoredFixedRuleReceipt} from './ChatMemoryPassReceipt'
import {issueMemoryHandles, renderChatMemoryForModel} from '../../../ai-employees/canonical/sources/chat/chatMemoryModelView'
import { KnowledgeRetractionService } from '../../atomic-units/KnowledgeRetractionService'
import {chatMemoryItems} from '../../../ai-employees/canonical/sources/chat/ChatMemoryRuleContext'
const scope={tenantId:'fixture-tenant',userId:'fixture-user',threadId:'fixture-thread',turnId:'next-turn'}
const baseTime=new Date('2026-11-04T10:00:00Z')
const sourceRunId = 'c52d03ba-bd4b-4a2d-9f7d-5c773a120321'
const unitId = '80eb9434-20ac-5687-a416-b07e8e8c3b5b'
const savedInTurn = {
  action: 'stored', unit_id: unitId, activated: true, kind: 'observation',
  wording: 'TEST precise wording.', value: { type: 'string', value: 'TEST precise wording.' },
  saved_at: '2026-11-04T09:59:30.000Z', valid_from: '2026-11-04T09:58:00.000Z', valid_until: null,
  said_by: 'sara', provenance: { source: 'sara' },
}
function fixture(status:string,updatedAt:Date,result:unknown, previousResults: unknown[] = [], sourceReadable = true, visibleRuleNumbers: { unit_id: string; rule_number: string }[] = [],
  ownSteps: Array<{ tool: string; entry: unknown; resultStatus?: string }> = [], sourceRunMatches = true, sourceNoAi = false){
 const acknowledgements:any[]=[],stepReads:string[]=[]
 const results = [result, ...previousResults]
 const jobs = results.map((_, index) => ({
  id: index === 0 ? 'job' : `job-${index}`, source_job_id: index === 0 ? 'previous-turn' : `previous-turn-${index}`,
  status, updated_at: updatedAt, metrics_json: { memory_pass: { pass_run_id: `pass-${index}`,
    ...(index === 0 && ownSteps.length ? { source_run_id: sourceRunId } : {}) } }, error_json: { failed_reason: 'TIMEOUT' },
 }))
 const steps = [...results.map((value, index) => ({
  id: `step-${index}`, run_id: `pass-${index}`, step_index: 1, result_json: { tool_result: value },
 })), ...ownSteps.map(({ tool, entry, resultStatus }, index) => ({
  id: `main-step-${index}`, run_id: sourceRunId, step_index: index + 1,
  tool_key: tool, status: 'completed', result_status: resultStatus ?? 'success',
  result_json: { tool_result: index === 0 ? JSON.stringify({ entries: [entry] }) : { entries: [entry] } },
 }))]
 const db: any = {
  isTransaction: true,
  transaction: () => ({ execute: (f: any) => f(db) }),
  selectFrom: (table: string) => {
   const filters = new Map<string, unknown>()
   const q: any = {
    select: () => q,
    where: (key: unknown, operator: unknown, value: unknown) => {
     if (typeof key === 'string' && operator === '=') filters.set(key, value)
     // Source runs use tenantSelect. Memory pass runs bind tenant_id directly and use a raw scope predicate.
     if (table === 'agent_session_run' && typeof key === 'object' && key && 'toOperationNode' in key) {
      const predicate = new PostgresQueryCompiler().compileQuery((key as RawBuilder<boolean>).toOperationNode(), createQueryId())
      if (predicate.sql === "scope_kind = 'chat_memory_pass'") {
       filters.set('scope_kind', 'chat_memory_pass')
      } else {
       expect(predicate.sql).toBe('"agent_session_run"."tenant_id" = $1')
       filters.set('tenant_id', predicate.parameters[0])
      }
     }
     return q
    },
    innerJoin: () => q, orderBy: () => q, forUpdate: () => q, forNoKeyUpdate: () => q,
    clearOrderBy: () => q, clearLimit: () => q, clearOffset: () => q, limit: () => q,
    executeTakeFirst: async () => {
     if (table === 'prepared_job as job') {
      if (filters.get('job.tenant_id') !== scope.tenantId || filters.get('thread.id') !== scope.threadId ||
          filters.get('turn.requested_by_user_id') !== scope.userId || filters.get('thread.owner_user_id') !== scope.userId) return undefined
      const job = jobs.find(job => job.id === filters.get('job.id'))
      return job && { metrics_json: job.metrics_json, turn_id: job.source_job_id, agent_session_id: 'session' }
     }
     if (table === 'agent_session_run') {
      if (filters.get('tenant_id') !== scope.tenantId) return undefined
      if (filters.get('id') !== sourceRunId && (filters.get('run_type') !== 'system' ||
          filters.get('scope_kind') !== 'chat_memory_pass')) return undefined
      if (filters.get('id') === sourceRunId && (!sourceRunMatches ||
          filters.get('session_id') !== 'session' || filters.get('chat_turn_id') !== 'previous-turn')) return undefined
      return { id: filters.get('id') }
     }
     return filters.get('tenant_id') === scope.tenantId && filters.get('thread_id') === scope.threadId &&
      filters.get('id') === scope.turnId && filters.get('requested_by_user_id') === scope.userId ? { created_at: baseTime } : undefined
    },
    execute: async () => {
     if (table === 'prepared_job') return jobs
     if (table === 'chat_turn as turn') return sourceReadable ? jobs.map(job => ({ id: job.source_job_id, user_message_id: job.id, agent_session_id: 'session', ai_context_enabled: !sourceNoAi })) : []
     if (table === 'chat_fixed_rule_number') return visibleRuleNumbers
     if (table === 'object_ref') return []
     stepReads.push(table)
     return filters.has('run_id') ? steps.filter(step => step.run_id === filters.get('run_id')) : steps
    },
   }
   return q
  },
  updateTable: () => {
   const record: any = { where: [] }
   const q: any = {
    set: (value: any) => { record.value = value; return q },
    where: (...args: any[]) => { record.where.push(args); return q },
    execute: async () => { acknowledgements.push(record) },
   }
   return q
  },
 }
 return{db,acknowledgements,stepReads}
}
const stored={ref:'p1',kind:'fact',scope:'user',value:'Synthetic retained fact.',derivation:'owner_statement',action:'stored',outcome:'executed'}
function modelView(receipt: Awaited<ReturnType<typeof readChatMemoryPassReceipt>>) {
 const memory = { memory_receipt: receipt }
 issueMemoryHandles(memory, { values: new Map(), next: 1 })
 return renderChatMemoryForModel(JSON.stringify(memory) + '\n{}', { handles: true })
}
describe('memory receipt projection with in-memory query ports, no DB',()=>{
 it('does not acknowledge a pending pass or read an unfinished result',async()=>{const f=fixture('running',new Date(baseTime.getTime()-1000),{});const r=await readChatMemoryPassReceipt(f.db,scope);expect(r?.passes[0]).toEqual({turn_ref:'previous-turn',status:'running'});expect(f.acknowledgements).toEqual([]);expect(f.stepReads).toEqual([])})
 it('defers a pass that finished after the next turn had already started',async()=>{const f=fixture('completed',new Date(baseTime.getTime()+1000),{entries:[stored],pass:{status:'completed'}});const r=await readChatMemoryPassReceipt(f.db,scope);expect(r?.passes[0].status).toBe('running');expect(f.acknowledgements).toEqual([]);expect(f.stepReads).toEqual([])})
 it('delivers verified saves and corrections while the pass is still running', async () => {
  const correctedId = '1cbd98e3-3664-47e0-9830-c2dc860bde72'
  const corrected = { ...savedInTurn, unit_id: correctedId, action: 'updated', kind: 'fact',
    wording: 'TEST corrected wording.', value: { type: 'string', value: 'TEST corrected wording.' },
    said_by: 'source', provenance: { source: 'mail' }, valid_until: '2026-12-01T10:00:00.000Z' }
  const visible = vi.spyOn(KnowledgeRetractionService.prototype, 'readReceiptUnits').mockResolvedValue(
    new Map([[unitId, {}], [correctedId, {}]]) as Awaited<ReturnType<KnowledgeRetractionService['readReceiptUnits']>>,
  )
  try {
   const f = fixture('running', new Date(baseTime.getTime() - 1000), {}, [], true, [], [
    { tool: 'knowledge_remember', entry: savedInTurn },
    { tool: 'knowledge_remember', entry: { ...savedInTurn, action: 'confirmed' } },
    { tool: 'knowledge_correct', entry: corrected },
    { tool: 'knowledge_correct', entry: { ...corrected, unit_id: 'b6f1d8a4-c18f-413b-8b2f-34150f58208d' }, resultStatus: 'error' },
    { tool: 'workspace_read', entry: { ...savedInTurn, unit_id: '4ca73eda-7f6d-4756-85d5-3d0807044012' } },
   ])
   const receipt = await readChatMemoryPassReceipt(f.db, scope)
   expect(receipt?.passes[0]).toMatchObject({ status: 'running', saved_in_turn: [
    { unit_id: unitId, said_by: 'sara', wording: savedInTurn.wording, valid_from: savedInTurn.valid_from,
      valid_until: null, saved_at: savedInTurn.saved_at },
    { unit_id: correctedId, action: 'updated', said_by: 'source', wording: corrected.wording, valid_until: corrected.valid_until },
   ] })
   expect(visible).toHaveBeenCalledWith(scope, [unitId, correctedId])
   const block = modelView(receipt)
   expect(block.match(/^- saved in turn/gm)).toHaveLength(2)
   expect(block).toContain('source: SARA | saved at 2026-11-04 10:59 (Vienna) | valid from 2026-11-04 10:58 (Vienna) until withdrawn | TEST precise wording.')
   expect(block).toContain('source: mail | saved at 2026-11-04 10:59 (Vienna) | valid from 2026-11-04 10:58 (Vienna) until 2026-12-01 11:00 (Vienna) | TEST corrected wording.')
   expect(f.acknowledgements).toEqual([])
  } finally { visible.mockRestore() }
 })

 it('counts an in-turn save and the pass confirmation of the same unit once', async () => {
  const visible = vi.spyOn(KnowledgeRetractionService.prototype, 'readReceiptUnits').mockResolvedValue(
    new Map([[unitId, {}]]) as Awaited<ReturnType<KnowledgeRetractionService['readReceiptUnits']>>,
  )
  try {
   const f = fixture('completed', new Date(baseTime.getTime() - 1000), { entries: [
    { ...stored, unit_id: unitId, action: 'unchanged', outcome: 'executed_no_effect', activated: true, value: savedInTurn.wording },
   ], pass: { status: 'completed' } }, [], true, [], [{ tool: 'knowledge_remember', entry: savedInTurn }])
   const receipt = await readChatMemoryPassReceipt(f.db, scope)
   expect(receipt?.passes[0]).toMatchObject({ entry_count: 1, entry_count_shown: 1, confirmed: [],
    saved_in_turn: [{ unit_id: unitId, action: 'stored' }] })
   expect(modelView(receipt).match(/TEST precise wording\./g)).toHaveLength(1)
   expect(await readRecordedChatMemoryPass(f.db, { ...scope, jobId: 'job' })).toMatchObject([
    { outcome: 'saved_in_turn', value: savedInTurn.wording, said_by: 'sara' },
   ])
  } finally { visible.mockRestore() }
 })

 it('withholds old wording when the source run, turn reader or unit access is no longer admitted', async () => {
  const visible = vi.spyOn(KnowledgeRetractionService.prototype, 'readReceiptUnits').mockResolvedValue(new Map())
  try {
   const steps = [{ tool: 'knowledge_remember', entry: savedInTurn }]
   const cases = [
    fixture('running', baseTime, {}, [], true, [], steps, false),
    fixture('running', baseTime, {}, [], false, [], steps),
    fixture('running', baseTime, {}, [], true, [], steps),
   ]
   for (const f of cases) expect(modelView(await readChatMemoryPassReceipt(f.db, scope))).not.toContain(savedInTurn.wording)
   expect(visible).toHaveBeenCalledTimes(1)
   expect(await readChatMemoryPassReceipt(cases[2]!.db, { ...scope, userId: 'foreign-user' })).toBeNull()
  } finally { visible.mockRestore() }
 })

 it('retains saved entries in a failed pass and scopes the terminal acknowledgement to this job',async()=>{const f=fixture('permanent_error',new Date(baseTime.getTime()-1000),{entries:[stored,{...stored,ref:'p2',action:'unconfirmed',outcome:'unconfirmed'}],pass:{status:'failed',failed_reason:'INTERNAL'},open_question:'Which statement applies?'});const r=await readChatMemoryPassReceipt(f.db,scope);expect(r).toMatchObject({instruction_authority:false,passes:[{status:'failed',failed_reason:'INTERNAL',saved:[{value:stored.value}],open_question:'Which statement applies?'}]});expect(f.acknowledgements).toHaveLength(1);expect(f.acknowledgements[0].where).toContainEqual(['tenant_id','=',scope.tenantId]);expect(f.acknowledgements[0].where).toContainEqual(['id','=','job'])})
 it('renders all 600 characters of an open question in the next-turn receipt', async () => {
  const question = 'Which option applies to each of the cases we discussed? '.repeat(10) + 'Which result should we use for the test?'
  const f = fixture('completed', new Date(baseTime.getTime() - 1000), {
   pass: { status: 'completed' }, entries: [], open_question: question,
  })
  const receipt = await readChatMemoryPassReceipt(f.db, scope)

  expect(question).toHaveLength(600)
  expect(receipt?.passes[0]?.open_question).toBe(question)
  expect(receipt?.passes[0]).not.toHaveProperty('open_question_truncated')
  expect(modelView(receipt).split('\n')).toContain(`open question: ${question}`)
 })
 it('renders full saved values, known and unknown rejection reasons, and the correction path', async () => {
  const fullValue = 'a'.repeat(199) + '🙂 Full evidence stays on the saved step.'
  const entries = [
   { ...stored, value: fullValue },
   { action: 'rejected', error_code: 'CHAT_RESULT_ORIGINAL_REQUIRED', value: fullValue },
   { action: 'rejected', error_code: 'UNRECOGNIZED_REASON', message: 'Untrusted diagnostic text' },
  ]
  const f = fixture('completed', new Date(baseTime.getTime() - 1000), { entries, pass: { status: 'completed' } })
  const receipt = await readChatMemoryPassReceipt(f.db, scope)
  expect(receipt?.passes[0]).toMatchObject({
   entry_count_shown: 3,
   saved: [{ value: fullValue, value_truncated: false }],
   rejected: [
    { code: 'CHAT_RESULT_ORIGINAL_REQUIRED', reason: 'The result note needs a verified original message.', value: fullValue },
    { code: 'UNRECOGNIZED_REASON', reason: 'No readable rejection reason was recorded.' },
   ],
  })

  const text = modelView(receipt)
  expect(text).toContain(`saved: fact | user | ${fullValue}`)
  expect(text).toContain(`rejected (CHAT_RESULT_ORIGINAL_REQUIRED): The result note needs a verified original message. | proposed wording: ${fullValue}`)
  expect(text).toContain('rejected (UNRECOGNIZED_REASON): No readable rejection reason was recorded.')
  expect(text).not.toContain('Untrusted diagnostic text')
  expect(text).not.toContain('Info (i)')
  expect(text).toContain('workspace_read({reads:[{domain:"chat",read_mode:"memory_receipt",answer_contract:"list",record_ref:"k1"}]})')
  expect(text).toContain('repeat the same read with page "next"')
  expect(text).not.toContain('memory_receipt:job')
  expect(text).toContain('quote the affected statement in this chat, give the correction, and include the counterevidence.')
  expect(entries[0].value).toBe(fullValue)
 })
 it('keeps an exact safe reason from the writer and does not mark a complete 200-character value', async () => {
  const message = 'A thread subject is only for a fact of an agent or delegate (g*) source.'
  const value = 'a'.repeat(200)
  const f = fixture('completed', new Date(baseTime.getTime() - 1000), { pass: { status: 'completed' }, entries: [
   { ...stored, value, action: 'updated' },
   { action: 'rejected', error_code: 'MEMORY_SUBJECT_THREAD_AGENT_ONLY', message },
  ] })
  const receipt = await readChatMemoryPassReceipt(f.db, scope)
  expect(receipt?.passes[0]).toMatchObject({ changed: [{ value, value_truncated: false }], rejected: [{ reason: message }] })
  const text = modelView(receipt)
  expect(text).toContain(message)
  expect(text).not.toContain('[shortened]')
  expect(text).not.toContain('[may be shortened]')
 })
 it('confirms an activated dedupe with its canonical target even when the overall pass failed',async()=>{
  const unitId='80eb9434-20ac-5687-a416-b07e8e8c3b5b'
  const f=fixture('permanent_error',new Date(baseTime.getTime()-1000),{entries:[{...stored,action:'unchanged',outcome:'executed_no_effect',activated:true,unit_id:unitId}],pass:{status:'failed'}})
  const r=await readChatMemoryPassReceipt(f.db,scope)
  expect(r).toMatchObject({instruction_authority:false,passes:[{status:'failed',saved:[],changed:[],confirmed:[{value:stored.value,unit_id:unitId}],entry_count:1,entry_count_shown:1}]})
  expect(f.acknowledgements).toHaveLength(1)
 })
 it.each([{activated:false},{activated:undefined},{activated:'true'},{action:'stored'},{action:'rejected'},{outcome:'unconfirmed'}])('does not confirm insufficient dedupe evidence: %j',async override=>{
  const f=fixture('completed',new Date(baseTime.getTime()-1000),{entries:[{...stored,action:'unchanged',outcome:'executed_no_effect',activated:true,...override}],pass:{status:'completed'}})
  expect((await readChatMemoryPassReceipt(f.db,scope))?.passes[0].confirmed).toEqual([])
 })
 it.each([undefined,'not-a-canonical-unit'])('omits unavailable or malformed canonical target %s',async unitId=>{
  const f=fixture('completed',new Date(baseTime.getTime()-1000),{entries:[{...stored,action:'unchanged',outcome:'executed_no_effect',activated:true,unit_id:unitId}],pass:{status:'completed'}})
  const r=await readChatMemoryPassReceipt(f.db,scope)
  expect(r?.passes[0].confirmed).toHaveLength(1)
  expect(r?.passes[0].confirmed[0]).not.toHaveProperty('unit_id')
 })
 it('renders seven complete rejections and the two saved entries in a single pass', async () => {
  const rejected = Array.from({ length: 7 }, (_, index) => ({
   action: 'rejected', error_code: 'CHAT_NOTE_SOURCE_FENCE_INVALID', value: `Proposal ${index}: ${'original text 🙂 '.repeat(24)}end`,
  }))
  const entries = [stored, ...rejected, { ...stored, value: 'A second stored fact.' }]
  const f = fixture('completed', new Date(baseTime.getTime() - 1000), { entries, pass: { status: 'completed' } })
  const receipt = await readChatMemoryPassReceipt(f.db, scope)
  expect(receipt?.passes[0]).toMatchObject({ entry_count: 9, entry_count_shown: 9 })
  const text = modelView(receipt)
  expect(text.match(/^- rejected /gm)).toHaveLength(7)
  for (const entry of rejected) {
   expect(text).toContain(`The cited source could not be verified against this memory pass. | proposed wording: ${entry.value}`)
  }
  expect(text.indexOf('- saved:')).toBeGreaterThan(text.lastIndexOf('- rejected '))
  expect(text).toContain('A second stored fact.')
 })
 it('renders all seven full rejection values before saved entries across more than two completed passes', async () => {
  const rejections = Array.from({ length: 7 }, (_, index) => ({
   action: 'rejected', error_code: 'QUOTE_NOT_IN_SOURCE', value: `Proposal ${index}: ${'original text 🙂 '.repeat(24)}end\nsecond line`,
  }))
  const completed = (entries: unknown[]) => ({ entries, pass: { status: 'completed' } })
  const f = fixture('completed', new Date(baseTime.getTime() - 1000), completed([stored, ...rejections.slice(0, 3)]), [
   completed([stored, ...rejections.slice(3, 5)]),
   completed(rejections.slice(5)),
  ])
  const receipt = await readChatMemoryPassReceipt(f.db, scope)
  expect(receipt).toMatchObject({ shown: 3, of: 3 })
  expect(receipt?.passes.flatMap(pass => pass.rejected).map(entry => entry.value)).toEqual(rejections.map(entry => entry.value))
  expect(f.acknowledgements).toHaveLength(3)
  const text = modelView(receipt)
  expect(text.match(/^- rejected /gm)).toHaveLength(7)
  for (const rejection of rejections) {
   expect(text).toContain(rejection.value.replace('\n', '\n  '))
  }
  expect(text.indexOf('- saved:')).toBeGreaterThan(text.lastIndexOf('- rejected '))
 })
 it.each(['tenantId', 'userId', 'threadId'] as const)('does not read or acknowledge any private entries for a foreign %s', async key => {
  const f = fixture('completed', new Date(baseTime.getTime() - 1000), { entries: [stored], pass: { status: 'completed' } })
  expect(await readChatMemoryPassReceipt(f.db, { ...scope, [key]: 'foreign' })).toBeNull()
  expect(f.stepReads).toEqual([])
  expect(f.acknowledgements).toEqual([])
  expect(await readRecordedChatMemoryPass(f.db, { ...scope, [key]: 'foreign', jobId: 'job' })).toBeNull()
  expect(f.stepReads).toEqual([])
 })
 it('keeps a readable reason for a NoAI rejection while withholding the source wording', async () => {
  const f = fixture('completed', new Date(baseTime.getTime() - 1000), { pass: { status: 'completed' }, entries: [
   { action: 'rejected', error_code: 'MEMORY_SOURCE_NO_AI_USAGE', value: 'TEST excluded wording' },
  ] })
  const receipt = await readChatMemoryPassReceipt(f.db, scope)
  expect(receipt?.passes[0].rejected).toEqual([{ code: 'MEMORY_SOURCE_NO_AI_USAGE', reason: 'The source is excluded from AI use.' }])
 })
 it('keeps the rejection while withholding a historical agreement quote without a persisted source binding', async () => {
  const quote = 'Agreement wording 🙂 '.repeat(30)
  const f = fixture('completed', new Date(baseTime.getTime() - 1000), {
   pass: { status: 'completed' },
   proposals: [{ kind: 'agreement', ref: 'a1', sources: [{ role: 'statement', quote }] }],
   entries: [{ kind: 'agreement', ref: 'a1', action: 'rejected', error_code: 'QUOTE_NOT_IN_SOURCE', value: '' }],
  })
  const receipt = await readChatMemoryPassReceipt(f.db, scope)
  expect(receipt?.passes[0]).toMatchObject({ entry_count: 1, entry_count_shown: 1 })
  expect(modelView(receipt)).toContain('Quote withheld because the original source could not be revalidated.')
  expect(modelView(receipt)).not.toContain(quote)
 })
 it('keeps historical MAIN and pass actions and counts when the origin is now NoAI', async () => {
  const f = fixture('completed', new Date(baseTime.getTime() - 1000), {
    pass: { status: 'completed' }, entries: [stored],
  }, [], true, [], [{ tool: 'knowledge_remember', entry: savedInTurn }], true, true)
  const receipt = await readChatMemoryPassReceipt(f.db, scope)
  expect(receipt?.passes[0]).toMatchObject({ entry_count: 2, entry_count_shown: 2,
    saved: [{ value: '', quote_omission: expect.stringContaining('NoAI') }],
    saved_in_turn: [{ action: 'stored', wording: '', quote_omission: expect.stringContaining('NoAI') }],
  })
  expect(modelView(receipt)).not.toContain(stored.value)
  expect(modelView(receipt)).not.toContain(savedInTurn.wording)
  expect(modelView(receipt)).toContain('NoAI')
  expect(await readRecordedChatMemoryPass(f.db, { ...scope, jobId: 'job' })).toMatchObject([
    { outcome: 'saved', value: '', quote_omission: expect.stringContaining('NoAI') },
    { outcome: 'saved_in_turn', action: 'stored', value: '', quote_omission: expect.stringContaining('NoAI') },
  ])
 })
 it('opens the same recorded outcomes within the bound thread without acknowledging the pass', async () => {
  const entries = [
   stored, { action: 'rejected', error_code: 'QUOTE_NOT_IN_SOURCE', value: 'Full proposal 🙂' },
  ]
  const f = fixture('completed', new Date(baseTime.getTime() - 1000), { entries, pass: { status: 'completed' } })
  expect(await readRecordedChatMemoryPass(f.db, { ...scope, jobId: 'job' })).toEqual([
   { outcome: 'rejected', code: 'QUOTE_NOT_IN_SOURCE', reason: 'The quoted text could not be found in its source.', value: 'Full proposal 🙂' },
   { outcome: 'saved', kind: stored.kind, scope: stored.scope, value: stored.value },
  ])
  expect(f.acknowledgements).toEqual([])
 })
 it('withholds the whole pass wording if the originating turn is unavailable to AI', async () => {
  const f = fixture('completed', new Date(baseTime.getTime() - 1000), { entries: [stored] }, [], false)
  expect(await readRecordedChatMemoryPass(f.db, { ...scope, jobId: 'job' })).toBeNull()
  const receipt = await readChatMemoryPassReceipt(f.db, scope)
  expect(receipt?.passes[0]).toMatchObject({ status: 'unavailable' })
  expect(modelView(receipt)).not.toContain(stored.value)
  expect(f.stepReads).toEqual([])
 })
 it('renders English retry markers for both receipt formats and rejects malformed values', async () => {
  const rejection = (retry: unknown) => ({ action: 'rejected', error_code: 'CHAT_NOTE_QUOTE_NOT_IN_SOURCE',
    quote: 'TEST quote', cited_source: 'chat_message:cited', searched_sources: ['chat_message:searched'],
    author: 'sara', retry })
  const view = async (retry: unknown) => modelView(await readChatMemoryPassReceipt(fixture('completed',
    new Date(baseTime.getTime() - 1000), { entries: [rejection(retry)], pass: { status: 'completed' } }).db, scope))
  expect(await view('yes: quote text that appears verbatim in one offered source'))
    .toContain('retry: yes: quote text that appears verbatim in one offered source')
  expect(await view('no')).toContain('retry: no')
  expect(await view('ja: quote text that appears verbatim in one offered source'))
    .toContain('retry: yes: quote text that appears verbatim in one offered source')
  expect(await view('nein')).toContain('retry: no')
  expect(await view('ja:')).not.toContain('retry:')
  expect(await view('yes:')).not.toContain('retry:')
  expect(await view('try again')).not.toContain('retry:')
 })

})

describe('fixed rule receipt projection', () => {
  const wording = 'Keep the complete TEST statement. ' + 'Evidence stays verbatim. '.repeat(20)
  const unitId = '80eb9434-20ac-5687-a416-b07e8e8c3b5b'
  const start = '2026-12-01T10:00:00.000Z'
  const end = '2026-12-01T11:00:00.000Z'
  const assertion = {
    unit_id: unitId,
    label_key: 'chat.stable_constraint',
    assessment: { authority_class: 'user_confirmed' },
    value: { type: 'string', value: wording },
    observed_at: start,
  } as Parameters<typeof fixedRuleReceiptFields>[0]
  const fixed = fixedRuleReceiptFields(assertion, '12')!
  const completed = {
    kind: 'rule', derivation: 'agent_confirmed', activated: true, unit_id: unitId,
    value: wording, fixed_rule: fixed, action: 'stored', outcome: 'executed',
  }

  it('uses the entire assertion and the same number in the confirming result and following block', () => {
    expect(readStoredFixedRuleReceipt(completed)).toEqual({
      wording, rule_number: 'R12', valid_from: start, valid_until: null,
    })
    expect(readStoredFixedRuleReceipt({ ...completed, action: 'unchanged', outcome: 'executed_no_effect' })).toEqual(fixed)
    const items = chatMemoryItems({
      source: { actor_user_id: scope.userId, thread_id: scope.threadId },
      rule_representations: { rules: [{ assertion, head: { exposure_state: 'active' },
        scope: { type: 'user', id: scope.userId }, fixed_rule: fixed }] },
    })
    const block = renderChatMemoryForModel(JSON.stringify({ items, handles: { k1: unitId } }) + '\n{}', { handles: true })
    expect(block).toContain(`Rule number R12 | Valid from 2026-12-01 11:00 (Vienna) | Valid until withdrawn | ${wording}`)
    expect(block).not.toContain(unitId)
    expect(fixedRuleReceiptFields({ ...assertion, label_key: 'chat.confirmed_decision' }, '12')).toBeUndefined()
    expect(fixedRuleReceiptFields({ ...assertion,
      assessment: { ...assertion.assessment, authority_class: 'user_attributed' } }, '12')).toBeUndefined()
  })

  it('keeps an expired write as history only, and withholds its wording if current source access is gone', async () => {
    const rule = fixedRuleReceiptFields({ ...assertion, valid_from: start, valid_until: end }, '12')!
    expect(fixedRuleIsCurrent(rule, Date.parse(start) - 1)).toBe(false)
    expect(fixedRuleIsCurrent(rule, Date.parse(start))).toBe(true)
    expect(fixedRuleIsCurrent(rule, Date.parse(end))).toBe(false)
    const result = { pass: { status: 'completed' }, entries: [{ ...completed, fixed_rule: rule }] }
    const allowed = fixture('completed', new Date(baseTime.getTime() - 1000), result, [], true, [{ unit_id: unitId, rule_number: '12' }])
    const history = modelView(await readChatMemoryPassReceipt(allowed.db, scope))
    expect(history).toContain(`historical fixed-rule save R12 (check current rules for applicability) | rule | ${wording}`)
    expect(history).not.toContain('## rules')
    const withheld = fixture('completed', new Date(baseTime.getTime() - 1000), result)
    const receipt = await readChatMemoryPassReceipt(withheld.db, scope)
    expect(receipt?.passes[0]).toMatchObject({ entry_count: 1, fixed_rules_withheld: 1, saved: [], confirmed: [] })
    expect(JSON.stringify(receipt)).not.toContain(wording)
  })

  it.each([
    { action: 'unconfirmed', outcome: 'unconfirmed', activated: false },
    { action: 'rejected', outcome: 'rejected' },
    { action: 'unchanged', outcome: 'executed' },
    { value: 'A different wording' },
  ])('does not project a fixed-rule success from unproved result %j', override => {
    expect(readStoredFixedRuleReceipt({ ...completed, ...override })).toBeUndefined()
  })

  it('reuses the existing number on replay and persists the next owner-specific number once', async () => {
    const existing = vi.fn().mockResolvedValueOnce({ rule_number: '12' }).mockResolvedValueOnce(undefined)
    const next = vi.fn().mockResolvedValue({ next: '13' })
    const inserted = vi.fn()
    const where = vi.fn()
    const query = { where, select: vi.fn(), executeTakeFirst: existing, executeTakeFirstOrThrow: next }
    where.mockReturnValue(query)
    query.select.mockReturnValue(query)
    const db = {
      selectFrom: () => query,
      insertInto: () => ({ values: (value: unknown) => {
        inserted(value)
        return { executeTakeFirstOrThrow: async () => ({}) }
      } }),
    } as unknown as Parameters<typeof ensureFixedRuleNumber>[0]
    const newUnit = 'df536d58-b0c1-4bb3-943e-68be11e104d9'
    expect(await ensureFixedRuleNumber(db, scope, unitId)).toBe('12')
    expect(inserted).not.toHaveBeenCalled()
    expect(await ensureFixedRuleNumber(db, scope, newUnit)).toBe('13')
    expect(inserted).toHaveBeenCalledTimes(1)
    expect(inserted).toHaveBeenCalledWith({
      tenant_id: scope.tenantId, user_id: scope.userId, unit_id: newUnit, rule_number: '13',
    })
    expect(where).toHaveBeenCalledWith('tenant_id', '=', scope.tenantId)
    expect(where).toHaveBeenCalledWith('user_id', '=', scope.userId)
  })
})
