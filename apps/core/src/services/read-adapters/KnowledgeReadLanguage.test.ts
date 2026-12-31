import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ObjectWikiPage, WikiLanguage } from '@sara/contracts'
import { KnowledgeReadAdapter, type KnowledgeWorkspaceReadInput } from './KnowledgeReadAdapter'
import { createDefaultReadAdapterRegistry } from './ReadAdapterRegistry'

const state = vi.hoisted(() => ({ wiki: vi.fn(), preferences: vi.fn() }))
vi.mock('../../ai-employees/canonical/promptContext', async importOriginal => ({
  ...await importOriginal<typeof import('../../ai-employees/canonical/promptContext')>(),
  loadCanonicalPromptPreferences: state.preferences,
}))
vi.mock('../atomic-units/ObjectWikiProjectionRuntime', () => ({
  createObjectWikiProjectionService: () => ({ read: state.wiki }),
}))
const tenantId = '00000000-0000-4000-8000-000000000001'
const userId = '10000000-0000-4000-8000-000000000001'
const objectId = '20000000-0000-4000-8000-000000000001'
const input: KnowledgeWorkspaceReadInput = { domain: 'knowledge', readMode: 'object',
  tenantId, userId, objectType: 'contact', recordRef: `person:${objectId}`, answerContract: 'explain', count: 3 }
function page(language: WikiLanguage): ObjectWikiPage {
  return { schema: 'sara.object-wiki-page.v1', language,
    subject: { object_type: 'contact', object_id: objectId, object_ref_id: objectId, display_name: 'Synthetic person' },
    projection: { projection_id: language === 'de' ? tenantId : userId, head_version: 1, unit_set_hash: 'a'.repeat(64) },
    summary: { statement: language === 'de' ? 'Gespeichertes Profil.' : 'Stored profile.', unit_ids: [] },
    sections: [{ key: 'identity', items: [1, 2].map(index => ({ item_key: `wi_${index}`, section: 'identity',
      statement: `Fact ${index}`, rendering: 'llm', unit_ids: [], unit_heads: [], support_state: 'supported',
      confirmation_state: 'system_confirmed', contested: false, observed_at: null,
      valid_from: null, valid_until: null, limitations: [], sources: [], last_revision_id: null })) }],
    coverage: { unit_count: 2, source_count: 0, contested_count: 0, omitted: [], complete: true },
    generation: { state: 'current', in_progress: false, reason: null, generated_at: '2026-10-25T00:00:00Z',
      fingerprint: 'b'.repeat(64), prompt_version: 'fixture', renderer_version: 'fixture', model: null,
      llm_items_accepted: 2, llm_items_dropped: {}, deterministic_items: 0,
      regeneration: { status: 'none', units_newer_than_page: 0, queued_at: null, started_at: null,
        last_error_at: null, last_error_reason: null } }, actions: { enabled: false, reason: null }, limitations: [] }
}
function missing(reason = 'NO_SAFE_STORED_PAGE') {
  return Object.assign(new Error(reason), { name: 'ObjectWikiSafePageUnavailableError',
    code: 'WIKI_SAFE_PAGE_UNAVAILABLE', reason })
}
beforeEach(() => {
  state.wiki.mockReset().mockImplementation(async ({ language }) => page(language))
  state.preferences.mockReset().mockResolvedValue({ user_language: { primary_language: 'de', ui_locale: 'en' } })
})
describe('owner language on the existing Wiki reader', () => {
  it('wires the canonical acting-owner preference instead of the registry English default', async () => {
    const db = {}
    const result = await createDefaultReadAdapterRegistry(db).knowledge.read(input)
    expect(state.preferences).toHaveBeenCalledWith(db, tenantId, userId)
    expect(state.wiki).toHaveBeenCalledWith(expect.objectContaining({ tenantId, userId, language: 'de' }))
    expect(result.meta.limitations.join(' ')).toContain("Page rendered in 'de'")
  })
  it('uses the UI locale when primary language is absent and keeps concurrent actor languages separate', async () => {
    state.preferences.mockImplementation(async (_db, _tenant, actor) => ({ user_language:
      actor === userId ? { primary_language: null, ui_locale: 'de-AT' } : { primary_language: 'en', ui_locale: 'de' } }))
    const adapter = createDefaultReadAdapterRegistry({}).knowledge
    await Promise.all([adapter.read(input), adapter.read({ ...input, userId: objectId })])
    expect(state.wiki.mock.calls.map(([row]) => [row.userId, row.language])).toEqual(expect.arrayContaining([
      [userId, 'de'], [objectId, 'en'],
    ]))
  })
  it('uses an explicit server-resolved read locale without replacing it by an owner default', async () => {
    await createDefaultReadAdapterRegistry({}).knowledge.read({ ...input, language: 'en' })
    expect(state.preferences).not.toHaveBeenCalled()
    expect(state.wiki.mock.calls.map(([row]) => row.language)).toEqual(['en'])
  })
  it('discloses an English fallback and refuses mixing it with a subsequently ready German page', async () => {
    let germanReady = false
    state.wiki.mockImplementation(async ({ language }) => {
      if (language === 'de' && !germanReady) throw missing()
      return page(language)
    })
    const adapter = new KnowledgeReadAdapter({ read: state.wiki }, {} as never, { language: 'de' })
    const request = { ...input, requestedCount: 1 }
    const first = await adapter.read(request)
    expect(state.wiki.mock.calls.map(([row]) => row.language)).toEqual(['de', 'en'])
    expect(first.meta.limitations.join(' ')).toContain('English fallback')
    expect(first.meta.limitations.join(' ')).toContain("Page rendered in 'en'")
    germanReady = true
    await expect(adapter.read({ ...request, cursor: first.meta.continuation.token! })).rejects.toMatchObject({ code: 'stale_cursor' })
  })
  it('retains the fallback disclosure on oversized stored-content fragments', async () => {
    state.wiki.mockImplementation(async ({ language }) => {
      if (language === 'de') throw missing()
      const stored = page('en'); stored.summary!.statement = 'ä'.repeat(40_000); return stored
    })
    const first = await createDefaultReadAdapterRegistry({}).knowledge.read(input)
    expect(first.records[0]).toHaveProperty('content_fragment')
    expect(first.meta.limitations.join(' ')).toContain('English fallback')
    for (const [read] of state.wiki.mock.calls) expect(read).toMatchObject({ tenantId, userId, objectId })
  })
  it.each([Object.assign(new Error('Denied'), { code: '42501' }), new Error('Database unavailable'),
    missing('SOURCE_ADMISSION_CHANGED')])('never masks access, database or changed-admission errors with another language', async error => {
    state.wiki.mockRejectedValue(error)
    await expect(createDefaultReadAdapterRegistry({}).knowledge.read(input)).rejects.toBe(error)
    expect(state.wiki).toHaveBeenCalledTimes(1)
    expect(state.wiki.mock.calls[0]?.[0].language).toBe('de')
  })
})
