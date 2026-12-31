import { createHash, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { NormalizedUiRouteSchema, Sha256Schema, TimestampSchema, UuidSchema } from './common'
import { PluginEventEnvelopeSchema } from './events'

export const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024
export const MAX_WEBHOOK_HEADER_COUNT = 64
export const MAX_WEBHOOK_QUERY_KEYS = 64

const hashesEqual = (left: string, right: string): boolean => {
  const leftBytes = Buffer.from(left, 'hex')
  const rightBytes = Buffer.from(right, 'hex')
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes)
}

export const PluginEventTypePatternV1Schema = z
  .string()
  .min(1)
  .max(240)
  .regex(/^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)*(?:\.\*|\.v[1-9][0-9]*)$/)

export const CoreEventTriggerInputV1Schema = z
  .object({
    trigger_input_version: z.literal(1),
    invocation_type: z.literal('core_event'),
    subscription_id: UuidSchema,
    event_pattern: PluginEventTypePatternV1Schema,
    event_filter_sha256: Sha256Schema.nullable(),
    replay: z.boolean(),
    delivered_at: TimestampSchema,
    event: PluginEventEnvelopeSchema,
  })
  .strict()
  .readonly()
export type CoreEventTriggerInputV1 = z.infer<typeof CoreEventTriggerInputV1Schema>

const WebhookHeaderNameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,99}$/)
const WebhookHeaderValueSchema = z.string().max(8192)

const WebhookHeadersSchema = z
  .record(WebhookHeaderNameSchema, z.array(WebhookHeaderValueSchema).min(1).max(16).readonly())
  .superRefine((headers, ctx) => {
    if (Object.keys(headers).length > MAX_WEBHOOK_HEADER_COUNT) {
      ctx.addIssue({ code: 'custom', message: 'PLUGIN_PAYLOAD_LIMIT_EXCEEDED' })
    }
    for (const forbidden of ['authorization', 'cookie', 'proxy-authorization', 'set-cookie']) {
      if (Object.prototype.hasOwnProperty.call(headers, forbidden)) {
        ctx.addIssue({
          code: 'custom',
          message: 'PLUGIN_SECURITY_VIOLATION',
          path: [forbidden],
        })
      }
    }
  })

const WebhookQuerySchema = z
  .record(z.string().regex(/^[A-Za-z0-9._~-]{1,200}$/), z.array(z.string().max(4096)).max(16))
  .superRefine((query, ctx) => {
    if (Object.keys(query).length > MAX_WEBHOOK_QUERY_KEYS) {
      ctx.addIssue({ code: 'custom', message: 'PLUGIN_PAYLOAD_LIMIT_EXCEEDED' })
    }
  })

const WebhookBodySchema = z
  .object({
    encoding: z.literal('base64'),
    data: z.string().max(Math.ceil(MAX_WEBHOOK_BODY_BYTES / 3) * 4),
    byte_length: z.number().int().min(0).max(MAX_WEBHOOK_BODY_BYTES),
    sha256: Sha256Schema,
  })
  .strict()
  .superRefine((body, ctx) => {
    const decoded = Buffer.from(body.data, 'base64')
    const canonical = decoded.toString('base64') === body.data
    const digest = createHash('sha256').update(decoded).digest('hex')
    if (
      !canonical ||
      decoded.byteLength !== body.byte_length ||
      !hashesEqual(digest, body.sha256)
    ) {
      ctx.addIssue({ code: 'custom', message: 'PLUGIN_PROTOCOL_INTEGRITY_INVALID' })
    }
  })
  .readonly()

const WebhookAuthenticationSchema = z.discriminatedUnion('profile', [
  z
    .object({ profile: z.literal('none'), verified: z.literal(true) })
    .strict()
    .readonly(),
  z
    .object({
      profile: z.enum(['bearer', 'hmac_sha256', 'host_ed25519']),
      verified: z.literal(true),
      credential_id: z.string().min(1).max(200),
      key_id: z.string().min(1).max(200).nullable(),
    })
    .strict()
    .readonly(),
])

export const WebhookTriggerInputV1Schema = z
  .object({
    trigger_input_version: z.literal(1),
    invocation_type: z.literal('webhook'),
    webhook_request_id: UuidSchema,
    endpoint_id: UuidSchema,
    received_at: TimestampSchema,
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
    path: NormalizedUiRouteSchema,
    query: WebhookQuerySchema,
    headers: WebhookHeadersSchema,
    body: WebhookBodySchema.nullable(),
    authentication: WebhookAuthenticationSchema,
  })
  .strict()
  .readonly()
export type WebhookTriggerInputV1 = z.infer<typeof WebhookTriggerInputV1Schema>

export const ScheduleTriggerInputV1Schema = z
  .object({
    trigger_input_version: z.literal(1),
    invocation_type: z.literal('schedule'),
    schedule_id: UuidSchema,
    schedule_key: z
      .string()
      .regex(/^[a-z][a-z0-9]*(?:[-_.][a-z0-9]+)*$/)
      .max(160),
    scheduled_for: TimestampSchema,
    triggered_at: TimestampSchema,
    timezone: z
      .string()
      .min(1)
      .max(100)
      .regex(/^(?:UTC|[A-Za-z_]+(?:\/[A-Za-z0-9_+.-]+)+)$/),
    misfire_policy: z.enum(['skip', 'run_once']),
    misfire: z.boolean(),
    concurrency_policy: z.enum(['allow', 'forbid', 'replace']),
  })
  .strict()
  .superRefine((input, ctx) => {
    if (Date.parse(input.triggered_at) < Date.parse(input.scheduled_for)) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_VALIDATION_FAILED',
        path: ['triggered_at'],
      })
    }
  })
  .readonly()
export type ScheduleTriggerInputV1 = z.infer<typeof ScheduleTriggerInputV1Schema>

export const PluginTriggerInputV1Schema = z.discriminatedUnion('invocation_type', [
  CoreEventTriggerInputV1Schema,
  WebhookTriggerInputV1Schema,
  ScheduleTriggerInputV1Schema,
])
export type PluginTriggerInputV1 = z.infer<typeof PluginTriggerInputV1Schema>

export const validatePluginTriggerInputV1 = (value: unknown): boolean =>
  PluginTriggerInputV1Schema.safeParse(value).success
