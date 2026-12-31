import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, readFile: vi.fn(fs.readFile) }
})

describe('LOGOLYTICS_ROOT', () => {
  let directory: string
  let traces: string

  beforeEach(async () => {
    vi.resetModules()
    vi.stubEnv('SARA_RUNTIME_ENVIRONMENT', 'demo')
    vi.stubEnv('SARA_PROCESS_NAME', 'sara-core-demo')
    directory = await mkdtemp(join(tmpdir(), 'sara-logolytics-'))
    traces = join(directory, 'traces')
    await mkdir(traces)
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    vi.mocked(readFile).mockReset()
    await rm(directory, { recursive: true, force: true })
  })

  it.each([undefined, 'relative/traces'])('does not capture with root %s', async (root) => {
    vi.stubEnv('LOGOLYTICS_ROOT', root)
    // Keep a regression to the implicit Demo root from touching the live capture.
    vi.mocked(readFile).mockRejectedValueOnce(Object.assign(new Error('Missing capture'), { code: 'ENOENT' }))
    const {
      beginLogolyticsQuery, beginLogolyticsSpan, captureLogolytics, timeLogolytics,
    } = await import('./logolytics')

    const result = await captureLogolytics('chat', {}, 'request', async () => {
      expect(beginLogolyticsSpan('work')).toBeUndefined()
      expect(beginLogolyticsQuery(['SELECT 1'])).toBeUndefined()
      return timeLogolytics('timed', async (end) => {
        end()
        return 'completed'
      })
    })

    expect(result).toBe('completed')
    expect(readFile).not.toHaveBeenCalled()
    expect(await readdir(traces)).toEqual([])
  })

  it('reports a missing capture file once at start', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    vi.mocked(readFile).mockImplementation(fs.readFile)
    vi.stubEnv('LOGOLYTICS_ROOT', directory)
    const { captureLogolytics } = await import('./logolytics')
    await captureLogolytics('chat', {}, 'request', async () => {})
    await captureLogolytics('chat', {}, 'request', async () => {})
    await vi.waitFor(() => expect(warn).toHaveBeenCalled())
    expect(warn.mock.calls).toEqual([['[Logolytics]', { event: 'no_capture_file_at_start', root: directory }]])
    warn.mockRestore()
  })

  it('exports one trace file under the configured absolute root', async () => {
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    vi.mocked(readFile).mockImplementation(fs.readFile)
    vi.stubEnv('LOGOLYTICS_ROOT', directory)
    const captures = join(directory, 'captures')
    await mkdir(captures)
    await writeFile(join(captures, 'active.json'), JSON.stringify({
      schemaVersion: 1,
      captureId: '00000000-0000-4000-8000-000000000001',
      scope: 'chat',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      selector: {},
    }))
    const {
      beginLogolyticsQuery, beginLogolyticsSpan, captureLogolytics, timeLogolytics,
    } = await import('./logolytics')

    await captureLogolytics('chat', {}, 'request', async () => {
      await timeLogolytics('timed', async () => {})
      beginLogolyticsSpan('work')?.()
      beginLogolyticsQuery(['SELECT 1'])?.(undefined)
    })

    await vi.waitFor(async () => {
      const files = await readdir(traces)
      expect(files).toEqual([expect.stringMatching(
        new RegExp(`^\\d{4}-\\d{2}-\\d{2}-${process.pid}-[a-f0-9]{16}-0\\.active\\.jsonl$`),
      )])
      const contents = await readFile(join(traces, files[0]), 'utf8')
      const { resourceSpans } = JSON.parse(contents)
      const spans = resourceSpans[0].scopeSpans[0].spans
      expect(spans.map((span: { name: string }) => span.name)).toEqual([
        'timed', 'work', 'sara.db.query', 'request',
      ])
    })
  })
})

describe('chat turn worker diagnostics', () => {
  let directory: string

  beforeEach(async () => {
    vi.resetModules()
    vi.stubEnv('SARA_RUNTIME_ENVIRONMENT', 'demo')
    vi.stubEnv('SARA_PROCESS_NAME', 'sara-core-demo')
    directory = await mkdtemp(join(tmpdir(), 'sara-logolytics-diagnostics-'))
    vi.stubEnv('LOGOLYTICS_ROOT', directory)
    const actualFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    vi.mocked(readFile).mockImplementation(actualFs.readFile)
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    vi.mocked(readFile).mockReset()
    await rm(directory, { recursive: true, force: true })
  })

  async function readWorkerPart(turnId: string) {
    const workerDirectory = join(directory, 'chat-turn-parts', turnId)
    const files = await readdir(workerDirectory)
    const worker = files.find(name => name.startsWith('worker-') && name.endsWith('.json'))
    expect(worker).toBeDefined()
    return JSON.parse(await readFile(join(workerDirectory, worker!), 'utf8'))
  }

  const summarizeInput = (turnId: string) => ({
    turnId,
    tenantId: '00000000-0000-4000-8000-000000000001',
    workerBuild: 'test-build',
    claimReceivedAtMs: 1700000000000,
    queueMs: 4,
  })

  it('joins a completed answer to its own client clock only through the canonical admission key', async () => {
    const build = 'd'.repeat(40)
    vi.stubEnv('BUILD_COMMIT', build)
    const { completedBrowserTiming } = await import('../services/read-adapters/chatRunSummary')
    const { resolveChatMessageIdempotencyKey } = await import('../services/chat/ChatAdmissionService')
    const ids = (n: number) => '00000000-0000-4000-8000-00000000000' + n
    const input = { tenantId: ids(1), threadId: ids(2), userId: ids(3) }
    const turn = ids(4), client = ids(5), ms = 1024
    const requestKey = resolveChatMessageIdempotencyKey({ ...input, headerValue: client, fallbackTraceId: '' })
    const dir = join(directory, 'chat-turn-parts', turn)
    await mkdir(dir, { recursive: true })
    const both = { schemaVersion: 1, tenantId: input.tenantId, turnId: turn, browser: { firstTextRenderedMs: ms } }
    await writeFile(join(dir, 'browser-' + input.userId + '.json'), JSON.stringify({ ...both,
      userId: input.userId, messageRequestKey: client }))
    const worker = JSON.stringify({ ...both, workerBuild: build, jobKind: 'chat', firstTextTimings: {},
      diagnostics: { terminal: { status: 'completed' } } })
    await writeFile(join(dir, 'worker-1.json'), worker)
    expect(await completedBrowserTiming(input, { turn, build, requestKey })).toBe(ms)
    for (const invalid of [client, requestKey.replace('chat-message-create', 'unknown'),
      ...[1,2,3,5].map(n => requestKey.replace(ids(n), ids(6)))])
      expect(await completedBrowserTiming(input, { turn, build, requestKey: invalid })).toBeNull()
    await writeFile(join(dir, 'worker-2.json'), worker)
    expect(await completedBrowserTiming(input, { turn, build, requestKey })).toBeNull()
  })

  it('writes per-memory-pass database hold totals and imports through the worker module cycle', async () => {
    const { summarizeLogolyticsMemoryPass } = await import('./logolytics')
    const turnId = '00000000-0000-4000-8000-000000000121'
    const preparedJobId = '00000000-0000-4000-8000-000000000122'
    await summarizeLogolyticsMemoryPass({ tenantId: '00000000-0000-4000-8000-000000000001', preparedJobId,
      workerBuild: 'test-build' }, async bind => {
      bind({ turnId, purpose: 'automatic', queuedAt: new Date().toISOString() })
      return { completed: true, metrics: {} }
    })
    const parts = await readdir(join(directory, 'chat-turn-parts', turnId))
    const name = parts.find(file => file.startsWith(`memory-pass-${preparedJobId}-`) && file.endsWith('.json'))
    expect(name).toBeDefined()
    const part = JSON.parse(await readFile(join(directory, 'chat-turn-parts', turnId, name!), 'utf8'))
    expect(part.databaseHolds).toEqual({ checkoutCount: 0, totalHoldMs: 0, heldWallMs: 0, longestHoldMs: 0, openAtEnd: 0 })
  })

  it('writes safe provider, tool and validation diagnostics into the worker JSON', async () => {
    const {
      beginLogolyticsProviderCall, recordLogolyticsToolCall, recordLogolyticsValidationSuccess,
      summarizeLogolyticsChatTurn,
    } = await import('./logolytics')
    const turnId = '00000000-0000-4000-8000-000000000101'
    await summarizeLogolyticsChatTurn(summarizeInput(turnId), async () => {
      const provider = beginLogolyticsProviderCall({
        workload: 'canonical_agent.chat', provider: 'tokenplan', model: 'deepseek-v4.1-flash-1214',
      })
      await Promise.resolve()
      provider.firstChunk()
      provider.firstContent()
      provider.finish({
        status: 'succeeded',
        usage: { inputTokens: 120, cachedInputTokens: 40, outputTokens: 30, reasoningTokens: 10 },
      })
      recordLogolyticsToolCall({
        stepIndex: 1, stepId: 'step-1', toolCallId: 'call_1', tool: 'code.run',
        startedAt: performance.now() - 4, endedAt: performance.now(), latencyMs: 4,
        status: 'success', errorCode: null, resultBytes: 321, coverage: 'partial', hasMore: true,
        result: 'SECRET_TOOL_RESULT', arguments: { secret: 'SECRET_TOOL_ARGUMENTS' },
      } as never)
      recordLogolyticsValidationSuccess()
      return 'ok'
    })

    const part = await readWorkerPart(turnId)
    expect(part.diagnostics.schemaVersion).toBe(1)
    expect(part.diagnostics.providerCalls).toHaveLength(1)
    const [call] = part.diagnostics.providerCalls
    expect(call).toMatchObject({
      sequence: 1, workload: 'canonical_agent.chat', provider: 'tokenplan',
      model: 'deepseek-v4.1-flash-1214', status: 'succeeded', errorCode: null,
      inputTokens: 120, cachedInputTokens: 40, outputTokens: 30, reasoningTokens: 10,
    })
    expect(call.startedAtUs).toBeGreaterThanOrEqual(0)
    expect(call.endedAtUs).toBeGreaterThanOrEqual(call.startedAtUs)
    expect(call.firstChunkUs).toBeGreaterThanOrEqual(call.startedAtUs)
    expect(call.firstContentUs).toBeGreaterThanOrEqual(call.firstChunkUs)
    expect(part.diagnostics.toolCalls).toEqual([expect.objectContaining({
      stepIndex: 1, stepId: 'step-1', toolCallId: 'call_1', tool: 'code.run',
      status: 'success', errorCode: null, resultBytes: 321, coverage: 'partial', hasMore: true, latencyMs: 4,
    })])
    expect(part.diagnostics.validation).toEqual({ ok: true, errorCode: null, errorPath: null })
    expect(part.diagnostics.terminal).toEqual({ status: 'completed', reason: null })
    const marks = part.timeline.marks.map((mark: { name: string }) => mark.name)
    expect(marks).toContain('firstProviderChunk')
    expect(marks).toContain('firstContent')
    const serialized = JSON.stringify(part)
    expect(serialized).not.toContain('SECRET_TOOL_RESULT')
    expect(serialized).not.toContain('SECRET_TOOL_ARGUMENTS')
  })

  it('records every provider attempt separately: 36 Jev calls and retry statuses', async () => {
    const { beginLogolyticsProviderCall, summarizeLogolyticsChatTurn } = await import('./logolytics')
    const turnId = '00000000-0000-4000-8000-000000000102'
    await summarizeLogolyticsChatTurn(summarizeInput(turnId), async () => {
      for (let index = 0; index < 36; index += 1) {
        const call = beginLogolyticsProviderCall({
          workload: 'chat.tool_intent_normalizer', provider: 'typesafe', model: 'jev-latest',
        })
        call.finish({ status: 'succeeded', usage: { inputTokens: 100 + index, outputTokens: 5 } })
      }
      const failed = beginLogolyticsProviderCall({
        workload: 'canonical_agent.chat', provider: 'tokenplan', model: 'deepseek-v4.1-flash-1214',
      })
      failed.finish({ status: 'failed', errorCode: 'PROVIDER_HTTP_ERROR' })
      const retry = beginLogolyticsProviderCall({
        workload: 'canonical_agent.chat', provider: 'tokenplan', model: 'deepseek-v4.1-flash-1214',
      })
      retry.finish({ status: 'succeeded', usage: { inputTokens: 10, outputTokens: 5 } })
    })

    const part = await readWorkerPart(turnId)
    const providerCalls = part.diagnostics.providerCalls
    expect(providerCalls).toHaveLength(38)
    expect(providerCalls.slice(0, 36).every((call: {
      workload: string; provider: string; status: string; sequence: number
    }, index: number) => call.workload === 'chat.tool_intent_normalizer' &&
      call.provider === 'typesafe' && call.status === 'succeeded' && call.sequence === index + 1)).toBe(true)
    expect(providerCalls.map((call: { sequence: number }) => call.sequence))
      .toEqual(Array.from({ length: 38 }, (_, index) => index + 1))
    expect(providerCalls[36]).toMatchObject({ status: 'failed', errorCode: 'PROVIDER_HTTP_ERROR' })
    expect(providerCalls[37]).toMatchObject({
      status: 'succeeded', errorCode: null, inputTokens: 10, outputTokens: 5,
    })
  })

  it('records a failed terminal and safe Zod path/code without messages or values', async () => {
    const {
      beginLogolyticsProviderCall, recordLogolyticsToolCall, recordLogolyticsValidationFailure,
      summarizeLogolyticsChatTurn,
    } = await import('./logolytics')
    const turnId = '00000000-0000-4000-8000-000000000103'
    await expect(summarizeLogolyticsChatTurn(summarizeInput(turnId), async () => {
      recordLogolyticsValidationFailure({
        issues: [{
          code: 'invalid_type', path: ['content', 2, 'secret value with spaces'],
          message: 'SECRET_VALIDATION_MESSAGE', input: 'SECRET_INPUT_VALUE',
        }],
      })
      recordLogolyticsToolCall({
        stepIndex: 2, stepId: 'step-2', toolCallId: 'call_2', tool: 'workspace_read',
        status: 'error', errorCode: 'SDK_SOURCE_NOT_AUTHORIZED', resultBytes: 15, coverage: 'unknown',
        result: 'SECRET_TOOL_RESULT', arguments: { secret: 'SECRET_TOOL_ARGUMENT' },
      } as never)
      const provider = beginLogolyticsProviderCall({
        workload: 'canonical_agent.chat', provider: 'tokenplan', model: 'deepseek-v4.1-flash-1214',
      })
      provider.finish({ status: 'failed', errorCode: 'PROVIDER_HTTP_ERROR' })
      throw Object.assign(new Error('SECRET_ERROR_MESSAGE'), { code: 'AI_CALL_FAILED' })
    })).rejects.toThrow('SECRET_ERROR_MESSAGE')

    const part = await readWorkerPart(turnId)
    expect(part.diagnostics.validation).toEqual({
      ok: false, errorCode: 'invalid_type', errorPath: 'content.2.*',
    })
    expect(part.diagnostics.terminal).toEqual({ status: 'failed', reason: null })
    expect(part.diagnostics.toolCalls[0]).toMatchObject({
      status: 'error', errorCode: 'SDK_SOURCE_NOT_AUTHORIZED', coverage: 'unknown',
    })
    expect(part.diagnostics.providerCalls[0]).toMatchObject({
      status: 'failed', errorCode: 'PROVIDER_HTTP_ERROR',
    })
    const serialized = JSON.stringify(part)
    expect(serialized).not.toContain('SECRET')
    expect(serialized).not.toContain('secret value')
  })

  it('records content-free query summaries without capture, including rows, error and read identity', async () => {
    const {
      beginLogolyticsQuery, watchLogolyticsQuery, withKnowledgeRead, summarizeLogolyticsChatTurn,
    } = await import('./logolytics')
    const turnId = '00000000-0000-4000-8000-000000000104'
    await summarizeLogolyticsChatTurn(summarizeInput(turnId), async () => {
      const finish = beginLogolyticsQuery(
        ['SELECT secret_column FROM SECRET_SQL_TABLE WHERE token = $1', ['SECRET_BIND_VALUE']],
        undefined, () => 'tool.execute',
      )
      expect(finish).toBeDefined()
      finish?.(undefined, { rows: [{ content: 'SECRET_ROW_CONTENT' }], rowCount: 8 })

      const client = {
        query: async () => { throw new Error('SECRET_QUERY_ERROR') },
      }
      watchLogolyticsQuery(client, undefined, () => 'database',
        () => 'apps/core/dist/workers/cli.js:12 ChatService.getThreadById')
      await withKnowledgeRead({ readId: 'read-123', attempt: 2, page: 3, recipientId: null }, async () => {
        await expect(client.query(
          'SELECT * FROM SECRET_OTHER_TABLE WHERE id = $1', ['SECRET_BIND_VALUE'],
        )).rejects.toThrow('SECRET_QUERY_ERROR')
      })
      await Promise.resolve()
    })

    const part = await readWorkerPart(turnId)
    expect(part.diagnostics.queries).toHaveLength(2)
    const [first, second] = part.diagnostics.queries
    expect(first).toMatchObject({
      sequence: 1, operation: 'SELECT', phase: 'tool.execute', rows: 1,
      commandRowCount: 8, status: 'success',
    })
    expect(first.fingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(first.durationMs).toBeGreaterThanOrEqual(0)
    expect(second).toMatchObject({
      sequence: 2, operation: 'SELECT', phase: 'database', status: 'error',
      readId: 'read-123', readPage: 3, readAttempt: 2,
    })
    expect(second.fingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(second.site).toBe('apps/core/dist/workers/cli.js:12 ChatService.getThreadById')
    expect(first).not.toHaveProperty('site')
    expect(second).not.toHaveProperty('rows')
    expect(second).not.toHaveProperty('commandRowCount')
    expect(second.fingerprint).not.toBe(first.fingerprint)
    const serialized = JSON.stringify(part)
    expect(serialized).not.toContain('SECRET_SQL_TABLE')
    expect(serialized).not.toContain('SECRET_OTHER_TABLE')
    expect(serialized).not.toContain('SECRET_BIND_VALUE')
    expect(serialized).not.toContain('SECRET_ROW_CONTENT')
    expect(serialized).not.toContain('SECRET_QUERY_ERROR')
    expect(serialized).not.toContain('secret_column')
    expect(serialized).not.toContain('SELECT secret_column')
  })

  it('tracks overlapping steps once and binds SQL to the read that started it', async () => {
    const { beginLogolyticsQuery, beginLogolyticsTurnPhase, currentChatRead, withChatRead,
      withChatPackageRead, summarizeLogolyticsChatTurn } = await import('./logolytics')
    const turnId = '00000000-0000-4000-8000-000000000125'
    await summarizeLogolyticsChatTurn(summarizeInput(turnId), async () => {
      const first = beginLogolyticsTurnPhase('tools')!
      const a = withChatRead({ readId: 'step-a', page: 2, attempt: 1 }, () =>
        withChatPackageRead(() => beginLogolyticsQuery(['SELECT 1'])!))
      const second = beginLogolyticsTurnPhase('tools')!
      await withChatRead({ readId: 'step-b.1', page: 1, attempt: 2 }, async () => {
        await Promise.resolve()
        const b = beginLogolyticsQuery(['SELECT 2'])!
        a(undefined, { rows: [] })
        first()
        b(new Error('synthetic failure'))
      })
      expect(currentChatRead()).toBeUndefined()
      second()
      beginLogolyticsQuery(['SELECT 3'])!(undefined, { rows: [] })
    })
    const part = await readWorkerPart(turnId)
    expect(part.diagnostics.queries).toMatchObject([
      { readId: 'step-a', readPage: 2, readAttempt: 1, status: 'success' },
      { readId: 'step-b.1', readPage: 1, readAttempt: 2, status: 'error' },
      { status: 'success' },
    ])
    expect(part.diagnostics.queries[2]).not.toHaveProperty('readId')
    const spans = part.timeline.operations.filter(([name]: [string]) => name === 'tools')
    expect(spans).toHaveLength(2)
    expect(part.timings.activeMs.tools).toBeGreaterThan(0)
    expect(part.timings.activeMs.tools).toBeCloseTo((spans[1][2] - spans[0][1]) / 1000, 2)
  })

  it('retains the full Hot query volume and every settled provider and tool call', async () => {
    const { beginLogolyticsQuery, beginLogolyticsProviderCall, recordLogolyticsToolCall,
      summarizeLogolyticsChatTurn } = await import('./logolytics')
    const turnId = '00000000-0000-4000-8000-000000000105'
    await summarizeLogolyticsChatTurn(summarizeInput(turnId), async () => {
      for (let index = 0; index < 7119; index += 1) {
        beginLogolyticsQuery(['SELECT 1'])?.(undefined, { rows: [], rowCount: 0 })
      }
      for (let index = 0; index < 513; index += 1) {
        beginLogolyticsProviderCall({}).finish({ status: 'succeeded' })
        recordLogolyticsToolCall({ stepIndex: index, status: 'success' })
      }
    })
    const { diagnostics } = await readWorkerPart(turnId)
    expect(diagnostics.queries).toHaveLength(7119)
    expect(diagnostics.queries[0].sequence).toBe(1)
    expect(diagnostics.queries[7118].sequence).toBe(7119)
    expect(diagnostics.providerCalls).toHaveLength(513)
    expect(diagnostics.toolCalls).toHaveLength(513)
    expect(diagnostics).toMatchObject({ queriesOmitted: 0, providerCallsOmitted: 0, toolCallsOmitted: 0 })
  })

  it.each([['failed', 'failed'], ['cancelled', 'interrupted'], ['timeout', 'timeout'],
    ['completed', 'completed']])('records a resolved %s result and leaves it intact', async (status, expected) => {
    const { summarizeLogolyticsChatTurn, beginLogolyticsProviderCall, beginLogolyticsQuery } = await import('./logolytics')
    const turnId = '00000000-0000-4000-8000-000000000107'
    const result = { status, resultText: 'SECRET_RESULT' }
    expect(await summarizeLogolyticsChatTurn(summarizeInput(turnId), async () => {
      beginLogolyticsProviderCall({})
      beginLogolyticsQuery(['SELECT 1'])
      return result
    })).toBe(result)
    const { diagnostics } = await readWorkerPart(turnId)
    expect(diagnostics.terminal).toEqual({ status: expected, reason: null })
    expect(diagnostics).toMatchObject({ queriesOmitted: 1, providerCallsOmitted: 1 })
    expect(JSON.stringify(diagnostics)).not.toContain('SECRET_RESULT')
  })

  it('does not double-record a query when capture and read context are active', async () => {
    const {
      beginLogolyticsQuery, captureLogolytics, withKnowledgeRead, summarizeLogolyticsChatTurn,
    } = await import('./logolytics')
    const captures = join(directory, 'captures')
    await mkdir(captures, { recursive: true })
    await writeFile(join(captures, 'active.json'), JSON.stringify({
      schemaVersion: 1,
      captureId: '00000000-0000-4000-8000-000000000002',
      scope: 'chat',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      selector: {},
    }))
    const turnId = '00000000-0000-4000-8000-000000000106'
    await summarizeLogolyticsChatTurn(summarizeInput(turnId), async () => {
      await captureLogolytics('chat', {}, 'request', async () => {
        await withKnowledgeRead({ readId: 'read-1', attempt: 1, page: 1, recipientId: null }, async () => {
          const finish = beginLogolyticsQuery(['SELECT 1'])
          expect(finish).toBeDefined()
          finish?.(undefined, { rows: [], rowCount: 0 })
        })
      })
    })

    const part = await readWorkerPart(turnId)
    expect(part.diagnostics.queries).toEqual([expect.objectContaining({
      sequence: 1, operation: 'SELECT', status: 'success',
      readId: 'read-1', readPage: 1, readAttempt: 1,
    })])
  })
})
