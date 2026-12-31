import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import settings from '../../../messages/en/settings.json'
import chat from '../../../messages/en/chat.json'
import { proactiveApi } from '@/lib/api/proactive'
import { getAgentRuntimeTrace } from '@/lib/api/agent-runtime'
import { ProactiveRunHistory } from './ProactiveRunHistory'

vi.mock('@/lib/api/proactive', () => ({ proactiveApi: { history: vi.fn() } }))
vi.mock('@/lib/api/agent-runtime', () => ({ getAgentRuntimeTrace: vi.fn() }))
vi.mock('@/features/chat/panes/conversation/MarkdownBody', () => ({ MarkdownBody: ({ content }: { content: string }) => <div>{content}</div> }))
function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><NextIntlClientProvider locale="en" messages={{ settings, chat }} timeZone="UTC"><ProactiveRunHistory scope="tenant:user" sessionId="session" lastProcessedAt={null} /></NextIntlClientProvider></QueryClientProvider>)
}
const openSheet = () => fireEvent.click(screen.getByRole('button', { name: new RegExp(settings.proactive.historyAndDetails) }))
describe('Proactive history', () => {
  beforeEach(() => vi.resetAllMocks())
  it('reads on demand, shows one row per wake-up with its run, keeps unknown usage unavailable and follows the continuation', async () => {
    vi.mocked(proactiveApi.history).mockResolvedValueOnce({ entries: [
      { kind: 'wake', id: 'wake-1', at: '2026-11-02T12:00:00Z', value: { chat_turn_id: 'turn-1', trigger: 'manual', outcome: 'completed', created_at: '2026-11-02T12:00:00Z', processed_at: '2026-11-02T12:00:09Z', deltas: [] } },
      { kind: 'run', id: 'internal-run', at: '2026-11-02T12:00:01Z', value: { chat_turn_id: 'turn-1', started_at: '2026-11-02T12:00:01Z', finished_at: '2026-11-02T12:00:13Z', outcome: 'failed', trigger: 'manual', model: 'Model', config_revision: 3, cumulative_prompt_tokens: null, cumulative_completion_tokens: null, cost_usd: null, tools: [], error_code: 'INTERNAL' } },
    ], has_more: true, next_cursor: 'page2' }).mockResolvedValueOnce({ entries: [], has_more: false, next_cursor: null })
    mount()
    expect(proactiveApi.history).not.toHaveBeenCalled()
    openSheet()
    const row = await screen.findByTestId('proactive-history-entry')
    expect(screen.getAllByTestId('proactive-history-entry')).toHaveLength(1)
    expect(within(row).getByText('Failed')).toBeInTheDocument()
    expect(within(row).getByText('12 sec')).toBeInTheDocument()
    fireEvent.click(within(row).getByRole('button'))
    expect(screen.getAllByText('Unavailable')).toHaveLength(3)
    expect(screen.queryByText('internal-run')).not.toBeInTheDocument()
    expect(screen.queryByText('INTERNAL')).not.toBeInTheDocument()
    expect(screen.queryByText(/\$0/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: settings.proactive.loadMore }))
    await waitFor(() => expect(proactiveApi.history).toHaveBeenLastCalledWith('page2', expect.any(AbortSignal)))
  })
  it('lists a run without a wake-up as its own row and shows tools one per line', async () => {
    vi.mocked(proactiveApi.history).mockResolvedValue({ entries: [{ kind: 'run', id: 'run', at: '2026-11-02T12:00:00Z', value: { outcome: 'completed', trigger: 'message', cost_usd: 0, tools: [{ name: 'unknown_tool', count: 2 }] } }], has_more: false, next_cursor: null })
    mount()
    openSheet()
    const row = await screen.findByTestId('proactive-history-entry')
    fireEvent.click(within(row).getByRole('button'))
    expect(screen.getByText('$0.00')).toBeInTheDocument()
    expect(screen.getByText(/× 2/)).toBeInTheDocument()
  })
  it('keeps a failed memory pass out of the row result and retains all run details', async () => {
    vi.mocked(proactiveApi.history).mockResolvedValue({
      entries: [
        {
          kind: 'run',
          id: 'memory',
          at: '2026-11-02T12:01:00Z',
          value: {
            chat_turn_id: 'turn',
            model: 'Memory model',
            outcome: 'failed',
            error_code: 'INTERNAL',
            cumulative_prompt_tokens: 123,
            cost_usd: 0.0123,
          },
        },
        {
          kind: 'run',
          id: 'main',
          at: '2026-11-02T12:00:01Z',
          value: { chat_turn_id: 'turn', model: 'Main model', outcome: 'completed' },
        },
        {
          kind: 'wake',
          id: 'wake',
          at: '2026-11-02T12:00:00Z',
          value: { chat_turn_id: 'turn', outcome: 'completed' },
        },
      ],
      has_more: false,
      next_cursor: null,
    })
    mount()
    openSheet()
    const row = await screen.findByTestId('proactive-history-entry')
    expect(screen.getAllByTestId('proactive-history-entry')).toHaveLength(1)
    expect(within(row).queryByText('Failed')).not.toBeInTheDocument()
    fireEvent.click(within(row).getByRole('button'))
    expect(within(row).getByText('Main model')).toBeInTheDocument()
    expect(within(row).getByText('Memory model')).toBeInTheDocument()
    expect(within(row).getByText('Failed')).toBeInTheDocument()
    expect(within(row).getByText('123')).toBeInTheDocument()
    expect(within(row).getByText('$0.0123')).toBeInTheDocument()
  })
  it('shows the error block only when the outcome is a failure, not for a stored failure_code on a completed wake-up', async () => {
    vi.mocked(proactiveApi.history).mockResolvedValue({
      entries: [
        { kind: 'wake', id: 'ok', at: '2026-11-02T12:00:00Z', value: { chat_turn_id: 'a', outcome: 'completed', failure_code: 'assistant_reply_persisted' } },
        { kind: 'wake', id: 'bad', at: '2026-11-02T11:00:00Z', value: { chat_turn_id: 'b', outcome: 'failed', failure_code: 'INTERNAL' } },
      ],
      has_more: false,
      next_cursor: null,
    })
    mount()
    openSheet()
    const rows = await screen.findAllByTestId('proactive-history-entry')
    rows.forEach((row) => fireEvent.click(within(row).getByRole('button')))
    expect(within(rows[0]).queryByText(settings.proactive.runFailure)).not.toBeInTheDocument()
    expect(within(rows[1]).getByText(settings.proactive.runFailure)).toBeInTheDocument()
  })
  it('shows the empty notes state only after the last page, not while more pages can hold notes', async () => {
    vi.mocked(proactiveApi.history)
      .mockResolvedValueOnce({ entries: [{ kind: 'wake', id: 'w', at: '2026-11-02T12:00:00Z', value: { chat_turn_id: 'a', outcome: 'completed' } }], has_more: true, next_cursor: 'c' })
      .mockResolvedValueOnce({ entries: [{ kind: 'context', id: 'n', at: '2026-11-02T11:00:00Z', value: { content: 'Late note' } }], has_more: false, next_cursor: null })
    mount()
    openSheet()
    await screen.findByTestId('proactive-history-entry')
    fireEvent.mouseDown(screen.getByRole('tab', { name: settings.proactive.workNotes }), { button: 0 })
    expect(screen.queryByText(settings.proactive.noNotes)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: settings.proactive.loadMore }))
    expect(await screen.findByText(/Working notes ·/)).toBeInTheDocument()
    expect(screen.queryByText(settings.proactive.noNotes)).not.toBeInTheDocument()
  })
  it('loads the full working note only on explicit request', async () => {
    vi.mocked(proactiveApi.history).mockResolvedValue({ entries: [{ kind: 'context', id: 'block', at: '2026-11-02T12:00:00Z', value: { content: 'Saved excerpt', char_count: 4000, content_truncated: true } }], has_more: false, next_cursor: null })
    vi.mocked(getAgentRuntimeTrace).mockResolvedValue({ context_blocks: [{ id: 'block', content: 'Complete working note' }] })
    mount()
    openSheet()
    fireEvent.mouseDown(await screen.findByRole('tab', { name: settings.proactive.workNotes }), { button: 0 })
    fireEvent.click(await screen.findByText(/Working notes ·/))
    expect(getAgentRuntimeTrace).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Show full note (4000 characters)' }))
    await screen.findByText('Complete working note')
    expect(getAgentRuntimeTrace).toHaveBeenCalledWith('session', { contextBlockId: 'block' })
  })
})
