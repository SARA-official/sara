import { z } from 'zod'

const timestampSchema = z.string().datetime({ offset: true })

export const PluginListReleaseSchema = z.strictObject({
  id: z.string().uuid(),
  version: z.string().min(1),
  api_version: z.string().min(1),
  status: z.enum(['staged', 'eligible', 'retired', 'failed', 'revoked']),
  released_at: timestampSchema,
})

export const PluginListPublicationSchema = z.strictObject({
  generation: z.number().int().positive(),
  activated_at: timestampSchema,
  release: PluginListReleaseSchema,
})

export const PluginListInstallationSchema = z.strictObject({
  id: z.string().uuid(),
  state: z.enum([
    'draft',
    'testing',
    'active',
    'disabled',
    'uninstall_pending',
    'uninstalled',
    'failed',
  ]),
  disabled_reason: z.string().nullable(),
  disabled_at: timestampSchema.nullable(),
  uninstall_requested_at: timestampSchema.nullable(),
  uninstalled_at: timestampSchema.nullable(),
  publication: PluginListPublicationSchema.nullable(),
})

export const PluginListItemSchema = z.strictObject({
  id: z.string().uuid(),
  slug: z.string().regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/),
  name: z.string().min(1).max(160),
  description: z.string().nullable(),
  publisher: z.string().min(1),
  trust_level: z.enum(['internal', 'verified']),
  status: z.enum(['active', 'deprecated', 'blocked']),
  installation: PluginListInstallationSchema.nullable(),
})

/** Canonical tenant-scoped response for GET /api/plugins. */
export const PluginListResponseSchema = z.strictObject({
  schema: z.literal('sara.plugins.list.v1'),
  state: z.literal('available'),
  scope: z.strictObject({
    kind: z.literal('tenant'),
    tenant_id: z.string().uuid(),
  }),
  items: z.array(PluginListItemSchema).max(100),
  page: z.strictObject({
    limit: z.number().int().min(1).max(100),
    next_cursor: z.string().min(1).nullable(),
  }),
})

export type PluginListResponse = z.infer<typeof PluginListResponseSchema>
export type PluginListItem = z.infer<typeof PluginListItemSchema>
