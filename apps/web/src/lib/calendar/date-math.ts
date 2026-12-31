export const HOURS_IN_DAY = 24

export function startOfDay(date: Date): Date {
  const next = new Date(date)
  next.setHours(0, 0, 0, 0)
  return next
}

export function endOfDay(date: Date): Date {
  const next = new Date(date)
  next.setHours(23, 59, 59, 999)
  return next
}

export function addDays(date: Date, days: number): Date {
  const next = new Date(date)
  next.setDate(next.getDate() + days)
  return next
}

export function addMonths(date: Date, months: number): Date {
  const source = new Date(date)
  const target = new Date(
    source.getFullYear(),
    source.getMonth() + months,
    1,
    source.getHours(),
    source.getMinutes(),
    source.getSeconds(),
    source.getMilliseconds()
  )
  const lastDayOfTargetMonth = new Date(
    target.getFullYear(),
    target.getMonth() + 1,
    0
  ).getDate()
  target.setDate(Math.min(source.getDate(), lastDayOfTargetMonth))
  return target
}

export function isSameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  )
}

export function startOfWeek(date: Date, weekStartsOn = 0): Date {
  const day = date.getDay()
  const diff = (day - weekStartsOn + 7) % 7
  return startOfDay(addDays(date, -diff))
}

export function endOfWeek(date: Date, weekStartsOn = 0): Date {
  return endOfDay(addDays(startOfWeek(date, weekStartsOn), 6))
}

export function startOfMonth(date: Date): Date {
  return startOfDay(new Date(date.getFullYear(), date.getMonth(), 1))
}

export function endOfMonth(date: Date): Date {
  return endOfDay(new Date(date.getFullYear(), date.getMonth() + 1, 0))
}

export function getMonthMatrix(anchorDate: Date, weekStartsOn = 0): Date[][] {
  const monthStart = startOfMonth(anchorDate)
  const gridStart = startOfWeek(monthStart, weekStartsOn)

  const matrix: Date[][] = []
  for (let weekIndex = 0; weekIndex < 6; weekIndex += 1) {
    const week: Date[] = []
    for (let dayIndex = 0; dayIndex < 7; dayIndex += 1) {
      week.push(addDays(gridStart, weekIndex * 7 + dayIndex))
    }
    matrix.push(week)
  }

  return matrix
}

export function getWeekDays(anchorDate: Date, weekStartsOn = 0): Date[] {
  const weekStart = startOfWeek(anchorDate, weekStartsOn)
  return Array.from({ length: 7 }, (_, index) => addDays(weekStart, index))
}

export function getDayHours(): number[] {
  return Array.from({ length: HOURS_IN_DAY }, (_, hour) => hour)
}

export function formatMonthTitle(date: Date): string {
  return new Intl.DateTimeFormat('en-US', {
    month: 'long',
    year: 'numeric',
  }).format(date)
}

export function formatWeekdayLabel(date: Date, short = false): string {
  return new Intl.DateTimeFormat('en-US', {
    weekday: short ? 'short' : 'long',
  }).format(date)
}

export function formatDayNumber(date: Date): string {
  return new Intl.DateTimeFormat('en-US', { day: 'numeric' }).format(date)
}

export function formatTime(date: Date): string {
  return new Intl.DateTimeFormat('en-US', {
    hour: 'numeric',
    minute: '2-digit',
  }).format(date)
}
