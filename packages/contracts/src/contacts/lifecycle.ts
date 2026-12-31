import { z } from 'zod'
import { ContactsV2IdSchema, ContactsV2TimeSchema, contactsV2CollectionSchema } from './common'

export const ContactsV2LifecycleSchema = z.discriminatedUnion('state', [
  z.strictObject({
    state: z.literal('active'),
    deleted_at: z.null(),
    deleted_by: z.null(),
    purge_at: z.null(),
  }),
  z.strictObject({
    state: z.literal('trash'),
    deleted_at: ContactsV2TimeSchema,
    deleted_by: ContactsV2IdSchema,
    purge_at: ContactsV2TimeSchema,
  }),
])
export const ContactsV2TrashItemSchema = z.strictObject({
  id: ContactsV2IdSchema,
  display_name: z.string().min(1),
  lifecycle: ContactsV2LifecycleSchema,
  record_version: z.number().int().nonnegative(),
  can_restore: z.boolean(),
})
export const ContactsV2TrashResponseSchema = contactsV2CollectionSchema(ContactsV2TrashItemSchema)
