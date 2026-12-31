import { z } from 'zod'

/** Discovery accepts only the mailbox address. Provider proposals never include passwords or tokens. */
export const mailSetupDiscoveryRequestSchema = z.object({
  email: z.string().trim().email(),
}).strict()
export type MailSetupDiscoveryRequest = z.infer<typeof mailSetupDiscoveryRequestSchema>

export const mailSetupDiscoveryProbeSchema = z.object({
  method: z.enum(['autoconfig', 'srv']),
  outcome: z.enum(['found', 'not_found', 'blocked', 'invalid', 'unavailable']),
}).strict()

export const mailSetupDiscoveryCandidateSchema = z.object({
  host: z.string(),
  port: z.union([z.literal(143), z.literal(993)]),
  secure: z.boolean(),
  username: z.string(),
  source: z.enum(['autoconfig', 'srv']),
  priority: z.number().int().nullable(),
}).strict()

export const mailSetupDiscoveryResponseSchema = z.object({
  status: z.enum(['ready', 'oauth', 'manual']),
  profile_id: z.string().nullable(),
  profile_revision: z.number().int().nonnegative().nullable(),
  oauth_provider: z.enum(['google', 'microsoft']).nullable(),
  imap: z.object({
    host: z.string(),
    port: z.union([z.literal(143), z.literal(993)]),
    secure: z.boolean(),
    username: z.string(),
  }).strict().nullable(),
  password_hint: z.object({
    kind: z.literal('app_password'),
    help_url: z.string().url(),
  }).strict().nullable(),
  source: z.enum(['profile', 'autoconfig', 'srv', 'none']),
  candidates: z.array(mailSetupDiscoveryCandidateSchema),
  limitations: z.array(z.string()),
  probes: z.array(mailSetupDiscoveryProbeSchema),
}).strict()
export type MailSetupDiscoveryResponse = z.infer<typeof mailSetupDiscoveryResponseSchema>

export const MAIL_SETUP_CONNECTION_CODES = [
  'IMAP_LOGIN_REJECTED',
  'IMAP_DNS_FAILED',
  'IMAP_TIMEOUT',
  'IMAP_TLS_FAILED',
  'IMAP_CONNECT_FAILED',
  'MAIL_SERVER_INVALID_HOST',
  'MAIL_SERVER_INTERNAL_ADDRESS',
  'MAIL_SERVER_PORT_NOT_ALLOWED',
  'MAIL_SERVER_TLS_REQUIRED',
  'MAIL_SERVER_STARTTLS_REQUIRED',
  'MAIL_SERVER_STARTTLS_UNSUPPORTED',
] as const

export const mailSetupConnectionCodeSchema = z.enum(MAIL_SETUP_CONNECTION_CODES)
export type MailSetupConnectionCode = z.infer<typeof mailSetupConnectionCodeSchema>

export const mailSetupConnectionErrorKindSchema = z.enum(['policy', 'authentication', 'dns', 'tls', 'timeout', 'network', 'unknown'])
export type MailSetupConnectionErrorKind = z.infer<typeof mailSetupConnectionErrorKindSchema>
export const mailSetupConnectionErrorSchema = z.object({
  error: z.string(), code: mailSetupConnectionCodeSchema, kind: mailSetupConnectionErrorKindSchema,
}).strict()
export type MailSetupConnectionError = z.infer<typeof mailSetupConnectionErrorSchema>
export const mailSetupDiscoveryErrorSchema = z.object({
  error: z.string(), code: z.enum(['MAIL_DISCOVERY_INVALID_INPUT', 'MAIL_DISCOVERY_FAILED', 'MAIL_DISCOVERY_BUSY']),
}).strict()
