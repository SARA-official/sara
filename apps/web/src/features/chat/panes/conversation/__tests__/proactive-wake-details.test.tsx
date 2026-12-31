import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import chat from '../../../../../../messages/en/chat.json'
import settings from '../../../../../../messages/en/settings.json'
import { SemanticMessage } from '../SemanticMessage'
import { useRunDetails } from '../useRunDetails'
import { presentSemanticMessage } from '../../../model/semantic-message'
import { messageView } from './test-harness'
vi.mock('../useRunDetails', () => ({ useRunDetails: vi.fn(() => ({ data: null, isFetching: false, error: null, refetch: vi.fn() })) }))

const source = '[PROACTIVE WAKE-UP — SYSTEM GENERATED]\n{"wake_id":"private-wake-id","deltas":[]}'
function mount(runId: string | null) {
  const message = messageView({ role: 'system', semanticType: runId ? 'system_notice' : 'plain', messageKey: runId ? 'chat.runtime.proactiveWake' : null, content: source, proactiveWakeRunId: runId, messageParams: { proactive_wake_id: 'wake' } })
  return render(<NextIntlClientProvider locale="en" messages={{ chat, settings }} timeZone="UTC"><SemanticMessage message={message} presentation={presentSemanticMessage(message)} onAnswerProposal={null} onOpenRun={null} /></NextIntlClientProvider>)
}
describe('Proactive wake run details', () => {
  beforeEach(() => { vi.clearAllMocks() })
  it('loads the exact run on demand and reveals raw evidence only after both disclosures open', async () => {
    const view = mount('exact-wake-run')
    expect(screen.getByText('Awakened')).toBeVisible()
    expect(useRunDetails).toHaveBeenLastCalledWith('exact-wake-run', false)
    expect(screen.queryByText('exact-wake-run')).not.toBeInTheDocument()
    expect(screen.getAllByText('Details')).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Details' })).toBeVisible()
    const raw = view.container.querySelector('pre')!
    expect(raw).not.toBeVisible()
    expect(raw.closest('details')?.parentElement?.closest('details')).not.toBeNull()
    fireEvent.click(screen.getByText('Details'))
    await waitFor(() => expect(useRunDetails).toHaveBeenLastCalledWith('exact-wake-run', true))
    expect(screen.getByText(settings.proactive.wakeSource)).toBeVisible()
    expect(raw).not.toBeVisible()
    fireEvent.click(screen.getByText(settings.proactive.wakeSource))
    expect(raw).toBeVisible()
    expect(raw.textContent).toBe(source)
  })
  it('formats a marked historical carrier without a run ID and keeps its raw source under Details', async () => {
    const view = mount(null)
    expect(screen.getByText('Awakened')).toBeVisible()
    expect(view.container.querySelector('[data-renderer="prose"]')).toBeNull()
    expect(screen.getAllByText('Details')).toHaveLength(1)
    const raw = view.container.querySelector('pre')!
    expect(raw).not.toBeVisible()
    fireEvent.click(screen.getByText('Details'))
    await waitFor(() => expect(useRunDetails).toHaveBeenLastCalledWith(null, false))
    expect(raw).not.toBeVisible()
    fireEvent.click(screen.getByText(settings.proactive.wakeSource))
    expect(raw).toBeVisible()
    expect(raw.textContent).toBe(source)
  })
})
