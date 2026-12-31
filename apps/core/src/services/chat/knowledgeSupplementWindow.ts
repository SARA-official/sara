/** The knowledge supplement runs after the answer. Keep today's window (run start to its deadline)
 * but start counting it when the pending event is registered, so a long answer does not consume
 * the window before the supplement can run. */
export function knowledgeSupplementDeadlineAt(
  deadlineAt: Date | null, runStartedAt: Date, nowMs: number = Date.now()
): Date | null {
  if (deadlineAt === null) return null
  return new Date(nowMs + Math.max(1, deadlineAt.getTime() - runStartedAt.getTime()))
}
