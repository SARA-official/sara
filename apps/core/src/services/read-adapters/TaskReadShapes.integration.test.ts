import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql, type Kysely } from 'kysely'

import type { Database } from '../../config/database'
import { createTestDb, ensureTenant, id } from '../../tests/heartbeat/test-fixtures'
import { executeCanonicalAgentSourceDetailTool } from '../../ai-employees/canonical/tools/executor/sourceDetailTools'
import { authorizeTaskMutation } from '../../ai-employees/canonical/tools/executor/taskMutationTools'
import { countTasksClosedToAi, findTasksClosedToAi } from '../../db/repositories/objectRef'
import { TaskReadModelService } from '../TaskReadModelService'
import { CanonicalTaskReadGateway } from './CanonicalTaskReadGateway'
import { TaskReadAdapter, type TaskWorkspaceReadInput } from './TaskReadAdapter'
import { ReadAdapterRequestError } from './ReadAdapter'

/**
 * The task anchor set — design doc 40's five acceptance questions, against a real database.
 *
 * Every shape is exercised through the adapter, not through the gateway directly, so what is
 * asserted is the envelope a caller actually receives: the executed shape, the verdict, the
 * coverage and the disclosures. A gateway-only test would prove the SQL and nothing about whether
 * the answer may be stated.
 *
 * Two sharpenings the eval must encode, or it asserts the opposite of what it means:
 *
 * 1. **Tenant scoping is load-bearing.** A second tenant holds a task with the same title, the same
 *    person name and an earlier due date. Un-scoped, the due scan's first row comes from there and
 *    every assertion below would pass for the wrong reason.
 * 2. **"Now" is injected.** The gateway takes its clock as a constructor argument, so overdue and
 *    upcoming are decided against a fixed instant rather than against whenever the suite happens to
 *    run. A fixture dated relative to the real clock rots into a flake.
 */

const NOW = new Date('2026-08-28T12:00:00.000Z')

describe('workspace_read task anchor eval', () => {
  let db: Kysely<Database>
  const tenantId = id()
  const decoyTenant = id()
  // One uuid for both `user_profiles.id` and `user_profiles.user_id`, as production seeds them.
  const userProfileId = id()
  const authUserId = userProfileId
  const otherProfileId = id()
  const hatId = id()
  const decoyHatId = id()
  const martinContactId = id()
  const secondMartinContactId = id()
  const seeded: Record<string, string> = {}

  async function seedHat(tenant: string, hat: string): Promise<void> {
    await sql`
      INSERT INTO public.hats (id, tenant_id, name)
      VALUES (${hat}::uuid, ${tenant}::uuid, 'Fixture Hat')
      ON CONFLICT (id) DO NOTHING
    `.execute(db)
  }

  /**
   * `user_profiles.id` is a foreign key into `auth.users`, and production seeds it with the same
   * uuid as `user_id`. Both are seeded that way here, so the `me` resolution is exercised against
   * the id convention the runtime actually carries rather than a shape invented for the test.
   */
  async function seedProfile(input: {
    profileId: string
    tenant: string
    email: string
    displayName: string
  }): Promise<void> {
    await sql`
      INSERT INTO auth.users (
        id, aud, role, email, encrypted_password,
        raw_app_meta_data, raw_user_meta_data, created_at, updated_at
      )
      VALUES (
        ${input.profileId}::uuid, 'authenticated', 'authenticated', ${input.email}, '',
        ${JSON.stringify({ tenant_id: input.tenant })}::jsonb,
        ${JSON.stringify({ tenant_id: input.tenant })}::jsonb, now(), now()
      )
      ON CONFLICT (id) DO NOTHING
    `.execute(db)
    await db.transaction().execute(async (trx) => {
      await sql`SELECT set_config('app.tenant_id', ${input.tenant}, true)`.execute(trx)
      await sql`
        INSERT INTO public.user_profiles (id, user_id, email, full_name, display_name, tenant_id, role)
        VALUES (
          ${input.profileId}::uuid, ${input.profileId}::uuid, ${input.email}, ${input.displayName},
          ${input.displayName}, ${input.tenant}::uuid, 'user'
        )
        ON CONFLICT (id) DO NOTHING
      `.execute(trx)
    })
  }

  async function seedContact(input: {
    contactId: string
    tenant: string
    firstName: string
    lastName: string
    email?: string
  }): Promise<void> {
    await sql`
      INSERT INTO public.contact (id, tenant_id, first_name, last_name, formality, contacts)
      VALUES (
        ${input.contactId}, ${input.tenant}::uuid, ${input.firstName}, ${input.lastName}, 'unknown',
        ${JSON.stringify(input.email ? { email: input.email } : {})}::jsonb
      )
    `.execute(db)
  }

  async function seedTask(input: {
    key: string
    tenant: string
    hat: string
    title: string
    status: string
    priority?: string
    dueDate?: string | null
    updatedAt?: string
    assigneeProfileId?: string | null
    contactId?: string | null
    projectId?: string | null
    nextAction?: string | null
    description?: string | null
    deleted?: boolean
  }): Promise<string> {
    const taskId = id()
    seeded[input.key] = taskId
    await db.transaction().execute(async (trx) => {
      await sql`SELECT set_config('app.tenant_id', ${input.tenant}, true)`.execute(trx)
      await sql`
        INSERT INTO public.task (
          id, tenant_id, hat_id, title, status, priority, due_date, updated_at,
          assignee_user_profile_id, person_id, project_id, next_action, description, deleted_at
        ) VALUES (
          ${taskId}, ${input.tenant}::uuid, ${input.hat}::uuid, ${input.title}, ${input.status},
          ${input.priority ?? 'medium'},
          ${input.dueDate ?? null}::timestamptz,
          ${input.updatedAt ?? '2026-08-01T00:00:00Z'}::timestamptz,
          ${input.assigneeProfileId ?? null}::uuid, ${input.contactId ?? null}::uuid,
          ${input.projectId ?? null}::uuid, ${input.nextAction ?? null}, ${input.description ?? null},
          ${input.deleted ? '2026-08-20T00:00:00Z' : null}::timestamptz
        )
      `.execute(trx)
    })
    return taskId
  }

  function adapter(): TaskReadAdapter {
    return new TaskReadAdapter(new CanonicalTaskReadGateway(db, () => NOW))
  }

  function request(overrides: Partial<TaskWorkspaceReadInput> = {}): TaskWorkspaceReadInput {
    return {
      domain: 'task',
      tenantId,
      userId: authUserId,
      answerContract: 'list',
      readMode: 'open_enumeration',
      count: 10,
      ...overrides,
    }
  }

  beforeAll(async () => {
    db = createTestDb()
    for (const tenant of [tenantId, decoyTenant]) await ensureTenant(db, tenant)
    await seedHat(tenantId, hatId)
    await seedHat(decoyTenant, decoyHatId)
    await seedProfile({
      profileId: userProfileId,
      tenant: tenantId,
      email: `owner-${userProfileId.slice(0, 8)}@example.test`,
      displayName: 'Fabian',
    })
    await seedProfile({
      profileId: otherProfileId,
      tenant: tenantId,
      email: 'martin.huber@example.test',
      displayName: 'Martin Huber',
    })
    await seedContact({
      contactId: martinContactId,
      tenant: tenantId,
      firstName: 'Martin',
      lastName: 'Huber',
      email: 'martin.huber@example.test',
    })
    await seedContact({
      contactId: secondMartinContactId,
      tenant: tenantId,
      firstName: 'Martin',
      lastName: 'Berger',
    })

    // Overdue, oldest to most recently missed. The last one is the answer to "was ist überfällig".
    await seedTask({
      key: 'overdue_old',
      tenant: tenantId,
      hat: hatId,
      title: 'Alte überfällige Aufgabe',
      status: 'todo',
      dueDate: '2026-08-10T09:00:00Z',
      updatedAt: '2026-08-10T09:00:00Z',
      assigneeProfileId: userProfileId,
    })
    await seedTask({
      key: 'overdue_recent',
      tenant: tenantId,
      hat: hatId,
      title: 'Zuletzt verpasste Aufgabe',
      status: 'in_progress',
      dueDate: '2026-08-26T09:00:00Z',
      updatedAt: '2026-08-26T09:00:00Z',
      assigneeProfileId: userProfileId,
    })
    // Due today, inside the [today] window.
    await seedTask({
      key: 'due_today',
      tenant: tenantId,
      hat: hatId,
      title: 'Heute fälliges Angebot',
      status: 'review',
      priority: 'urgent',
      dueDate: '2026-08-28T16:00:00Z',
      updatedAt: '2026-08-28T08:00:00Z',
      assigneeProfileId: userProfileId,
      projectId: null,
      nextAction: 'Zahlen von Winfred einholen',
      description: 'D'.repeat(1200),
    })
    await seedTask({
      key: 'due_later',
      tenant: tenantId,
      hat: hatId,
      title: 'Nächste Woche fällig',
      status: 'todo',
      dueDate: '2026-09-04T09:00:00Z',
      assigneeProfileId: userProfileId,
    })
    // Open and undated: outside the due scan by definition, and the count that discloses it.
    for (const index of [0, 1, 2]) {
      await seedTask({
        key: `undated_${index}`,
        tenant: tenantId,
        hat: hatId,
        title: `Offen ohne Termin ${index}`,
        status: 'backlog',
        dueDate: null,
        assigneeProfileId: userProfileId,
      })
    }
    // In progress and mine: the answer to "woran arbeite ich gerade".
    await seedTask({
      key: 'mine_in_progress',
      tenant: tenantId,
      hat: hatId,
      title: 'Woran ich gerade arbeite',
      status: 'in_progress',
      dueDate: null,
      updatedAt: '2026-08-28T11:00:00Z',
      assigneeProfileId: userProfileId,
    })
    // Martin's, by person link and by account link.
    await seedTask({
      key: 'martin_person',
      tenant: tenantId,
      hat: hatId,
      title: 'Liegt bei Martin (Person)',
      status: 'todo',
      dueDate: null,
      contactId: martinContactId,
    })
    await seedTask({
      key: 'martin_profile',
      tenant: tenantId,
      hat: hatId,
      title: 'Liegt bei Martin (Account)',
      status: 'todo',
      dueDate: null,
      assigneeProfileId: otherProfileId,
    })
    // Closed and deleted rows, both of which every open shape must exclude.
    await seedTask({
      key: 'closed',
      tenant: tenantId,
      hat: hatId,
      title: 'Erledigte Aufgabe',
      status: 'done',
      dueDate: '2026-08-11T09:00:00Z',
    })
    await seedTask({
      key: 'deleted',
      tenant: tenantId,
      hat: hatId,
      title: 'Gelöschte Aufgabe',
      status: 'todo',
      dueDate: '2026-08-27T09:00:00Z',
      deleted: true,
    })
    // Sharpening 1: the same shape of row, in another tenant, more overdue than anything above.
    await seedTask({
      key: 'other_tenant',
      priority: 'urgent',
      tenant: decoyTenant,
      hat: decoyHatId,
      title: 'Fremder Mandant, noch überfälliger',
      status: 'todo',
      dueDate: '2026-08-27T23:00:00Z',
    })
  }, 120_000)

  afterAll(async () => {
    for (const tenant of [tenantId, decoyTenant]) {
      await db.transaction().execute(async (trx) => {
        await sql`SELECT set_config('app.tenant_id', ${tenant}, true)`.execute(trx)
        await sql`DELETE FROM public.task WHERE tenant_id = ${tenant}::uuid`.execute(trx)
        await sql`DELETE FROM public.contact WHERE tenant_id = ${tenant}::uuid`.execute(trx)
        await sql`DELETE FROM public.user_profiles WHERE tenant_id = ${tenant}::uuid`.execute(trx)
        await sql`DELETE FROM auth.users WHERE id = ANY(ARRAY[${sql.join([sql`${userProfileId}`, sql`${otherProfileId}`])}]::uuid[])`.execute(
          trx
        )
        await sql`DELETE FROM public.hats WHERE tenant_id = ${tenant}::uuid`.execute(trx)
        await sql`DELETE FROM public.tenant WHERE id = ${tenant}::uuid`.execute(trx)
      })
    }
    await db.destroy()
  })

  /** The truth, read back through the exact predicate the shape uses. Never pinned to a literal. */
  async function expectedMostRecentlyMissed(): Promise<string> {
    const result = await sql<{ due: Date }>`
      SELECT max(t.due_date) AS due
      FROM public.task t
      WHERE t.tenant_id = ${tenantId}::uuid
        AND t.deleted_at IS NULL
        AND t.status = ANY(ARRAY['todo','in_progress','review','backlog']::text[])
        AND t.due_date IS NOT NULL
        AND t.due_date < ${NOW}::timestamptz
    `.execute(db)
    return new Date(result.rows[0]!.due as unknown as string).toISOString()
  }

  it('1. "Was ist heute fällig?" — window scan, AUTHORITATIVE, undated count disclosed', async () => {
    const read = await adapter().read(
      request({
        answerContract: 'list',
        readMode: 'due_scan',
        dueRange: {
          direction: 'window',
          from: '2026-08-28T00:00:00.000Z',
          to: '2026-08-28T23:59:59.999Z',
        },
        question: 'Was ist heute fällig?',
      })
    )

    expect(read.meta.answerability.executed_shape).toBe('task.due_scan')
    expect(read.meta.answerability.answerability).toBe('AUTHORITATIVE')
    expect(read.records).toHaveLength(1)
    expect(read.records[0]!.ref).toBe(`task:${seeded.due_today}`)
    // The disclosure the shape cannot be honest without: six open tasks carry no due date at all
    // (three backlog fixtures, the in-progress one, and both of Martin's), so "one thing is due"
    // is not "one thing is open". Cross-checked against the database rather than trusted.
    const undatedRows = await sql<{ undated: string }>`
      SELECT count(*) AS undated
      FROM public.task t
      WHERE t.tenant_id = ${tenantId}::uuid
        AND t.deleted_at IS NULL
        AND t.status = ANY(ARRAY['todo','in_progress','review','backlog']::text[])
        AND t.due_date IS NULL
    `.execute(db)
    const undated = read.meta.limitations.find((line) => line.includes('without a due date'))
    expect(undated).toContain(`${undatedRows.rows[0]!.undated} task(s)`)
    expect(Number(undatedRows.rows[0]!.undated)).toBe(6)
    expect(read.meta.coverage.predicate_exhausted).toBe(true)
  })

  it('2. "Was ist überfällig?" — first row is the most recently missed, not the oldest', async () => {
    const expected = await expectedMostRecentlyMissed()
    const read = await adapter().read(
      request({
        answerContract: 'fact',
        readMode: 'due_scan',
        dueRange: { direction: 'overdue' },
        question: 'Was ist überfällig?',
      })
    )

    expect(read.meta.answerability.executed_shape).toBe('task.due_scan')
    expect(read.meta.answerability.answerability).toBe('AUTHORITATIVE')
    expect(read.records[0]!.due_date).toBe(expected)
    expect(read.records[0]!.ref).toBe(`task:${seeded.overdue_recent}`)
    // Sharpening 1: the decoy tenant's row is more overdue and must not appear anywhere.
    expect(read.records.map((record) => record.ref)).not.toContain(`task:${seeded.other_tenant}`)
    // Closed and soft-deleted rows are outside the open set, even when their due date qualifies.
    expect(read.records.map((record) => record.ref)).not.toContain(`task:${seeded.closed}`)
    expect(read.records.map((record) => record.ref)).not.toContain(`task:${seeded.deleted}`)
  })

  it('3. "Woran arbeite ich gerade?" — status={in_progress}, assignee=me', async () => {
    const read = await adapter().read(
      request({
        readMode: 'open_enumeration',
        assignee: { me: true },
        filters: { status: ['in_progress'] },
        question: 'Woran arbeite ich gerade?',
      })
    )

    expect(read.meta.answerability.executed_shape).toBe('task.open_enumeration')
    expect(read.meta.answerability.resolution?.outcome).toBe('unambiguous')
    const refs = read.records.map((record) => record.ref)
    expect(refs).toContain(`task:${seeded.mine_in_progress}`)
    expect(refs).toContain(`task:${seeded.overdue_recent}`)
    expect(refs).not.toContain(`task:${seeded.martin_profile}`)
    expect(read.meta.limitations.join(' ')).toContain('Ordered by urgency (urgent, high, medium, low)')
  })

  it('4a. "Liegt etwas bei Martin Huber?" — resolves, and covers both the person and the account', async () => {
    const read = await adapter().read(
      request({
        readMode: 'open_enumeration',
        assignee: { name: 'Martin Huber' },
        question: 'Liegt etwas bei Martin?',
      })
    )

    expect(read.meta.answerability.resolution?.outcome).toBe('unambiguous')
    const refs = read.records.map((record) => record.ref)
    expect(refs).toContain(`task:${seeded.martin_person}`)
    // The person book has no foreign key to user_profiles, so this one arrives through the exact
    // email equality link. If that link breaks, half of Martin's work disappears silently.
    expect(refs).toContain(`task:${seeded.martin_profile}`)
  })

  it('4b. an ambiguous name is INSUFFICIENT with candidates, never a guess', async () => {
    const read = await adapter().read(
      request({
        answerContract: 'fact',
        readMode: 'open_enumeration',
        assignee: { name: 'Martin' },
        question: 'Liegt etwas bei Martin?',
      })
    )

    expect(read.meta.answerability.answerability).toBe('INSUFFICIENT')
    expect(read.meta.answerability.reason_code).toBe('resolution_ambiguous')
    expect(read.meta.answerability.resolution?.alternatives_count).toBe(2)
    expect(read.records).toHaveLength(0)
    // Nothing was read, and the result says which of the two states that is.
    expect(read.meta.limitations.join(' ')).toContain('did not resolve to exactly one identity')
  })

  it('5. a deleted or unknown task ref fails with a named reason, never an empty success', async () => {
    const refs = [`task:${id()}`, `task:${seeded.deleted}`, `task:${seeded.other_tenant}`]

    for (const recordRef of refs) {
      // A fresh promise per assertion: one promise awaited twice is still one rejection, and the
      // second `await` on it is what vitest reports as unhandled.
      await expect(
        adapter().read(request({ readMode: 'detail', recordRef }))
      ).rejects.toBeInstanceOf(ReadAdapterRequestError)
      await expect(adapter().read(request({ readMode: 'detail', recordRef }))).rejects.toThrow(
        /not an empty result set/
      )
    }
  })

  it('reads one task in full through direct_lookup, with both body fields bounded and marked', async () => {
    const read = await adapter().read(
      request({
        answerContract: 'fact',
        readMode: 'detail',
        recordRef: `task:${seeded.due_today}`,
      })
    )

    expect(read.meta.answerability.executed_shape).toBe('task.direct_lookup')
    expect(read.meta.answerability.answerability).toBe('AUTHORITATIVE')
    expect(read.records[0]!.ref).toBe(`task:${seeded.due_today}`)
    expect(String(read.records[0]!.description)).toHaveLength(400)
    expect(read.records[0]!.truncated_fields).toEqual(['description'])
  })

  it('orders recent activity by updated_at and carries the dimension it ordered on', async () => {
    const read = await adapter().read(
      request({ readMode: 'recent_activity', count: 3, question: 'Was hat sich getan?' })
    )

    expect(read.meta.answerability.executed_shape).toBe('task.recent_activity')
    const stamps = read.records.map((record) => String(record.updated_at))
    expect(stamps).toEqual([...stamps].sort().reverse())
    expect(read.records[0]!.ref).toBe(`task:${seeded.mine_in_progress}`)
    expect(read.meta.limitations.join(' ')).toContain('never what changed on it')
  })

  it('reports a truthful continuation cursor and honest exhaustion under the cap', async () => {
    const capped = await adapter().read(
      request({
        answerContract: 'list',
        readMode: 'due_scan',
        dueRange: { direction: 'overdue' },
        count: 1,
      })
    )

    expect(capped.meta.coverage.has_more).toBe(true)
    expect(capped.meta.coverage.predicate_exhausted).toBe(false)
    expect(capped.meta.coverage.negative_claims_allowed).toBe(false)
    expect(capped.meta.continuation.supported).toBe(true)
    expect(JSON.parse(String(capped.meta.continuation.token))).toMatchObject({
      id: seeded.overdue_recent,
    })
    // A list that had to stop is USEFUL_PARTIAL, never a complete population.
    expect(capped.meta.answerability.answerability).toBe('USEFUL_PARTIAL')
  })

  it('orders urgent first across pages and counts the whole scoped urgent population', async () => {
    const expected = (await sql<{ id: string; priority: string }>`
      SELECT id, priority FROM public.task
      WHERE tenant_id = ${tenantId}::uuid AND deleted_at IS NULL
        AND status IN ('todo', 'in_progress', 'review', 'backlog')
      ORDER BY priority_rank, due_date ASC NULLS LAST, updated_at DESC, id DESC
    `.execute(db)).rows
    const urgentCount = expected.filter(row => row.priority === 'urgent').length
    expect(urgentCount).toBeGreaterThan(0)
    const refs: unknown[] = []
    let cursor: string | undefined
    do {
      const page = await adapter().read(request({ count: 2, cursor }))
      expect(page.meta.coverage.urgent_count).toBe(urgentCount)
      refs.push(...page.records.map(record => record.ref))
      cursor = page.meta.continuation.token ?? undefined
    } while (cursor)
    expect(refs).toEqual(expected.map(row => `task:${row.id}`))
    expect(expected[0]!.priority).toBe('urgent')
    const filtered = await adapter().read(request({ filters: { priority: ['high'] } }))
    expect(filtered.meta.coverage.urgent_count).toBe(0)
  })

  it('says why a search returned a task, and carries no description otherwise', async () => {
    await seedTask({ key: 'search_text', tenant: tenantId, hat: hatId, title: 'Kontakte', status: 'todo',
      description: 'Liste der Ansprechpartner. '.repeat(20) + 'Rückruf bei Solviküberg vereinbaren. ' + 'Ende. '.repeat(60) })
    await seedTask({ key: 'search_title', tenant: tenantId, hat: hatId, title: 'Solvikueberg anrufen', status: 'todo' })
    const read = await adapter().read(request({ filters: { query: 'solviküberg' } }))
    expect(read.records.map(record => [record.title, record.match])).toEqual(expect.arrayContaining([
      ['Kontakte', { in: 'description', passage: expect.stringMatching(/^… .*Rückruf bei Solviküberg vereinbaren.* …$/u) }]]))
    expect(JSON.stringify(read.records)).not.toContain('searched_text')
    const plain = await adapter().read(request({ count: 20 }))
    expect(JSON.stringify(plain.records)).not.toMatch(/Rückruf bei|"match"/)
    await sql`DELETE FROM public.task WHERE id IN (${seeded.search_text}::uuid, ${seeded.search_title}::uuid)`.execute(db)
  })

  it('lists a word that begins with the query before one that only contains it, across every page', async () => {
    const keys: string[] = []
    const seed = async (title: string, priority: string, description?: string) => {
      keys.push(title)
      await seedTask({ key: title, tenant: tenantId, hat: hatId, title, priority, status: 'todo', description })
    }
    await seed('Wegen eines Fehlers', 'urgent')
    await seed('Seines Vaters Uhr', 'high')
    await seed('Nora anrufen', 'low')
    await seed('Rückruf', 'medium', 'Bei (Ínes) melden, wegen eines Termins')
    await seed('Neue Inesstraße', 'high')
    const pages: unknown[][] = []
    let cursor: string | undefined
    do {
      const page = await adapter().read(request({ count: 1, cursor, filters: { query: 'nora' } }))
      expect(page.meta.limitations).toContain('In 3 of these 5 tasks a word begins with "nora"; they come first. The other 2: only inside a longer word. Each group is ordered by urgency.')
      pages.push(...page.records.map(record => [record.title, (record.match as { inside_word?: true }).inside_word]))
      cursor = page.meta.continuation.token ?? undefined
    } while (cursor)
    expect(pages).toEqual([['Neue Inesstraße', undefined], ['Rückruf', undefined], ['Nora anrufen', undefined],
      ['Wegen eines Fehlers', true], ['Seines Vaters Uhr', true]])
    await sql`DELETE FROM public.task WHERE tenant_id = ${tenantId}::uuid AND title = ANY(${keys})`.execute(db)
  })

  it('takes every sign of a query literally, also one that unaccent turns into another', async () => {
    const titles = ['Kurs in C++ buchen', 'Notiz （x) lesen', 'Rabatt 20% geben', 'Ohne Zeichen']
    for (const title of titles) await seedTask({ key: title, tenant: tenantId, hat: hatId, title, status: 'todo' })
    const found = async (query: string) => (await adapter().read(request({ filters: { query } }))).records.map(record => record.title)
    expect(await found('c++')).toEqual([titles[0]])
    expect(await found('（x')).toEqual([titles[1]])
    expect(await found('(x')).toEqual([titles[1]])
    expect(await found('20%')).toEqual([titles[2]])
    expect(await found('_')).toEqual([])
    await sql`DELETE FROM public.task WHERE tenant_id = ${tenantId}::uuid AND title = ANY(${titles})`.execute(db)
  })

  it('stamps the stages it actually ran, and only those', async () => {
    const withoutResolution = await adapter().read(
      request({ readMode: 'open_enumeration', count: 5 })
    )
    const withResolution = await adapter().read(
      request({ readMode: 'open_enumeration', count: 5, assignee: { me: true } })
    )

    expect(Object.keys(withoutResolution.meta.stage_timings ?? {}).sort()).toEqual([
      'pool_wait_ms',
      'projection_ms',
      'query_ms',
    ])
    // resolution_ms appears only where a name was actually resolved. A zero on the other reads
    // would claim resolution was free rather than absent.
    expect(withResolution.meta.stage_timings).toHaveProperty('resolution_ms')
  })

  it('keeps a full page of real rows inside the preview budget', async () => {
    const read = await adapter().read(request({ readMode: 'open_enumeration', count: 20 }))
    const bytes = Buffer.byteLength(JSON.stringify(read.records), 'utf8')

    expect(read.records.length).toBeGreaterThan(0)
    expect(bytes).toBeLessThan(12 * 1024)
  })

  it('keeps a task that is closed to AI out of every list, count, search and detail, and says how many there are', async () => {
    const title = 'VERBORGEN Gehaltsgespräch'
    const taskId = await seedTask({ key: 'closed_to_ai', tenant: tenantId, hat: hatId, title, status: 'todo', priority: 'urgent',
      dueDate: '2026-08-28T15:00:00Z', updatedAt: '2026-08-28T11:30:00Z', assigneeProfileId: userProfileId, description: title })
    const window = { direction: 'window', from: '2026-08-28T00:00:00Z', to: '2026-08-29T00:00:00Z' } as const
    const lists: Partial<TaskWorkspaceReadInput>[] = [{}, { count: 1 }, { readMode: 'recent_activity' }, { readMode: 'due_scan', dueRange: window },
      { assignee: { me: true } }, { filters: { query: 'Gehaltsgespräch' } }, { filters: { priority: ['urgent'] } }]
    const all = () => Promise.all(lists.map(list => adapter().read(request({ count: 50, ...list }))))
    const before = await all()
    const lookup = { db, input: { tenantId, userId: authUserId, agentId: id(), toolName: 'task_lookup_one', payload: {} }, parsed: { data: { task_id: taskId } } } as never
    expect(await executeCanonicalAgentSourceDetailTool(lookup)).toContain(title)
    // Open to AI it is found, so that the checks below would notice it.
    expect(before.every(read => JSON.stringify(read.records).includes(title))).toBe(true)
    expect(before.flatMap(read => read.meta.limitations).join(' ')).not.toContain('closed to AI')
    await sql`INSERT INTO public.object_ref (tenant_id, object_type, object_id, source_kind, source_hash, no_ai_usage)
      VALUES (${tenantId}::uuid, 'task', ${taskId}::uuid, 'user_created', ${'a'.repeat(64)}, TRUE)
      ON CONFLICT (tenant_id, object_type, object_id) DO UPDATE SET no_ai_usage = TRUE`.execute(db)
    try {
      for (const [index, read] of (await all()).entries()) {
        expect(JSON.stringify(read)).not.toMatch(new RegExp('VERBORGEN|' + taskId))
        expect(read.meta.limitations.join(' ')).toContain('1 task of this workspace, open or done, is closed to AI')
        const { total_count: total, urgent_count: urgent, examined_count: examined } = read.meta.coverage
        const was = before[index]!.meta.coverage
        expect(examined).toBe(was.examined_count! - 1)
        if (was.total_count !== undefined) expect([total, urgent]).toEqual([was.total_count - 1, was.urgent_count! - 1])
      }
      await expect(adapter().read(request({ readMode: 'detail', recordRef: `task:${taskId}` }))).rejects.toThrow(/not an empty result set/)
      // The other ways to a task ask the same check.
      const ctx = (toolName: string) => ({ db, input: { tenantId, userId: authUserId, agentId: id(), toolName, payload: {} }, parsed: { data: { task_id: taskId } } }) as never
      expect(await executeCanonicalAgentSourceDetailTool(ctx('task_lookup_one'))).toContain('Task not found')
      expect(await authorizeTaskMutation(ctx('task_update'), taskId)).toContain('The selected task is not available to this workspace AI context.')
      const list = (extra = {}) => new TaskReadModelService(db).list({ tenantId, page: 1, pageSize: 50, sort: 'created_at', direction: 'desc', search: 'Gehaltsgespräch', ...extra })
      expect(await list({ openToAi: true })).toMatchObject({ items: [], page_info: { total: 0 }, closed_to_ai_count: 1 })
      // The user's own screen still shows it.
      expect((await list()).items.map(item => item.id)).toEqual([taskId])
      expect([...await findTasksClosedToAi(db, tenantId, [taskId, seeded.due_today!])]).toEqual([taskId])
      expect(await countTasksClosedToAi(db, decoyTenant)).toBe(0)
      // The number is the same whatever is asked for, so it tells nothing about the closed task.
      const other = await adapter().read(request({ filters: { query: 'Offen ohne Termin' } }))
      expect(other.meta.limitations.join(' ')).toContain('1 task of this workspace, open or done, is closed to AI')
    } finally {
      await sql`DELETE FROM public.object_ref WHERE tenant_id = ${tenantId}::uuid AND object_id = ${taskId}::uuid`.execute(db)
      await sql`DELETE FROM public.task WHERE tenant_id = ${tenantId}::uuid AND id = ${taskId}::uuid`.execute(db)
    }
  })
})
