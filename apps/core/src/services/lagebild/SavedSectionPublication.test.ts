import {describe,it,expect} from 'vitest'
import {savedSectionIsComplete,savedSectionPayloadReadable} from './SavedSectionPublication'
import type {LagebildPayload} from './types'
const payload=(snapshot?:unknown):LagebildPayload=>({items:[],test_items:[],source_refs:[],limitations:[],collapsed_test_count:0,...(snapshot?{snapshot}:{})})
describe('per-section saved publication',()=>{
  it('accepts authoritative empty data but defers explicit incomplete source results',()=>{
    expect(savedSectionIsComplete(payload({items:[],source_status:{context:{status:'empty'}}}))).toBe(true)
    for(const status of ['pending','unavailable'])expect(savedSectionIsComplete(payload({items:[],source_status:{context:{status}}}))).toBe(false)
    expect(savedSectionIsComplete({...payload(),inventory:{items:[],test_items:[],complete:false}})).toBe(false)
    expect(savedSectionIsComplete({...payload(),saved_hints:{composition:{state:'pending'}}})).toBe(false)
    expect(savedSectionIsComplete({...payload(),saved_hints:{composition:{state:'unavailable'}}})).toBe(true)
  })
  it('reads the same previous Start data while its refresh is pending or failed',()=>{
    const previous=payload({items:[{title:'Existing source fact'}],source_status:{context:{status:'ready'}}})
    for(const state of ['ready','pending','unavailable'])expect(savedSectionPayloadReadable({section:'start_context',state,payload:previous})).toBe(previous)
  })
  it('never reconstructs a cleared privacy payload or admits a never-complete first snapshot',()=>{
    expect(savedSectionPayloadReadable({section:'start_context',state:'pending',payload:null})).toEqual({})
    expect(savedSectionPayloadReadable({section:'start_context',state:'unavailable',payload:payload({source_status:{context:{status:'unavailable'}}})})).toEqual({})
    expect(savedSectionPayloadReadable({section:'start_context',state:'pending',payload:payload()})).toEqual({})
  })
})
