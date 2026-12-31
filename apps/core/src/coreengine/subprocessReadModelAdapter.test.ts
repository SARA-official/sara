import type { Kysely } from 'kysely'
import { describe, expect, it, vi } from 'vitest'

import type { Database } from '../config/database'
import type { TenantAccessService } from '../services/TenantAccessService'
import {
  SubprocessAdminOnlyAuthorizationPort,
  SubprocessReadModelSourcePort,
  UnreachableTeamCapabilityReadPort,
} from './subprocessReadModelAdapter'

/**
 * Minimal in-memory stand-in for the one Kysely shape `SubprocessReadModelSourcePort` uses:
 * `selectFrom(table).select(cols).where(col, op, value)... .execute()/.executeTakeFirst()`. Table
 * contents are plain arrays the test seeds directly, so a test can assert tenant scoping and
 * result mapping without a real Postgres connection.
 */
function fakeDb(tables: {
  agent_subprocess_dispatch: Record<string, unknown>[]
  agent_subprocess_result: Record<string, unknown>[]
}): Kysely<Database> {
  function project(row: Record<string, unknown>, cols: readonly string[] | null) {
    if (!cols) return { ...row }
    const projected: Record<string, unknown> = {}
    for (const col of cols) projected[col] = row[col]
    return projected
  }

  function selectFrom(table: keyof typeof tables) {
    let rows = [...tables[table]]
    let cols: readonly string[] | null = null
    const builder = {
      select(columns: readonly string[]) {
        cols = columns
        return builder
      },
      where(column: string, op: string, value: unknown) {
        rows = rows.filter((row) => {
          if (op === '=') return row[column] === value
          if (op === 'in') return Array.isArray(value) && value.includes(row[column])
          throw new Error(`fakeDb: unsupported operator "${op}"`)
        })
        return builder
      },
      async execute() {
        return rows.map((row) => project(row, cols))
      },
      async executeTakeFirst() {
        return rows.length > 0 ? project(rows[0], cols) : undefined
      },
    }
    return builder
  }

  return { selectFrom } as unknown as Kysely<Database>
}

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'
const OWNER = '33333333-3333-4333-8333-333333333333'

function dispatchRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'dispatch-target',
    tenant_id: TENANT_A,
    owner_employee_id: OWNER,
    parent_session_id: 'session-parent',
    child_session_id: 'session-child',
    ...overrides,
  }
}

describe('SubprocessReadModelSourcePort', () => {
  it('returns the subprocess detail sources for a same-tenant read', async () => {
    const db = fakeDb({
      agent_subprocess_dispatch: [dispatchRow()],
      agent_subprocess_result: [],
    })
    const port = new SubprocessReadModelSourcePort(db)

    const result = await port.loadSubprocess({
      tenantId: TENANT_A,
      subprocessId: 'dispatch-target',
    })

    expect(result).not.toBeNull()
    expect(result!.subprocessRef).toBe('subprocess:dispatch-target')
    expect(result!.requesterEmployeeId).toBe(OWNER)
    expect(result!.responseOwnerEmployeeId).toBe(OWNER)
    expect(result!.sources).toEqual([
      {
        tenantId: TENANT_A,
        subprocessRef: 'subprocess:dispatch-target',
        ownerEmployeeId: OWNER,
        workRef: 'session:session-parent',
        parentSubprocessRef: null,
        state: 'running',
        resultRef: null,
        deliveryState: 'not_ready',
        deliveryBlockedReasonCode: null,
      },
    ])
  })

  it('scopes a cross-tenant read to nothing rather than leaking another tenant row', async () => {
    // Dispatch row genuinely belongs to TENANT_A; the same id is looked up under TENANT_B.
    const db = fakeDb({
      agent_subprocess_dispatch: [dispatchRow({ tenant_id: TENANT_A })],
      agent_subprocess_result: [],
    })
    const port = new SubprocessReadModelSourcePort(db)

    const result = await port.loadSubprocess({
      tenantId: TENANT_B,
      subprocessId: 'dispatch-target',
    })

    expect(result).toBeNull()
  })

  it('maps a completed result onto the projection source', async () => {
    const db = fakeDb({
      agent_subprocess_dispatch: [dispatchRow()],
      agent_subprocess_result: [
        {
          id: 'result-1',
          tenant_id: TENANT_A,
          subprocess_id: 'dispatch-target',
          terminal_status: 'completed',
          outbox_state: 'delivered',
          blocked_reason: null,
        },
      ],
    })
    const port = new SubprocessReadModelSourcePort(db)

    const result = await port.loadSubprocess({
      tenantId: TENANT_A,
      subprocessId: 'dispatch-target',
    })

    expect(result!.sources[0]).toMatchObject({
      state: 'completed',
      resultRef: 'result:result-1',
      deliveryState: 'delivered',
      deliveryBlockedReasonCode: null,
    })
  })

  it('maps a delivery-blocked outbox state and preserves its blocked reason', async () => {
    const db = fakeDb({
      agent_subprocess_dispatch: [dispatchRow()],
      agent_subprocess_result: [
        {
          id: 'result-1',
          tenant_id: TENANT_A,
          subprocess_id: 'dispatch-target',
          terminal_status: 'completed',
          outbox_state: 'delivery_blocked',
          blocked_reason: 'recipient_mailbox_full',
        },
      ],
    })
    const port = new SubprocessReadModelSourcePort(db)

    const result = await port.loadSubprocess({
      tenantId: TENANT_A,
      subprocessId: 'dispatch-target',
    })

    expect(result!.sources[0]).toMatchObject({
      deliveryState: 'delivery_blocked',
      deliveryBlockedReasonCode: 'recipient_mailbox_full',
    })
  })

  it.each(['needs_input', 'budget_exhausted', 'deadline_exceeded'] as const)(
    'maps non-success terminal status "%s" to the failed execution state',
    async (terminalStatus) => {
      const db = fakeDb({
        agent_subprocess_dispatch: [dispatchRow()],
        agent_subprocess_result: [
          {
            id: 'result-1',
            tenant_id: TENANT_A,
            subprocess_id: 'dispatch-target',
            terminal_status: terminalStatus,
            outbox_state: 'delivery_blocked',
            blocked_reason: 'terminal_without_success',
          },
        ],
      })
      const port = new SubprocessReadModelSourcePort(db)

      const result = await port.loadSubprocess({
        tenantId: TENANT_A,
        subprocessId: 'dispatch-target',
      })

      expect(result!.sources[0].state).toBe('failed')
    }
  )

  it('includes a nested child dispatch as a descendant with the correct parent ref', async () => {
    const db = fakeDb({
      agent_subprocess_dispatch: [
        dispatchRow({
          id: 'root',
          parent_session_id: 'root-parent',
          child_session_id: 'root-child',
        }),
        dispatchRow({
          id: 'nested',
          parent_session_id: 'root-child',
          child_session_id: 'nested-child',
        }),
      ],
      agent_subprocess_result: [],
    })
    const port = new SubprocessReadModelSourcePort(db)

    const result = await port.loadSubprocess({ tenantId: TENANT_A, subprocessId: 'root' })

    expect(result!.sources).toHaveLength(2)
    const nested = result!.sources.find((source) => source.subprocessRef === 'subprocess:nested')
    expect(nested?.parentSubprocessRef).toBe('subprocess:root')
  })

  it('returns null for an id that does not exist in any tenant', async () => {
    const db = fakeDb({ agent_subprocess_dispatch: [], agent_subprocess_result: [] })
    const port = new SubprocessReadModelSourcePort(db)

    const result = await port.loadSubprocess({ tenantId: TENANT_A, subprocessId: 'missing' })

    expect(result).toBeNull()
  })
})

describe('SubprocessAdminOnlyAuthorizationPort', () => {
  function tenantAccess(isPlatformAdmin: boolean) {
    return { isPlatformAdmin: vi.fn(async () => isPlatformAdmin) } satisfies Pick<
      TenantAccessService,
      'isPlatformAdmin'
    >
  }

  it('allows a platform admin to read the subprocess subject', async () => {
    const access = tenantAccess(true)
    const port = new SubprocessAdminOnlyAuthorizationPort(access)

    const allowed = await port.canRead({
      tenantId: TENANT_A,
      actorId: 'admin-1',
      subject: { kind: 'subprocess', subprocessId: 'dispatch-target' },
    })

    expect(allowed).toBe(true)
    expect(access.isPlatformAdmin).toHaveBeenCalledWith('admin-1')
  })

  it('rejects a non-admin caller', async () => {
    const access = tenantAccess(false)
    const port = new SubprocessAdminOnlyAuthorizationPort(access)

    const allowed = await port.canRead({
      tenantId: TENANT_A,
      actorId: 'regular-user-1',
      subject: { kind: 'subprocess', subprocessId: 'dispatch-target' },
    })

    expect(allowed).toBe(false)
  })

  it('fails closed for a subject this port was never authorized to decide', async () => {
    const access = tenantAccess(true)
    const port = new SubprocessAdminOnlyAuthorizationPort(access)

    const allowed = await port.canRead({
      tenantId: TENANT_A,
      actorId: 'admin-1',
      subject: { kind: 'team_overview' },
    })

    expect(allowed).toBe(false)
    expect(access.isPlatformAdmin).not.toHaveBeenCalled()
  })
})

describe('UnreachableTeamCapabilityReadPort', () => {
  it('rejects if ever called, since no registered subprocess route reaches it', async () => {
    const port = new UnreachableTeamCapabilityReadPort()
    await expect(port.loadProducerAvailability()).rejects.toThrow(/subprocess/)
  })
})
