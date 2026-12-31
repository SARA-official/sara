import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_CHAT_BEHAVIOR, loadChatBehavior, updateChatBehavior } from './chatBehavior'
import { renderCanonicalAgentChatPrompt } from './sources/chat/prompt'
import { TenantSettingMutationError } from '../../services/TenantSettingsService'

function fixture(value: unknown = undefined) {
  const settings = {
    getSettingRecord: vi.fn(async () => (value === undefined ? null : { value, revision: 7 })),
    upsertSetting: vi.fn(async () => undefined),
  }
  return settings as any
}
describe('shared Chat behavior owner', () => {
  it('reads the exact tenant source once and renders custom text in MAIN without default voice duplication', async () => {
    const settings = fixture({
      instruction: 'Custom colleague voice. Understanding uses direct action.',
    })
    const behavior = await loadChatBehavior('tenant-a', {} as any, settings)
    const prompt = renderCanonicalAgentChatPrompt({
      context: {
        chatBehavior: behavior,
        loadedAt: new Date('2026-10-17T10:00:00Z'),
        currentInteraction: null,
        agent: null,
        transcript_messages: [],
        user_language: { primary_language: 'de', ui_locale: 'en' },
        mail_source_identities: [],
        uconnector_connections: [],
        selected_tool_hints: [],
        chat_uploads: [],
        tool_broker_manifest: { capabilities: [] },
      } as any,
      toolDefinitions: [],
    })
    expect(settings.getSettingRecord).toHaveBeenCalledOnce()
    expect(settings.getSettingRecord).toHaveBeenCalledWith('tenant-a', 'chat_behavior')
    expect(prompt.split(behavior.instruction.effective_text)).toHaveLength(2)
    expect(prompt).not.toContain(DEFAULT_CHAT_BEHAVIOR)
    expect(prompt).toContain('Act via native tools.')
    expect(behavior).toMatchObject({ revision: 7, instruction: { is_default: false } })
  })
  it('uses default only for absent/reset settings and propagates read/corruption errors', async () => {
    for (const settings of [fixture(), fixture({})]) {
      const behavior = await loadChatBehavior('tenant-a', {} as any, settings)
      expect(behavior.instruction).toMatchObject({
        effective_text: DEFAULT_CHAT_BEHAVIOR,
        is_default: true,
      })
      expect(behavior.instruction.effective_text).toContain('your present-tense action in first person')
      expect(behavior.instruction.effective_text).toContain("retain the user's requested message/outcome, recasting user self-statements in second person")
      expect(behavior.instruction.effective_text).toContain('Do not replace the requested intent with a generic action label or add facts')
      expect(behavior.instruction.effective_text).toContain('skip greeting-only requests/thanks/one-word replies')
    }
    await expect(
      loadChatBehavior('tenant-a', {} as any, fixture({ instruction: 42 }))
    ).rejects.toThrow('CHAT_BEHAVIOR_INVALID')
    const settings = fixture()
    settings.getSettingRecord.mockRejectedValue(new Error('unavailable'))
    await expect(loadChatBehavior('tenant-a', {} as any, settings)).rejects.toThrow('unavailable')
  })
  it('uses existing tenant CAS/audit port for complete set/reset and preserves stale conflict', async () => {
    const settings = fixture({ instruction: 'Custom' })
    await updateChatBehavior(
      {
        tenantId: 'tenant-a',
        userId: 'actor',
        expectedRevision: 6,
        operation: 'set',
        instruction: 'Custom',
      },
      {} as any,
      settings
    )
    expect(settings.upsertSetting).toHaveBeenCalledWith({
      tenantId: 'tenant-a',
      key: 'chat_behavior',
      value: { instruction: 'Custom' },
      actorId: 'actor',
      actorKind: 'user',
      expectedRevision: 6,
      reason: 'chat_behavior_update',
    })
    await updateChatBehavior(
      { tenantId: 'tenant-a', userId: 'actor', expectedRevision: 7, operation: 'reset' },
      {} as any,
      settings
    )
    expect(settings.upsertSetting.mock.calls[1][0]).toMatchObject({
      value: {},
      expectedRevision: 7,
      reason: 'chat_behavior_reset',
    })
    settings.upsertSetting.mockRejectedValue(
      new TenantSettingMutationError('stale', 'STALE_SETTING_REVISION')
    )
    await expect(
      updateChatBehavior(
        { tenantId: 'tenant-a', userId: 'actor', expectedRevision: 0, operation: 'reset' },
        {} as any,
        settings
      )
    ).rejects.toMatchObject({ code: 'STALE_SETTING_REVISION' })
  })
})
