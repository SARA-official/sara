// @vitest-environment jsdom
import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WelcomeScreen } from './WelcomeScreen'
import type { WelcomeState } from './model'

vi.mock('@/features/chat/panes/conversation/ChatLeadIn', () => ({ ChatLeadIn: () => <div data-testid="sara-writing" /> }))

Element.prototype.scrollIntoView = () => undefined
afterEach(cleanup)

const member: WelcomeState = {
  flow: 'saas', isAdmin: false, step: 'greeting', locale: 'de', turns: [], canLeave: false, name: 'Mara',
  greetingModel: { id: 'workspace-model', effort: null },
}

function show(state: WelcomeState, run = vi.fn(async () => undefined)) {
  const view = render(<StrictMode><WelcomeScreen state={state} actions={{ run }} /></StrictMode>)
  return { run, rerender: (next: WelcomeState) => view.rerender(<StrictMode><WelcomeScreen state={next} actions={{ run }} /></StrictMode>) }
}

describe('the greeting of an invited member', () => {
  it('starts on its own, once, with no model question', async () => {
    const { run, rerender } = show(member)
    await screen.findByRole('button', { name: 'Erneut versuchen' })
    rerender({ ...member })
    expect(run.mock.calls).toEqual([[{ type: 'greet' }]])
    expect(screen.queryByText(/KI-Modell/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Bestätigen' })).toBeNull()
  })

  it('says why it failed and offers another try and the app', async () => {
    const run = vi.fn(async () => { throw new Error('AI_BUDGET_EXCEEDED') })
    show(member, run)
    expect(await screen.findByText(/Bitte deinen Admin/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Zur App' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Erneut versuchen' }))
    expect(run).toHaveBeenLastCalledWith({ type: 'greet', again: true })
  })

  it('shows SARA writing, not a loading note', () => {
    show({ ...member, busy: true })
    expect(screen.getByTestId('sara-writing')).toBeTruthy()
    expect(screen.queryByText('Deine Einrichtung wird geladen')).toBeNull()
  })

  it('never tells a member to check a connection', async () => {
    const run = vi.fn(async () => { throw Object.assign(new Error('MODEL_DISCOVERY_UNAVAILABLE'), { reason: 'unreachable' }) })
    show(member, run)
    expect(await screen.findByText('Das hat nicht geklappt. Versuch es bitte erneut.')).toBeTruthy()
    cleanup()
    show({ ...member, status: 'model-not-ready' })
    expect(screen.getByText('Das hat nicht geklappt. Versuch es bitte erneut.')).toBeTruthy()
    expect(screen.queryByText(/Verbindung/)).toBeNull()
  })

  it('puts the model line under the answer, before the mailbox question', () => {
    show({
      ...member, step: 'connections', greetingModel: undefined,
      turns: [{ id: 'name', role: 'user', content: 'Mara' }, { id: 'greeting', role: 'assistant', content: 'Hallo Mara!' }],
      cardAfterTurnId: 'greeting',
      answersWith: { afterTurnId: 'greeting', model: 'Modell Eins', canChange: true },
    })
    expect(screen.getByText('Ich antworte mit Modell Eins. Du kannst es in jedem Chat ändern.')).toBeTruthy()
    expect(screen.queryByText(/Such dir das KI-Modell aus/)).toBeNull()
  })
})

describe('the conversation around a card', () => {
  const turns = [{ id: 'name', role: 'user' as const, content: 'Fabian' }, { id: 'greeting', role: 'assistant' as const, content: 'Schön, dich kennenzulernen.' }]
  const owner: WelcomeState = { flow: 'foss', isAdmin: true, step: 'create-owner', locale: 'de', turns, canLeave: false, name: 'Fabian' }
  const model = { id: 'sonnet', label: 'Claude Sonnet', providerLabel: 'Anthropic', inputPricePerMillionUsd: null, outputPricePerMillionUsd: null, supportedEfforts: [] }

  it('confirms the connected model in one line before the greeting', () => {
    show({ ...owner, models: [model], selectedModelId: 'sonnet' })
    const line = screen.getByText('Claude Sonnet · Verbunden')
    expect(line.compareDocumentPosition(screen.getByText('Schön, dich kennenzulernen.')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('shows SARA writing instead of a card that is still being read', () => {
    show({ ...owner, flow: 'saas', step: 'connections', cardLoading: true, cardAfterTurnId: 'greeting' })
    expect(screen.getByTestId('sara-writing')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Später' })).toBeNull()
    expect(screen.queryByText('Deine Einrichtung wird geladen')).toBeNull()
  })
})

describe('what was typed', () => {
  it('stays in the field until it was taken over', async () => {
    let fail = true
    const run = vi.fn(async () => { if (fail) throw new Error('WELCOME_STATE_UNAVAILABLE') })
    const state: WelcomeState = { flow: 'saas', step: 'website', locale: 'de', turns: [], canLeave: false }
    const { rerender } = show({ ...state, busy: true }, run)
    const field = screen.getByRole<HTMLTextAreaElement>('textbox')
    const send = () => fireEvent.click(screen.getByRole('button', { name: 'Senden' }))

    fireEvent.change(field, { target: { value: 'beispiel.example' } })
    await act(async () => { send() })
    expect(run).not.toHaveBeenCalled()
    expect(field.value).toBe('beispiel.example')

    rerender(state)
    send()
    await screen.findByText('Das hat nicht geklappt. Versuch es bitte erneut.')
    expect(field.value).toBe('beispiel.example')

    fail = false
    send()
    await waitFor(() => expect(field.value).toBe(''))
    expect(run).toHaveBeenCalledTimes(2)
  })
})
