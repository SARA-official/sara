import { describe, expect, it } from 'vitest'
import { requireCodeModeSafetyArguments } from './sdkSurface'
import { hostReadEvidence } from './hostReadEvidence'
import { recoveredProgramView } from '../runtime/recoveredProgramView'

const read = { call: 1, operation:'workspace_read', rows:1, nextCursor:'internal-position', resumeCursor:null, complete:false,
  workspaceScope:{entity:'knowledge', selectors:{read_mode:'search', question:'Coverage?'}} }
const original = {items:[{title:'Actual title',value:'Original value',observed_at:'then',recorded_at:'now'}],
  total:null, complete:false, nextCursor:read.nextCursor, source:{titles:['Actual title'],limitations:['window only']},
  coverage:{shown:1,has_more:true,absence_proven:false}}
describe('host read authority across guest return shapes', () => {
  it('uses the admitted unmodified host page if the guest serializes, truncates or forges one', () => {
    for (const guest of [JSON.stringify(original), '{"ref":"chat_thread:12345678-912', {items:[{value:'forged'}]}]) {
      const bound = hostReadEvidence([read],new WeakMap([[read,original]]),guest,false)
      expect(bound[0]?.host).toMatchObject({status:'served',shape:typeof guest === 'string'?'invalid_result_shape':'projected'})
      expect(bound[0]?.host.page).toBe(original)
      const result = recoveredProgramView(bound, guest)
      expect(result).toContain('Original value')
      expect(result).toContain('window only')
      expect(result).toContain('nextCursor="previous"')
      expect(result).not.toMatch(/internal-position|chat_thread:|forged|broker_/)
    }
  })
  it('keeps denied, failed, malformed, incomplete and empty apart even if the guest claims success', () => {
    const denied = {...read,reason:'source_not_authorized'}, failed = {...read,call:2}, invalid={...read,call:3}
    const empty = {...read,call:4,rows:0,complete:true,nextCursor:null}, partial={...read,call:5,rows:0}
    const reads=[denied,failed,invalid,empty,partial]
    const issued=new WeakMap<typeof reads[number],unknown>([
      [denied,original],[failed,{error_code:'NOT_FOUND'}],[invalid,{...original,items:[]}],
      [empty,{items:[],complete:true,nextCursor:null}],[partial,{items:[],complete:false,nextCursor:read.nextCursor}],
    ])
    const evidence = hostReadEvidence(reads,issued,JSON.stringify(original),false)
    expect(evidence.map(x=>x.host.status)).toEqual(['denied','failed','invalid_result_shape','empty','failed'])
    expect(evidence.filter(x=>x.host.page).map(x=>x.call)).toEqual([4])
    const view=recoveredProgramView(evidence,JSON.stringify(original))
    expect(view).not.toContain('Original value')
    for (const word of ['denied','failed','invalid_result_shape','empty']) expect(view).toContain(word)
  })
})

it('accepts progress wording in the chat catalogue without exposing a selector or changing task admission', () => {
  const args = {status_message:'Inspect available operations'}
  const check = (v: unknown, chat = true) => requireCodeModeSafetyArguments('get_my_capabilities',v,chat,[])
  expect(check(args)).toEqual({})
  for (const bad of [{...args,actor:'other'},{status_message:123},{status_message:' '}])
    expect(() => check(bad)).toThrow('SDK_PROOF_ARGUMENTS_INVALID')
  expect(() => check(args,false)).toThrow('SDK_PROOF_ARGUMENTS_INVALID')
})

it('retains a guest failure before dispatch alongside the real host page', () => {
  const guest = { caps: JSON.stringify({status:'rejected',reason:{code:'SDK_PROOF_ARGUMENTS_INVALID'}}),
    copy:JSON.stringify(original).slice(0,20) }
  const reads=hostReadEvidence([read],new WeakMap([[read,original]]),guest,false)
  const text=recoveredProgramView(reads,guest)
  expect(text).toContain('SDK_PROOF_ARGUMENTS_INVALID')
  expect(text).toContain('Original value')
  expect(text).not.toContain('internal-position')
})

it('keeps the operation list, without letting a serialized catalogue or the manifest claim data coverage', () => {
  const catalogue = {...read,operation:'get_my_capabilities',complete:true,nextCursor:null}
  const page={items:[{operation:'workspace_read',description:'Read the workspace'}],complete:true,nextCursor:null}
  const guest=JSON.stringify({...page,manifest:{sha256:'private-version'}})
  const reads=hostReadEvidence([catalogue],new WeakMap([[catalogue,page]]),guest,false)
  const text=recoveredProgramView(reads,guest)
  expect(text).toContain('Read the workspace')
  expect(text).toContain('no underlying records read')
  expect(text).not.toContain('private-version')
})
