import { describe, expect, it } from 'vitest'
import {
  getAuthorizedSettingsRestorePath,
  isWorkspaceAdminTenant,
  normalizeSettingsPath,
  requiresWorkspaceAdmin,
} from './settings-route-policy'

describe('settings route policy', () => {
  it('restores only canonical public settings routes for ordinary members', () => {
    expect(getAuthorizedSettingsRestorePath('/settings/workspace/', false)).toBe(
      '/settings/workspace'
    )
    expect(getAuthorizedSettingsRestorePath('/settings/integrations', false)).toBe(
      '/settings/integrations'
    )
    expect(getAuthorizedSettingsRestorePath('/settings/appearance', false)).toBe(
      '/settings/appearance'
    )
    expect(getAuthorizedSettingsRestorePath('/settings/inbound-email/expert', false)).toBe(
      '/settings/inbound-email/expert'
    )
    expect(getAuthorizedSettingsRestorePath('/settings/memory/email_thread', false)).toBe(
      '/settings/memory/email_thread'
    )
    expect(requiresWorkspaceAdmin('/settings/memory')).toBe(false)
    expect(getAuthorizedSettingsRestorePath('/settings/ai', false)).toBeNull()
    expect(getAuthorizedSettingsRestorePath('/settings/semantic-memory', false)).toBeNull()
    expect(getAuthorizedSettingsRestorePath('/settings/hats', false)).toBeNull()
    expect(getAuthorizedSettingsRestorePath('/settings/system', false)).toBeNull()
  })

  it('allows canonical privileged settings routes only for a workspace administrator', () => {
    expect(getAuthorizedSettingsRestorePath('/settings/ai', true)).toBe('/settings/ai')
    expect(getAuthorizedSettingsRestorePath('/settings/provider-credentials', true)).toBe(
      '/settings/provider-credentials'
    )
    expect(getAuthorizedSettingsRestorePath('/settings/semantic-memory', true)).toBe(
      '/settings/semantic-memory'
    )
    expect(getAuthorizedSettingsRestorePath('/settings/wiki-editor', false)).toBe(
      '/settings/wiki-editor'
    )
    expect(getAuthorizedSettingsRestorePath('/settings/wiki-editor', true)).toBe(
      '/settings/wiki-editor'
    )
    expect(requiresWorkspaceAdmin('/settings/semantic-memory')).toBe(true)
    expect(requiresWorkspaceAdmin('/settings/wiki-editor')).toBe(false)
    expect(requiresWorkspaceAdmin('/settings/search/providers')).toBe(true)
    expect(requiresWorkspaceAdmin('/settings/workspace')).toBe(false)
    expect(requiresWorkspaceAdmin('/settings/appearance')).toBe(false)
    expect(requiresWorkspaceAdmin('/settings/inbound-email/expert')).toBe(false)
  })

  it('rejects malformed or non-settings values from local storage', () => {
    expect(normalizeSettingsPath('//example.test/settings/ai')).toBeNull()
    expect(normalizeSettingsPath('/settings/ai?next=/admin')).toBeNull()
    expect(normalizeSettingsPath('/settings/ai#credentials')).toBeNull()
    expect(normalizeSettingsPath('/settings\\ai')).toBeNull()
    expect(getAuthorizedSettingsRestorePath('/admin', true)).toBeNull()
  })

  it('derives administrative authority from server-backed tenant state', () => {
    expect(isWorkspaceAdminTenant({ id: 'tenant-a', role: 'admin' })).toBe(true)
    expect(isWorkspaceAdminTenant({ id: 'tenant-a', role: 'member' })).toBe(false)
    expect(isWorkspaceAdminTenant({ id: 'tenant-a', is_platform_admin: true })).toBe(true)
    expect(isWorkspaceAdminTenant(null)).toBe(false)
  })
})
