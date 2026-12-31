import { describe, expect, it } from 'vitest'
import { AI_WORKLOAD_CATALOG } from '../ai-runtime/workloads/catalog'
import { FUNCTION_DEFINITIONS } from '../services/ProcessCatalogService'
import {
  inReadingOrder, modelSettingHref, modelWorkWithoutSetting, MODEL_WORK_IN_OTHER_CARDS, MODEL_WORK_WITHOUT_OWN_MODEL,
} from './modelWork'

describe('model settings on /automations', () => {
  it('gives every catalog workload an entry that holds its model setting', () => {
    // A new workload lands here first: add its entry in modelWork.ts and its texts in settings.json.
    expect(modelWorkWithoutSetting(FUNCTION_DEFINITIONS)).toEqual([])
  })

  it('notices a workload that loses its entry', () => {
    expect(modelWorkWithoutSetting(FUNCTION_DEFINITIONS.filter((entry) => entry.id !== 'chat.title'))).toEqual(['chat.title'])
  })

  it('sends every other model link to an entry that exists and holds the setting', () => {
    const byHref = new Map(FUNCTION_DEFINITIONS.map((entry) => [modelSettingHref(entry.id), entry]))
    for (const entry of FUNCTION_DEFINITIONS) {
      if (entry.model_adjust.mode !== 'link' || !entry.model_adjust.href.startsWith('/automations')) continue
      const target = byHref.get(entry.model_adjust.href)
      expect(target?.model_adjust, `${entry.id} -> ${entry.model_adjust.href}`).toEqual(entry.model_adjust)
    }
  })

  it('names only workloads that exist as exceptions, and shows each entry once in reading order', () => {
    for (const key of [...MODEL_WORK_IN_OTHER_CARDS, ...MODEL_WORK_WITHOUT_OWN_MODEL])
      expect(AI_WORKLOAD_CATALOG).toHaveProperty([key])
    const ids = inReadingOrder(FUNCTION_DEFINITIONS).map((entry) => entry.id)
    expect(new Set(ids).size).toBe(FUNCTION_DEFINITIONS.length)
    expect(ids.slice(0, 3)).toEqual(['model.default', 'chat', 'chat.companion'])
  })
})
