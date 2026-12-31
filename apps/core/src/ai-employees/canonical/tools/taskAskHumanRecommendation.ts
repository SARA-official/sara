import { z } from 'zod'

export const taskAskHumanRecommendedNextStepSchema = z
  .union([
    z.string().trim().nullable(),
    z
      .object({
        action: z.string().trim().min(1),
        detail: z.string().trim().min(1),
      })
      .strict(),
  ])
  .describe(
    'Optional recommendation: provide a string or null, or an object with exactly two nonempty string fields: action and detail.'
  )

export type TaskAskHumanRecommendedNextStep =
  | string
  | null
  | { action: string; detail: string }
  | undefined

export function normalizeTaskAskHumanRecommendedNextStep(
  value: TaskAskHumanRecommendedNextStep
): string | null {
  if (typeof value === 'string') {
    return value.trim() || null
  }
  if (value && typeof value === 'object') {
    return `${value.action.trim()}. ${value.detail.trim()}`
  }
  return null
}
