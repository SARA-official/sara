/**
 * Synthetic W00-A2 fixtures. These are contract fixtures, not seed data.
 * Addresses use invalid.test and all IDs are deterministic placeholders.
 */

export const baselineFixtures = {
  tenants: {
    alpha: '00000000-0000-4000-8000-000000000001',
    beta: '00000000-0000-4000-8000-000000000002',
  },
  users: {
    alphaOwner: '00000000-0000-4000-8000-000000000011',
    alphaLimited: '00000000-0000-4000-8000-000000000012',
    betaOwner: '00000000-0000-4000-8000-000000000013',
  },
  contacts: {
    alphaShared: {
      id: '00000000-0000-4000-8000-000000000101',
      tenantId: '00000000-0000-4000-8000-000000000001',
      displayName: 'Synthetic Shared Contact',
      emails: ['shared@invalid.test', 'alternate@invalid.test'],
      source: 'shared-mailbox',
      deletedAt: null,
    },
    alphaUnknownSource: {
      id: '00000000-0000-4000-8000-000000000102',
      tenantId: '00000000-0000-4000-8000-000000000001',
      displayName: null,
      emails: ['unknown-source@invalid.test'],
      source: null,
      deletedAt: null,
    },
    betaPrivate: {
      id: '00000000-0000-4000-8000-000000000103',
      tenantId: '00000000-0000-4000-8000-000000000002',
      displayName: 'Synthetic Tenant B Contact',
      emails: ['tenant-b@invalid.test'],
      source: 'synthetic-import',
      deletedAt: null,
    },
    alphaTrashed: {
      id: '00000000-0000-4000-8000-000000000104',
      tenantId: '00000000-0000-4000-8000-000000000001',
      displayName: 'Synthetic Trashed Contact',
      emails: ['trashed@invalid.test'],
      source: 'synthetic-import',
      deletedAt: '2030-01-01T00:00:00.000Z',
      purgeAt: '2030-01-31T00:00:00.000Z',
    },
  },
  visibility: {
    alphaOwnerMailbox: ['shared@invalid.test', 'owner-visible@invalid.test'],
    alphaLimitedMailbox: ['shared@invalid.test'],
    betaOwnerMailbox: ['tenant-b@invalid.test'],
  },
  waiting: {
    bothSides: { value: null, quality: 'unknown', counts: { us: 1, them: 1, none: 0, unknown: 0 } },
    completeNone: {
      value: 'none',
      quality: 'complete',
      counts: { us: 0, them: 0, none: 2, unknown: 0 },
    },
    unknownSource: {
      value: null,
      quality: 'unknown',
      counts: { us: 0, them: 0, none: 0, unknown: 1 },
    },
    newsletter: {
      value: null,
      quality: 'unknown',
      counts: { us: 0, them: 0, none: 0, unknown: 1 },
    },
    ccOnly: { value: 'none', quality: 'partial', counts: { us: 0, them: 0, none: 0, unknown: 1 } },
    delegatedReply: {
      value: null,
      quality: 'unknown',
      counts: { us: 0, them: 1, none: 0, unknown: 1 },
    },
    partialPeriod: {
      value: null,
      quality: 'partial',
      counts: { us: 0, them: 0, none: 0, unknown: 1 },
    },
    lateOlderImport: {
      value: null,
      quality: 'unknown',
      counts: { us: 1, them: 0, none: 0, unknown: 1 },
    },
    duplicateAcrossAccounts: {
      value: null,
      quality: 'partial',
      counts: { us: 0, them: 1, none: 0, unknown: 1 },
    },
  },
  unmatched: {
    pending: {
      addressRef: 'addr-synthetic-pending',
      disposition: 'pending',
      normalized: 'pending@invalid.test',
    },
    suggestionOnly: {
      addressRef: 'addr-synthetic-suggestion',
      disposition: 'pending',
      normalized: 'suggestion@invalid.test',
      nameQuality: 'suggestion',
    },
    suppressed: {
      addressRef: 'addr-synthetic-suppressed',
      disposition: 'ignored',
      normalized: 'suppressed@invalid.test',
    },
  },
  wikiConflict: {
    projectionId: 'projection-synthetic-contact',
    itemKey: 'synthetic.claim.1',
    sourceVersion: 'source-version-a',
    resolutionState: 'contested',
  },
  sendTimeout: {
    requestId: 'request-synthetic-timeout',
    state: 'delivery_unknown',
    providerMessageRef: null,
  },
} as const
