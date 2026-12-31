import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS, semanticMemorySourceSettingsSchema } from '@sara/contracts'
import { EffectiveSettingsService } from '../EffectiveSettingsService'
import { semanticMemoryLearningAllowed } from './SemanticMemoryLearningPolicy'

describe('learning source settings', () => {
  it('adds product defaults to pre-existing source settings without a migration', () => {
    const { learning: _, ...old } = DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS
    expect(semanticMemorySourceSettingsSchema.parse(old).learning).toEqual({ chat_statements: 'always', research_results: 'always', documents: 'on', mail_new: 'on', mail_before_start: 'without_model', corrections: 'on' })
    const { corrections: _corrections, ...oldLearning } = DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS.learning
    expect(semanticMemorySourceSettingsSchema.parse({ ...old, learning: oldLearning }).learning.corrections).toBe('on')
  })
  it('rechecks the effective tenant value for every write and keeps ask separate from off', async () => {
    const resolve = vi.spyOn(EffectiveSettingsService.prototype, 'resolve')
    for (const source of ['chat_statements', 'research_results'] as const) {
      for (const mode of ['off', 'ask', 'always'] as const) {
        resolve.mockResolvedValue({ value: { ...DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS, learning: { ...DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS.learning, [source]: mode } } } as never)
        expect(await semanticMemoryLearningAllowed({} as never, 'tenant', source)).toBe(mode === 'always')
        expect(await semanticMemoryLearningAllowed({} as never, 'tenant', source, true)).toBe(mode !== 'off')
      }
    }
    expect(resolve).toHaveBeenCalledTimes(12)
    resolve.mockRestore()
  })
})
