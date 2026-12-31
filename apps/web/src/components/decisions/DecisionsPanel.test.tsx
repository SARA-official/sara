/**
 * The dev-control decision surface (D3). Only a loaded list may read as "no decisions": not
 * installed, installed-but-too-old, not loaded yet and failed each say so in their own words.
 */

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'

import deSettings from '../../../messages/de/settings.json'
import enSettings from '../../../messages/en/settings.json'

import { DecisionsPanel, type DecisionView } from './DecisionsPanel'

const DECISION: DecisionView = {
  id: 'd1',
  title: 'Plugin UI host',
  question: 'Who builds the plugin UI host?',
  status: 'decided',
  decision: 'The web lane builds it.',
  decidedAt: '2026-09-29T10:00:00.000Z',
}

const withIntl = (node: ReactNode, locale: 'en' | 'de' = 'en') => (
  <NextIntlClientProvider
    locale={locale}
    timeZone="Europe/Vienna"
    messages={{ settings: locale === 'en' ? enSettings : deSettings }}
  >
    {node}
  </NextIntlClientProvider>
)

describe('DecisionsPanel', () => {
  it('says dev-control is not installed rather than showing an empty list', () => {
    render(
      withIntl(<DecisionsPanel state={{ status: 'not-installed', installationState: null }} />)
    )
    expect(screen.getByText('Dev Control is not installed')).toBeInTheDocument()
    expect(screen.queryByText(/no decisions recorded/iu)).not.toBeInTheDocument()
    expect(screen.queryByRole('form')).not.toBeInTheDocument()
  })

  it('says an old dev-control needs an update, in German too', () => {
    render(
      withIntl(
        <DecisionsPanel
          state={{ status: 'update-required', requiredVersion: '0.4.0' }}
          onCreate={vi.fn()}
        />,
        'de'
      )
    )
    expect(screen.getByText('Dev Control braucht ein Update')).toBeInTheDocument()
    expect(screen.getByText(/Version 0\.4\.0/u)).toBeInTheDocument()
    expect(screen.queryByRole('form')).not.toBeInTheDocument()
  })

  it('renders the loaded list with translated status and the decision text', () => {
    render(
      withIntl(
        <DecisionsPanel
          state={{
            status: 'loaded',
            decisions: [
              DECISION,
              {
                ...DECISION,
                id: 'd2',
                title: 'Old path',
                status: 'superseded',
                question: '',
              },
            ],
            truncated: false,
          }}
        />
      )
    )
    const list = screen.getByTestId('decision-list')
    expect(list).toHaveTextContent('Plugin UI host')
    // A decided entry says it once: the status and the date.
    expect(list).toHaveTextContent('Decided · Sep 29, 2026')
    expect(list).not.toHaveTextContent('Decided · decided')
    expect(list).toHaveTextContent('The web lane builds it.')
    expect(list).toHaveTextContent('Who builds the plugin UI host?')
    expect(list).toHaveTextContent('Superseded')
  })

  it('reports an empty list only when it loaded empty, and records through onCreate', async () => {
    const onCreate = vi.fn().mockResolvedValue(undefined)
    render(
      withIntl(
        <DecisionsPanel
          state={{ status: 'loaded', decisions: [], truncated: false }}
          onCreate={onCreate}
        />
      )
    )
    expect(screen.getByText('No decisions recorded yet')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('radio', { name: 'Record a decided text' }))
    const submit = screen.getByRole('button', { name: 'Record decision' })
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: '  Ship it ' } })
    // Decided without a decision text cannot be submitted.
    expect(submit).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Decision'), { target: { value: ' Yes ' } })
    fireEvent.click(submit)
    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith({
        kind: 'record',
        title: 'Ship it',
        status: 'decided',
        decision: 'Yes',
      })
    )
  })

  it('names a failure rather than implying an empty list', () => {
    render(withIntl(<DecisionsPanel state={{ status: 'failed', reason: 'claim_refused' }} />))
    expect(screen.getByText(/claim_refused/u)).toBeInTheDocument()
    expect(screen.queryByText(/no decisions recorded/iu)).not.toBeInTheDocument()
  })

  const OPEN: DecisionView = {
    id: 'd3',
    title: 'Plugin UI host',
    question: 'Who builds the plugin UI host?',
    status: 'proposed',
    decision: '',
    decidedAt: null,
    options: [
      { id: 'o1', label: 'Web lane', consequence: 'Plugins wait for the web lane.' },
      { id: 'o2', label: 'Plugins lane', consequence: 'Web review is needed later.' },
    ],
    recipients: [{ kind: 'lane', id: 'owner', label: 'Owner' }],
    answer: null,
  }

  it('shows an open decision with options, consequences, recipients and answer buttons', async () => {
    const onAnswer = vi.fn().mockResolvedValue(undefined)
    render(
      withIntl(
        <DecisionsPanel
          state={{ status: 'loaded', decisions: [OPEN], truncated: false }}
          onAnswer={onAnswer}
        />
      )
    )
    const card = screen.getByTestId('decision-d3')
    expect(card).toHaveTextContent('Open')
    expect(card).toHaveTextContent('Asked of: Owner')
    expect(card).toHaveTextContent('Consequence: Plugins wait for the web lane.')
    expect(card).toHaveTextContent('Consequence: Web review is needed later.')
    fireEvent.click(screen.getByRole('button', { name: 'Choose Plugins lane' }))
    await waitFor(() => expect(onAnswer).toHaveBeenCalledWith('d3', 'o2'))
  })

  it('shows a decided decision with its chosen option and no answer buttons, in German too', () => {
    render(
      withIntl(
        <DecisionsPanel
          state={{
            status: 'loaded',
            decisions: [
              {
                ...OPEN,
                status: 'decided',
                decision: 'Plugins lane',
                decidedAt: '2026-09-29T10:00:00.000Z',
                answer: { optionId: 'o2', answeredBy: 'u1', answeredAtMs: 1 },
              },
            ],
            truncated: false,
          }}
          onAnswer={vi.fn()}
        />,
        'de'
      )
    )
    const card = screen.getByTestId('decision-d3')
    expect(card).toHaveTextContent('Entschieden')
    expect(card).toHaveTextContent('Plugins laneGewählt')
    expect(card).toHaveTextContent('Gefragt: Owner')
    expect(screen.queryByRole('button', { name: /wählen/u })).not.toBeInTheDocument()
  })

  it('shows who answered a decision, in German: the session user as "dir", others by a short id', () => {
    render(
      withIntl(
        <DecisionsPanel
          state={{
            status: 'loaded',
            decisions: [
              {
                ...OPEN,
                id: 'd4',
                status: 'decided',
                decision: 'Plugins lane',
                decidedAt: '2026-09-29T10:00:00.000Z',
                answer: {
                  optionId: 'o2',
                  answeredBy: '84485db2-0c69-411a-bb35-39eeb31349f1',
                  answeredAtMs: Date.parse('2026-09-29T10:00:00.000Z'),
                },
              },
              {
                ...OPEN,
                id: 'd5',
                status: 'decided',
                decision: 'Web lane',
                decidedAt: '2026-09-29T10:00:00.000Z',
                answer: {
                  optionId: 'o1',
                  answeredBy: 'someone-else-1234',
                  answeredAtMs: Date.parse('2026-09-29T10:00:00.000Z'),
                },
              },
            ],
            truncated: false,
          }}
          currentUserId="84485db2-0c69-411a-bb35-39eeb31349f1"
        />,
        'de'
      )
    )
    expect(screen.getByTestId('decision-d4')).toHaveTextContent(/Beantwortet von dir am/u)
    expect(screen.getByTestId('decision-d5')).toHaveTextContent(/Beantwortet von someone-… am/u)
  })

  it('asks a decision with options and recipients only when complete', async () => {
    const onCreate = vi.fn().mockResolvedValue(undefined)
    render(
      withIntl(
        <DecisionsPanel
          state={{ status: 'loaded', decisions: [], truncated: false }}
          onCreate={onCreate}
        />
      )
    )
    const submit = screen.getByRole('button', { name: 'Ask decision' })
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'UI host' } })
    fireEvent.change(screen.getByLabelText('Question'), { target: { value: 'Who builds it?' } })
    fireEvent.change(screen.getByLabelText('Option 1'), { target: { value: 'Web lane' } })
    fireEvent.change(screen.getByLabelText('Consequence of option 1'), {
      target: { value: 'Plugins wait.' },
    })
    expect(submit).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Option 2'), { target: { value: 'Plugins lane' } })
    expect(submit).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Asked of'), { target: { value: 'Owner, Web lane ,' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add option' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add option' }))
    expect(screen.queryByRole('button', { name: 'Add option' })).not.toBeInTheDocument()
    fireEvent.click(submit)
    await waitFor(() =>
      expect(onCreate).toHaveBeenCalledWith({
        kind: 'ask',
        title: 'UI host',
        question: 'Who builds it?',
        options: [
          { label: 'Web lane', consequence: 'Plugins wait.' },
          { label: 'Plugins lane', consequence: '' },
        ],
        recipients: ['Owner', 'Web lane'],
      })
    )
  })
})
