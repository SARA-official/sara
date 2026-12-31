import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { EventDetailPanel } from '../EventDetailView'
import { EventFormDialog } from '../EventFormDialog'
import { at, calendarEvent, renderCalendar, sara } from './render'

// Radix Select measures its trigger; jsdom has no ResizeObserver.
beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
})

describe('EventFormDialog', () => {
  it('creates with the drafted slot and the same payload shape as before', async () => {
    const onSubmit = vi.fn(async () => undefined)
    renderCalendar(
      <EventFormDialog
        mode="create"
        open
        initial={{
          start_time: at(23, 9, 15).toISOString(),
          end_time: at(23, 10, 15).toISOString(),
        }}
        calendars={[sara]}
        onClose={vi.fn()}
        onSubmit={onSubmit}
      />
    )
    fireEvent.change(screen.getByLabelText('Title (required)'), { target: { value: ' Review ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create event' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Review',
        start_time: at(23, 9, 15).toISOString(),
        end_time: at(23, 10, 15).toISOString(),
        all_day: false,
        state: 'busy',
        calendar_id: 'sara',
        category: 'default',
      })
    )
  })

  it('edits in German and confirms before deleting', async () => {
    const onDelete = vi.fn(async () => undefined)
    renderCalendar(
      <EventFormDialog
        mode="edit"
        open
        initial={calendarEvent({ id: 'standup', title: 'Standup', state: 'tentative' })}
        calendars={[sara]}
        onClose={vi.fn()}
        onSubmit={vi.fn(async () => undefined)}
        onDelete={onDelete}
      />,
      'de'
    )
    expect(screen.getByText('Termin bearbeiten')).toBeVisible()
    expect(screen.getByLabelText('Titel (Pflichtfeld)')).toHaveValue('Standup')
    fireEvent.click(screen.getByRole('button', { name: 'Löschen' }))
    const confirmation = await screen.findByRole('alertdialog')
    expect(confirmation).toHaveTextContent(
      'Diesen Termin löschen? Er wird aus seinem Kalender entfernt.'
    )
    expect(onDelete).not.toHaveBeenCalled()
    fireEvent.click(within(confirmation).getByRole('button', { name: 'Löschen' }))
    await waitFor(() => expect(onDelete).toHaveBeenCalledTimes(1))
  })
})

describe('EventDetailPanel', () => {
  it('describes the event from messages and the locale', () => {
    renderCalendar(
      <EventDetailPanel
        event={calendarEvent({
          id: 'standup',
          title: 'Standup',
          recurrence_rule: 'FREQ=WEEKLY',
          description: '<p>Agenda &amp; notes</p>',
          attendees: [
            {
              id: 'a',
              calendar_event_id: 'standup',
              email: 'kim@example.com',
              name: 'Kim',
              response_status: 'needs_action',
              is_organizer: true,
            } as never,
          ],
        })}
        calendar={sara}
        onClose={vi.fn()}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
      />,
      'de'
    )
    expect(screen.getByText('Agenda & notes')).toBeVisible()
    expect(screen.getByText(/Mittwoch, 23\. September 2026, 09:00/)).toBeVisible()
    expect(screen.getByText('Wiederholt sich')).toBeVisible()
    expect(screen.getByText('1 Teilnehmer:in')).toBeVisible()
    expect(screen.getByText('Noch keine Antwort')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Schließen' })).toBeVisible()
  })
})
