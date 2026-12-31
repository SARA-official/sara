export const COMPANION_CONTEXT_KEY = 'chat.runtime.companionContext'
export const TODAY_CONTEXT_KEY = 'chat.runtime.todayContext'

export const COMPANION_STALE_TOPIC_NOTICE_DEFAULT_MS = 60 * 60 * 1000

/** Runtime setting COMPANION_STALE_TOPIC_NOTICE_MIN_MS (visible in platform runtime settings; 1 min..30 days, default 1 h). */
export function resolveCompanionStaleTopicNoticeMinMs(raw: string | undefined = process.env.COMPANION_STALE_TOPIC_NOTICE_MIN_MS): number {
  const value = raw === undefined || raw.trim() === '' ? NaN : Number(raw)
  return Number.isInteger(value) && value >= 60_000 && value <= 2_592_000_000 ? value : COMPANION_STALE_TOPIC_NOTICE_DEFAULT_MS
}
