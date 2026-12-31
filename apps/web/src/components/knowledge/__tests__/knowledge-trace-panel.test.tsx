import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import {
  KnowledgeTraceApiError,
  type KnowledgeTraceListResult,
  type KnowledgeTraceProjection,
} from '@/lib/api/knowledge-traces'
import { KnowledgeTracePanel } from '../KnowledgeTracePanel'

/**
 * G3b (redacted trace inspection, rendered) and the web half of G6.
 *
 * The panel is the only place a user meets the retrieval trace, so it is also the place where a
 * 403 has to read as an answer rather than as a fault.
 */

function trace(overrides: Partial<KnowledgeTraceProjection> = {}): KnowledgeTraceProjection {
  return {
    schema: 'sara.knowledge-retrieval-trace-product-projection.v1',
    trace_ref: `retrieval_trace:sha256:${'a'.repeat(64)}`,
    created_at: '2026-09-06T04:00:00.000Z',
    consumer_classification: 'chat',
    query_fingerprint: null,
    query_fingerprint_status: 'unavailable_legacy_trace',
    stages: {
      lexical: { status: 'available', result_count: 12 },
      vector: { status: 'available', result_count: 8 },
      fused: { status: 'empty', result_count: 0 },
      selected: { status: 'available', result_count: 3 },
    },
    selected_count: 3,
    token_estimate: 1234,
    coverage: {
      status: 'complete',
      total_stage_count: 4,
      available_stage_count: 4,
      populated_stage_count: 3,
      limitations: [],
    },
    errors: { count: 0, codes: [] },
    ...overrides,
  }
}

function listResult(overrides: Partial<KnowledgeTraceListResult> = {}): KnowledgeTraceListResult {
  return {
    schema: 'sara.knowledge-retrieval-trace-product-projection-list.v1',
    traces: [trace()],
    returned_count: 1,
    requested_limit: 5,
    truncated: false,
    continuation_ref: null,
    ...overrides,
  }
}

describe('AU5 C13-b1 redacted trace panel', () => {
  it('renders each stage with its human name, status and count', async () => {
    render(<KnowledgeTracePanel loadTraces={async () => listResult()} />)

    const row = await screen.findByTestId('knowledge-trace-row')
    expect(row).toHaveTextContent('Keyword search')
    expect(row).toHaveTextContent('Meaning search')
    expect(row).toHaveTextContent('Merged ranking')
    expect(row).toHaveTextContent('Handed to the model')
    expect(screen.getByTestId('knowledge-trace-stage-lexical')).toHaveTextContent('12 · ran')
    expect(screen.getByTestId('knowledge-trace-stage-fused')).toHaveTextContent(
      '0 · ran, returned nothing'
    )
    expect(row).toHaveTextContent('3 records reached the model')
    expect(row).toHaveTextContent('about 1234 tokens')
    expect(row).toHaveTextContent('All four stages recorded')
    expect(row).toHaveTextContent('Chat')
  })

  it('says out loud that the query itself is never stored', async () => {
    render(<KnowledgeTracePanel loadTraces={async () => listResult()} />)
    expect(await screen.findByTestId('knowledge-trace-fingerprint')).toHaveTextContent(
      'The query itself is never stored here (unavailable_legacy_trace).'
    )
  })

  it('renders coverage limitations and projection errors instead of dropping them', async () => {
    render(
      <KnowledgeTracePanel
        loadTraces={async () =>
          listResult({
            traces: [
              trace({
                stages: {
                  lexical: { status: 'available', result_count: 4 },
                  vector: { status: 'unavailable', result_count: 0 },
                  fused: { status: 'invalid', result_count: 0 },
                  selected: { status: 'available', result_count: 1 },
                },
                coverage: {
                  status: 'partial',
                  total_stage_count: 4,
                  available_stage_count: 3,
                  populated_stage_count: 2,
                  limitations: ['vector_results_unavailable', 'fused_results_invalid'],
                },
                errors: { count: 1, codes: ['fused_results_invalid'] },
              }),
            ],
          })
        }
      />
    )

    expect(await screen.findByTestId('knowledge-trace-limitations')).toHaveTextContent(
      'vector_results_unavailable, fused_results_invalid'
    )
    expect(screen.getByTestId('knowledge-trace-errors')).toHaveTextContent(
      '1 projection problem: fused_results_invalid'
    )
    expect(screen.getByTestId('knowledge-trace-stage-vector')).toHaveTextContent('not recorded')
    expect(screen.getByTestId('knowledge-trace-stage-fused')).toHaveTextContent(
      'recorded unreadably'
    )
  })

  it('never renders a stored payload field, whatever the projection carries', async () => {
    render(<KnowledgeTracePanel loadTraces={async () => listResult()} />)
    await screen.findByTestId('knowledge-trace-row')

    const rendered = (document.body.textContent ?? '').toLowerCase()
    for (const forbidden of [
      'intent_json',
      'plan_json',
      'result_json',
      'error_json',
      'query_text',
    ]) {
      expect(rendered).not.toContain(forbidden)
    }
  })

  it('names a member 403 as blocked, says who may see it, and offers no retry', async () => {
    render(
      <KnowledgeTracePanel
        loadTraces={async () => {
          throw new KnowledgeTraceApiError(
            'Workspace capability required',
            'WORKSPACE_CAPABILITY_REQUIRED',
            403,
            'blocked'
          )
        }}
      />
    )

    const state = await screen.findByTestId('knowledge-trace-state')
    expect(state).toHaveAttribute('data-state', 'blocked')
    expect(state).toHaveTextContent('workspace managers and platform admins only')
    expect(state).toHaveTextContent('WORKSPACE_CAPABILITY_REQUIRED')
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
    // The panel itself is still on the page: the section is answered, not removed.
    expect(screen.getByTestId('knowledge-trace-panel')).toBeInTheDocument()
  })

  it('separates an empty workspace from a route that is not wired here', async () => {
    const { unmount } = render(
      <KnowledgeTracePanel loadTraces={async () => listResult({ traces: [], returned_count: 0 })} />
    )
    const empty = await screen.findByTestId('knowledge-trace-state')
    expect(empty).toHaveAttribute('data-state', 'empty')
    expect(empty).toHaveTextContent('The surface is wired and reachable')
    unmount()

    render(
      <KnowledgeTracePanel
        loadTraces={async () => {
          throw new KnowledgeTraceApiError('Not Found', 'NOT_FOUND', 404, 'not_wired')
        }}
      />
    )
    const notWired = await screen.findByTestId('knowledge-trace-state')
    expect(notWired).toHaveAttribute('data-state', 'not_wired')
    expect(notWired).toHaveTextContent('not switched on in this deployment')
  })

  it('shows a failure with a retry that recovers the section', async () => {
    const user = userEvent.setup()
    const loadTraces = vi
      .fn<Parameters<typeof listResultLoader>, ReturnType<typeof listResultLoader>>()
      .mockRejectedValueOnce(
        new KnowledgeTraceApiError('Upstream failed', 'KNOWLEDGE_TRACE_READ_FAILED', 503, 'failed')
      )
      .mockResolvedValue(listResult())

    render(<KnowledgeTracePanel loadTraces={loadTraces} />)

    const failed = await screen.findByTestId('knowledge-trace-state')
    expect(failed).toHaveAttribute('data-state', 'failed')
    expect(failed).toHaveTextContent('Upstream failed')

    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByTestId('knowledge-trace-row')).toBeInTheDocument()
    expect(loadTraces).toHaveBeenCalledTimes(2)
  })

  it('discloses a bounded page and pages on rather than truncating in silence', async () => {
    const user = userEvent.setup()
    const loadTraces = vi
      .fn<Parameters<typeof listResultLoader>, ReturnType<typeof listResultLoader>>()
      .mockResolvedValueOnce(
        listResult({ truncated: true, continuation_ref: '2026-09-06T03:00:00.000Z' })
      )
      .mockResolvedValueOnce(
        listResult({
          traces: [trace({ trace_ref: `retrieval_trace:sha256:${'b'.repeat(64)}` })],
          truncated: false,
          continuation_ref: null,
        })
      )

    render(<KnowledgeTracePanel loadTraces={loadTraces} />)

    expect(await screen.findByTestId('knowledge-trace-truncation')).toHaveTextContent(
      'Older traces are bounded from this view.'
    )
    await user.click(screen.getByRole('button', { name: 'Load older traces' }))
    expect(await screen.findAllByTestId('knowledge-trace-row')).toHaveLength(2)
    expect(loadTraces).toHaveBeenLastCalledWith({
      limit: 5,
      before: '2026-09-06T03:00:00.000Z',
    })
  })

  it('shows a loading state before the first answer', async () => {
    render(<KnowledgeTracePanel loadTraces={() => new Promise(() => undefined)} />)
    const state = await screen.findByTestId('knowledge-trace-state')
    expect(state).toHaveAttribute('data-state', 'loading')
    expect(state).toHaveTextContent('Reading the most recent retrieval traces')
  })
})

declare function listResultLoader(input?: {
  limit?: number
  before?: string
  signal?: AbortSignal
}): Promise<KnowledgeTraceListResult>
