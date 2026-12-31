import {describe,expect,it} from 'vitest'
import {memoryPassFailureCode,memoryPassFailureDetail,memoryPassPostgresCode,memoryPassConflictRetryAt,memoryPassFailureLocations} from './ChatMemoryPassFailure'
import { AIModelRuntimeConfigurationError } from '../../AIModelRuntimeResolver'
import { ProviderOutputLimitRequiredError } from '../../../ai-runtime/capabilities/outputLimit'

it('preserves the real pre-dispatch output-limit error without its profile/model prose',()=>{
 const error=new ProviderOutputLimitRequiredError('private model identity')
 expect(memoryPassFailureCode(error)).toBe('PROVIDER_OUTPUT_LIMIT_REQUIRED')
 expect(memoryPassFailureCode({cause:error})).toBe('PROVIDER_OUTPUT_LIMIT_REQUIRED')
 expect(memoryPassFailureCode({code:'PROVIDER_OUTPUT_LIMIT_REQUIRED'})).toBe('PROVIDER_OUTPUT_LIMIT_REQUIRED')
})

it('names a provider that is not connected, without the model or credential prose',()=>{
 expect(memoryPassFailureCode(new AIModelRuntimeConfigurationError('AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING','private model identity','private/model','private')))
  .toBe('AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING')
})

describe('safe pass failure identity',()=>{
  it.each(['MEMORY_PASS_WIRE_UNAVAILABLE','MEMORY_PASS_THREAD_ARCHIVED','MEMORY_PASS_SOURCE_FENCE_INVALID',
    'MEMORY_PASS_LEASE_INVALID','MEMORY_PASS_ACCESS_DENIED','MEMORY_REPRESENTATION_NOT_READY',
    'MEMORY_PASS_DELTA_SOURCE_UNAVAILABLE','MEMORY_PASS_DELTA_SOURCE_CHANGED','MEMORY_PASS_DELTA_SOURCE_MISMATCH',
    'MEMORY_PASS_LOGICAL_SOURCE_UNAVAILABLE','MEMORY_PASS_DELTA_IMAGE_CARRIER_INVALID',
    'ATOMIC_REPRESENTATION_OWNER_CHANGED','ATOMIC_REPRESENTATION_GENERATION_CHANGED'])(
    'retains the distinct code %s without error prose',code=>{
      expect(memoryPassFailureCode(new Error(code))).toBe(code)
    })
  it.each(['40001','40P01','55P03','57014','23505','25P02'])(
    'unwraps PostgreSQL %s from the real reconciler-shaped cause',code=>{
      const error=Object.assign(new Error('not retained'),{code:'ATOMIC_UNIT_FENCE_LOST',cause:{cause:{code,message:'private SQL text'}}})
      expect(memoryPassPostgresCode(error)).toBe(code)
      expect(memoryPassFailureCode(error)).toBe(code)
    })
  it('keeps a genuine fence error distinct and does not invent a PostgreSQL retry cause',()=>{
    expect(memoryPassFailureCode({code:'ATOMIC_UNIT_FENCE_LOST'})).toBe('ATOMIC_UNIT_FENCE_LOST')
    expect(memoryPassPostgresCode({code:'ATOMIC_UNIT_FENCE_LOST'})).toBeNull()
  })
  it('does not retain arbitrary provider/SQL/source text and bounds cyclic causes',()=>{
    const error:{message:string;cause?:unknown}={message:'private provider or source text'};error.cause=error
    expect(memoryPassFailureCode(error)).toBeNull()
    expect(memoryPassPostgresCode(error)).toBeNull()
  })
})


describe('bounded conflict pass retries',()=>{
  it.each(['55P03','40001','40P01','57014'])('backs off five times for %s on a durable proposal, then stops',code=>{
    const start = 10_000
    for (const [index, delay] of [5, 30, 120, 300, 600].entries()) {
      expect(memoryPassConflictRetryAt(code,index + 1,start)?.getTime()).toBe(start + delay * 1000)
    }
    expect(memoryPassConflictRetryAt(code,6,start)).toBeNull()
    expect(memoryPassConflictRetryAt(code,7,start)).toBeNull()
  })
  it.each(['TIMEOUT','SCHEMA_INVALID','MEMORY_PASS_WIRE_UNAVAILABLE','42501','25P02',
    'ATOMIC_REPRESENTATION_OWNER_CHANGED','ATOMIC_REPRESENTATION_GENERATION_CHANGED',null])(
    'does not override the existing retry policy for %s',code=>{
      expect(memoryPassConflictRetryAt(code,1,10000)).toBeUndefined()
    })
})

it('retains a code-owned fingerprint input failure without retaining its message',()=>{
  expect(memoryPassFailureCode({name:'AtomicUnitFingerprintError',code:'INVALID_INPUT',message:'private source text'})).toBe('ATOMIC_UNIT_FINGERPRINT_INVALID_INPUT')
  expect(memoryPassFailureCode({name:'ProviderError',code:'INVALID_INPUT',message:'private source text'})).toBeNull()
})


describe('permanent factory and materializer failures',()=>{
 it.each(['CANDIDATE_INVALID','CANDIDATE_NOT_PENDING','TENANT_MISMATCH','WORKSPACE_UNSUPPORTED',
  'OBJECT_REF_UNRESOLVED','OBJECT_REF_MISMATCH','SOURCE_CONTEXT_MISSING','SOURCE_CONTEXT_MISMATCH',
  'SOURCE_POLICY_BLOCKED','FUTURE_TIMESTAMP','TIMESTAMP_INVALID','DUPLICATE_ADDRESS','FINGERPRINT_MISMATCH',
  'FINGERPRINT_CONTRACT_MISMATCH','CONDITION_PERSISTENCE_UNAVAILABLE','ADDITIONAL_SCOPE_PERSISTENCE_UNAVAILABLE',
  'ENCRYPTION_BOUNDARY_REQUIRED','ORIGIN_FENCE_INVALID','JSON_INVALID',
  'TENANT_KEY_MISSING','TENANT_KEY_CORRUPT','TENANT_KEY_CONFLICT','ATOMIC_UNIT_IDEMPOTENCY_CONFLICT',
  'CHAT_NOTE_MAIL_SOURCE_INVALID','CHAT_ATOMIC_UNIT_SOURCE_SPAN_INVALID','CHAT_ATOMIC_UNIT_SOURCE_QUOTE_MISMATCH',
  'CHAT_ATOMIC_UNIT_REGISTRY_CANDIDATE_MISMATCH','MEMORY_SOURCE_TARGET_CHANGED'])(
  'keeps %s through a wrapped cause and does not add a conflict retry',code=>{
   expect(memoryPassFailureCode({cause:{code,message:'private source text'}})).toBe(code)
   expect(memoryPassConflictRetryAt(code,1)).toBeUndefined()
  })
 it('reduces the dynamic unsupported-kind error to its code-owned prefix',()=>{
  expect(memoryPassFailureCode(Error('CHAT_ATOMIC_UNIT_ABOUT_KIND_UNSUPPORTED:private source text'))).toBe('CHAT_ATOMIC_UNIT_ABOUT_KIND_UNSUPPORTED')
  expect(memoryPassFailureCode(Error('SOURCE_CONTEXT_MISMATCH:private source text'))).toBeNull()
 })
})

describe('code-owned failure detail',()=>{
  it('keeps identifier-shaped values and drops prose, non-strings and bad keys',()=>{
    const error=Object.assign(new Error('MEMORY_PASS_MODEL_PROTOCOL_CHANGED'),{failureDetail:{
      pass_resolved_protocol:'openai_chat_completions',frozen_wire_protocol:'anthropic_messages',
      prose:'private provider text with spaces',number:5,'Bad Key':'x'}})
    expect(memoryPassFailureDetail(error)).toEqual({pass_resolved_protocol:'openai_chat_completions',frozen_wire_protocol:'anthropic_messages'})
    expect(memoryPassFailureCode(error)).toBe('MEMORY_PASS_MODEL_PROTOCOL_CHANGED')
  })
  it.each([null,undefined,'x',{},{failureDetail:null},{failureDetail:['a']},{failureDetail:{a:'has space'}}])('returns null for %j',value=>{
    expect(memoryPassFailureDetail(value)).toBeNull()
  })
})

it('classifies a nested Kysely transaction and retains only code locations from the production bundle', () => {
  const err = new Error('calling the transaction method for a Transaction is not supported')
  err.stack = [
    'Error: private SQL text',
    '    at Transaction.transaction (/other/kysely.js:41:12)',
    '    at writer (/release/apps/core/dist/workers/cli.js:51231:17)',
    '    at /release/apps/core/src/services/Writer.ts:128:33',
    '    at /release/apps/core/dist/private.js:1:2',
  ].join('\n')
  expect(memoryPassFailureCode({ cause: err })).toBe('MEMORY_PASS_NESTED_TRANSACTION')
  expect(memoryPassFailureLocations(err)).toEqual(['workers/cli.js:51231:17', 'services/Writer.ts:128:33'])
  expect(memoryPassFailureCode(new Error(err.message + ': private text'))).toBeNull()
})
