import { describe, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../../../../tests/recording-kysely'
import { pinChatToolSurface, readChatToolSurface } from './resolver'

const settings = vi.hoisted(() => ({ value: 'classic' }))
vi.mock('../../../../services/TenantSettingsService', () => ({
  tenantSettingsService: {},
  TenantSettingsService: class { async getSetting() { return { chat_tool_surface: settings.value } } },
}))
const scope = { chatTurnId: 'turn', threadId: 'thread', userId: 'owner' }
const payload = { run_origin: 'acceptance', test_actor: 'lane:acceptance-547', chat_turn_id: 'turn', chat_tool_surface: 'two_rail' }

describe('test-turn surface read and immutable run pin', () => {
  it('uses the exact owned tenant/turn event and leaves an ordinary run classic', async () => {
    const { db, queries } = createRecordingKysely(() => [{ event_payload: payload }])
    settings.value = 'classic'
    expect(await readChatToolSurface(db, 'tenant', scope)).toBe('two_rail')
    expect(await readChatToolSurface(db, 'tenant')).toBe('classic')
    expect(queries).toHaveLength(1)
    expect(queries[0].parameters).toEqual(['turn', 'tenant', 'thread', 'owner', 'owner'])
    expect(queries[0].sql).toContain('"event"."tenant_id" = "turn"."tenant_id"')
    expect(queries[0].sql).toContain('"thread"."tenant_id" = "turn"."tenant_id"')
    expect(queries[0].sql).toContain('"event"."session_id" = "turn"."agent_session_id"')
    expect(queries[0].sql).toContain("turn.user_message_id::text")
  })

  it.each([undefined, { ...payload, run_origin: 'lane_test' }, { ...payload, test_actor: 'invalid' },
    { ...payload, chat_turn_id: 'another-turn' }, { ...payload, chat_tool_surface: undefined }])
    ('does not apply an unmarked or mismatched selection: %j', async event => {
      const { db } = createRecordingKysely(() => event ? [{ event_payload: event }] : [])
      settings.value = 'classic'
      expect(await readChatToolSurface(db, 'tenant', scope)).toBe('classic')
    })

  it('keeps the selected run stable while a new run reads the new setting', async () => {
    let event = payload
    const { db } = createRecordingKysely(() => [{ event_payload: event }])
    const run = {}
    const read = () => readChatToolSurface(db, 'tenant', scope)
    expect(await pinChatToolSurface(run, read)).toBe('two_rail')
    event = { ...payload, chat_tool_surface: 'classic' }
    settings.value = 'classic'
    expect(await pinChatToolSurface(run, read)).toBe('two_rail')
    expect(await pinChatToolSurface({}, read)).toBe('classic')
  })
})
