import {describe,expect,it} from 'vitest'
import {EmailEvidenceSchema} from './EmailSemanticSourcePersistenceContracts'
const tenant='11111111-1111-4111-8111-111111111111'
const span=(object_type:string)=>({kind:'text_span',messageRef:{tenant_id:tenant,object_type:'email_message',object_id:'synthetic-mail'},
  segmentRef:{tenant_id:tenant,object_type,object_id:'synthetic-segment'},startOffset:0,endOffset:5,sourceHash:'a'.repeat(64)})
describe('email persistence segment references',()=>{
 it.each(['source_text_segment','email_message_segment'])('retains the %s locator contract',kind=>{
  expect(EmailEvidenceSchema.parse(span(kind))).toEqual(span(kind))
 })
 it('rejects a message or attachment masquerading as a segment',()=>{
  expect(EmailEvidenceSchema.safeParse(span('email_message')).success).toBe(false)
  expect(EmailEvidenceSchema.safeParse(span('email_attachment')).success).toBe(false)
 })
})
