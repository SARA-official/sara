/**
 * A file size and a recording length as the reader sees them. Pure, locale in — no catalogue.
 *
 * ONE size wording for every surface that calls this: the convention of the Files page
 * (`formatBytes` in `components/dam/DamPage.tsx`) — binary steps of 1024 with the units B, KB, MB,
 * GB, TB; no decimals from 10 up and for bytes, one decimal below 10. Two things are added to it:
 * the number is written in the reader's locale ("1,5 MB" in German), and number and unit are joined
 * by a non-breaking space so a size never breaks across two lines.
 */
const SIZE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const

/** Joins a number and its unit so that they stay on one line. */
export const NBSP = '\u00a0'

export function formatFileSize(locale: string, bytes: number | null | undefined): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return null
  let size = bytes
  let index = 0
  while (size >= 1024 && index < SIZE_UNITS.length - 1) {
    size /= 1024
    index += 1
  }
  const digits = size >= 10 || index === 0 ? 0 : 1
  const number = new Intl.NumberFormat(locale, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(size)
  return `${number}${NBSP}${SIZE_UNITS[index]}`
}

/** A point in a recording: `mm:ss`, or `h:mm:ss` from one hour on. */
export function formatClockTime(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds))
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const rest = seconds % 60
  const two = (value: number) => String(value).padStart(2, '0')
  return hours > 0 ? `${hours}:${two(minutes)}:${two(rest)}` : `${two(minutes)}:${two(rest)}`
}

/** A stretch of a recording, `mm:ss–mm:ss`. */
export function formatClockRange(fromSeconds: number, toSeconds: number): string {
  return `${formatClockTime(fromSeconds)}–${formatClockTime(toSeconds)}`
}
