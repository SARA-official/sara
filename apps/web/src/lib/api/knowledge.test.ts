import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getAuthHeaders } from '@/lib/auth-utils'
import {
  getKnowledgeOverview,
  readAndScrubKnowledgeLabSessionStorage,
  sanitizeKnowledgeLabSessionState,
} from './knowledge'

vi.mock('@/lib/auth-utils', () => ({ getAuthHeaders: vi.fn() }))

const fetchMock = vi.fn()

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('fetch', fetchMock)
})

describe('knowledge overview request cancellation', () => {
  it('honors a pre-aborted signal before acquiring authentication headers', async () => {
    const controller = new AbortController()
    controller.abort()

    await expect(getKnowledgeOverview(controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect(getAuthHeaders).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('knowledge lab session mail-scope cleanup', () => {
  const SECRET = 'PRIVATE-MAIL-PREVIEW'

  it('drops preview payloads while preserving safe recipe state', () => {
    const session = sanitizeKnowledgeLabSessionState({
      selected_contact_id: '30000000-0000-4000-8000-000000000003',
      active_mode: 'rollups',
      source_lab: {
        loaded_source_recipe_id: null,
        source_state: { source_groups: { linked_tasks: 'supporting' } },
        source_preview: { mail: SECRET },
      },
      rollup_lab: {
        recipe_type: 'general',
        source_mode: 'simulated',
        recipe_state: { general: { selectedModel: 'model-1' } },
        preview_a: { mail: SECRET },
        preview_b: { mail: SECRET },
      },
    })

    expect(JSON.stringify(session)).not.toContain(SECRET)
    expect(session?.source_lab?.source_state?.source_groups).toEqual({
      linked_tasks: 'supporting',
    })
    expect(session?.rollup_lab?.recipe_state?.general?.selectedModel).toBe('model-1')
  })

  it('rewrites legacy localStorage immediately and removes invalid JSON', () => {
    const values = new Map<string, string>([
      [
        'session',
        JSON.stringify({
          source_lab: { source_preview: { mail: SECRET } },
          rollup_lab: { preview_a: { mail: SECRET } },
        }),
      ],
      ['invalid', '{not-json'],
    ])
    const storage = {
      getItem: vi.fn((key: string) => values.get(key) || null),
      setItem: vi.fn((key: string, value: string) => values.set(key, value)),
      removeItem: vi.fn((key: string) => values.delete(key)),
    }

    expect(readAndScrubKnowledgeLabSessionStorage(storage, 'session')).toEqual({
      source_lab: {},
      rollup_lab: {},
    })
    expect(values.get('session')).not.toContain(SECRET)
    expect(readAndScrubKnowledgeLabSessionStorage(storage, 'invalid')).toBeNull()
    expect(values.has('invalid')).toBe(false)
  })
})
