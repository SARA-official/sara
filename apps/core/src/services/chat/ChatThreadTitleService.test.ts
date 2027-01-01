const titleRuntime = vi.hoisted(() => ({
  context: vi.fn(), resolve: vi.fn(), completion: vi.fn(), profile: vi.fn(), create: vi.fn(),
  owner: vi.fn(), selectFrom: vi.fn(), updateTable: vi.fn(),
}))
vi.mock('../../ai-employees/canonical/promptContext', async () => {
  const actual = await vi.importActual<any>('../../ai-employees/canonical/promptContext')
  return { ...actual, loadCanonicalPromptContext: titleRuntime.context }
})
vi.mock('../../ai-runtime/workloads', () => ({ persistentAIWorkloadResolver: { resolve: titleRuntime.resolve } }))
// The rule itself runs against a real database in foss-local-notices.integration.spec.ts. Here it is a marker the rows are filtered by.
vi.mock('./chatMessageContext', () => ({ readableByChat: () => 'READABLE_BY_CHAT' }))
vi.mock('../AIService', () => ({ createProfiledAIService: titleRuntime.create }))
vi.mock('../../ai-runtime/profiles', () => ({ runtimeProfileResolver: { resolve: titleRuntime.profile } }))
vi.mock('../../config/database', () => ({ getDatabase: () => ({
  selectFrom: titleRuntime.selectFrom,
  updateTable: titleRuntime.updateTable,
}) }))
vi.mock('../../ai-employees/canonical/sharedVoice', async () => {
  const actual = await vi.importActual<any>('../../ai-employees/canonical/sharedVoice')
  return { ...actual, loadSourceTurnOwnerPrompt: titleRuntime.owner }
})
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RawBuilder } from 'kysely'
import {
  buildTitlePrompt,
  chatThreadTitleService,
  deriveVerbatimTitle,
  interpretRawModelTitle,
  isVerbatimTitle,
  THREAD_TITLE_MAX_LENGTH,
} from './ChatThreadTitleService'

describe('deriveVerbatimTitle', () => {
  it('returns the trimmed message unchanged when it fits', () => {
    expect(deriveVerbatimTitle('  hi  ')).toBe('hi')
  })

  it('returns null for empty or whitespace-only content', () => {
    expect(deriveVerbatimTitle('   ')).toBeNull()
    expect(deriveVerbatimTitle('')).toBeNull()
  })

  it('cuts long content at a word boundary and appends an ellipsis', () => {
    const long = 'Was sind die letzten drei Monate der Umsatzentwicklung für unser Kernprodukt?'
    const result = deriveVerbatimTitle(long)
    expect(result).not.toBeNull()
    expect((result as string).length).toBeLessThanOrEqual(THREAD_TITLE_MAX_LENGTH)
    expect(result).toMatch(/…$/)
    expect(result).not.toMatch(/\s…$/) // no trailing space before the ellipsis
  })
})

describe('isVerbatimTitle', () => {
  it('treats a null title as still-verbatim (nobody has decided anything yet)', () => {
    expect(isVerbatimTitle(null, 'hi')).toBe(true)
  })

  it('is true when the stored title matches what derivation would produce today', () => {
    expect(isVerbatimTitle('hi', 'hi')).toBe(true)
  })

  it('is false once the title has diverged from the verbatim derivation', () => {
    // Either a manual rename or an earlier successful generation — both must be respected.
    expect(isVerbatimTitle('Q3 revenue planning', 'hi')).toBe(false)
  })
})

describe('interpretRawModelTitle', () => {
  const firstMessage = 'Was sind die letzten 3 Monate der Umsatzentwicklung?'

  it('accepts a short, distinct title', () => {
    expect(interpretRawModelTitle('Umsatzentwicklung Q2-Q4', firstMessage)).toBe(
      'Umsatzentwicklung Q2-Q4'
    )
  })

  it('strips wrapping quotes rather than rejecting the title', () => {
    expect(interpretRawModelTitle('"Umsatzentwicklung"', firstMessage)).toBe('Umsatzentwicklung')
  })

  it('drops an empty response', () => {
    expect(interpretRawModelTitle('   ', firstMessage)).toBeNull()
  })

  it('drops the explicit decline token, case-insensitively', () => {
    expect(interpretRawModelTitle('none', firstMessage)).toBeNull()
    expect(interpretRawModelTitle('NONE', firstMessage)).toBeNull()
  })

  it('drops output that is implausibly long for a title (model ignored the prompt)', () => {
    expect(interpretRawModelTitle('x'.repeat(400), firstMessage)).toBeNull()
  })

  it('drops a title that is just the user message handed back — no improvement over verbatim', () => {
    expect(interpretRawModelTitle(firstMessage, firstMessage)).toBeNull()
    expect(interpretRawModelTitle(`  ${firstMessage.toUpperCase()}  `, firstMessage)).toBeNull()
  })

  it('truncates an over-length but otherwise valid title to the sidebar limit', () => {
    const overLong =
      'Eine sehr ausführliche Zusammenfassung der letzten drei Monate Umsatzentwicklung im Detail'
    const result = interpretRawModelTitle(overLong, firstMessage)
    expect(result).not.toBeNull()
    expect((result as string).length).toBeLessThanOrEqual(THREAD_TITLE_MAX_LENGTH)
  })

  it('strips unexecuted tool-call markup instead of shipping it as a title', () => {
    const raw = '<tool_call>{"query": "revenue"}</tool_call>Umsatzentwicklung'
    expect(interpretRawModelTitle(raw, firstMessage)).toBe('Umsatzentwicklung')
  })

  it('drops an echoed message even when truncation would otherwise hide the match', () => {
    const longFirstMessage =
      'Kannst du mir bitte eine ausführliche Übersicht über unsere letzten Verkaufszahlen geben?'
    expect(interpretRawModelTitle(longFirstMessage, longFirstMessage)).toBeNull()
  })
})

describe('buildTitlePrompt', () => {
  it('instructs the model to answer in the language of the conversation and never translate', () => {
    const prompt = buildTitlePrompt([{ role: 'user', content: 'Was sind die letzten 3 Monate?' }])
    expect(prompt).toContain('SAME language')
    expect(prompt).toContain('Was sind die letzten 3 Monate?')
  })

  it('gives the model an explicit, honest way to decline', () => {
    const prompt = buildTitlePrompt([{ role: 'user', content: 'hi' }])
    expect(prompt).toContain('output exactly: NONE')
  })

  it('omits empty and system messages from the transcript', () => {
    const prompt = buildTitlePrompt([
      { role: 'system', content: 'internal instruction' },
      { role: 'user', content: '' },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'Hello! How can I help?' },
    ])
    expect(prompt).not.toContain('internal instruction')
    expect(prompt).toContain('User: hi')
    expect(prompt).toContain('Assistant: Hello! How can I help?')
  })
})


describe('title prompt verified context consumer', () => {
  const transcript = [{ id: 'message-a', role: 'user' as const, content: 'Bitte hilf mir mit der Buchhaltung.' }]
  const storedTitle = transcript[0].content

  function titleQuery(write = false) {
    const where = vi.fn()
    const query = {
      select: vi.fn().mockReturnThis(),
      set: vi.fn().mockReturnThis(),
      where: where.mockReturnThis(),
      returning: vi.fn().mockReturnThis(),
      executeTakeFirst: async () => {
        const scope = where.mock.calls.filter(([, operation]) => operation === '=')
        const matches = (column: string, value: string) => {
          const filter = scope.find(([field]) => field === column)
          return !filter || filter[2] === value
        }
        if (matches('id', 'thread-a') && matches('tenant_id', 'tenant-a') && matches('owner_user_id', 'auth-a')) {
          return { title: write ? 'Buchhaltung organisieren' : storedTitle }
        }
      },
    }
    return query
  }

  beforeEach(() => {
    vi.clearAllMocks()
    titleRuntime.selectFrom.mockImplementation((table: string) => {
      if (table === 'chat_threads') return titleQuery()
      if (table === 'chat_turn') return {
        select: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        executeTakeFirst: async () => ({ id: 'turn-a' }),
      }
      if (table === 'chat_messages') return {
        select: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        execute: async () => transcript,
      }
      throw new Error(`Unexpected title query for ${table}`)
    })
    titleRuntime.updateTable.mockImplementation(() => titleQuery(true))
  })

  it.each([
    ['tenant-a', 'reader-a'],
    ['tenant-b', 'auth-a'],
  ])('stops before transcript access for tenant %s and user %s', async (tenantId, userId) => {
    await expect(chatThreadTitleService.generateTitle('thread-a', tenantId, userId))
      .rejects.toMatchObject({ statusCode: 404, code: 'NOT_FOUND' })
    expect(titleRuntime.selectFrom.mock.calls).toEqual([['chat_threads']])
    expect(titleRuntime.resolve).not.toHaveBeenCalled()
    expect(titleRuntime.completion).not.toHaveBeenCalled()
    expect(titleRuntime.updateTable).not.toHaveBeenCalled()
  })

  it('uses the authenticated actor and same context in one existing title completion', async () => {
    vi.useFakeTimers()
    try {
      titleRuntime.context.mockResolvedValue({ user_language: { primary_language: 'de', ui_locale: 'en' }, temporal_context: { time_zone: 'Europe/Vienna', source: 'settings' }, workspace_identity_block: '<workspace_identity>verified title owner</workspace_identity>' })
      titleRuntime.resolve.mockResolvedValue({ execution: { provider: 'openai', provider_name: 'qwen', model: 'configured-title-model' }, metadata: { runtime_key: 'chat.title' } })
      const { testResolvedProfile } = await import('../../ai-runtime/testHelpers')
      const main = testResolvedProfile({ model: 'configured-title-model', thinking_enabled: true,
        reasoning_enabled: true, reasoning_effort: 'max', thinking_config: { thinking_budget: 262144 } })
      titleRuntime.profile.mockResolvedValue(main)
      titleRuntime.owner.mockResolvedValue({ ownerPrefix: '', sourceMessage: 'Bitte hilf mir mit der Buchhaltung.', sourceRef: 'context_block:owner-a', sourceMessageId: 'message-a' })
      titleRuntime.create.mockResolvedValue({ chatCompletionWithTools: titleRuntime.completion })
      titleRuntime.completion.mockResolvedValue({ content: 'Buchhaltung organisieren' })
      const title = await chatThreadTitleService.generateTitle('thread-a', 'tenant-a', 'auth-a')
      expect(title).toEqual({ title: 'Buchhaltung organisieren', updated: true })
      expect(titleRuntime.updateTable).toHaveBeenCalledOnce()
      expect(titleRuntime.updateTable).toHaveBeenCalledWith('chat_threads')
      const write = titleRuntime.updateTable.mock.results[0].value
      expect(write.where).toHaveBeenCalledWith('id', '=', 'thread-a')
      expect(write.where).toHaveBeenCalledWith('tenant_id', '=', 'tenant-a')
      expect(write.where).toHaveBeenCalledWith('owner_user_id', '=', 'auth-a')
      expect(titleRuntime.context).toHaveBeenCalledWith(expect.anything(), { tenantId: 'tenant-a', userId: 'auth-a' })
      expect(titleRuntime.completion).toHaveBeenCalledTimes(1)
      const config = titleRuntime.create.mock.calls[0][0]
      titleRuntime.owner.mockRejectedValueOnce(new Error('SOURCE_TURN_OWNER_PROMPT_UNAVAILABLE'))
      await expect(config.recheckSource()).rejects.toThrow('SOURCE_TURN_OWNER_PROMPT_UNAVAILABLE')
      // The stored setting reaches the call unchanged, thinking included; only the length is fixed.
      expect(config.runtimeOptions.resolvedProfile).toBe(main)
      expect(config.maxTokens).toBe(40)
      expect(config.providerThinkingMode).toBeUndefined() // No false required-tool warning.
      const sent = titleRuntime.completion.mock.calls[0][0]
      expect(sent.tools).toEqual([])
      const body = JSON.parse(sent.messages[0].content)
      expect(body.fresh_request).toBe(storedTitle)
      expect(body.turn_context).toMatchObject({
        user_language: { primary_language: 'de', ui_locale: 'en' },
        temporal_context: { time_zone: 'Europe/Vienna', source: 'settings' },
        workspace_identity_block: '<workspace_identity>verified title owner</workspace_identity>',
      })
      expect(body.title_task).toBe(buildTitlePrompt(transcript))
    } finally { vi.clearAllTimers(); vi.useRealTimers() }
  })

  type Row = Record<string, unknown>
  const row = (id: string, role: string, content: string, overrides: Row = {}): Row => ({ id, thread_id: 'thread-a', role,
    content, semantic_type: 'plain', ai_context_enabled: true, deleted_at: null, superseded_by_message_id: null, ...overrides })

  /** One `where` of a message query as a test on a row. A filter this cannot read fails the test instead of passing rows. */
  function rowFilter([column, operation, value]: unknown[]): (item: Row) => boolean {
    if (column === 'READABLE_BY_CHAT') {
      return item => item.ai_context_enabled === true && item.deleted_at === null && item.superseded_by_message_id === null
    }
    if (typeof column !== 'string') {
      const text = (column as RawBuilder<boolean>).toOperationNode().sqlFragments.join('?')
      const excluded = /^chat_messages\.semantic_type IS DISTINCT FROM '(\w+)'$/.exec(text)
      if (excluded) return item => item.semantic_type !== excluded[1]
      throw new Error(`Unread title filter: ${text}`)
    }
    if (operation === '=' || operation === 'is') return item => item[column] === value
    // A subquery instead of a list names the owned thread; ownership has its own test above.
    if (operation === 'in') return item => !Array.isArray(value) || value.includes(item[column])
    throw new Error(`Unread title filter: ${column} ${String(operation)}`)
  }

  function useMessageRows(rows: Row[]) {
    const others = titleRuntime.selectFrom.getMockImplementation()!
    titleRuntime.selectFrom.mockImplementation((table: string) => {
      if (table !== 'chat_messages') return others(table)
      const filters: ((item: Row) => boolean)[] = []
      const query: Record<string, unknown> = {
        where: (...filter: unknown[]) => { filters.push(rowFilter(filter)); return query },
        execute: async () => rows.filter(item => filters.every(matches => matches(item))),
      }
      for (const name of ['select', 'orderBy', 'limit']) query[name] = () => query
      return query
    })
  }

  async function useTitleModel(sourceMessageId: string) {
    const { testResolvedProfile } = await import('../../ai-runtime/testHelpers')
    titleRuntime.context.mockResolvedValue({ user_language: {}, temporal_context: {}, workspace_identity_block: '' })
    titleRuntime.resolve.mockResolvedValue({ execution: { provider: 'openai', provider_name: 'qwen', model: 'm' }, metadata: { runtime_key: 'chat.title' } })
    titleRuntime.profile.mockResolvedValue(testResolvedProfile({ model: 'm' }))
    titleRuntime.owner.mockResolvedValue({ ownerPrefix: '', sourceMessage: storedTitle, sourceRef: 'context_block:owner-a', sourceMessageId })
    titleRuntime.create.mockResolvedValue({ chatCompletionWithTools: titleRuntime.completion })
    titleRuntime.completion.mockResolvedValue({ content: 'Buchhaltung organisieren' })
  }

  it('sends a model no message that is hidden from SARA, and none that is hidden before a repeat', async () => {
    const rows = [row('message-a', 'user', storedTitle), row('message-b', 'assistant', 'TEST hidden', { ai_context_enabled: false }), row('message-c', 'user', 'TEST open')]
    useMessageRows(rows)
    await useTitleModel('message-c')
    await chatThreadTitleService.generateTitle('thread-a', 'tenant-a', 'auth-a')
    const sent = JSON.stringify(titleRuntime.completion.mock.calls[0][0])
    expect(sent).toContain('TEST open')
    expect(sent).not.toContain('TEST hidden')

    const { recheckSource } = titleRuntime.create.mock.calls[0][0]
    await expect(recheckSource()).resolves.toBeUndefined()
    rows[2]!.ai_context_enabled = false
    await expect(recheckSource()).rejects.toThrow('CHAT_SOURCE_WITHDRAWN')

    // Nothing left to read: no model is asked and the title stays.
    rows[0]!.ai_context_enabled = false
    titleRuntime.completion.mockClear()
    expect(await chatThreadTitleService.generateTitle('thread-a', 'tenant-a', 'auth-a')).toEqual({ title: storedTitle, updated: false })
    expect(titleRuntime.completion).not.toHaveBeenCalled()
  })

  it('sends a model no failure notice as part of the exchange', async () => {
    useMessageRows([
      row('message-a', 'user', storedTitle),
      row('message-b', 'assistant', 'TEST failure notice', { semantic_type: 'error_notice' }),
      row('message-c', 'assistant', 'TEST answer'),
      row('message-d', 'user', 'TEST open'),
    ])
    await useTitleModel('message-d')
    await chatThreadTitleService.generateTitle('thread-a', 'tenant-a', 'auth-a')
    const sent = JSON.stringify(titleRuntime.completion.mock.calls[0][0])
    expect(sent).toContain('TEST answer')
    expect(sent).toContain('TEST open')
    expect(sent).not.toContain('TEST failure notice')
  })
})
