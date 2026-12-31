import { describe, expect, it, vi } from 'vitest'
import type { FastifyReply, FastifyRequest } from 'fastify'
import {
  requirePlatformDiagnostics,
  requireWorkspaceAiRuntimeManage,
  requireWorkspaceEmailGateAdmin,
  requireWorkspaceIntegrationCredentials,
  requireWorkspaceLabsAccess,
  requireWorkspacePromptManage,
  requireWorkspaceRuntimeProcess,
  requireWorkspaceSearchManage,
  requireWorkspaceSettingsAdmin,
  requireWorkspaceModulesManage,
} from './settingsCapabilities'

function request(
  user: Record<string, unknown>,
  tenantId: string | null = 'tenant-a'
): FastifyRequest {
  return { user, tenantId, tenantRole: user.tenant_role } as unknown as FastifyRequest
}

function reply() {
  const send = vi.fn()
  const status = vi.fn(() => ({ send }))
  const header = vi.fn()
  return { value: { status, header } as unknown as FastifyReply, status, send, header }
}

describe('settings capability boundaries', () => {
  it('rejects ordinary members from workspace-wide settings mutation', async () => {
    for (const guard of [
      requireWorkspaceSettingsAdmin,
      requireWorkspaceModulesManage,
      requireWorkspaceAiRuntimeManage,
      requireWorkspaceIntegrationCredentials,
      requireWorkspaceEmailGateAdmin,
      requireWorkspaceSearchManage,
      requireWorkspacePromptManage,
      requireWorkspaceRuntimeProcess,
    ]) {
      const response = reply()
      await guard(request({ id: 'user-a', tenant_role: 'member', role: 'member' }), response.value)
      expect(response.status).toHaveBeenCalledWith(403)
      expect(response.send).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'WORKSPACE_CAPABILITY_REQUIRED' })
      )
      expect(response.header).toHaveBeenCalledWith('Cache-Control', 'private, no-store')
    }
  })

  it('allows tenant admins and platform admins for an explicitly selected workspace', async () => {
    const tenantAdminReply = reply()
    await requireWorkspaceSettingsAdmin(
      request({ id: 'admin-a', tenant_role: 'admin', role: 'admin' }),
      tenantAdminReply.value
    )
    expect(tenantAdminReply.status).not.toHaveBeenCalled()
    expect(tenantAdminReply.header).toHaveBeenCalledWith('Cache-Control', 'private, no-store')

    const emailGateReply = reply()
    await requireWorkspaceEmailGateAdmin(
      request({ id: 'admin-a', tenant_role: 'admin', role: 'admin' }),
      emailGateReply.value
    )
    expect(emailGateReply.status).not.toHaveBeenCalled()

    const runtimeProcessReply = reply()
    await requireWorkspaceRuntimeProcess(
      request({ id: 'admin-a', tenant_role: 'admin', role: 'admin' }),
      runtimeProcessReply.value
    )
    expect(runtimeProcessReply.status).not.toHaveBeenCalled()

    const platformReply = reply()
    await requireWorkspaceSettingsAdmin(
      request({ id: 'platform-a', is_platform_admin: true, tenant_role: 'member' }),
      platformReply.value
    )
    expect(platformReply.status).not.toHaveBeenCalled()
  })

  it('requires an explicit selected tenant and ignores a legacy role field alone', async () => {
    const absentTenant = reply()
    await requireWorkspaceSettingsAdmin(
      request({ id: 'platform-a', is_platform_admin: true }, null),
      absentTenant.value
    )
    expect(absentTenant.status).toHaveBeenCalledWith(400)

    const runtimeProcessWithoutTenant = reply()
    await requireWorkspaceRuntimeProcess(
      request({ id: 'platform-a', is_platform_admin: true }, null),
      runtimeProcessWithoutTenant.value
    )
    expect(runtimeProcessWithoutTenant.status).toHaveBeenCalledWith(400)

    const legacyAdmin = reply()
    await requireWorkspaceSettingsAdmin(
      request({ id: 'legacy-a', role: 'admin', tenant_role: 'member' }),
      legacyAdmin.value
    )
    expect(legacyAdmin.status).toHaveBeenCalledWith(403)
  })

  it('keeps platform diagnostics unavailable to tenant admins', async () => {
    const tenantAdminReply = reply()
    await requirePlatformDiagnostics(
      request({ id: 'admin-a', tenant_role: 'admin', role: 'admin' }),
      tenantAdminReply.value
    )
    expect(tenantAdminReply.status).toHaveBeenCalledWith(403)

    const platformReply = reply()
    await requirePlatformDiagnostics(
      request({ id: 'platform-a', is_platform_admin: true }),
      platformReply.value
    )
    expect(platformReply.status).not.toHaveBeenCalled()
  })

  it('keeps experimental Labs surfaces behind the workspace-admin capability boundary', async () => {
    const memberReply = reply()
    await requireWorkspaceLabsAccess(
      request({ id: 'member-a', tenant_role: 'member', role: 'member' }),
      memberReply.value
    )
    expect(memberReply.status).toHaveBeenCalledWith(403)

    const adminReply = reply()
    await requireWorkspaceLabsAccess(
      request({ id: 'admin-a', tenant_role: 'admin', role: 'admin' }),
      adminReply.value
    )
    expect(adminReply.status).not.toHaveBeenCalled()
  })
})

it('allows module management only for an admin in an active tenant', async () => {
  for (const user of [
    { id: 'admin', tenant_role: 'admin' },
    { id: 'platform', is_platform_admin: true },
  ]) {
    const allowed = reply()
    await requireWorkspaceModulesManage(request(user), allowed.value)
    expect(allowed.status).not.toHaveBeenCalled()
  }
  const missing = reply()
  await requireWorkspaceModulesManage(
    request({ id: 'platform', is_platform_admin: true }, null),
    missing.value
  )
  expect(missing.status).toHaveBeenCalledWith(400)
})
