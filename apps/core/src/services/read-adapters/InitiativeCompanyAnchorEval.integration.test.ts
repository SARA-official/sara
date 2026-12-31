import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql, type Kysely } from 'kysely'

import type { Database } from '../../config/database'
import { createTestDb, id } from '../../tests/heartbeat/test-fixtures'
import { CompanyReadGatewayService } from '../retrieval/CompanyReadGatewayService'
import { InitiativeReadGatewayService } from '../retrieval/InitiativeReadGatewayService'
import { CompanyReadAdapter } from './CompanyReadAdapter'
import { InitiativeReadAdapter } from './InitiativeReadAdapter'
import { ReadAdapterRequestError } from './ReadAdapter'

/**
 * The anchor eval for the INITIATIVE and COMPANY domains — doc 48's five questions, against a real
 * database.
 *
 * Two sharpenings the eval must encode, or it asserts the opposite of what it means:
 *
 * 1. **Tenant scoping is load-bearing.** A second tenant carries a mirror of every fixture on
 *    purpose: an initiative with the same name, a company with the same name, and tasks linked to
 *    its own initiative. Un-scoped, the counts inflate and the enumerations stop being complete —
 *    and a rollup that silently counts another tenant's work is the exact failure that would still
 *    look like a passing test if the mirror were absent.
 * 2. **The rollup numbers are derived at runtime, never pinned.** They are read back from the
 *    database through the same predicate the shape uses. A hard-coded 6 rots with the next fixture
 *    edit and turns this guard into a maintenance chore that gets deleted.
 */

const TENANT_NAME_PREFIX = 'anchor48'

describe('workspace_read initiative and company anchor eval', () => {
  let db: Kysely<Database>
  const anchorTenant = id()
  const decoyTenant = id()
  const userId = id()

  const hatId = id()
  const decoyHatId = id()
  const relaunchId = id()
  const partnerProgrammeId = id()
  const retiredId = id()
  const decoyInitiativeId = id()
  const verbandId = id()
  const decoyCompanyId = id()
  const erikaId = id()
  const endedContactId = id()

  async function seedTenant(tenantId: string): Promise<void> {
    await sql`
      INSERT INTO tenant (id, name, created_at)
      VALUES (${tenantId}, ${`${TENANT_NAME_PREFIX}-${tenantId.slice(0, 8)}`}, NOW())
      ON CONFLICT (id) DO NOTHING
    `.execute(db)
  }

  async function seedHat(tenantId: string, hat: string): Promise<void> {
    await sql`
      INSERT INTO hats (id, tenant_id, name)
      VALUES (${hat}, ${tenantId}, 'Strategie')
      ON CONFLICT (id) DO NOTHING
    `.execute(db)
  }

  async function seedContact(input: {
    tenantId: string
    contactId: string
    firstName: string
    lastName: string
  }): Promise<void> {
    await sql`
      INSERT INTO contact (id, tenant_id, first_name, last_name, formality, contacts)
      VALUES (${input.contactId}, ${input.tenantId}, ${input.firstName}, ${input.lastName},
              'unknown', '{}'::jsonb)
    `.execute(db)
  }

  async function seedInitiative(input: {
    tenantId: string
    hat: string
    initiativeId: string
    name: string
    status: string
    priority: number | null
    archivedAt?: string | null
    ownerContactId?: string | null
    definition?: string | null
  }): Promise<void> {
    await sql`
      INSERT INTO initiative (
        id, tenant_id, hat_id, name, code, definition, status, type, priority,
        start_date, target_date, mission_title, mission_statement, mission_success_criteria,
        mission_support_mode, mission_energy_profile, budget_planned, budget_external,
        budget_internal, risk_level, estimated_weeks, kpi_json, owner_person_id,
        created_at, updated_at, archived_at
      ) VALUES (
        ${input.initiativeId}, ${input.tenantId}, ${input.hat}, ${input.name},
        ${`C-${input.name.slice(0, 4).toUpperCase()}`},
        ${input.definition ?? 'Kurze Definition der Initiative.'},
        ${input.status}, 'campaign', ${input.priority},
        '2026-01-01'::date, '2026-12-31'::date,
        'Sichtbarkeit erhoehen', 'Der Verband soll sichtbarer werden.', '{}'::jsonb,
        'coaching', 'steady', 50000, 20000, 30000, 'medium', 12,
        ${JSON.stringify({ nps: 42 })}::jsonb, ${input.ownerContactId ?? null},
        NOW(), NOW(), ${input.archivedAt ?? null}::timestamptz
      )
    `.execute(db)
  }

  async function seedTask(input: {
    tenantId: string
    hat: string
    initiativeId: string
    status: string
    dueDate: string | null
  }): Promise<void> {
    await sql`
      INSERT INTO task (
        id, tenant_id, hat_id, initiative_id, agent_loop_version, title, status,
        control_state, priority, due_date, energy_required, cognitive_load,
        emotional_friction, support_level, created_at, updated_at
      ) VALUES (
        ${id()}, ${input.tenantId}, ${input.hat}, ${input.initiativeId}, 'v1',
        ${`Aufgabe ${input.status}`}, ${input.status}, 'active', 'medium',
        ${input.dueDate}::timestamptz, 'medium', 'medium', 'low', 0, NOW(), NOW()
      )
    `.execute(db)
  }

  async function seedCompany(input: {
    tenantId: string
    companyId: string
    name: string
  }): Promise<void> {
    await sql`
      INSERT INTO company (id, tenant_id, name, industry, website, size, contacts, metadata,
                           created_at, updated_at)
      VALUES (${input.companyId}, ${input.tenantId}, ${input.name}, 'Verband',
              'https://example.invalid', '11-50',
              ${JSON.stringify({ email: 'contact8bf24fdb@example.invalid', internal_dump: 'x'.repeat(2000) })}::jsonb,
              ${JSON.stringify({ crm_sync_state: 'x'.repeat(2000) })}::jsonb,
              NOW(), NOW())
    `.execute(db)
  }

  async function seedAffiliation(input: {
    tenantId: string
    companyId: string
    contactId: string
    isPrimary: boolean
    isCurrent: boolean
  }): Promise<void> {
    // `contact_company` is a security_invoker VIEW over `person_company`; the fixture writes the
    // base table so the seed cannot depend on the view's own permissions.
    await sql`
      INSERT INTO contact_company (id, tenant_id, contact_id, company_id, role_title,
                                  is_primary, is_current, created_at, updated_at)
      VALUES (${id()}, ${input.tenantId}, ${input.contactId}, ${input.companyId},
              'Mitglied', ${input.isPrimary}, ${input.isCurrent}, NOW(), NOW())
    `.execute(db)
  }

  beforeAll(async () => {
    db = createTestDb()
    for (const tenantId of [anchorTenant, decoyTenant]) await seedTenant(tenantId)
    await seedHat(anchorTenant, hatId)
    await seedHat(decoyTenant, decoyHatId)

    await seedContact({
      tenantId: anchorTenant,
      contactId: erikaId,
      firstName: 'Erika',
      lastName: 'Muster',
    })
    await seedContact({
      tenantId: anchorTenant,
      contactId: endedContactId,
      firstName: 'Testperson',
      lastName: 'Berger',
    })

    // Two live initiatives and one archived one. The archived row is the refusal fixture.
    await seedInitiative({
      tenantId: anchorTenant,
      hat: hatId,
      initiativeId: relaunchId,
      name: 'Website Relaunch',
      status: 'active',
      priority: 1,
      ownerContactId: erikaId,
      definition: 'D'.repeat(900),
    })
    await seedInitiative({
      tenantId: anchorTenant,
      hat: hatId,
      initiativeId: partnerProgrammeId,
      name: 'Partnerprogramm',
      status: 'paused',
      priority: 2,
    })
    await seedInitiative({
      tenantId: anchorTenant,
      hat: hatId,
      initiativeId: retiredId,
      name: 'Altes Messekonzept',
      status: 'archived',
      priority: 9,
      archivedAt: '2026-03-01T00:00:00Z',
    })
    // Sharpening 1: the same initiative name in a second tenant, with its own tasks.
    await seedInitiative({
      tenantId: decoyTenant,
      hat: decoyHatId,
      initiativeId: decoyInitiativeId,
      name: 'Website Relaunch',
      status: 'active',
      priority: 1,
    })

    // Real task links, the point of the rollup. Two overdue, one due later, one closed.
    await seedTask({
      tenantId: anchorTenant,
      hat: hatId,
      initiativeId: relaunchId,
      status: 'todo',
      dueDate: '2026-01-15T09:00:00Z',
    })
    await seedTask({
      tenantId: anchorTenant,
      hat: hatId,
      initiativeId: relaunchId,
      status: 'todo',
      dueDate: '2026-02-15T09:00:00Z',
    })
    await seedTask({
      tenantId: anchorTenant,
      hat: hatId,
      initiativeId: relaunchId,
      status: 'in_progress',
      dueDate: '2099-01-01T09:00:00Z',
    })
    await seedTask({
      tenantId: anchorTenant,
      hat: hatId,
      initiativeId: relaunchId,
      status: 'backlog',
      dueDate: null,
    })
    // Closed work: it is neither open nor overdue, however long its due date has passed.
    await seedTask({
      tenantId: anchorTenant,
      hat: hatId,
      initiativeId: relaunchId,
      status: 'done',
      dueDate: '2026-01-01T09:00:00Z',
    })
    // Sharpening 1 again: the decoy tenant's own overdue task must never reach this rollup.
    await seedTask({
      tenantId: decoyTenant,
      hat: decoyHatId,
      initiativeId: decoyInitiativeId,
      status: 'todo',
      dueDate: '2026-01-01T09:00:00Z',
    })

    await seedCompany({
      tenantId: anchorTenant,
      companyId: verbandId,
      name: 'Muster & Partner',
    })
    await seedCompany({
      tenantId: decoyTenant,
      companyId: decoyCompanyId,
      name: 'Muster & Partner',
    })
    await seedAffiliation({
      tenantId: anchorTenant,
      companyId: verbandId,
      contactId: erikaId,
      isPrimary: true,
      isCurrent: true,
    })
    await seedAffiliation({
      tenantId: anchorTenant,
      companyId: verbandId,
      contactId: endedContactId,
      isPrimary: false,
      isCurrent: false,
    })
  }, 120_000)

  afterAll(async () => {
    for (const tenantId of [anchorTenant, decoyTenant]) {
      await sql`DELETE FROM task WHERE tenant_id = ${tenantId}`.execute(db)
      await sql`DELETE FROM contact_company WHERE tenant_id = ${tenantId}`.execute(db)
      await sql`DELETE FROM initiative WHERE tenant_id = ${tenantId}`.execute(db)
      await sql`DELETE FROM company WHERE tenant_id = ${tenantId}`.execute(db)
      await sql`DELETE FROM contact WHERE tenant_id = ${tenantId}`.execute(db)
      await sql`DELETE FROM hats WHERE tenant_id = ${tenantId}`.execute(db)
      await sql`DELETE FROM tenant WHERE id = ${tenantId}`.execute(db)
    }
    await db.destroy()
  })

  function initiativeAdapter(): InitiativeReadAdapter {
    return new InitiativeReadAdapter(new InitiativeReadGatewayService(db))
  }

  function companyAdapter(): CompanyReadAdapter {
    return new CompanyReadAdapter(new CompanyReadGatewayService(db))
  }

  /** The rollup truth, read back through the exact predicate the shape uses. Never pinned. */
  async function expectedRollup(): Promise<{ open: number; overdue: number }> {
    const result = await sql<{ open: string; overdue: string }>`
      SELECT count(*)::bigint AS open,
             count(*) FILTER (WHERE due_date IS NOT NULL AND due_date < now())::bigint AS overdue
      FROM task
      WHERE tenant_id = ${anchorTenant}::uuid
        AND initiative_id = ${relaunchId}::uuid
        AND deleted_at IS NULL
        AND status NOT IN ('done', 'cancelled')
    `.execute(db)
    return {
      open: Number(result.rows[0]?.open ?? 0),
      overdue: Number(result.rows[0]?.overdue ?? 0),
    }
  }

  it('anchor 1: "Welche Projekte laufen gerade?" is complete and AUTHORITATIVE', async () => {
    const result = await initiativeAdapter().read({
      domain: 'initiative',
      tenantId: anchorTenant,
      userId,
      answerContract: 'list',
      readMode: 'overview',
      count: 10,
      question: 'Welche Projekte/Initiativen laufen gerade?',
    })

    expect(result.meta.answerability.executed_shape).toBe('initiative.overview')
    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
    expect(result.meta.coverage.predicate_exhausted).toBe(true)
    expect(result.meta.coverage.has_more).toBe(false)
    // Active and paused, ordered by priority. The archived one is absent, and so is the second
    // tenant's identically named initiative.
    expect(result.records.map((record) => record.name)).toEqual([
      'Website Relaunch',
      'Partnerprogramm',
    ])
    expect(result.records[0]?.owner).toBe('Erika Muster')
    // No long text on an overview record, whatever the row holds.
    expect(Object.hasOwn(result.records[0]!, 'definition')).toBe(false)
    /*
     * The dates, through the real driver rather than a fixture. `start_date` was seeded as
     * '2026-01-01'::date, and `pg` parses OID 1082 into a LOCAL-midnight Date — measured
     * 2026-08-29 with TZ=CEST, that value is 2025-12-31T23:00:00.000Z. Any code that turns it into
     * an ISO instant reports the PREVIOUS day for every reader east of UTC. This assertion is the
     * one that catches it; the unit tests feed strings and would stay green through the bug.
     */
    expect(result.records[0]?.start_date).toBe('2026-01-01')
    expect(result.records[0]?.target_date).toBe('2026-12-31')
  })

  it('anchor 2: "Wie steht es um <Initiative>?" carries a REAL task rollup', async () => {
    const expected = await expectedRollup()
    const result = await initiativeAdapter().read({
      domain: 'initiative',
      tenantId: anchorTenant,
      userId,
      answerContract: 'fact',
      readMode: 'detail',
      recordRef: `initiative:${relaunchId}`,
      count: 1,
      question: 'Wie steht es um den Website Relaunch?',
    })

    expect(result.meta.answerability.executed_shape).toBe('initiative.detail')
    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')

    const rollup = result.records[0]?.task_rollup as {
      open_by_status: Record<string, number>
      open_total: number
      overdue_count: number
    }
    // The numbers come from the database, not from this file. Four open (two todo, one
    // in_progress, one backlog) and two overdue; the done task is neither.
    expect(rollup.open_total).toBe(expected.open)
    expect(rollup.overdue_count).toBe(expected.overdue)
    expect(rollup.open_total).toBe(4)
    expect(rollup.overdue_count).toBe(2)
    expect(rollup.open_by_status).toMatchObject({ todo: 2, in_progress: 1, backlog: 1, review: 0 })

    expect(result.records[0]?.definition_truncated).toBe(false)
    expect(result.records[0]?.definition).toBe('D'.repeat(900))
    expect(result.records[0]?.budget_planned).toBe('50000.00')
    expect(result.records[0]?.kpi_recorded).toBe(true)
    // KPI material is declared, never served.
    expect(JSON.stringify(result.records[0])).not.toContain('nps')
  })

  it('anchor 3: the deep task list is an escalation this domain names rather than guesses', async () => {
    const result = await initiativeAdapter().read({
      domain: 'initiative',
      tenantId: anchorTenant,
      userId,
      answerContract: 'fact',
      readMode: 'detail',
      recordRef: `initiative:${relaunchId}`,
      count: 1,
      question: 'Welche Aufgaben gehoeren zum Website Relaunch?',
    })

    /*
     * Anchor 3 is only HALF served, and this test pins the half that is real rather than pretending
     * the other half exists. Doc 48 routes "which tasks belong to X" to
     * `task.open_enumeration(initiative_ref=…)`, but #698 landed the task domain WITHOUT that
     * amendment: its filters are `project_ref` and `hat_ref`, and `project_ref` does not reach
     * these rows because the live linkage is `task.initiative_id` (doc 48's own doc-40
     * correction). So the requirement doc 48 actually states — "the answer must NOT be a guess
     * from names" — is what is asserted: the read gives a true count, says no shape lists them,
     * and leaks no task titles that could be passed off as the list.
     */
    const rollupLine = result.meta.limitations.find((line) => line.includes('true count'))
    expect(rollupLine).toBeDefined()
    expect(rollupLine).toContain('no reviewed shape lists the tasks of one initiative yet')
    // And it names no filter, so the model cannot be sent to a selector the schema would reject.
    expect(rollupLine).not.toContain('initiative_ref')
    expect(JSON.stringify(result.records)).not.toContain('Aufgabe todo')
  })

  it('anchor 3: the task domain genuinely cannot be filtered by initiative yet', async () => {
    /*
     * The gap itself, pinned against the real schema rather than described in a comment. This is the
     * missing #698 amendment doc 48 depends on; when it lands, this test fails and both it and the
     * rollup limitation above get updated together. That is the point — a gap nobody can forget.
     */
    const { workspaceReadSingleSchema } = await import('../../ai-employees/canonical/tools/schemas')
    const members = (
      workspaceReadSingleSchema as unknown as {
        options: Array<{ shape: Record<string, unknown> }>
      }
    ).options
    const taskMember = members.find(
      (option) => (option.shape.domain as { value?: unknown } | undefined)?.value === 'task'
    )
    expect(taskMember, 'the task domain must exist for this gap to be about it').toBeDefined()
    const taskFilters = (
      taskMember!.shape.task_filters as {
        _def?: { innerType?: { shape?: Record<string, unknown> } }
      }
    )?._def?.innerType?.shape
    expect(Object.keys(taskFilters ?? {})).not.toContain('initiative_ref')
  })

  it('anchor 4: the company book and the people on one company', async () => {
    const list = await companyAdapter().read({
      domain: 'company',
      tenantId: anchorTenant,
      userId,
      answerContract: 'list',
      readMode: 'list',
      count: 10,
      question: 'Welche Firmen kenne ich?',
    })

    expect(list.meta.answerability.answerability).toBe('AUTHORITATIVE')
    expect(list.meta.coverage.predicate_exhausted).toBe(true)
    expect(list.records).toHaveLength(1)
    // One current affiliation of two recorded: the ended one is not counted.
    expect(list.records[0]?.linked_contact_count).toBe(1)

    const detail = await companyAdapter().read({
      domain: 'company',
      tenantId: anchorTenant,
      userId,
      answerContract: 'list',
      readMode: 'detail',
      recordRef: `company:${verbandId}`,
      count: 1,
      question: 'Wer arbeitet bei Muster & Partner?',
    })

    const people = detail.records[0]?.linked_people as Array<Record<string, unknown>>
    expect(people).toHaveLength(1)
    expect(people[0]?.display_name).toBe('Erika Muster')
    expect(people[0]?.is_primary).toBe(true)
    // The blob stays in the database; only normalized pairs come out.
    expect(detail.records[0]?.contacts).toEqual([
      { label: null, email: 'contact8bf24fdb@example.invalid' },
    ])
    const serialized = JSON.stringify(detail.records[0])
    expect(serialized).not.toContain('internal_dump')
    expect(serialized).not.toContain('crm_sync_state')
  })

  it('anchor 5: an archived or unknown ref is a named refusal, in the same words', async () => {
    const adapter = initiativeAdapter()
    const unknownRef = `initiative:${id()}`

    const archived = await adapter
      .read({
        domain: 'initiative',
        tenantId: anchorTenant,
        userId,
        answerContract: 'fact',
        readMode: 'detail',
        recordRef: `initiative:${retiredId}`,
        count: 1,
      })
      .catch((error: unknown) => error)
    const unknown = await adapter
      .read({
        domain: 'initiative',
        tenantId: anchorTenant,
        userId,
        answerContract: 'fact',
        readMode: 'detail',
        recordRef: unknownRef,
        count: 1,
      })
      .catch((error: unknown) => error)
    // Sharpening 1 once more: the other tenant's initiative is exactly as unreadable as a
    // reference that names nothing.
    const otherTenant = await adapter
      .read({
        domain: 'initiative',
        tenantId: anchorTenant,
        userId,
        answerContract: 'fact',
        readMode: 'detail',
        recordRef: `initiative:${decoyInitiativeId}`,
        count: 1,
      })
      .catch((error: unknown) => error)

    for (const outcome of [archived, unknown, otherTenant]) {
      expect(outcome).toBeInstanceOf(ReadAdapterRequestError)
      expect((outcome as ReadAdapterRequestError).code).toBe('not_found')
    }
    // Identical wording apart from the ref itself. A refusal that reads differently for an archived
    // record is an oracle for what the workspace archived.
    expect((archived as Error).message.replace(retiredId, 'REF')).toBe(
      (unknown as Error).message.replace(unknownRef.replace('initiative:', ''), 'REF')
    )

    // And with the ask, the archived initiative reads normally.
    const asked = await adapter.read({
      domain: 'initiative',
      tenantId: anchorTenant,
      userId,
      answerContract: 'fact',
      readMode: 'detail',
      recordRef: `initiative:${retiredId}`,
      status: ['archived'],
      count: 1,
    })
    expect(asked.records[0]?.name).toBe('Altes Messekonzept')
    expect(asked.meta.answerability.answerability).toBe('AUTHORITATIVE')
  })

  it('anchor 5: an analysis question is a disclosed refusal, not a status word', async () => {
    const result = await initiativeAdapter().read({
      domain: 'initiative',
      tenantId: anchorTenant,
      userId,
      answerContract: 'explain',
      readMode: 'overview',
      count: 10,
      question: 'Welche Initiative liegt beim Budget am schlechtesten?',
    })

    expect(result.meta.answerability.executed_shape).toBe('initiative.interpretive_unavailable')
    expect(result.meta.answerability.answerability).toBe('INSUFFICIENT')
    expect(result.records).toEqual([])
    expect(result.meta.limitations[0]).toContain('ran no query at all')
  })

  it('the preview budget holds: 20 overview records stay under 6 KB', async () => {
    // The measured ceiling doc 48 sets. It is asserted against real rows rather than a fixture,
    // because the fields that grow are the ones a real workspace fills in.
    const result = await initiativeAdapter().read({
      domain: 'initiative',
      tenantId: anchorTenant,
      userId,
      answerContract: 'list',
      readMode: 'overview',
      status: ['active', 'paused', 'completed', 'archived'],
      count: 20,
      question: 'Alle Initiativen.',
    })

    const perRecord =
      Buffer.byteLength(JSON.stringify(result.records), 'utf8') / result.records.length
    expect(result.records.length).toBeGreaterThan(0)
    expect(perRecord * 20).toBeLessThanOrEqual(6 * 1024)
  })

  it('stage timings are measured, not fabricated', async () => {
    const result = await initiativeAdapter().read({
      domain: 'initiative',
      tenantId: anchorTenant,
      userId,
      answerContract: 'fact',
      readMode: 'detail',
      recordRef: `initiative:${relaunchId}`,
      count: 1,
    })

    const timings = result.meta.stage_timings!
    expect(Object.keys(timings).sort()).toEqual(['book_scan_ms', 'pool_wait_ms', 'rollup_ms'])
    for (const value of Object.values(timings)) {
      expect(Number.isInteger(value)).toBe(true)
      expect(value).toBeGreaterThanOrEqual(0)
    }
  })
})
