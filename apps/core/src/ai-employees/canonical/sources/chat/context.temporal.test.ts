import { describe, expect, it } from 'vitest'
import { resolveCanonicalAgentChatTemporalContext } from './context'
import { formatCanonicalAgentLocalDateTime, renderCanonicalAgentChatPrompt } from './prompt'

describe('canonical Chat temporal context', () => {
  it('uses settings first, browser second, and server only as the fallback', () => {
    expect(
      resolveCanonicalAgentChatTemporalContext({
        settingsTimeZone: 'America/New_York',
        browserTimeZone: 'Europe/Vienna',
        serverTimeZone: 'UTC',
      })
    ).toEqual({ time_zone: 'America/New_York', source: 'settings' })

    expect(
      resolveCanonicalAgentChatTemporalContext({
        settingsTimeZone: null,
        browserTimeZone: 'Europe/Vienna',
        serverTimeZone: 'UTC',
      })
    ).toEqual({ time_zone: 'Europe/Vienna', source: 'browser' })

    expect(
      resolveCanonicalAgentChatTemporalContext({
        settingsTimeZone: 'not/a-zone',
        browserTimeZone: null,
        serverTimeZone: 'UTC',
      })
    ).toEqual({ time_zone: 'UTC', source: 'server_fallback' })
  })

  it('formats the current instant in the selected IANA timezone', () => {
    const formatted = formatCanonicalAgentLocalDateTime('2026-08-23T18:09:03.000Z', 'Europe/Vienna')

    expect(formatted).toContain('2026-08-23')
    expect(formatted).toContain('20:09:03')
    expect(formatted).toContain('GMT+02:00')
  })

  it('renders the selected timezone, its authority source, and local time for SARA', () => {
    const prompt = renderCanonicalAgentChatPrompt({
      context: {
        loadedAt: new Date('2026-08-23T18:09:03.000Z'),
        temporal_context: { time_zone: 'Europe/Vienna', source: 'browser' },
        user_language: { primary_language: 'de', ui_locale: 'de' },
        currentInteraction: null,
        agent: null,
        tool_broker_manifest: null,
        uconnector_connections: [],
        chat_capabilities: {
          chore_create_ready: false,
          toolBrokerConnectorReadsReady: false,
          toolBrokerWorkspaceEvidenceResearchReady: false,
        },
        transcript_messages: [],
        pending_user_message_ids: [],
        source: {
          session_type: 'chat',
          source_entity_type: 'chat_thread',
          source_entity_id: 'thread-1',
        },
        thread: { id: 'thread-1' },
      } as never,
      currentDate: '2026-08-23T18:09:03.000Z',
      toolDefinitions: [],
    })

    expect(prompt).toContain('<time_zone>Europe/Vienna</time_zone>')
    expect(prompt).toContain('<time_zone_source>browser</time_zone_source>')
    expect(prompt).toContain('<local_datetime>2026-08-23')
    expect(prompt).toContain('20:09:03')
  })
})
