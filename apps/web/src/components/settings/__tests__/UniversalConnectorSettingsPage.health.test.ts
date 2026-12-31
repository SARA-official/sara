import { createTranslator } from 'next-intl'
import { describe, expect, it } from 'vitest'
import settings from '../../../../messages/en/settings.json'
import {
  getUconnectorConnectionHealthView,
  getUconnectorCredentialInputCopy,
  type ConnectorTranslator,
} from '../UniversalConnectorSettingsPage'
import type { UconnectorConnection } from '@/lib/api/uconnector'

const t = createTranslator({
  locale: 'en',
  messages: { settings },
  namespace: 'settings.universalConnector',
}) as unknown as ConnectorTranslator

function connection(overrides: Partial<UconnectorConnection> = {}): UconnectorConnection {
  return {
    id: 'connection-1',
    display_name: 'Imported CRM',
    base_url: 'https://api.example.test',
    auth_mode: 'api_key_header',
    auth_header_name: 'x-api-key',
    auth_query_param_name: null,
    credential_api_key_id: 'credential-1',
    credential_present: true,
    credential_revision: 1,
    overall_status: 'verification_required',
    health: {
      auth_state: 'unverified',
      verified_revision: null,
      verified_at: null,
      stale_at: null,
      checked_at: null,
      probe: {},
      safe_error: null,
      safe_message: null,
    },
    write_access: {
      enabled: false,
      revision: 0,
      enabled_at: null,
      enabled_by: null,
    },
    openapi_url: null,
    postman_url: null,
    docs_url: null,
    status: 'draft',
    status_message: null,
    last_tested_at: null,
    last_discovered_at: null,
    last_error_json: null,
    metadata_json: {},
    created_at: '2026-07-11T08:00:00.000Z',
    updated_at: '2026-07-11T08:00:00.000Z',
    hat_ids: [],
    ...overrides,
  }
}

describe('uConnector connection health presentation', () => {
  it('never renders a stored but unverified credential as connected', () => {
    const view = getUconnectorConnectionHealthView(
      connection({
        status: 'connected',
        overall_status: 'connected',
        health: {
          ...connection().health,
          auth_state: 'unverified',
        },
      }),
      t
    )

    expect(view.overallStatus).toBe('verification_required')
    expect(view.label).toBe('Verification required')
    expect(view.credentialLabel).toBe('Credential stored')
  })

  it('shows imported connections without credentials as requiring a credential', () => {
    const imported = connection({
      credential_api_key_id: null,
      credential_present: false,
      credential_revision: 0,
      overall_status: 'credentials_required',
      health: {
        ...connection().health,
        auth_state: 'missing',
      },
    })

    const view = getUconnectorConnectionHealthView(imported, t)
    const input = getUconnectorCredentialInputCopy(imported, t)

    expect(view.label).toBe('Credential required')
    expect(view.credentialLabel).toBe('Credential missing')
    expect(input.placeholder).toBe('Paste API key')
    expect(input.help).toContain('Imported connection files never contain API keys')
  })

  it('renders connected only after the current credential revision passed a protected read', () => {
    const verified = connection({
      status: 'connected',
      overall_status: 'connected',
      credential_revision: 3,
      health: {
        ...connection().health,
        auth_state: 'verified',
        verified_revision: 3,
        verified_at: '2026-07-11T08:30:00.000Z',
        checked_at: '2026-07-11T08:30:00.000Z',
      },
    })

    expect(getUconnectorConnectionHealthView(verified, t)).toMatchObject({
      overallStatus: 'connected',
      label: 'Connected',
      verificationLabel: 'Protected read verified',
    })
  })

  it('uses explicit credential presence for key input copy', () => {
    const input = getUconnectorCredentialInputCopy(connection(), t)

    expect(input.placeholder).toBe('Enter a new key to replace the stored credential')
    expect(input.help).toContain('A credential is stored')
    expect(input.help).toContain('secret is never returned')
  })

  it('provides actionable authentication failure copy without exposing provider errors', () => {
    const failed = connection({
      overall_status: 'authentication_failed',
      health: {
        ...connection().health,
        auth_state: 'rejected',
        checked_at: '2026-07-11T08:40:00.000Z',
        safe_error: { message: 'provider echoed secret-value' },
      },
    })

    const view = getUconnectorConnectionHealthView(failed, t)

    expect(view.label).toBe('Authentication failed')
    expect(view.action).toContain('Replace the API key')
    expect(JSON.stringify(view)).not.toContain('secret-value')
  })
})
