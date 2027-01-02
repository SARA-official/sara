import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it } from 'vitest'
import chat from '../../../../../messages/de/chat.json'
import { ConversationPane } from './ConversationPane'
import { messageView, renderWithIntl } from './__tests__/test-harness'

describe('stopped run line', () => {
  it('shows what Core reports about the run in the system line, beside the model answer', () => {
    const { container } = renderWithIntl(<NextIntlClientProvider locale="de" messages={{ chat }} onError={() => {}}><ConversationPane
      messages={[
        messageView({ id: 'user-1', role: 'user', content: 'Question' }),
        messageView({ id: 'stop-1', role: 'system', semanticType: 'system_notice', content: null,
          messageKey: 'chat.runtime.stopped', messageParams: { runId: 'run-1', reason: 'cancelled_by_user',
            carriedOut: 'Task created (2×) · Note changed', notCarriedOut: 'Appointment', note: 'rest_not_showable' } }),
        messageView({ id: 'answer-1', role: 'assistant', content: 'Only model words', messageParams: { sara_writer: 'interim_reply' } }),
      ]}
      streamingDraft="" streamPhase="idle" runtimeEvents={[]} runtimeActivity="idle" streamError={null}
      onRetry={null} onSelectMessageSources={() => undefined} onOpenSourcePeek={() => undefined}
      activeSourceMessageId={null}
    /></NextIntlClientProvider>)
    const line = container.querySelector('[data-renderer="systemNotice"]')?.textContent ?? ''
    expect(line).toMatch(/Lauf gestoppt · \d{2}:\d{2} · Zwischenstand/)
    expect(line).toContain('Ausgeführt (3)Task created (2×)Note changed')
    expect(line).toContain('Nicht geklappt (1)Appointment')
    expect(line).toContain('Was ich sonst gesammelt hatte, kann ich nicht mehr zeigen.')
    expect(line).not.toContain('Offen')
    expect(line).not.toContain('Only model words')
    const turn = container.querySelector('[data-sara-chat-message="stop-1"]')
    expect(turn?.querySelector('footer')).toBeNull()
  })

  it('shows a failed run as a system line with its facts, and what the system says about an answer under it', () => {
    const { container } = renderWithIntl(<NextIntlClientProvider locale="de" messages={{ chat }} onError={() => {}}><ConversationPane
      messages={[
        messageView({ id: 'user-1', role: 'user', content: 'Question' }),
        messageView({ id: 'fail-1', role: 'system', semanticType: 'error_notice', content: 'server sentences',
          messageKey: 'chat.notice.runFailed', messageParams: { reason: 'worker_failed', cause: 'budget', note: 'interrupted' } }),
        messageView({ id: 'answer-1', role: 'assistant', content: 'Only model words', messageParams: {
          sara_writer: 'interim_reply', server_notes: '["retained","mail_card_missing"]', retained_cause: 'time_limit',
          missing_choices: '["Ja","Nein"]', remember_receipts: '["Gemerkt: TEST"]' } }),
      ]}
      streamingDraft="" streamPhase="idle" runtimeEvents={[]} runtimeActivity="idle" streamError={null}
      onRetry={null} onSelectMessageSources={() => undefined} onOpenSourcePeek={() => undefined}
      activeSourceMessageId={null}
    /></NextIntlClientProvider>)
    const line = container.querySelector('[data-renderer="errorNotice"]')?.textContent ?? ''
    expect(line).toContain('Lauf abgebrochen')
    expect(line).toContain('Zwischenstand')
    expect(line).toContain('Das KI-Budget des Arbeitsbereichs war ausgeschöpft.')
    expect(line).toContain('Die Antwort wurde unterbrochen.')
    expect(line).not.toContain('server sentences')
    const notes = container.querySelector('[data-chat-server-notes]')?.textContent ?? ''
    expect(notes).toContain('Unvollständig gespeichert: Das Zeitlimit des Laufs war erreicht.')
    expect(notes).toContain('Die Karte mit dem Mail-Entwurf')
    expect(notes).toContain('1. Ja2. Nein')
    expect(notes).toContain('Gemerkt: TEST')
  })
})
