// The fields of a contact beside its identity: further e-mail addresses, phones and web addresses, changes of stored
// ones, what the contact is to the user and whether it is active.
import { z } from 'zod'
import { contactAddressEntry, emailEntry, phoneEntry, webEntry } from '../entries'

export const CONTACT_RELATIONSHIPS = ['customer', 'supplier', 'partner', 'private', 'unclear'] as const

export const contactProfileFields = {
  emails: z.array(emailEntry).min(1).optional(),
  phones: z.array(phoneEntry).min(1).optional(),
  websites: z.array(webEntry).min(1).optional(),
  business_relationship: z.enum(CONTACT_RELATIONSHIPS).nullable().optional(),
  is_active: z.boolean().optional(),
}
export const contactProfileSchema = z.object({ ...contactProfileFields, address_changes: z.array(contactAddressEntry).min(1).optional() }).strict()
export type ContactProfileChange = z.infer<typeof contactProfileSchema>
export const CONTACT_PROFILE_NAMES = Object.keys(contactProfileSchema.shape)
export const CONTACT_LIST_NAMES = ['emails', 'phones', 'websites'] as const
