import { afterEach, describe, expect, it, vi } from 'vitest'
import { waitForChatDocumentPdfs } from './documentOutputReadiness'
import type { CanonicalAgentExecutorContext } from './shared'

function fixture(states: { state: string; asset_version_id: string | null }[][]) {
  const query: Record<string, any> = {}
  for (const method of ['innerJoin', 'select', 'where']) query[method] = vi.fn(() => query)
  query.execute = vi.fn()
  for (const state of states) query.execute.mockResolvedValueOnce(state)
  query.execute.mockResolvedValue(states.at(-1) ?? [])
  const progress = vi.fn()
  const throwIfStopped = vi.fn()
  const db = { selectFrom: vi.fn(() => query) }
  const ctx = { db, input: { tenantId: 'tenant', userId: 'owner', runtime: {
    sessionId: 'session', runId: 'run', chatTurnId: 'turn', throwIfStopped,
  }, progress } } as unknown as CanonicalAgentExecutorContext
  return { ctx, query, progress, throwIfStopped }
}
const pending = { state: 'pending', asset_version_id: null }
const ready = { state: 'ready', asset_version_id: 'sealed-asset' }

describe('Chat document PDF publication readiness', () => {
  afterEach(() => vi.useRealTimers())

  it('holds publication through the observed 34-second render gap and announces creation once', async () => {
    vi.useFakeTimers()
    const { ctx, query, progress } = fixture([...Array.from({ length: 34 }, () => [pending]), [ready]])
    const published = vi.fn()
    const completion = waitForChatDocumentPdfs(ctx).then(published)
    await vi.advanceTimersByTimeAsync(33_999)
    expect(published).not.toHaveBeenCalled()
    expect(progress).toHaveBeenCalledOnce()
    expect(progress).toHaveBeenCalledWith({ progressKey: 'artifact.render', label: 'PDF wird erstellt.' })
    await vi.advanceTimersByTimeAsync(1)
    await completion
    expect(published).toHaveBeenCalledOnce()
    expect(query.where.mock.calls).toEqual(expect.arrayContaining([
      ['revision.tenant_id', '=', 'tenant'], ['revision.causative_session_id', '=', 'session'],
      ['revision.causative_run_id', '=', 'run'], ['artifact.owner_user_id', '=', 'owner'],
      ['artifact.artifact_type', '=', 'document'], ['output.format', '=', 'pdf'], ['output.role', '=', 'primary'],
    ]))
  })

  it.each([{ outputs: [] }, { outputs: [ready] }])('does not delay a reply with no pending current-run PDF: %j', async ({ outputs }) => {
    const { ctx, progress } = fixture([outputs])
    await waitForChatDocumentPdfs(ctx)
    expect(progress).not.toHaveBeenCalled()
  })

  it('waits for every requested PDF and requires sealed bytes, not just a ready flag', async () => {
    vi.useFakeTimers()
    const { ctx } = fixture([[ready, { ...ready, asset_version_id: null }], [ready, pending], [ready, ready]])
    const published = vi.fn()
    const completion = waitForChatDocumentPdfs(ctx).then(published)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(published).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_000)
    await completion
    expect(published).toHaveBeenCalledOnce()
  })

  it.each(['failed', 'retired'])('never releases publication for a %s output', async state => {
    const { ctx } = fixture([[{ state, asset_version_id: null }]])
    await expect(waitForChatDocumentPdfs(ctx)).rejects.toThrow('CHAT_DOCUMENT_PDF_NOT_READY')
  })

  it('honors cancellation while rendering without publishing', async () => {
    vi.useFakeTimers()
    const { ctx, throwIfStopped } = fixture([[pending]])
    throwIfStopped.mockImplementationOnce(() => undefined).mockImplementationOnce(() => undefined)
      .mockImplementation(() => { throw new Error('STOPPED') })
    const failure = expect(waitForChatDocumentPdfs(ctx)).rejects.toThrow('STOPPED')
    await vi.advanceTimersByTimeAsync(1_000)
    await failure
  })

  it('fails closed at the existing run deadline without adding another timeout policy', async () => {
    vi.useFakeTimers()
    const { ctx } = fixture([[pending]])
    ctx.input.runtime!.deadlineAt = new Date(Date.now() + 2_000).toISOString()
    const failure = expect(waitForChatDocumentPdfs(ctx)).rejects.toThrow('runtime deadline')
    await vi.advanceTimersByTimeAsync(2_000)
    await failure
  })

  it.each(['userId', 'chatTurnId'])('does not infer missing %s authority from model input', async field => {
    const { ctx, query } = fixture([[pending]])
    if (field === 'userId') ctx.input.userId = null
    else ctx.input.runtime!.chatTurnId = null
    await waitForChatDocumentPdfs(ctx)
    expect(query.execute).not.toHaveBeenCalled()
  })
})
