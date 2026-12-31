import { describe, expect, expectTypeOf, it } from 'vitest'

import { PluginListResponseSchema, type PluginListResponse } from './plugins'

const tenantId = '00000000-0000-4000-8000-000000000001'

describe('plugin listing shared contract', () => {
  it('accepts a measured empty tenant listing', () => {
    const result = PluginListResponseSchema.parse({
      schema: 'sara.plugins.list.v1',
      state: 'available',
      scope: { kind: 'tenant', tenant_id: tenantId },
      items: [],
      page: { limit: 50, next_cursor: null },
    })

    expect(result.state).toBe('available')
    expectTypeOf(result).toEqualTypeOf<PluginListResponse>()
  })

  it('rejects private control-plane fields and partial publication data', () => {
    const base = {
      schema: 'sara.plugins.list.v1',
      state: 'available',
      scope: { kind: 'tenant', tenant_id: tenantId },
      page: { limit: 1, next_cursor: null },
    }
    const catalog = {
      id: '00000000-0000-4000-8000-000000000002',
      slug: 'mvp-light-probe',
      name: 'MVP Light Probe',
      description: null,
      publisher: 'SARA',
      trust_level: 'internal',
      status: 'active',
    }

    expect(
      PluginListResponseSchema.safeParse({
        ...base,
        items: [{ ...catalog, installation: null, storage_schema: 'plugin_i_private' }],
      }).success
    ).toBe(false)
    expect(
      PluginListResponseSchema.safeParse({
        ...base,
        items: [
          {
            ...catalog,
            installation: {
              id: '00000000-0000-4000-8000-000000000003',
              state: 'active',
              disabled_reason: null,
              disabled_at: null,
              uninstall_requested_at: null,
              uninstalled_at: null,
              publication: { generation: 1, activated_at: '2026-09-25T10:00:00.000Z' },
            },
          },
        ],
      }).success
    ).toBe(false)
  })

  it.each([
    'bundle_ref',
    'bundle_sha256',
    'ui_content_sha256',
    'signature',
    'validation_report_json',
  ])('rejects the private release field %s', (field) => {
    expect(
      PluginListResponseSchema.safeParse({
        schema: 'sara.plugins.list.v1',
        state: 'available',
        scope: { kind: 'tenant', tenant_id: tenantId },
        items: [
          {
            id: '00000000-0000-4000-8000-000000000002',
            slug: 'mvp-light-probe',
            name: 'MVP Light Probe',
            description: null,
            publisher: 'SARA',
            trust_level: 'internal',
            status: 'active',
            installation: {
              id: '00000000-0000-4000-8000-000000000003',
              state: 'active',
              disabled_reason: null,
              disabled_at: null,
              uninstall_requested_at: null,
              uninstalled_at: null,
              publication: {
                generation: 1,
                activated_at: '2026-09-25T10:00:00.000Z',
                release: {
                  id: '00000000-0000-4000-8000-000000000004',
                  version: '1.0.0',
                  api_version: 'v1',
                  status: 'eligible',
                  released_at: '2026-09-25T09:00:00.000Z',
                  [field]: 'private-release-data',
                },
              },
            },
          },
        ],
        page: { limit: 1, next_cursor: null },
      }).success
    ).toBe(false)
  })
})
