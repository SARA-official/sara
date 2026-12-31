import { z } from 'zod'
import {
  JsonValueSchema,
  MAX_INLINE_PAYLOAD_BYTES,
  TimestampSchema,
  UuidSchema,
  VersionedTypeSchema,
  addSerializedJsonLimitIssue,
} from './common'

export const PluginEventEnvelopeSchema = z
  .object({
    specversion: z.literal('1.0'),
    id: UuidSchema,
    type: VersionedTypeSchema,
    source: z.string().min(1).max(300),
    time: TimestampSchema,
    tenant_id: UuidSchema,
    subject: z.string().max(500).nullable().optional(),
    correlation_id: UuidSchema,
    causation_id: UuidSchema.nullable().optional(),
    producer: z
      .object({
        id: z.string().min(1).max(200),
        sequence: z.number().int().nonnegative(),
      })
      .strict(),
    data: JsonValueSchema,
    meta: z.record(z.string(), JsonValueSchema).optional(),
  })
  .strict()
  .superRefine((event, ctx) => {
    addSerializedJsonLimitIssue(
      event,
      MAX_INLINE_PAYLOAD_BYTES,
      ctx,
      'PLUGIN_PAYLOAD_LIMIT_EXCEEDED'
    )
  })
export type PluginEventEnvelope = z.infer<typeof PluginEventEnvelopeSchema>

export const KnownPluginEventSchema = z.discriminatedUnion('type', [
  PluginEventEnvelopeSchema.safeExtend({
    type: z.literal('plugin.lifecycle.activated.v1'),
    data: z.object({ installation_id: UuidSchema, version: z.string() }).strict(),
  }),
  PluginEventEnvelopeSchema.safeExtend({
    type: z.literal('plugin.lifecycle.deactivated.v1'),
    data: z.object({ installation_id: UuidSchema, reason: z.string().min(1).max(500) }).strict(),
  }),
  PluginEventEnvelopeSchema.safeExtend({
    type: z.literal('core.task.created.v1'),
    data: z.record(z.string(), JsonValueSchema),
  }),
])
export type KnownPluginEvent = z.infer<typeof KnownPluginEventSchema>
