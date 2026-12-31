import { describe, expect, it } from 'vitest'
import {
  buildToolBrokerSourceSetAuthorization,
  parseToolBrokerSourceSetAuthorization,
} from './ToolBrokerStoredSourceAuthorization'

const email = {
  owner_user_id: '00000000-0000-4000-8000-000000000001',
  source_account_ids: [
    '00000000-0000-4000-8000-000000000002',
    '00000000-0000-4000-8000-000000000003',
  ],
  scope_digest: 'a'.repeat(64),
}

const connector = {
  connection_id: 'connection-1',
  resource_id: 'resource-1',
  resource_key: 'mail',
  provider: 'example',
  entity: 'email',
  capability_id: 'capability',
  capability_version: '1.0.0',
  adapter_id: 'adapter',
  adapter_version: '1.0.0',
  credential_api_key_id: 'credential-1',
  credential_revision: 2,
}

describe('Tool Broker stored source authorization', () => {
  it('keeps exact sorted source facts for mixed-source replay', () => {
    const descriptor = buildToolBrokerSourceSetAuthorization({
      emailScopes: [email],
      connectorTargets: [connector],
    })
    expect(parseToolBrokerSourceSetAuthorization(descriptor)).toEqual(descriptor)
  })

  it.each([
    { email_scopes: [], connector_targets: [] },
    { email_scopes: [{ ...email, source_account_ids: [] }], connector_targets: [] },
    {
      email_scopes: [{ ...email, source_account_ids: [...email.source_account_ids].reverse() }],
      connector_targets: [],
    },
    { email_scopes: [{ ...email, omitted: true }], connector_targets: [] },
    { email_scopes: [{ ...email, scope_digest: '' }], connector_targets: [] },
    { email_scopes: [], connector_targets: [{ ...connector, credential_revision: 0 }] },
    { email_scopes: [], connector_targets: [{ ...connector, credential_api_key_id: '' }] },
    { email_scopes: [], connector_targets: [{ ...connector, truncated: true }] },
  ])('rejects incomplete or malformed authority facts: %#', (entries) => {
    expect(
      parseToolBrokerSourceSetAuthorization({
        schema: 'sara.toolbroker.source-authorization.v1',
        kind: 'source_set',
        ...entries,
      })
    ).toBeNull()
  })

  it('rejects duplicate leaves rather than silently dropping them', () => {
    expect(() => buildToolBrokerSourceSetAuthorization({ emailScopes: [email, email] })).toThrow()
  })
})
