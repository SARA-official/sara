import { describe, expect, it, vi } from 'vitest'
vi.mock('../../../config/env', () => ({env:{}}))
vi.mock('../../../config/env-loader', () => ({loadEnv:()=>({NODE_ENV:'test'})}))
import type { ChatMessage } from '../../../services/AIService'
import { assertDataChangeProvenanceSources, dataChangeObservationContract, isDataChangeContract } from './dataChangeProvenance'
import { dataChangeSchema } from '../tools/schemas'

const source = 'https://example.test/company'
const change = {entity:'contact',fields:{gender:'male'},field_provenance:{gender:{source_ref:source,quote_or_reason:'Sehr geehrter Herr'}}}
const read = (status:string, result:unknown): ChatMessage => ({role:'user',content:JSON.stringify({type:'tool_results',tool_results:[
  {tool:'web_page_read',status,payload:{url:source},result:JSON.stringify(result)},
]})})
describe('generic data.change provenance admission', () => {
  it('retains an optional carrier without putting it into business fields or granting a native permission', () => {
    expect(dataChangeObservationContract(change)).toEqual({schema:'sara.data-change-observations.v1',entity:'contact',fields:change.fields,fieldProvenance:change.field_provenance})
    expect(dataChangeObservationContract({entity:'note',fields:{initial_markdown:'Eigener Text'}}).fieldProvenance).toBeUndefined()
    expect(isDataChangeContract(false)).toBe(false)
    expect(isDataChangeContract(true)).toBe(true)
    expect(isDataChangeContract(dataChangeObservationContract(change))).toBe(true)
  })
  it('accepts only a source actually returned in an admitted successful read', () => {
    expect(()=>assertDataChangeProvenanceSources(change,[read('success',{source_ref:source,text:'Sehr geehrter Herr'})])).not.toThrow()
    for (const messages of [[],[read('error',{source_ref:source})],[read('success',{text:'unrelated'})],
      [read('success',{text:source})],[{role:'user',content:`I claim source ${source}`} as ChatMessage]])
      expect(()=>assertDataChangeProvenanceSources(change,messages)).toThrow('Read the source')
  })
  it('accepts canonical ref arrays and grouped reads but never a successful write echo', () => {
    expect(()=>assertDataChangeProvenanceSources(change,[read('success',{source_refs:[source]})])).not.toThrow()
    const grouped:ChatMessage={role:'user',content:JSON.stringify({type:'tool_results',tool_results:[{
      tool:'workspace_read',status:'success',result:JSON.stringify({reads:[{status:'success',result:JSON.stringify({records:[{ref:source}]})}]}),
    }]})}
    expect(()=>assertDataChangeProvenanceSources(change,[grouped])).not.toThrow()
    const write:ChatMessage={role:'user',content:JSON.stringify({type:'tool_results',tool_results:[{tool:'crm_contact_update',status:'success',result:JSON.stringify({source_ref:source})}]})}
    expect(()=>assertDataChangeProvenanceSources(change,[write])).toThrow('Read the source')
  })
  it('rejects fabricated annotations of unwritten fields and refuses overlong quotes explicitly', () => {
    expect(dataChangeSchema.safeParse({...change,field_provenance:{notes:change.field_provenance.gender}}).success).toBe(false)
    expect(dataChangeSchema.safeParse({...change,field_provenance:{gender:{source_ref:source,quote_or_reason:'x'.repeat(1501)}}}).success).toBe(false)
  })
})
