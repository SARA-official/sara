import { z } from 'zod'

// Only providers with a known application ID format. Never include the submitted value in errors.
export function oauthClientIdError(provider: string, value: string): string | null {
  if (provider === 'microsoft' && !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value)) {
    return 'Enter the Microsoft application ID as a UUID.'
  }
  if (provider === 'google' && !/^\S+\.apps\.googleusercontent\.com$/.test(value)) {
    return 'Enter a Google client ID ending in .apps.googleusercontent.com.'
  }
  return null
}

const httpsAddress = z.string().trim().url().refine(value => {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password && !url.port
  } catch { return false }
})

const address = z.string().trim().email()

/**
 * One call that connects a provider: mailbox, calendar and contacts. A follow-up for an open question
 * sends `mail_account_id` instead of the address and password, so nobody types the password twice.
 */
export const providerConnectRequestSchema = z.object({
  provider: z.enum(['icloud', 'other']),
  email: address.optional(),
  password: z.string().min(1).optional(),
  mail_account_id: z.string().uuid().optional(),
  /** The login of the mailbox where it differs from the address (iCloud address, hoster user name). */
  mail_login: z.string().trim().min(1).optional(),
  server: z.object({
    host: z.string().trim().min(1),
    port: z.number().int().min(1).max(65535),
    secure: z.boolean(),
  }).strict().optional(),
  calendar_only: z.boolean().optional(),
  /** An address the person typed or confirmed; the password may go there. */
  calendar_url: httpsAddress.optional(),
  contacts_url: httpsAddress.optional(),
  /** Own sign-in for calendar and contacts, where it differs from the mailbox. */
  dav_username: z.string().trim().min(1).refine(value => !value.includes(':')).optional(),
  dav_password: z.string().min(1).optional(),
  import: z.object({
    range_mode: z.enum(['months', 'all', 'future']),
    months_back: z.number().int().min(1).max(120).nullable(),
  }).strict().optional(),
}).strict().refine(value => value.mail_account_id || (value.email && value.password))

export type ProviderConnectRequest = z.infer<typeof providerConnectRequestSchema>

export const providerConnectionPartSchema = z.object({
  status: z.enum(['connected', 'needs_confirmation', 'not_found', 'login_refused', 'unreachable', 'skipped']),
  host: z.string().optional(),
  url: z.string().optional(),
  code: z.string().optional(),
})

export const providerConnectResponseSchema = z.object({
  mail: providerConnectionPartSchema,
  calendar: providerConnectionPartSchema,
  contacts: providerConnectionPartSchema,
  mail_account_id: z.string().nullable(),
  dav_account_id: z.string().optional(),
  apple: z.boolean(),
})

export type ProviderConnectionPart = z.infer<typeof providerConnectionPartSchema>
export type ProviderConnectResponse = z.infer<typeof providerConnectResponseSchema>
