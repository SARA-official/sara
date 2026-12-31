import { describe, expect, it } from 'vitest'
import type { CanonicalAgentToolReferenceStore } from '../tools/executor'
import { attachAutoSourcesToChatPayload } from './chatSourceAttachment'

function createStore(): CanonicalAgentToolReferenceStore {
  return {
    calendarEventRefsById: new Map(),
    calendarEventIdsByRef: new Map(),
    calendarRefsById: new Map(),
    calendarIdsByRef: new Map(),
    calendarSeriesRefsByKey: new Map(),
    calendarSeriesKeysByRef: new Map(),
    webSources: [
      {
        title: 'Historical web page',
        url: 'https://example.com/history',
        source: 'Example',
        tool: 'web_page_read',
        evidence_level: 'page_content',
      },
    ],
    workspaceSources: [
      {
        title: 'Historical invoice',
        kind: 'invoice',
        entity_id: 'invoice-old',
        tool: 'connected_system_read',
      },
    ],
    currentTurnWebSources: [],
    currentTurnWorkspaceSources: [],
    latestEvidenceResearch: null,
  }
}

describe('canonical chat source attachment turn scope', () => {
  it('does not attach hydrated sources when the current turn observed none', () => {
    const payload = {
      content: 'No matching tasks.',
      response_language: 'en',
      sources: [
        {
          title: 'Historical invoice',
          kind: 'invoice',
          entity_id: 'invoice-old',
        },
      ],
    }

    expect(attachAutoSourcesToChatPayload(payload, createStore())).toEqual({
      content: 'No matching tasks.',
      response_language: 'en',
      source_omission_names: ['Source: Historical invoice'],
      source_omissions: [{ family: 'ordinal', reason: 'no_match', receipt_key: expect.stringMatching(/^[0-9a-f]{64}$/u) }],
    })
  })

  it('attaches only sources observed during the current turn', () => {
    const store = createStore()
    store.currentTurnWorkspaceSources.push({
      title: 'Current task',
      kind: 'task',
      entity_id: 'task-current',
      tool: 'connected_system_read',
    })

    expect(attachAutoSourcesToChatPayload({ content: 'One task.', sources: [{ ref: 'task-current' }] }, store)).toMatchObject({
      sources: [
        {
          title: 'Current task',
          kind: 'task',
          entity_id: 'task-current',
        },
      ],
    })
  })
})
