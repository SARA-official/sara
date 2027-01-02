// One entry of a list of addresses, phones, e-mail addresses or web addresses, of a company or a contact.
import { z } from 'zod'

// The lengths of the lines are those the pages accept.
export const line = (max: number) => z.string().trim().max(max).nullable().optional()
const existing = z.string().trim().min(1).max(2_048).optional()
const about = { label: line(80), primary: z.boolean().optional() }
const head = { existing, remove: z.boolean().optional() }

type Entry = { existing?: string; remove?: boolean; primary?: boolean }
/** What holds for an entry of any of the lists. `adds` says whether it holds enough to be stored as a new one. */
function entryRules(entry: Entry & Record<string, unknown>, ctx: z.RefinementCtx, adds: boolean, needed: string) {
  const changes = Object.entries(entry).filter(([key, value]) => !['existing', 'remove'].includes(key) && value !== undefined)
  const refuse = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message })
  if (entry.remove && !entry.existing) refuse('remove', 'remove: true needs existing, the stored entry as it was read')
  else if (entry.remove && changes.length) refuse('remove', 'remove: true stands only with existing')
  else if (!entry.existing && !adds) refuse(needed.split(' ')[0]!, 'a new entry needs ' + needed)
  else if (entry.existing && !entry.remove && !changes.length) refuse('existing', 'say what changes, or remove: true')
  else if (entry.existing && entry.primary === false) refuse('primary', 'primary can only be set to true; set it on the entry that is to be the main one')
}

export const addressEntry = z.object({ ...head, line_1: line(200), line_2: line(200), postal_code: line(200), locality: line(200),
  region: line(200), country_code: z.string().trim().length(2).nullable().optional(), ...about }).strict()
  .superRefine((entry, ctx) => entryRules(entry, ctx, Boolean(entry.line_1 || entry.locality), 'line_1 (street and number) or locality (city)'))

/** A postal address of a contact can also be given as its whole text. */
export const contactAddressEntry = z.object({ ...head, value_raw: z.string().trim().min(1).max(1000).optional(), line_1: line(200), line_2: line(200),
  postal_code: line(200), locality: line(200), region: line(200), country_code: line(200), ...about }).strict()
  .superRefine((entry, ctx) => entryRules(entry, ctx, Boolean(entry.value_raw || entry.line_1 || entry.locality), 'line_1 (street and number) or locality (city)'))

const channel = <Name extends string, Value extends z.ZodType>(name: Name, value: Value) =>
  z.object({ ...head, [name]: value, ...about, verified: z.boolean().nullable().optional() } as typeof head & Record<Name, Value> & typeof about & { verified: z.ZodOptional<z.ZodNullable<z.ZodBoolean>> })
    .strict().superRefine((entry, ctx) => entryRules(entry as Entry & Record<string, unknown>, ctx, Boolean((entry as Record<string, unknown>)[name]), name))

export const phoneEntry = channel('number', z.string().trim().min(1).max(100).optional())
export const emailEntry = channel('address', z.string().trim().email().max(320).optional())
export const webEntry = channel('url', z.string().trim().min(1).max(2_048).optional())

export type AddressEntry = z.infer<typeof addressEntry>
export type ContactAddressEntry = z.infer<typeof contactAddressEntry>
export interface ChannelEntry { existing?: string; remove?: boolean; label?: string | null; primary?: boolean; verified?: boolean | null }
export type PhoneEntry = ChannelEntry & { number?: string }
export type EmailEntry = ChannelEntry & { address?: string }
export type WebEntry = ChannelEntry & { url?: string }
