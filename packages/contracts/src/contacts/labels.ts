import { z } from 'zod'
import { ContactsV2IdSchema } from './common'

export const ContactsV2LabelSchema = z.strictObject({
  id: ContactsV2IdSchema,
  name: z.string().min(1),
  color_key: z.string().min(1),
  sort_order: z.number().int().nonnegative(),
  archived_at: z.string().datetime({ offset: true }).nullable(),
  version: z.number().int().nonnegative(),
})
export const ContactsV2LabelMutationSchema = z.strictObject({
  request_id: z.string().min(1),
  expected_version: z.number().int().nonnegative(),
  name: z.string().min(1).optional(),
  color_key: z.string().min(1).optional(),
})
