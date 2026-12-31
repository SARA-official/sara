import { beforeEach, describe, it, expect, vi } from 'vitest'
const actor = vi.hoisted(() => ({ tenantId: 'tenant', userId: 'user' }))
vi.mock('../DatabaseTenantContext', () => ({ getDatabaseTenantContext: () => actor }))
beforeEach(() => {
  actor.tenantId = 'tenant'
  actor.userId = 'user'
})
vi.mock('../retrieval/EmailRetrievalGatewayService', () => ({
  EmailRetrievalGatewayService: class {},
}))
vi.mock('../retrieval/ContactReadGatewayService', () => ({ ContactReadGatewayService: class {} }))
import { HintContextService } from './HintContextService'
const scope = { tenantId: 'tenant', userId: 'user' },
  person = { ref: 'person:a', name: 'Sabine' },
  message = { ref: 'email_message:m', thread_ref: 'email_thread:t' }
const thread = () => ({
  executed_shape: 'email.thread_conversation',
  readable: true,
  selected_thread_ref: 'email_thread:t',
  records: [
    {
      ref: 'email_message:m',
      subject: 'Jour Fix',
      direction: 'inbound',
      body_text: 'Agenda für Jour Fix',
      body_source: 'body_clean_text',
    },
  ],
  revision: 'thread-v1',
  limitations: ['Stored readable scope only.'],
})
describe('authorized stored hint context', () => {
  it('reuses existing readers once per actor/thread/person and carries privacy identities, without assuming response need', async () => {
    const mail = { threadConversation: vi.fn(async () => thread()) },
      contacts = {
        relationships: vi.fn(async () => ({
          records: [
            {
              source_ref: 'person:a',
              target_ref: 'person:b',
              relationship_type: 'colleague',
              evidence_refs: ['email_message:e'],
            },
          ],
          revision: 'rel-v1',
          withheldCount: 0,
        })),
      }
    const service = new HintContextService({} as any, mail as any, contacts as any)
    const result = await service.load(scope, message, person)
    await service.load(scope, { ...message, ref: 'email_message:second' }, person)
    expect(mail.threadConversation).toHaveBeenCalledTimes(1)
    expect(contacts.relationships).toHaveBeenCalledTimes(1)
    expect(mail.threadConversation).toHaveBeenCalledWith({
      ...scope,
      threadRef: message.thread_ref,
    })
    expect(result.response_needed).toEqual({ verdict: 'not_available' })
    expect(result.thread.records[0].body_text).toBe('Agenda für Jour Fix')
    expect(result.source_refs).toEqual(
      expect.arrayContaining(['email_message:m', 'email_message:e', 'contact:a', 'contact:b'])
    )
  })
  it('does not reuse cross-user context and refuses an unresolved or inaccessible thread as evidence', async () => {
    const mail = {
      threadConversation: vi.fn(async () => ({
        ...thread(),
        executed_shape: 'email.thread_candidates',
        readable: false,
        records: [{ ref: 'email_message:private', body_text: 'PRIVATE' }],
      })),
    }
    const service = new HintContextService(
      {} as any,
      mail as any,
      { relationships: vi.fn(async () => null) } as any
    )
    expect((await service.load(scope, message, person)).thread.records).toEqual([])
    await expect(service.load({ ...scope, userId: 'other' }, message, person)).rejects.toThrow(
      'USER_CONTEXT_REQUIRED'
    )
    expect(mail.threadConversation).toHaveBeenCalledTimes(1)
    actor.userId = 'other'
    await service.load({ ...scope, userId: 'other' }, message, person)
    expect(mail.threadConversation).toHaveBeenCalledTimes(2)
  })
  it('bounds context text explicitly and accepts only a stored response-needed judgment for the exact message', async () => {
    const mail = {
      threadConversation: vi.fn(async () => ({
        ...thread(),
        records: Array.from({ length: 12 }, (_, i) => ({
          ref: `email_message:${i}`,
          body_text: 'x'.repeat(2000),
          body_source: 'body_text',
        })),
      })),
    }
    const need = vi.fn(async () => ({
      message_ref: 'email_message:m',
      verdict: 'not_needed' as const,
      fingerprint: 'need-v1',
      as_of: '2026-10-24T21:00:00Z',
      source_refs: ['email_message:m'],
    }))
    const service = new HintContextService(
      {} as any,
      mail as any,
      { relationships: vi.fn(async () => null) } as any,
      need
    )
    const result = await service.load(scope, message, { ref: null, name: 'address@example.org' })
    expect(result.thread.records).toHaveLength(8)
    expect(result.thread.records[0].body_text).toHaveLength(1000)
    expect(result.thread.partial).toBe(true)
    expect(result.response_needed.verdict).toBe('not_needed')
    expect(
      (await service.load(scope, { ...message, ref: 'email_message:other' }, person))
        .response_needed
    ).toEqual({ verdict: 'not_available' })
  })
})
