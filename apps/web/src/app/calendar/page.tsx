import { CalendarClient } from '@/components/calendar/CalendarClient'

export default function CalendarPage() {
  return (
    <main className="calendar-page-shell">
      <div className="calendar-page-panel">
        <CalendarClient />
      </div>
    </main>
  )
}
