/**
 * Without zod on purpose: the browser needs these on every page, long before it checks an answer.
 * Import this file by its path there; everything else gets it from the package as before.
 */
export const MAX_NOTIFICATION_CONTENT_TOASTS = 3

export const NOTIFICATION_TOAST_IMPORTANCE = {
  severities: ['warning', 'error'],
  urgency: 'time_critical',
  needsDecision: true,
} as const

export function isImportantNotificationToast(notification: {
  severity: string
  metadata?: { urgency?: unknown; needs_decision?: unknown } | null
}): boolean {
  const { severities, urgency, needsDecision } = NOTIFICATION_TOAST_IMPORTANCE
  return severities.some((severity) => notification.severity === severity)
    || notification.metadata?.urgency === urgency
    || notification.metadata?.needs_decision === needsDecision
}
