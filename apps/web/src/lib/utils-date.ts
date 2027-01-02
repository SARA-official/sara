import { formatDisplayStamp } from '@/i18n/formats'
/**
 * Date Formatting Utilities
 *
 * These functions provide consistent date formatting across the application
 * to prevent hydration mismatches between server and client rendering.
 *
 * They use ISO 8601 format (YYYY-MM-DD) and 24-hour time (HH:MM) which are
 * consistent across locales and timezones, ensuring that server-rendered
 * content matches client-rendered content.
 *
 * Keep these legacy defaults locale-neutral until their owning routes migrate.
 * New locale-aware display formatting belongs in `src/i18n/formats.ts` and must
 * receive an explicit UI locale and time zone.
 */

/**
 * Format date consistently to prevent hydration mismatch
 * Uses ISO format (YYYY-MM-DD) which is consistent across locales
 *
 * @param date - Date object or date string
 * @returns Formatted date string in YYYY-MM-DD format
 */
export function formatDate(date: Date | string): string {
  const d = typeof date === 'string' ? new Date(date) : date
  const year = d.getFullYear()
  const month = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/**
 * Format time consistently to prevent hydration mismatch
 * Uses 24-hour format (HH:MM) which is consistent across locales
 *
 * @param date - Date object or date string
 * @returns Formatted time string in HH:MM format
 */
export function formatTime(date: Date | string): string {
  const d = typeof date === 'string' ? new Date(date) : date
  const hours = String(d.getHours()).padStart(2, '0')
  const minutes = String(d.getMinutes()).padStart(2, '0')
  return `${hours}:${minutes}`
}

/**
 * A moment as "HH:MM" today, "MM-DD HH:MM" this year and "YYYY-MM-DD HH:MM" otherwise.
 */
export function formatDateTime(date: Date | string): string {
  return formatDisplayStamp('en-CA', date, undefined, {
    style: { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' },
    separator: ' ',
    plain: true,
  })
}

/**
 * Format relative time consistently
 * Returns "Today", "Yesterday", "Xd ago", "Xw ago", or formatted date
 *
 * IMPORTANT: This function should only be used in client components.
 * Do not use in server components or during SSR as it can cause hydration
 * mismatches due to timezone differences between server and client.
 *
 * @param date - Date object or date string
 * @returns Relative time string or formatted date
 */
export function formatRelativeTime(date: Date | string): string {
  const d = typeof date === 'string' ? new Date(date) : date
  const now = new Date()
  const diffMs = now.getTime() - d.getTime()
  const daysAgo = Math.floor(diffMs / (1000 * 60 * 60 * 24))

  if (daysAgo === 0) {
    // Pending route migration: common.date.today
    return 'Today'
  } else if (daysAgo === 1) {
    // Pending route migration: common.date.yesterday
    return 'Yesterday'
  } else if (daysAgo < 7) {
    // Pending route migration: common.date.daysAgo
    return `${daysAgo}d ago`
  } else if (daysAgo < 30) {
    return `${Math.floor(daysAgo / 7)}w ago`
  } else {
    return formatDate(d)
  }
}

/**
 * Safe format relative time for SSR/CSR compatibility
 * Returns the ISO date format during SSR to prevent hydration mismatch,
 * then switches to relative time on client side
 *
 * @param date - Date object or date string
 * @returns Relative time string or formatted date (safe for SSR)
 */
export function formatRelativeTimeSSR(date: Date | string): string {
  // Use ISO format during SSR to prevent hydration mismatch
  if (typeof window === 'undefined') {
    return formatDate(date)
  }
  // Use relative time on client
  return formatRelativeTime(date)
}

/**
 * Format month and year consistently
 * Returns "Jan 2024", "Feb 2025", etc.
 *
 * @param date - Date object or date string
 * @returns Month and year string
 */
export function formatMonthYear(date: Date | string): string {
  const d = typeof date === 'string' ? new Date(date) : date
  // Pending route migration: replace this English month table through the locale-aware formatter.
  const months = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ]
  return `${months[d.getMonth()]} ${d.getFullYear()}`
}
