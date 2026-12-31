import { noteReplayMasking } from './replayMaskingNote'
import { expect, it, vi } from 'vitest'
import { fromCanonicalAgentMessages } from '../../../ai-runtime/messages/messageConversion'
import type { ChatMessage } from '../../../services/AIService'
import { makeToolCallBatchMessage, makeToolResultBatchMessage } from './loopToolSupport'
import { dispatchNeutralizedServerEnvelopes } from './serverEnvelopeNeutralization'

vi.mock('./harnessInterventions', () => ({ persistEnvelopeNeutralizationInterventions: vi.fn(async () => undefined) }))

const issued = '00000000-0000-4000-8000-000000000042'
const round = (id: string, payload: Record<string, unknown>): ChatMessage[] => [
  makeToolCallBatchMessage([{ id, name: 'workspace_read', payload }]),
  makeToolResultBatchMessage([{ tool_use_id: id, tool: 'workspace_read', payload, result: '{"status":"success"}', status: 'success' }]),
]

it('notes once per call that the replay, not the model, put the alias there', async () => {
  const messages: ChatMessage[] = [{ role: 'user', content: 'TEST question' },
    ...round('card', { domain: 'knowledge', record_ref: 'dev_card:TEST-card' }),
    ...round('topic', { domain: 'knowledge', topic_ref: 'TEST-topic-path' }),
    ...round('again', { domain: 'knowledge', topic_ref: 'TEST-topic-path' }),
    // The model could read this one as an alias before the call: its history stays as it is.
    ...round('known', { domain: 'knowledge', record_ref: issued }),
    ...round('plain', { domain: 'knowledge', query: 'TEST shelf' })]
  const before = messages.map(message => message.content)
  const provider = vi.fn(async (_input: any) => ({ content: 'OK', toolCalls: [] }))
  const runtime = { sourceType: 'chat', session: { id: 'session' }, run: { id: 'run', tenant_id: 'tenant' },
    context: {}, referenceStore: {}, messages, messageCompactionMetadata: new WeakMap() }
  const send = () => dispatchNeutralizedServerEnvelopes(
    { chatCompletionWithTools: provider, modelReferenceBrokerEnabled: () => true } as any, runtime as any, {} as any,
    { messages, systemPrompt: `TEST source ${issued}`, tools: [], runtimeContext: { user_id: 'owner' } as any })
  await send()
  await send()

  const sent = fromCanonicalAgentMessages(provider.mock.calls[0]![0].messages).value as any[]
  // Call ids are masked too, so the rounds are addressed by their order.
  const args = sent.flatMap(message => message.tool_calls ?? []).map(call => JSON.stringify(call.arguments_json))
  const results = sent.filter(message => message.role === 'tool').map(message => message.content as string)
  const notes = (text: string) => text.split('App note:').length - 1
  expect(results.map(notes)).toEqual([1, 1, 1, 0, 0])
  for (const [at, field] of ['record_ref', 'topic_ref', 'topic_ref'].entries()) {
    expect(args[at]).toMatch(/broker_[a-z_]+_\d+/)
    expect(results[at]).toContain(`in this replayed call (${field})`)
    expect(results[at]).toContain('not a syntax error of yours')
  }
  for (const literal of ['TEST-card', 'TEST-topic-path']) expect(args.join()).not.toContain(literal)
  expect(JSON.stringify(sent)).not.toContain(issued)
  expect(provider.mock.calls[1]![0].messages).toEqual(provider.mock.calls[0]![0].messages)
  expect(messages.map(message => message.content)).toEqual(before)
})

it('identifies submitted development cards in a masked batch without disclosing paths or free text', () => {
  const request = (record_ref: string) => ({ domain: 'knowledge', category: 'dev', read_mode: 'object', record_ref })
  const before = round('cards', { reads: ['dev_card:5.47', 'dev_card:5.46', 'dev_card:11.7', 'dev_card:1.9 private'].map(request) })
  const after = round('cards', { reads: [1, 2, 3, 4].map(n => request('broker_reference_' + n)) })
  const replay = noteReplayMasking('', before.map(m => m.content), after)
  expect(replay[1]!.content).toContain('Submitted development card numbers: 5.47, 5.46, 11.7.')
  expect(replay[1]!.content).not.toMatch(/dev_card|1\.9|private/)
  expect(after[1]!.content).not.toContain('Submitted development')
})

it('replays a call exactly as the model wrote it and runs it with the resolved references', async () => {
  const path = 'Chat 2026-12-20T16:38:59.578Z'
  const messages: ChatMessage[] = [{ role: 'user', content: 'TEST question' }]
  const runtime = { sourceType: 'chat', session: { id: 'session' }, run: { id: 'run', tenant_id: 'tenant' },
    context: {}, referenceStore: {}, messages, messageCompactionMetadata: new WeakMap() }
  const provider = vi.fn(async (input: any): Promise<any> => {
    const alias = /broker_[a-z_]+_\d+/.exec(input.systemPrompt)![0]
    return { content: '', toolCalls: [{ id: 'call', name: 'workspace_read',
      arguments: { reads: [{ domain: 'chat', record_ref: path }, { domain: 'task', record_ref: alias }] } }] }
  })
  const send = () => dispatchNeutralizedServerEnvelopes(
    { chatCompletionWithTools: provider, modelReferenceBrokerEnabled: () => true } as any, runtime as any, {} as any,
    { messages, systemPrompt: `TEST source ${issued}`, tools: [], runtimeContext: { user_id: 'owner' } as any })
  const replayed = (at: number) => fromCanonicalAgentMessages(provider.mock.calls[at]![0].messages).value as any[]

  const [call] = (await send()).toolCalls
  const wrote = (await provider.mock.results[0]!.value).toolCalls[0].arguments
  // Execution, rights and the stored transcript keep the resolved original.
  expect(call!.arguments).toEqual({ reads: [{ domain: 'chat', record_ref: path }, { domain: 'task', record_ref: issued }] })
  messages.push(makeToolCallBatchMessage([{ id: call!.id, name: call!.name, payload: call!.arguments }]),
    makeToolResultBatchMessage([{ tool_use_id: 'call', tool: 'workspace_read', payload: call!.arguments, result: '{"status":"success"}', status: 'success' }]))
  await send()

  const sent = replayed(1)
  expect(sent.flatMap(message => message.tool_calls ?? [])[0].arguments_json).toEqual(wrote)
  expect(JSON.stringify(sent)).not.toContain('App note:')
  expect(JSON.stringify(sent)).not.toContain(issued)

  // A call changed after it was stored gets the masked text, never the old wording.
  messages[1] = makeToolCallBatchMessage([{ id: 'call', name: 'workspace_read', payload: { reads: [{ domain: 'chat', record_ref: path + ' withdrawn' }] } }])
  await send()
  expect(JSON.stringify(replayed(2))).not.toContain(path)
})
