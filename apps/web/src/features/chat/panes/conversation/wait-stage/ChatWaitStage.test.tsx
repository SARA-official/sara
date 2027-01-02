import { act, cleanup, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import chat from '../../../../../../messages/en/chat.json'
import status from '../../../../../../messages/en/status.json'
import { toRuntimeEventView, type ChatRuntimeEventView } from '../../../model/runtime-event'
import { ChatWaitStage } from './ChatWaitStage'

const read = (id: string, phase = 'started') => toRuntimeEventView('working_state', {
  tool_name: 'workspace_read', presentation_scope: 'primary', phase, step_index: 0,
  params: { read_number: id, workspace_read_key: `chat.workspaceRead.${id}.list` },
}, 0, new Date().toISOString())

const stage = (events: ChatRuntimeEventView[], leadingText?: string) => (
  <NextIntlClientProvider locale="en" messages={{ chat, status }} timeZone="Europe/Vienna">
    <ChatWaitStage events={events} reasoningLength={0} startedAtMs={0} leadingText={leadingText}
      debug={{ id: 'debug', available: false, open: false, onToggle: () => {} }} />
  </NextIntlClientProvider>
)
const place = (name: string) => document.querySelector(`[data-place="${name}"]`)
const tick = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('keeps the lower picture and caption free of thinking even if its sentence was already shown', () => {
  const events = [read('note'), read('task')]
  const view = render(stage(events))
  tick(2200)
  events.push(read('note', 'completed'))
  view.rerender(stage(events))
  tick(2200)
  expect(place('upper')).toBeNull()
  expect(place('lower')).toHaveAttribute('data-chat-wait-kind', 'task')
  expect(place('right')).toBeNull()
  expect(screen.getByRole('status')).toHaveTextContent(chat.workspaceRead.task.list)
  view.rerender(stage(events, chat.workspaceRead.task.list))
  expect(place('right')).toBeNull()
  expect(screen.getByRole('status')).not.toHaveTextContent(chat.stage.thinking)
  expect(screen.getByRole('status')).toHaveTextContent(chat.stage.scene.taskSearch)
})

it('puts a late second read below without moving or restarting the upper picture', () => {
  const note = read('note')
  const view = render(stage([note]))
  const original = place('upper')?.querySelector('svg')
  tick(2200)
  tick(800)
  view.rerender(stage([note, read('task')]))
  tick(1400)
  expect(place('lower')).toHaveAttribute('data-chat-wait-kind', 'task')
  expect(place('upper')?.querySelector('svg')).toBe(original)
  expect(place('right')).toBeNull()
})

it('fills the vacant upper place with the third read while the lower one continues', () => {
  const events = [read('note'), read('task')]
  const view = render(stage(events))
  tick(2200)
  const original = place('lower')?.querySelector('svg')
  events.push(read('note', 'completed'))
  view.rerender(stage(events))
  tick(2200)
  expect(place('upper')).toBeNull()
  expect(place('right')).toBeNull()
  view.rerender(stage([...events, read('calendar')]))
  tick(2200)
  expect(place('upper')).toHaveAttribute('data-chat-wait-kind', 'calendar')
  expect(place('lower')?.querySelector('svg')).toBe(original)
  expect(place('right')).toBeNull()
})
