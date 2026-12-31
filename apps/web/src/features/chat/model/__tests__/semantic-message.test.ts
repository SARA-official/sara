import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CHAT_MESSAGE_SEMANTIC_TYPES } from '@sara/contracts'

import { applySupersedeChain, liveMessages, resolveSuperseder } from '../read-model'
import type { ChatMessageView } from '../read-model'
import {
  SEMANTIC_MESSAGE_RENDERERS,
  presentSemanticMessage,
  resolveSemanticBody,
  resolveSemanticRenderer,
  resetSemanticTypeWarnings,
} from '../semantic-message'

function message(overrides: Partial<ChatMessageView> = {}): ChatMessageView {
  return {
    id: 'message-1',
    threadId: 'thread-1',
    role: 'assistant',
    content: null,
    semanticType: 'plain',
    messageKey: null,
    messageParams: {},
    supersededByMessageId: null,
    isSuperseded: false,
    createdAt: '2026-08-12T09:00:00.000Z',
    sources: [],
    ...overrides,
  }
}

describe('semantic message dispatch', () => {
  beforeEach(() => {
    resetSemanticTypeWarnings()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('registers a renderer for every frozen semantic type', () => {
    for (const semanticType of CHAT_MESSAGE_SEMANTIC_TYPES) {
      expect(SEMANTIC_MESSAGE_RENDERERS[semanticType], semanticType).toBeTruthy()
    }
    expect(Object.keys(SEMANTIC_MESSAGE_RENDERERS).sort()).toEqual(
      [...CHAT_MESSAGE_SEMANTIC_TYPES].sort()
    )
  })

  it.each(CHAT_MESSAGE_SEMANTIC_TYPES)('dispatches %s without a fallback', (semanticType) => {
    const resolved = resolveSemanticRenderer(semanticType)

    expect(resolved.semanticType).toBe(semanticType)
    expect(resolved.rendererId).toBe(SEMANTIC_MESSAGE_RENDERERS[semanticType])
    expect(resolved.isFallback).toBe(false)
  })

  it('falls back to plain and warns once in development for an unknown type', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    const first = resolveSemanticRenderer('semantic_type_from_a_newer_backend')
    const second = resolveSemanticRenderer('semantic_type_from_a_newer_backend')

    expect(first.semanticType).toBe('plain')
    expect(first.rendererId).toBe(SEMANTIC_MESSAGE_RENDERERS.plain)
    expect(first.isFallback).toBe(true)
    expect(second.isFallback).toBe(true)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('never hides an unknown type: its stored content still renders', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    const presentation = presentSemanticMessage(
      message({ semanticType: 'brand_new_type', content: 'Visible prose' })
    )

    expect(presentation.requestedSemanticType).toBe('brand_new_type')
    expect(presentation.semanticType).toBe('plain')
    expect(presentation.body).toEqual({ kind: 'verbatim', content: 'Visible prose' })
  })

  it('renders a message key through the catalogue and plain content verbatim', () => {
    expect(
      resolveSemanticBody(
        message({
          semanticType: 'capability_handoff',
          messageKey: 'chat.runtime.capabilityHandoff',
          messageParams: { runId: 'run-123' },
        })
      )
    ).toEqual({
      kind: 'translated',
      messageKey: 'chat.runtime.capabilityHandoff',
      params: { runId: 'run-123' },
    })

    expect(resolveSemanticBody(message({ content: 'Reading the contract' }))).toEqual({
      kind: 'verbatim',
      content: 'Reading the contract',
    })
  })

  it('treats a historical plain message that reads like a notice as prose', () => {
    const presentation = presentSemanticMessage(
      message({ content: 'Searching the knowledge base…' })
    )

    expect(presentation.rendererId).toBe('prose')
    expect(presentation.body).toEqual({
      kind: 'verbatim',
      content: 'Searching the knowledge base…',
    })
  })

  it('renders a missing body as empty rather than throwing', () => {
    expect(resolveSemanticBody(message({ content: null }))).toEqual({
      kind: 'verbatim',
      content: '',
    })
  })
})

describe('supersede chain', () => {
  it('marks every superseded link and keeps only the final message live', () => {
    const chain = applySupersedeChain([
      message({ id: 'a', supersededByMessageId: 'b' }),
      message({ id: 'b', supersededByMessageId: 'c' }),
      message({ id: 'c' }),
    ])

    expect(chain.map((entry) => [entry.id, entry.isSuperseded])).toEqual([
      ['a', true],
      ['b', true],
      ['c', false],
    ])
    expect(liveMessages(chain).map((entry) => entry.id)).toEqual(['c'])
  })

  it('keeps a message live when its superseder is not present', () => {
    const chain = applySupersedeChain([message({ id: 'a', supersededByMessageId: 'missing' })])

    expect(chain[0].isSuperseded).toBe(false)
    expect(liveMessages(chain)).toHaveLength(1)
  })

  it('survives a cyclic supersede reference', () => {
    const chain = applySupersedeChain([
      message({ id: 'a', supersededByMessageId: 'b' }),
      message({ id: 'b', supersededByMessageId: 'a' }),
    ])

    expect(chain).toHaveLength(2)
    expect(liveMessages(chain)).toHaveLength(0)
  })

  it('resolves the final superseder for one message', () => {
    const messages = [
      message({ id: 'a', supersededByMessageId: 'b' }),
      message({ id: 'b', supersededByMessageId: 'c' }),
      message({ id: 'c', content: 'final' }),
    ]

    expect(resolveSuperseder(messages, 'a')?.id).toBe('c')
    expect(resolveSuperseder(messages, 'unknown')).toBeNull()
  })
})


describe('background handoff notice', () => {
  const handoff = (overrides: Partial<ChatMessageView> = {}) => message({
    id: 'handoff', role: 'system', semanticType: 'background_handoff',
    chatTurnId: 'turn-1', createdAt: '2026-10-18T07:45:59.625Z', ...overrides,
  })
  const reply = (overrides: Partial<ChatMessageView> = {}) => message({
    id: 'final-reply', chatTurnId: 'turn-1', content: 'Finished answer',
    createdAt: '2026-10-18T07:45:59.401Z', ...overrides,
  })

  it.each([
    [{}], [{ chatTurnId: null }], [{ threadId: 'another-thread' }], [{ chatTurnId: '' }],
  ])('never shows the handoff notice, with or without a final reply: %j', (overrides) => {
    expect(liveMessages([reply(), handoff(overrides)]).map((row) => row.id)).toEqual(['final-reply'])
    expect(liveMessages([handoff(overrides)])).toEqual([])
  })

  it('keeps other system notices', () => {
    const rows = [reply(), handoff(), handoff({ id: 'other-notice', semanticType: 'system_notice' })]
    expect(liveMessages(rows).map((row) => row.id)).toEqual(['final-reply', 'other-notice'])
  })
})
