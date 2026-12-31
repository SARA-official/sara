import type { UserNotification } from '@/lib/api/notifications'

/** Pure display rules for "Info von SARA" on Arbeit. Nothing here changes stored data. */

const TEST_TITLE = /^(?:TEST|QA|Testlauf|\[SARA-Test)(?:[\s:\]_-]|$)/i
const TEST_RECIPIENT = /\+test\d*@gmail\.com/i

/** A row written by a test: marked origin, an explicit test title prefix, or a +test mail address. */
export function isTestInfo(row: UserNotification): boolean {
  return (
    row.metadata?.origin === 'acceptance' ||
    row.metadata?.legacy_test === true ||
    TEST_TITLE.test(row.title.trim()) ||
    TEST_RECIPIENT.test(row.body ?? '')
  )
}

export interface InfoGroup {
  key: string
  /** Newest first. */
  rows: UserNotification[]
}

/** Identical entries (same title from the same producer) become one group; order follows the newest row. */
export function groupInfos(rows: UserNotification[]): InfoGroup[] {
  const sorted = [...rows].sort((a, b) => b.created_at.localeCompare(a.created_at))
  const groups = new Map<string, InfoGroup>()
  for (const row of sorted) {
    const key = `${row.entity_type ?? ''}|${row.metadata?.source_label ?? ''}|${row.title}`
    const group = groups.get(key)
    if (group) group.rows.push(row)
    else groups.set(key, { key, rows: [row] })
  }
  return [...groups.values()]
}
