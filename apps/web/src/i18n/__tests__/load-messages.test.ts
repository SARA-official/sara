import { describe, expect, it } from 'vitest'
import { loadMessages } from '../load-messages'

describe('loadMessages', () => {
  it.each(['en', 'de'] as const)('loads all namespaces for %s', async (locale) => {
    const messages = await loadMessages(locale)
    expect(Object.keys(messages).sort()).toEqual(
      [
        'auth',
        'boards',
        'briefing',
        'briefingSettings',
        'boardRelations',
        'calendar',
        'chat',
        'common',
        'companion',
        'crm',
        'dam',
        'email',
        'employees',
        'errors',
        'feed',
        'help',
        'initiatives',
        'knowledge',
        'navigation',
        'notifications',
        'objects',
        'operations',
        'settings',
        'start',
        'status',
        'tasks',
        'today',
        'workflow',
        'work',
      ].sort()
    )
  })
})
