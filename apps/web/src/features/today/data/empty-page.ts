import type { TodayBriefPage } from '../contract/brief'

/**
 * A valid page with nothing in it: every list empty. Used when no stored page could be read, so the
 * screen draws empty lists (never a loading or error line); why it is empty is told in the (i).
 */
export function emptyTodayPage(name = ''): TodayBriefPage {
  return {
    greeting: { name, part: 'morning' },
    summary: [],
    day: { dateLabel: '', now: 0, from: 0, to: 1440, events: [], nextDays: [] },
    items: [],
    atHand: {
      resume: { title: '', summary: '', prepared: '', stamp: '' },
      recent: [],
      tasks: { total: 0, items: [] },
      priorities: [],
    },
    learned: [],
    work: [],
    evening: { summary: '', groups: [], tomorrow: [] },
    visiblePerSection: 8,
  }
}
