import { describe, expect, it, vi } from 'vitest'

// The derivation is pure; nothing here may open a database connection.
vi.mock('../config/database', () => ({
  getDatabase: () => {
    throw new Error('no database in this unit test')
  },
}))
vi.mock('./TenantSettingsService', () => ({
  tenantSettingsService: {},
  TenantSettingMutationError: class TenantSettingMutationError extends Error {},
}))

import {
  OWN_IDENTITY_THRESHOLDS,
  WORKSPACE_IDENTITY_BLOCK_MAX_WAIT_MS,
  OwnIdentityService,
  buildWorkspaceIdentityBlock,
  deriveOwnIdentity,
  type OwnIdentityInboundRow,
  type OwnIdentityInputs,
  type StoredOwnIdentityEntry,
} from './OwnIdentityService'

const NOW = new Date('2026-10-08T20:00:00.000Z')
const OWNER = 'user-owner'
const COLLEAGUE = 'user-colleague'

function evidence(
  addr: string,
  senders: number,
  perSender: number,
  lastAt = '2026-09-01T00:00:00.000Z',
  userId = OWNER
): OwnIdentityInboundRow[] {
  const host = addr.split('@')[1]!
  return Array.from({ length: senders }, (_, index) => ({
    kind: 'evidence' as const,
    host,
    addr,
    sender_host: `mail.sender${index}.example-corp${index}.com`,
    user_id: userId,
    messages: perSender,
    first_at: '2024-06-01T00:00:00.000Z',
    last_at: lastAt,
  }))
}

function total(host: string, messages: number): OwnIdentityInboundRow {
  return {
    kind: 'total',
    host,
    addr: null,
    sender_host: null,
    user_id: null,
    messages,
    first_at: '2024-06-01T00:00:00.000Z',
    last_at: '2026-09-01T00:00:00.000Z',
  }
}

function inputs(overrides: Partial<OwnIdentityInputs> = {}): OwnIdentityInputs {
  return {
    computedAt: NOW,
    inboundComplete: true,
    workspaceName: 'Acme',
    seeds: [
      { source: 'mailbox_account', value: 'Owner@Main-Brand-fixture.com', user_id: OWNER },
      { source: 'mailbox_account', value: 'sara.test_user@gmail.com', user_id: OWNER },
      { source: 'mailbox_account', value: 'colleague@main-brand-fixture.com', user_id: COLLEAGUE },
      { source: 'user_email', value: 'tester@example.invalid', user_id: 'user-test' },
      { source: 'user_email', value: 'tester@reserved.example.com', user_id: 'user-test' },
      { source: 'mailbox_account', value: 'shared-connector@fourth-brand-fixture.com', user_id: null },
      { source: 'personal_website', value: 'https://www.second-brand.at/', user_id: OWNER },
      { source: 'personal_website', value: 'https://linkedin.com/in/owner', user_id: OWNER },
      {
        source: 'hat_identity',
        value: 'https://www.second-brand.at',
        user_id: null,
        label: 'Second Brand e.U.',
      },
      {
        source: 'hat_identity',
        value: 'https://Third-Brand-fixture.com/',
        user_id: null,
        label: 'Third <b>Brand</b>\nGmbH',
      },
      { source: 'hat_identity', value: 'fifth-brand.io', user_id: null, label: null },
    ],
    outbound: [
      {
        address: 'owner@main-brand-fixture.com',
        user_id: OWNER,
        messages: 1451,
        first_at: '2024-06-07T00:00:00.000Z',
        last_at: '2026-10-07T00:00:00.000Z',
      },
      {
        address: 'sara.test_user@gmail.com',
        user_id: OWNER,
        messages: 27,
        first_at: '2024-06-05T00:00:00.000Z',
        last_at: '2026-08-10T00:00:00.000Z',
      },
    ],
    inbound: [
      total('main-brand-fixture.com', 5200),
      total('gmail.com', 7800),
      // Third brand: one role address, many different outside senders, last mail a year ago.
      total('third-brand-fixture.com', 2101),
      ...evidence('system@third-brand-fixture.com', 16, 10, '2025-10-02T00:00:00.000Z'),
      // A client's mailboxes forwarded to us: many addresses, one sender domain each.
      total('client-agency-fixture.com', 549),
      ...evidence('a@client-agency-fixture.com', 1, 76),
      ...evidence('b@client-agency-fixture.com', 9, 12),
      // Enough senders, but the newest mail is older than the window.
      total('old-employer-fixture.com', 300),
      ...evidence('me@old-employer-fixture.com', 20, 10, '2023-01-01T00:00:00.000Z'),
      // A newsletter addressed to the vendor's own list address.
      total('vendor-fixture.com', 400),
      {
        kind: 'evidence',
        host: 'vendor-fixture.com',
        addr: 'news@vendor-fixture.com',
        sender_host: 'mail.vendor-fixture.com',
        user_id: OWNER,
        messages: 400,
        first_at: '2024-06-01T00:00:00.000Z',
        last_at: '2026-09-01T00:00:00.000Z',
      },
      // Three mails: counted, not listed.
      total('rare-fixture.com', 3),
      ...evidence('x@rare-fixture.com', 1, 3),
      // Another address on a consumer provider, in the colleague's mailbox.
      ...evidence('sara.other_user@gmail.com', 7, 5, '2026-08-10T00:00:00.000Z', COLLEAGUE),
    ],
    ...overrides,
  }
}

function derive(entries: StoredOwnIdentityEntry[] = [], viewerUserId: string | null = OWNER) {
  return deriveOwnIdentity({ inputs: inputs(), entries, revision: 3, viewerUserId, now: NOW })
}

function manual(
  kind: 'domain' | 'address',
  value: string,
  state: 'own' | 'not_own' | 'test_sender',
  userId: string | null = null
): StoredOwnIdentityEntry {
  return {
    kind,
    value,
    state,
    label: null,
    user_id: userId,
    changed_at: '2026-10-08T19:00:00.000Z',
    changed_by: OWNER,
  }
}

describe('deriveOwnIdentity', () => {
  it('applies identity-backed, outbound, website and strong inbound domains', () => {
    const identity = derive()
    expect(identity.domains.map((entry) => entry.domain).sort()).toEqual([
      'fifth-brand.io',
      'fourth-brand-fixture.com',
      'main-brand-fixture.com',
      'second-brand.at',
      'third-brand-fixture.com',
    ])
    const main = identity.domains.find((entry) => entry.domain === 'main-brand-fixture.com')!
    expect(main.source).toBe('mailbox_account')
    expect(main.evidence.map((entry) => entry.source)).toEqual([
      'mailbox_account',
      'outbound_from',
      'inbound_recipient',
    ])
    expect(main.evidence.find((entry) => entry.source === 'inbound_recipient')!.messages).toBe(5200)
    const third = identity.domains.find((entry) => entry.domain === 'third-brand-fixture.com')!
    expect(third.source).toBe('hat_identity')
    expect(third.evidence.find((entry) => entry.source === 'inbound_recipient')).toMatchObject({
      messages: 2101,
      evidence_messages: 160,
      sender_domains: 16,
    })
  })

  it('never makes a consumer provider, a profile site or a reserved name an own domain', () => {
    const all = [...derive().domains, ...derive().suggested].map((entry) => entry.domain)
    expect(all).not.toContain('gmail.com')
    expect(all).not.toContain('linkedin.com')
    expect(all).not.toContain('example.invalid')
    expect(all).not.toContain('example.com')
  })

  it('only suggests inbound domains below the thresholds and counts the rest', () => {
    const identity = derive()
    // 9 sender domains on the best address < 10; old-employer is outside the 24-month window.
    expect(identity.suggested.map((entry) => entry.domain)).toEqual([
      'client-agency-fixture.com',
      'old-employer-fixture.com',
    ])
    expect(identity.suggested.every((entry) => entry.strength === 'suggested')).toBe(true)
    // vendor-fixture.com only ever wrote to itself: no evidence at all. rare-fixture.com: 3 < 5 mails.
    expect(identity.below_suggestion_threshold).toBe(1)
    expect(OWN_IDENTITY_THRESHOLDS.inbound_strong_min_sender_domains_per_address).toBe(10)
  })

  it('keeps inbound evidence a suggestion when no identity-backed address exists', () => {
    const identity = deriveOwnIdentity({
      inputs: inputs({ seeds: [], outbound: [] }),
      entries: [],
      revision: 0,
      viewerUserId: OWNER,
      now: NOW,
    })
    expect(identity.identity_seed_present).toBe(false)
    expect(identity.domains).toEqual([])
    expect(identity.suggested.map((entry) => entry.domain)).toContain('third-brand-fixture.com')
  })

  it('lets manual entries win in both directions and reports what derivation said', () => {
    const identity = derive([
      manual('domain', 'third-brand-fixture.com', 'not_own'),
      manual('domain', 'client-agency-fixture.com', 'own'),
      manual('domain', 'brand-new.io', 'own'),
    ])
    const domains = identity.domains.map((entry) => entry.domain)
    expect(domains).not.toContain('third-brand-fixture.com')
    expect(domains).toContain('client-agency-fixture.com')
    expect(domains).toContain('brand-new.io')
    expect(identity.domains.find((entry) => entry.domain === 'brand-new.io')).toMatchObject({
      source: 'manual',
      manual: true,
      strength: 'strong',
    })
    expect(identity.suggested.map((entry) => entry.domain)).toEqual(['old-employer-fixture.com'])
    expect(identity.removed).toEqual([
      {
        kind: 'domain',
        value: 'third-brand-fixture.com',
        removed_at: '2026-10-08T19:00:00.000Z',
        derived_strength: 'strong',
      },
    ])
  })

  it('keeps same-domain colleagues suggested even with overwhelming inbound evidence', () => {
    const identity = deriveOwnIdentity({
      inputs: inputs({ inbound: evidence('coworker@main-brand-fixture.com', 30, 100) }),
      entries: [], revision: 0, viewerUserId: OWNER, now: NOW,
    })
    expect(identity.addresses.map(entry => entry.address)).not.toContain('coworker@main-brand-fixture.com')
    expect(identity.suggested_addresses).toContainEqual(expect.objectContaining({
      address: 'coworker@main-brand-fixture.com', source: 'inbound_recipient', strength: 'suggested',
    }))
    expect(derive([manual('address', 'coworker@main-brand-fixture.com', 'own', OWNER)]).addresses)
      .toContainEqual(expect.objectContaining({ address: 'coworker@main-brand-fixture.com', source: 'manual' }))
  })

  it('an exact test sender overrides mailbox ownership only for the selected viewer', () => {
    const entries = [manual('address', 'owner@main-brand-fixture.com', 'test_sender', OWNER)]
    const identity = derive(entries)
    expect(identity.addresses.map(entry => entry.address)).not.toContain('owner@main-brand-fixture.com')
    expect(identity.test_sender_addresses).toEqual(['owner@main-brand-fixture.com'])
    expect(derive(entries, COLLEAGUE).test_sender_addresses).toEqual([])
    expect(derive(entries, null).test_sender_addresses).toEqual([])
    expect(derive().test_sender_addresses).toEqual([])
  })

  it('returns only the viewer own addresses', () => {
    const owner = derive()
    const ownerAddresses = owner.addresses.map((entry) => entry.address)
    expect(ownerAddresses).toEqual(
      expect.arrayContaining([
        'owner@main-brand-fixture.com',
        'sara.test_user@gmail.com',
      ])
    )
    expect(ownerAddresses).not.toContain('colleague@main-brand-fixture.com')
    // An address nobody owns (workspace-scoped connector) is shown to no user; its domain counts.
    expect(ownerAddresses).not.toContain('shared-connector@fourth-brand-fixture.com')
    expect(owner.addresses.map((entry) => entry.address)).not.toContain('system@third-brand-fixture.com')
    expect(owner.suggested_addresses.map((entry) => entry.address)).toContain('system@third-brand-fixture.com')

    const colleague = derive([], COLLEAGUE)
    expect(colleague.addresses.map((entry) => entry.address)).toEqual(['colleague@main-brand-fixture.com'])
    expect(colleague.suggested_addresses.map((entry) => entry.address)).toEqual([
      'sara.other_user@gmail.com',
    ])
    // Domains are workspace-wide and identical for both viewers.
    expect(colleague.domains.map((entry) => entry.domain)).toEqual(
      owner.domains.map((entry) => entry.domain)
    )

    const anonymous = derive([], null)
    expect(anonymous.addresses).toEqual([])
    expect(anonymous.address_scope).toBe('none')
  })
})

describe('Hat company identity', () => {
  it('makes the company website an own domain and its name the label, nothing typed', () => {
    const identity = derive()
    const second = identity.domains.find((entry) => entry.domain === 'second-brand.at')!
    expect(second.label).toBe('Second Brand e.U.')
    expect(second.evidence.map((entry) => entry.source)).toEqual(['personal_website', 'hat_identity'])
    // Markup and line breaks never reach a label.
    expect(identity.domains.find((entry) => entry.domain === 'third-brand-fixture.com')!.label).toBe(
      'Third b Brand /b GmbH'
    )
    expect(identity.domains.find((entry) => entry.domain === 'fifth-brand.io')).toMatchObject({
      source: 'hat_identity',
      strength: 'strong',
      label: null,
    })
    const block = buildWorkspaceIdentityBlock(identity)!
    expect(block).toContain('Second Brand e.U. (second-brand.at)')
    // The workspace name is the tenant's, never a Hat's.
    expect(block).toContain('Workspace name: Acme')
  })

  it('lets a label typed by hand win, and a manual removal win over the Hat', () => {
    const labelled = derive([{ ...manual('domain', 'second-brand.at', 'own'), label: 'Zweitmarke' }])
    expect(labelled.domains.find((entry) => entry.domain === 'second-brand.at')!.label).toBe(
      'Zweitmarke'
    )
    const removed = derive([manual('domain', 'fifth-brand.io', 'not_own')])
    expect(removed.domains.map((entry) => entry.domain)).not.toContain('fifth-brand.io')
    expect(removed.removed[0]).toMatchObject({ value: 'fifth-brand.io', derived_strength: 'strong' })
  })

  it('applies a Hat company domain even when no mailbox is connected', () => {
    const identity = deriveOwnIdentity({
      inputs: inputs({
        seeds: [{ source: 'hat_identity', value: 'fifth-brand.io', user_id: null, label: 'Fifth' }],
        outbound: [],
      }),
      entries: [],
      revision: 0,
      viewerUserId: OWNER,
      now: NOW,
    })
    expect(identity.identity_seed_present).toBe(false)
    expect(identity.domains.map((entry) => entry.domain)).toEqual(['fifth-brand.io'])
  })
})

describe('buildWorkspaceIdentityBlock', () => {
  it('names the workspace, the domains and the viewer addresses', () => {
    const block = buildWorkspaceIdentityBlock(derive())!
    expect(block).toContain('Workspace name: Acme')
    expect(block).toContain('main-brand-fixture.com')
    expect(block).toContain('third-brand-fixture.com')
    expect(block).toContain('sara.test_user@gmail.com')
    expect(block).not.toContain('colleague@main-brand-fixture.com')
    expect(block).not.toContain('shared-connector@')
    // The colleague's block names the same domains and none of the owner's addresses.
    const colleagueBlock = buildWorkspaceIdentityBlock(derive([], COLLEAGUE))!
    expect(colleagueBlock).toContain('main-brand-fixture.com')
    expect(colleagueBlock).not.toContain('owner@main-brand-fixture.com')
    expect(colleagueBlock).not.toContain('sara.test_user@gmail.com')
    expect(colleagueBlock).not.toContain('system@third-brand-fixture.com')
    expect(Buffer.byteLength(block, 'utf8')).toBeLessThanOrEqual(1200)
  })

  it('says how many entries do not fit instead of dropping them silently', () => {
    const identity = derive()
    const block = buildWorkspaceIdentityBlock(identity, 330)!
    expect(Buffer.byteLength(block, 'utf8')).toBeLessThanOrEqual(330)
    expect(block).toMatch(/\(\+\d+ more, full list: Settings > Workspace\)/)
    expect(block).toContain(`Our domains (${identity.domains.length})`)
  })

  it('says so when the received-mail evidence was not ready', () => {
    const partial = deriveOwnIdentity({
      inputs: inputs({ inbound: [], inboundComplete: false }),
      entries: [],
      revision: 0,
      viewerUserId: OWNER,
      now: NOW,
    })
    expect(partial.inbound_evidence_complete).toBe(false)
    expect(partial.domains.map((entry) => entry.domain).sort()).toEqual([
      'fifth-brand.io',
      'fourth-brand-fixture.com',
      'main-brand-fixture.com',
      'second-brand.at',
      'third-brand-fixture.com',
    ])
    expect(buildWorkspaceIdentityBlock(partial)).toContain('Incomplete: received-mail evidence')
    expect(buildWorkspaceIdentityBlock(derive())).not.toContain('Incomplete')
  })

  it.each(['address sources', 'received-mail evidence'] as const)(
    'shares the address read when %s run past the wait window',
    async (slowRead) => {
      vi.useFakeTimers()
      try {
        const data = inputs()
        const { workspaceName, seeds, outbound } = data
        const addressSources = { workspaceName, seeds, outbound }
        const getSettingRecord = vi.fn().mockResolvedValue({ value: { entries: [
          manual('address', 'manual@main-brand-fixture.com', 'own', OWNER),
        ] }, revision: 1 })
        const own = new OwnIdentityService({ getSettingRecord, upsertSetting: vi.fn() })
        const source = own as unknown as {
          queryIdentity: (tenantId: string) => Promise<typeof addressSources>
          queryInbound: (tenantId: string) => Promise<OwnIdentityInboundRow[]>
          loadWorkspaceName: (tenantId: string, fallback: string | null) => Promise<string | null>
        }
        let finishSources!: (value: typeof addressSources) => void
        const sources = new Promise<typeof addressSources>(resolve => { finishSources = resolve })
        let finishInbound!: (rows: OwnIdentityInboundRow[]) => void
        const inbound = new Promise<OwnIdentityInboundRow[]>(resolve => { finishInbound = resolve })
        const baseRead = vi.spyOn(source, 'queryIdentity').mockReturnValue(sources)
        const inboundRead = vi.spyOn(source, 'queryInbound').mockReturnValue(inbound)
        const name = vi.spyOn(source, 'loadWorkspaceName').mockResolvedValue('Renamed workspace')

        const block = own.getWorkspaceIdentityBlock('tenant', OWNER)
        if (slowRead === 'received-mail evidence') finishSources(addressSources)
        await vi.advanceTimersByTimeAsync(WORKSPACE_IDENTITY_BLOCK_MAX_WAIT_MS)
        if (slowRead === 'address sources') finishSources(addressSources)

        const partial = await block
        expect(partial).toContain('Incomplete: received-mail evidence')
        expect(partial).toContain('Workspace name: Renamed workspace')
        expect(partial).toContain('owner@main-brand-fixture.com')
        expect(partial).toContain('sara.test_user@gmail.com')
        expect(partial).toContain('manual@main-brand-fixture.com')
        expect(partial).not.toContain('colleague@main-brand-fixture.com')
        expect(name).toHaveBeenCalledWith('tenant', data.workspaceName)
        expect(baseRead).toHaveBeenCalledTimes(1)
        expect(inboundRead).toHaveBeenCalledTimes(1)

        finishInbound(data.inbound)
        const complete = await own.getWorkspaceIdentityBlock('tenant', OWNER)
        expect(complete).toContain('Workspace name: Renamed workspace')
        expect(complete).not.toContain('Incomplete')
        expect(baseRead).toHaveBeenCalledTimes(1)
        expect(inboundRead).toHaveBeenCalledTimes(1)
      } finally {
        vi.useRealTimers()
      }
    },
  )

  it('returns null when nothing is known', () => {
    expect(buildWorkspaceIdentityBlock({ workspace_name: 'Acme', domains: [], addresses: [] })).toBeNull()
  })
})


describe('canonical address roles', () => {
  it('uses the shared identity sources and current overrides without loading inbound evidence', async () => {
    const data = inputs()
    const address = 'owner@main-brand-fixture.com'
    const getSettingRecord = vi.fn().mockResolvedValue({ value: { entries: [] }, revision: 0 })
    const own = new OwnIdentityService({ getSettingRecord, upsertSetting: vi.fn() })
    const source = own as unknown as {
      queryIdentity: (tenantId: string) => Promise<typeof data>
      queryInbound: (tenantId: string) => Promise<OwnIdentityInboundRow[]>
      loadWorkspaceName: (tenantId: string) => Promise<string | null>
    }
    const baseRead = vi.spyOn(source, 'queryIdentity').mockResolvedValue(data)
    const inboundRead = vi.spyOn(source, 'queryInbound').mockResolvedValue([])
    vi.spyOn(source, 'loadWorkspaceName').mockResolvedValue(data.workspaceName)

    expect((await own.getAddressRoles('tenant', OWNER)).get(address)).toBe('own')
    expect((await own.getAddressRoles('tenant', COLLEAGUE)).has(address)).toBe(false)
    expect(inboundRead).not.toHaveBeenCalled()
    getSettingRecord.mockResolvedValue({ value: { entries: [{
      kind: 'address', value: address, state: 'test_sender', user_id: OWNER, changed_at: NOW.toISOString(),
    }] }, revision: 1 })
    expect((await own.getAddressRoles('tenant', OWNER)).get(address)).toBe('test_sender')
    expect((await own.getOwnIdentity('tenant', { viewerUserId: OWNER })).test_sender_addresses).toContain(address)
    expect(baseRead).toHaveBeenCalledTimes(1)
    expect(inboundRead).toHaveBeenCalledTimes(1)
  })

  function service() {
    let value: { entries: StoredOwnIdentityEntry[] } = { entries: [] }
    let revision = 0
    const settings = {
      getSettingRecord: vi.fn(async () => ({ value, revision })),
      upsertSetting: vi.fn(async (input: { value: typeof value }) => {
        value = input.value; revision += 1
      }),
    }
    return { settings, service: new OwnIdentityService(settings as any, async () => inputs()) }
  }

  it('persists roles in the existing user-scoped manual list and undo restores derivation', async () => {
    const { service: own, settings } = service()
    await own.setEntry({ tenantId: 'tenant', userId: OWNER, kind: 'address',
      value: 'owner@main-brand-fixture.com', state: 'test_sender' })
    expect(settings.upsertSetting).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: 'tenant', key: 'workspace_own_identity', actorId: OWNER,
      value: { entries: [expect.objectContaining({ kind: 'address', state: 'test_sender', user_id: OWNER })] },
    }))
    expect((await own.getAddressRoles('tenant', OWNER)).get('owner@main-brand-fixture.com')).toBe('test_sender')
    expect((await own.getAddressRoles('tenant', COLLEAGUE)).has('owner@main-brand-fixture.com')).toBe(false)
    await own.setEntry({ tenantId: 'tenant', userId: OWNER, kind: 'address',
      value: 'owner@main-brand-fixture.com', state: 'derived' })
    expect((await own.getAddressRoles('tenant', OWNER)).get('owner@main-brand-fixture.com')).toBe('own')
  })

  it('rejects a domain test-sender role and missing address actor before persistence', async () => {
    const { service: own, settings } = service()
    await expect(own.setEntry({ tenantId: 'tenant', userId: OWNER, kind: 'domain',
      value: 'main-brand-fixture.com', state: 'test_sender' })).rejects.toThrow('exact address only')
    await expect(own.setEntry({ tenantId: 'tenant', userId: null, kind: 'address',
      value: 'owner@main-brand-fixture.com', state: 'test_sender' })).rejects.toThrow('needs a user')
    expect(settings.upsertSetting).not.toHaveBeenCalled()
  })

  it('does not promote an inbound plus-alias of an explicitly external test sender', () => {
    const identity = deriveOwnIdentity({
      inputs: inputs({ inbound: evidence('owner+tag@main-brand-fixture.com', 5, 20) }),
      entries: [manual('address', 'owner@main-brand-fixture.com', 'test_sender', OWNER)],
      revision: 0, viewerUserId: OWNER, now: NOW,
    })
    expect(identity.addresses.map(entry => entry.address)).not.toContain('owner+tag@main-brand-fixture.com')
    expect(identity.suggested_addresses).toContainEqual(expect.objectContaining({ address: 'owner+tag@main-brand-fixture.com' }))
  })
})
