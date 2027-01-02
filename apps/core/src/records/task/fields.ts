// The fields of a task that a change can set beside title, description, dates, priority, status, board and assignee.
import { z } from 'zod'

const id = z.string().uuid()

export const taskChangeFields = {
  contact_id: id.nullable().optional(),
  company_id: id.nullable().optional(),
  initiative_id: id.nullable().optional(),
  start_date: z.union([z.string().date(), z.string().datetime()]).nullable().optional(),
  effort_minutes: z.number().int().positive().nullable().optional(),
  waiting_reason: z.string().trim().min(1).nullable().optional(),
  blocked_reason: z.string().trim().min(1).nullable().optional(),
}

export const taskChangeContract = 'When changing also: start_date, effort_minutes (a number of minutes), waiting_reason, blocked_reason; null in a link or text removes it.'
