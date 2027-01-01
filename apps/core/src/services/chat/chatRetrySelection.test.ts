import { describe, expect, it, vi } from 'vitest'
import { readChatAnsweredBy } from '@sara/contracts'
import { restoreChatRetrySelections } from './chatRetrySelection'
import { buildChatModelSelection } from '../../ai-runtime/capabilities/modelRegistry'
import { resolveChatSettings } from '../../routes/chat/chatEnginePresets'
import { testResolvedProfile } from '../../ai-runtime/testHelpers'

vi.mock('../ModelCapabilityService', () => ({
  hydrateObservedModelCapability: async ({ capability }: { capability: unknown }) => ({ capability, observedSeesImages: null }),
  withEndpointModelFacts: async (_tenantId: string, capability: unknown) => capability,
}))

// Saved 4.18 TEST receipt: 056f0709... used this credential-bound selection, but stored a wire retry ID.
const selected = 'chat-model:v1:deepseek:deepseek_chat_completions:tLDnI965-vfsdjRMRjHQGia-YxYkk9oPGLHq8B0j04A:ZGVlcHNlZWstZmxhc2g'
const key = 'chat:user_message:48d97348-97f8-492e-8c2e-5f1bfb48b811:1ce45453-8dc6-4945-b086-f08ce2568650'
const answer = { provider: 'tokenplan', model: 'qwen3.8-flash', model_label: 'qwen3.8-flash', preset: null,
  prompt_id: 'stored-prompt', thinking_enabled: true, thinking_effort: null, thinking_budget: null,
  failed_over_from: { model: 'DeepSeek Flash', model_id: 'deepseek-flash', provider: 'deepseek',
    reason: 'PROVIDER_HTTP_ERROR', http_status: 401 } }
function message(modelId = 'deepseek-flash') {
  return { role: 'assistant', chat_turn_user_message_id: '1ce45453-8dc6-4945-b086-f08ce2568650',
    message_params: Object.freeze({ other: 'preserved', answered_by: JSON.stringify({ ...answer,
      failed_over_from: { ...answer.failed_over_from, model_id: modelId } }) }) }
}
function database(models: string[] = [selected]) {
  const chain: any = { select: vi.fn(() => chain), where: vi.fn(() => chain),
    execute: vi.fn(async () => models.map(model => ({ dedupe_key: key, event_payload: { chat_model: model } }))) }
  return { chain, db: { selectFrom: vi.fn(() => chain) } }
}
const settingsInput = { tenantId: '81d0c5d3-fd55-4670-a4b7-6a6491dcac54', userId: 'test-user',
  selection: null, workspaceProfile: testResolvedProfile({ model: selected }).profile,
  models: [{ model: selected, native_model: 'deepseek-flash', label: 'DeepSeek Flash', provider: 'deepseek' }] }
const thread = '48d97348-97f8-492e-8c2e-5f1bfb48b811'

describe('stored failover retry selection', () => {
  it('replays the saved 81d 401 receipt into a catalog-valid retry without mutating the receipt', async () => {
    const { db, chain } = database()
    const original = Object.freeze(message())
    const [projected] = await restoreChatRetrySelections([original], db as never, settingsInput.tenantId, thread)
    const receipt = readChatAnsweredBy(projected!.message_params.answered_by)!
    expect(receipt.failed_over_from).toEqual({ ...answer.failed_over_from, model_id: selected })
    expect(original.message_params.answered_by).toBe(JSON.stringify(answer))
    expect(projected!.message_params.other).toBe('preserved')
    expect(db.selectFrom).toHaveBeenCalledWith('agent_session_pending_event')
    expect(chain.where).toHaveBeenCalledWith('tenant_id', '=', settingsInput.tenantId)
    expect(chain.where).toHaveBeenCalledWith('event_type', '=', 'chat.message.created')
    expect(chain.where).toHaveBeenCalledWith('dedupe_key', 'in', [key])
    await expect(resolveChatSettings({ ...settingsInput, overrides: { model: 'deepseek-flash' } }))
      .rejects.toMatchObject({ code: 'CHAT_MODEL_UNAVAILABLE' })
    await expect(resolveChatSettings({ ...settingsInput, overrides: { model: receipt.failed_over_from!.model_id } }))
      .resolves.toMatchObject({ model: selected })
    // Removed selections and another credential for the same native model remain refused.
    await expect(resolveChatSettings({ ...settingsInput, models: [], overrides: { model: selected } }))
      .rejects.toMatchObject({ code: 'CHAT_MODEL_UNAVAILABLE' })
    const other = buildChatModelSelection({ credentialId: 'different-credential', provider: 'deepseek',
      protocol: 'deepseek_chat_completions', nativeModel: 'deepseek-flash' }).selectionModel
    await expect(resolveChatSettings({ ...settingsInput, overrides: { model: other } }))
      .rejects.toMatchObject({ code: 'CHAT_MODEL_UNAVAILABLE' })
  })

  it.each([[], ['qwen3.8-max'], [selected, 'deepseek-flash'],
    [buildChatModelSelection({ credentialId: 'qwen', provider: 'qwen', protocol: 'openai_chat_completions', nativeModel: 'qwen3.8-max' }).selectionModel],
    [buildChatModelSelection({ credentialId: 'other-model', provider: 'deepseek', protocol: 'deepseek_chat_completions', nativeModel: 'deepseek-pro' }).selectionModel],
  ].map(models => ({ models })))(
    'does not invent a selection for absent, mismatching or ambiguous turn snapshots: $models', async ({ models }) => {
      const { db } = database(models)
      const original = message()
      expect(await restoreChatRetrySelections([original], db as never, settingsInput.tenantId, thread)).toEqual([original])
    })

  it('leaves already bound receipts alone and does not consult a newer thread selection', async () => {
    const { db } = database()
    const original = message(selected)
    expect(await restoreChatRetrySelections([original], db as never, settingsInput.tenantId, thread)).toEqual([original])
    expect(db.selectFrom).not.toHaveBeenCalled()
  })

  it('does not read a snapshot for an unattributed answer', async () => {
    const { db } = database()
    const original = { ...message(), chat_turn_user_message_id: null }
    expect(await restoreChatRetrySelections([original], db as never, settingsInput.tenantId, thread)).toEqual([original])
    expect(db.selectFrom).not.toHaveBeenCalled()
  })
})
