import {readMemoryPassFallback} from './memory-pass/ChatMemoryPassFallback'
vi.mock('./memory-pass/ChatMemoryPassFallback',()=>({readMemoryPassFallback:vi.fn().mockResolvedValue(null)}))
import { readChatMemoryPassFlags } from './memory-pass/ChatMemoryPassTrigger'
vi.mock('./memory-pass/ChatMemoryPassTrigger',async importOriginal=>({...await importOriginal<typeof import('./memory-pass/ChatMemoryPassTrigger')>(),readChatMemoryPassFlags:vi.fn().mockResolvedValue({enabled:false,dry_run:true,catalog_variant:false})}))
import { describe, expect, it, vi } from 'vitest'
import { semanticMemoryLearningAllowed } from '../../settings/semantic-memory/SemanticMemoryLearningPolicy'
vi.mock('../../settings/semantic-memory/SemanticMemoryLearningPolicy', () => ({ semanticMemoryLearningAllowed: vi.fn().mockResolvedValue(true) }))

import { ChatAtomicUnitMaterializationTriggerService } from './ChatAtomicUnitMaterializationTrigger'
import { CHAT_ATOMIC_UNIT_PROCESSING_REVISION } from './ChatAtomicUnitMaterializationContract'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const THREAD_ID = '22222222-2222-4222-8222-222222222222'
const USER_MESSAGE_ID = '33333333-3333-4333-8333-333333333333'
const TURN_ID = '44444444-4444-4444-8444-444444444444'
const RUN_ID = '55555555-5555-4555-8555-555555555555'
const SESSION_ID = '66666666-6666-4666-8666-666666666666'
const USER_ID = '77777777-7777-4777-8777-777777777777'
const FINAL_MESSAGE_ID = '88888888-8888-4888-8888-888888888888'

function input(requestedByUserId: string | null = USER_ID) {
  return {
    tenantId: TENANT_ID,
    threadId: THREAD_ID,
    turnId: TURN_ID,
    runId: RUN_ID,
    sessionId: SESSION_ID,
    userMessageId: USER_MESSAGE_ID,
    finalMessageId: FINAL_MESSAGE_ID,
    requestedByUserId,
  }
}

function db() {
  return {
    selectFrom: vi.fn(() => {
      const builder: Record<string, unknown> = {}
      builder.select = vi.fn(() => builder)
      builder.where = vi.fn(() => builder)
      builder.executeTakeFirst = vi.fn(async () => ({
        id: '99999999-9999-4999-8999-999999999999',
        source_hash: 'a'.repeat(64),
        source_version: 3,
        no_ai_usage: false,
        deleted_at: null,
        creator_user_id: USER_ID,
      }))
      return builder
    }),
  }
}

describe('ChatAtomicUnitMaterializationTriggerService', () => {
  it('queues an immediate, idempotent, exact-turn classic fallback after an admitted terminal pass failure',async()=>{
    vi.mocked(readMemoryPassFallback).mockResolvedValueOnce({pass_job_id:'failed-pass',failure_code:'TIMEOUT'})
    vi.mocked(readChatMemoryPassFlags).mockResolvedValueOnce({enabled:true,dry_run:false,catalog_variant:true})
    const registration={registerExplicitTurn:vi.fn().mockResolvedValue({ok:true,delivery:{eligible_user_message_ids:[USER_MESSAGE_ID]}})}
    const ledger={ensure:vi.fn().mockResolvedValue({id:'fallback-job',attempt:0})}
    const result=await new ChatAtomicUnitMaterializationTriggerService(db() as never,{sourceRegistration:registration,ledger:ledger as never})
      .dispatchMemoryPassFallback(input(),'failed-pass')
    expect(result).toMatchObject({status:'queued',preparedJobId:'fallback-job'})
    expect(readMemoryPassFallback).toHaveBeenCalledWith(expect.anything(),input(),'failed-pass')
    expect(ledger.ensure).toHaveBeenCalledWith(expect.objectContaining({sourceJobTable:'chat_turn',sourceJobId:TURN_ID,
      idempotencyKey:expect.stringContaining(':memory-pass-fallback:failed-pass'),
      metrics:expect.objectContaining({turn_id:TURN_ID,memory_pass_fallback:{pass_job_id:'failed-pass',failure_code:'TIMEOUT'}})}))
    expect(ledger.ensure.mock.calls[0]![0]).not.toHaveProperty('runAfter')
  })
  it('never registers or enqueues a fallback when the terminal pass/source admission denies it',async()=>{
    vi.mocked(readMemoryPassFallback).mockResolvedValueOnce(null)
    const registration={registerExplicitTurn:vi.fn()},ledger={ensure:vi.fn()}
    await expect(new ChatAtomicUnitMaterializationTriggerService(db() as never,{sourceRegistration:registration,ledger:ledger as never})
      .dispatchMemoryPassFallback(input(),'denied-pass')).resolves.toMatchObject({status:'skipped'})
    expect(registration.registerExplicitTurn).not.toHaveBeenCalled();expect(ledger.ensure).not.toHaveBeenCalled()
  })

  it('does not register or enqueue when learning is off', async () => {
    vi.mocked(semanticMemoryLearningAllowed).mockResolvedValueOnce(false)
    const sourceRegistration = { registerExplicitTurn: vi.fn() }
    const ledger = { ensure: vi.fn() }
    const trigger = new ChatAtomicUnitMaterializationTriggerService(db() as never, { sourceRegistration, ledger: ledger as never })
    await expect(trigger.dispatch(input())).resolves.toEqual({ status: 'skipped', reason: 'capability_disabled' })
    expect(sourceRegistration.registerExplicitTurn).not.toHaveBeenCalled()
    expect(ledger.ensure).not.toHaveBeenCalled()
  })
  it('registers and queues one exact tracked requirement for the current source generation', async () => {
    const sourceRegistration = {
      registerExplicitTurn: vi.fn().mockResolvedValue({
        ok: true,
        delivery: { eligible_user_message_ids: [USER_MESSAGE_ID] },
      }),
    }
    const ledger = { ensure: vi.fn().mockResolvedValue({ id: 'prepared-job-1', attempt: 0 }) }
    const trigger = new ChatAtomicUnitMaterializationTriggerService(db() as never, {
      sourceRegistration,
      ledger: ledger as never,
    })

    await expect(trigger.dispatch(input())).resolves.toEqual({
      status: 'queued',
      preparedJobId: 'prepared-job-1',
      idempotent: false,
    })
    expect(ledger.ensure).toHaveBeenCalledWith(
      expect.objectContaining({
        lane: 'prepared.atomic_unit',
        requirementKey: 'atomic_units',
        requirementProfileKey: 'chat',
        requirementVariant: 'chat-explicit-materialization.v1',
        requirementDependencyKeys: [],
        jobVersion: 'chat-explicit-materialization.v1',
        idempotencyKey: `chat-explicit-materialization:99999999-9999-4999-8999-999999999999:3:${CHAT_ATOMIC_UNIT_PROCESSING_REVISION}`,
        objectRefId: '99999999-9999-4999-8999-999999999999',
        parentBrokerRunId: null,
        sourceJobTable: 'chat_turn',
        sourceJobId: TURN_ID,
        sourceHash: 'a'.repeat(64),
        sourceVersion: 3,
        processingRevision: CHAT_ATOMIC_UNIT_PROCESSING_REVISION,
        traceId: RUN_ID,
      })
    )
  })

  it('retains the classic writer and its head start during a non-writing pass dry run', async () => {
    vi.mocked(readChatMemoryPassFlags).mockResolvedValueOnce({enabled:true,dry_run:true,catalog_variant:true})
    const sourceRegistration={registerExplicitTurn:vi.fn().mockResolvedValue({ok:true,delivery:{eligible_user_message_ids:[USER_MESSAGE_ID]}})}
    const ledger={ensure:vi.fn().mockResolvedValue({id:'prepared-job-1',attempt:0})}
    const query={set:vi.fn(),where:vi.fn(),execute:vi.fn().mockResolvedValue([])}
    query.set.mockReturnValue(query);query.where.mockReturnValue(query)
    const database={...db(),updateTable:vi.fn().mockReturnValue(query)}
    const before=Date.now()
    await new ChatAtomicUnitMaterializationTriggerService(database as never,{sourceRegistration,ledger:ledger as never}).dispatch(input())
    const runAfter=ledger.ensure.mock.calls[0]![0].runAfter as Date
    expect(runAfter.getTime()).toBeGreaterThanOrEqual(before+45_000)
    expect(runAfter.getTime()).toBeLessThan(Date.now()+45_001)
    expect(database.updateTable).toHaveBeenCalledWith('prepared_job')
    expect(query.where).toHaveBeenCalledWith('tenant_id','=',TENANT_ID)
    expect(query.where).toHaveBeenCalledWith('id','=','prepared-job-1')
    expect(query.where).toHaveBeenCalledWith('status','in',['pending','retry_scheduled'])
    expect(query.execute).toHaveBeenCalledOnce()
  })
  it('does not enqueue a competing classic writer when the live pass catalogue owns knowledge',async()=>{
    vi.mocked(readChatMemoryPassFlags).mockResolvedValueOnce({enabled:true,dry_run:false,catalog_variant:true})
    const sourceRegistration={registerExplicitTurn:vi.fn().mockResolvedValue({ok:true,delivery:{eligible_user_message_ids:[USER_MESSAGE_ID]}})}
    const ledger={ensure:vi.fn()}
    await expect(new ChatAtomicUnitMaterializationTriggerService(db() as never,{sourceRegistration,ledger:ledger as never}).dispatch(input()))
      .resolves.toEqual({status:'skipped',reason:'memory_pass_owns_knowledge'})
    expect(sourceRegistration.registerExplicitTurn).toHaveBeenCalledOnce()
    expect(ledger.ensure).not.toHaveBeenCalled()
  })

  it('fails closed without an actor and does not register or enqueue work', async () => {
    const sourceRegistration = { registerExplicitTurn: vi.fn() }
    const ledger = { ensure: vi.fn() }
    const trigger = new ChatAtomicUnitMaterializationTriggerService(db() as never, {
      sourceRegistration,
      ledger: ledger as never,
    })

    await expect(trigger.dispatch(input(null))).resolves.toEqual({
      status: 'skipped',
      reason: 'missing_actor',
    })
    expect(sourceRegistration.registerExplicitTurn).not.toHaveBeenCalled()
    expect(ledger.ensure).not.toHaveBeenCalled()
  })
})
