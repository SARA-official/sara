import { z } from 'zod'
import { AppUserSchema, TenantSchema, UserProfileSchema } from '@sara/contracts'

export const AUTH_STORAGE_KEYS = {
  session: 'sara.mobile.session',
  tenant: 'sara.mobile.tenant',
  selectedWorkspace: 'sara.mobile.selected-workspace',
} as const

export const MobileTenantContextSchema = TenantSchema.pick({
  id: true,
  name: true,
  settings: true,
})
  .passthrough()
  .transform((tenant) => ({
    id: tenant.id,
    name: tenant.name,
    settings: tenant.settings ?? {},
  }))

export const MobileSessionSchema = z
  .object({
    accessToken: z.string().min(1),
    refreshToken: z.string().min(1),
    expiresAt: z.number().nullable().optional(),
    user: AppUserSchema,
    profile: UserProfileSchema.optional(),
    tenant: MobileTenantContextSchema.nullable().optional(),
    selectedWorkspaceId: z.string().nullable().optional(),
  })
  .passthrough()

export type MobileTenantContext = z.infer<typeof MobileTenantContextSchema>
export type MobileSession = z.infer<typeof MobileSessionSchema>

export function serializeMobileSession(session: MobileSession): string {
  return JSON.stringify(session)
}

export function parseMobileSession(raw: string | null | undefined): MobileSession | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    const result = MobileSessionSchema.safeParse(parsed)
    return result.success ? result.data : null
  } catch {
    return null
  }
}

export function isMobileSessionExpired(session: MobileSession, now = Date.now()): boolean {
  if (!session.expiresAt) return false
  return session.expiresAt * 1000 <= now
}

export function deriveTenantContext(
  profile: z.infer<typeof UserProfileSchema>,
  fallbackName = 'Workspace'
): MobileTenantContext | null {
  if (!profile.tenant_id) return null
  return {
    id: profile.tenant_id,
    name: fallbackName,
    settings: {},
  }
}
