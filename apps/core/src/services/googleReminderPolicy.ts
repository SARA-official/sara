type Reminder = { method: string; minutes: number }

export type GoogleReminderPolicy = {
  mode: 'calendar_defaults' | 'overrides' | 'disabled' | 'unknown'
  /** null means delivery settings could not be established. An empty array is verified. */
  effective: Reminder[] | null
}

function reminders(value: unknown): Reminder[] | null {
  if (!Array.isArray(value) || !value.every(entry => entry && typeof entry.method === 'string' &&
    entry.method.length && Number.isSafeInteger(entry.minutes) && entry.minutes >= 0)) return null
  return value.map(({ method, minutes }) => ({ method, minutes }))
}

/** Calendar defaults belong to the authenticated user, never to an organizer or another copy. */
export function googleReminderPolicy(value: unknown, defaults?: unknown): GoogleReminderPolicy {
  const policy = value as { useDefault?: unknown; overrides?: unknown } | null
  if (policy?.useDefault === true) return { mode: 'calendar_defaults', effective: reminders(defaults) }
  if (policy?.useDefault === false) {
    const overrides = policy.overrides === undefined ? [] : reminders(policy.overrides)
    if (overrides) return { mode: overrides.length ? 'overrides' : 'disabled', effective: overrides }
  }
  return { mode: 'unknown', effective: null }
}
