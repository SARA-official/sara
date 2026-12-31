import type { UiLocale } from '@sara/contracts/src/locale'
import { formatDisplayDate } from '@/i18n/formats'
import { formatStamp } from './format'

/**
 * Display hygiene for stored text (no new data, nothing is rewritten in storage). Three small rules:
 * a raw ISO moment is never shown as such; a raw "Task: … Description: …" dump is reduced to its title. Nothing is hidden by guessing its language:
 * the items carry no stored language field, so they are shown and the (i) says so.
 */

/** A raw ISO moment as a plain date; anything else as it came; an empty value stays empty. */
export function readableWhen(value: string | null | undefined, locale: UiLocale): string {
  if (!value) return ''
  if (!/^\d{4}-\d{2}-\d{2}T/.test(value) || Number.isNaN(Date.parse(value))) return value
  return formatDisplayDate(locale, value, 'dense')
}

const TASK_DUMP = /^Task:\s*([\s\S]*?)\s+Description:\s*[\s\S]*$/

/** "Task: [Tag] Title Description: …" → "Title" (the leading tag in brackets is dropped). Other text is unchanged. */
export function shortTitle(text: string): { title: string; shortened: boolean } {
  const match = TASK_DUMP.exec(text.trim())
  if (!match) return { title: text, shortened: false }
  const title = match[1].replace(/^\[[^\]]*\]\s*/, '').trim()
  return title ? { title, shortened: true } : { title: text, shortened: false }
}

const RAW_STAMP = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?/g

/** Replaces raw ISO / database timestamps inside a text with a plain date (deterministic, no "now"). */
export function prettyStamps(text: string, locale: UiLocale): string {
  return text.replace(RAW_STAMP, (raw) => {
    const iso = raw.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00').replace(/([+-]\d{2})(\d{2})$/, '$1:$2')
    const withZone = /(?:Z|[+-]\d{2}:\d{2})$/.test(iso) ? iso : `${iso}Z`
    return Number.isNaN(Date.parse(withZone)) ? raw : formatStamp(withZone, locale)
  })
}
