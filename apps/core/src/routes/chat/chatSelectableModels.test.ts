import { describe, expect, it, vi } from 'vitest'
import {
  catalogChatModels,
  hasChatContextWindow,
  hasChatOutputLimit,
  listPreviewChatModels,
  listSelectableChatModels,
  mergeSelectableChatModels,
} from './chatSelectableModels'
import * as apiKeyService from '../../services/ApiKeyService'
import type { TenantCatalogModel } from '../../services/ApiKeyService'
import { runtimeProfileService } from '../../ai-runtime/profiles'
import { buildChatModelSelection } from '../../ai-runtime/capabilities/modelRegistry'
import { aiModelRuntimeResolver, normalizeHiddenChatModels } from '../../services/AIModelRuntimeResolver'

const haiku = {
  model: 'chat-model:v1:anthropic:anthropic_messages:ejK6uHnCqrbCKabu9JWrQZE6bnbGpiFRBS-pgNnAeYk:Y2xhdWRlLWhhaWt1LTQtNS0yMDI1MTAwMQ',
  native_model: 'claude-haiku-4-5-20251001',
  label: 'Claude Haiku 4.5',
  provider: 'anthropic',
}

describe('selectable chat models', () => {
  it('adds the enabled preset models to the models switched on in Settings', () => {
    const models = mergeSelectableChatModels([haiku], [
      { model: 'qwen3.8-flash', is_enabled: true },
      { model: 'deepseek-flash', is_enabled: true },
    ])
    expect(models.map((entry) => entry.model)).toEqual([haiku.model, 'qwen3.8-flash', 'deepseek-flash'])
    expect(models[1]).toMatchObject({ provider: 'qwen', label: expect.any(String) })
  })

  it('leaves out disabled, missing and unknown preset models and never repeats a model', () => {
    const models = mergeSelectableChatModels([haiku], [
      { model: 'qwen3.8-flash', is_enabled: false },
      null,
      undefined,
      { model: 'not-a-model-anywhere', is_enabled: true },
      { model: haiku.model, is_enabled: true },
      { model: 'deepseek-flash', is_enabled: true },
      { model: 'deepseek-flash', is_enabled: true },
    ])
    expect(models.map((entry) => entry.model)).toEqual([haiku.model, 'deepseek-flash'])
  })
})

describe('the settings preview lists what the credentials serve', () => {
  const selected = buildChatModelSelection({credentialId:'test-credential',provider:'tokenplan',
    protocol:'openai_chat_completions',nativeModel:'deepseek-v4-flash-0731'}).selectionModel
  const row = (over: Partial<TenantCatalogModel>) => ({
    id: 'deepseek-v4-flash-0731', label: 'deepseek-v4-flash-0731', chat_available: true,
    selection_model: selected, chat_provider: 'tokenplan', catalog_verified: true, modality: 'text',
    provider_label: 'Alibaba Token Plan', credential_id: 'test-credential', ...over,
  }) as TenantCatalogModel

  it('keeps chat-available rows and drops rows without a chat binding', () => {
    const models = catalogChatModels([
      row({}),
      row({ id: 'no-chat', chat_available: false }),
      row({ id: 'no-selection', selection_model: null }),
      row({ id: 'no-provider', chat_provider: null }),
      row({ id: 'image-model', modality: 'image' }),
      row({ id: 'unverified', catalog_verified: false }),
    ])
    expect(models).toEqual([
      {
        model: selected, native_model: 'deepseek-v4-flash-0731', label: 'deepseek-v4-flash-0731',
        provider: 'tokenplan', provider_label: 'Alibaba Token Plan',
      },
    ])
  })
  it('does not offer a served but unregistered model whose output limit cannot resolve', () => {
    const unknown = buildChatModelSelection({credentialId:'test-credential',provider:'tokenplan',
      protocol:'openai_chat_completions',nativeModel:'unknown-test-model'}).selectionModel
    expect(catalogChatModels([row({id:'unknown-test-model',selection_model:unknown})])).toEqual([])
    expect(hasChatOutputLimit(unknown)).toBe(false)
    expect(hasChatOutputLimit(selected)).toBe(true)
  })

  it('reads one catalog per tenant preview and keeps the separate model lists in order', async () => {
    const modelForCredential = (credentialId: string) => row({
      credential_id: credentialId,
      selection_model: buildChatModelSelection({
        credentialId,
        provider: 'tokenplan',
        protocol: 'openai_chat_completions',
        nativeModel: 'deepseek-v4-flash-0731',
      }).selectionModel,
    })
    const previewOnly = modelForCredential('test-hidden-credential')
    const disabled = modelForCredential('test-disabled-credential')
    const otherTenant = modelForCredential('test-other-credential')
    const catalogs = new Map([
      ['tenant-1', [previewOnly, row({}), { ...disabled, chat_available: false }]],
      ['tenant-2', [otherTenant]],
    ])
    const catalogRead = vi.spyOn(apiKeyService, 'listTenantCatalogModels')
      .mockImplementation(async ({ tenantId }) => catalogs.get(tenantId) ?? [])
    const optionsRead = vi.spyOn(aiModelRuntimeResolver, 'readChatModelOptions')
      .mockImplementation(async (tenantId) => tenantId === 'tenant-1'
        ? { offered: [haiku], hidden: [{ credential_id: previewOnly.credential_id, native_model: previewOnly.id }] }
        : { offered: [], hidden: [] })
    const profileRead = vi.spyOn(runtimeProfileService, 'listProfiles').mockResolvedValue([])
    const tenants = [{ tenantId: 'tenant-1' }, { tenantId: 'tenant-2' }]

    try {
      const previews = await Promise.all([
        listPreviewChatModels('tenant-1', 'user-1'),
        listPreviewChatModels('tenant-2', 'user-2'),
      ])
      expect(catalogRead.mock.calls).toEqual(tenants.map((tenant) => [tenant]))
      expect(previews.map((models) => models.map((model) => model.model))).toEqual([
        [selected, haiku.model, previewOnly.selection_model],
        [otherTenant.selection_model],
      ])

      catalogRead.mockClear()
      const selections = await Promise.all([
        listSelectableChatModels('tenant-1', 'user-1'),
        listSelectableChatModels('tenant-2', 'user-2'),
      ])
      expect(catalogRead.mock.calls).toEqual(tenants.map((tenant) => [tenant]))
      expect(selections.map((models) => models.map((model) => model.model))).toEqual([
        [selected, haiku.model],
        [otherTenant.selection_model],
      ])
    } finally {
      profileRead.mockRestore()
      optionsRead.mockRestore()
      catalogRead.mockRestore()
    }
  })
})

describe('the hide list', () => {
  it('keeps well-formed entries once and drops the rest', () => {
    expect(normalizeHiddenChatModels([
      { credential_id: 'c1', native_model: 'm1' },
      { credential_id: 'c1', native_model: 'm1' },
      { credential_id: '', native_model: 'm2' },
      null,
      'x',
      { credential_id: 'c2', native_model: ' m3 ' },
    ])).toEqual([
      { credential_id: 'c1', native_model: 'm1' },
      { credential_id: 'c2', native_model: 'm3' },
    ])
    expect(normalizeHiddenChatModels(undefined)).toEqual([])
  })
})


describe('documented context is required for chat offers', () => {
  it('keeps Token Plan Flash on its documented window and excludes unbounded auto routing', () => {
    expect(hasChatContextWindow('tokenplan/deepseek-v4-flash-0731')).toBe(true)
    expect(hasChatContextWindow('tokenplan/auto')).toBe(false)
    expect(hasChatContextWindow('not-a-model-anywhere')).toBe(false)
    expect(catalogChatModels([{
      id: 'auto', label: 'auto', selection_model: 'tokenplan/auto', chat_provider: 'tokenplan',
      chat_available: true, catalog_verified: true, modality: 'text',
    } as TenantCatalogModel])).toEqual([])
  })
})
