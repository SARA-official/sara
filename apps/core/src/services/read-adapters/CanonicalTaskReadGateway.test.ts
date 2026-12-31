import {
  type CompiledQuery,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'

import type { Database } from '../../config/database'
import {
  TASK_OPEN_STATUSES,
  TASK_PREVIEW_BLOCKED_REASON_CHARS,
  TASK_PREVIEW_NEXT_ACTION_CHARS,
  TASK_PREVIEW_TITLE_CHARS,
} from '../../config/workspaceTaskReadLimits'
import {
  CanonicalTaskReadGateway,
  taskMatch,
  taskPreviewRecord,
  type TaskRow,
} from './CanonicalTaskReadGateway'
import type { TaskWorkspaceReadInput } from './TaskReadAdapter'

function row(overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    title: 'Angebot für Muster & Partner finalisieren',
    status: 'in_progress',
    priority: 'high',
    due_date: new Date('2026-08-28T16:00:00.000Z'),
    follow_up_at: null,
    updated_at: new Date('2026-08-27T09:12:00.000Z'),
    project_id: '22222222-2222-4222-8222-222222222222',
    project_name: 'QA Projekt',
    hat_name: 'CEO "Muster & Partner e.U."',
    hat_is_system: false,
    company_name: 'QA GmbH',
    hat_id: '33333333-3333-4333-8333-333333333333',
    company_id: '44444444-4444-4444-8444-444444444444',
    assignee_user_profile_id: '55555555-5555-4555-8555-555555555555',
    assigned_agent_id: null,
    person_id: null,
    assignee_display_name: 'Erika Muster',
    blocked_reason: null,
    waiting_for_person_name: null,
    next_action: 'Zahlen von Testperson einholen',
    description: null,
    definition_of_done: null,
    ...overrides,
  }
}

describe('why a search returned a task', () => {
  const description = 'Erste Zeile.\n' + 'Vorher steht hier viel anderer Text über das Projekt. '.repeat(4) + 'Termin mit SOLVIK Straße am Montag. ' + 'Nachher noch mehr. '.repeat(20)
  it('names the field that is shown anyway, and quotes the description only around the match', () => {
    expect(taskMatch(row({ title: 'Solvik anrufen', searched_text: description }), 'solvik')).toEqual({ in: 'title' })
    expect(taskMatch(row({ title: 'Kontakte', board_name: 'Solvik Leads', searched_text: description }), 'solvik')).toEqual({ in: 'board' })
    const found = taskMatch(row({ title: 'Kontakte', board_name: null, searched_text: description }), 'Solvik strasse')!
    expect(found.in).toBe('description')
    expect(found.passage).toMatch(/^… .*Termin mit SOLVIK Straße am Montag\..* …$/)
    expect(found.passage!.length).toBeLessThan(150)
  })
  it('compares like the search: without marks and with the German spelling, and stays silent when it cannot tell', () => {
    expect(taskMatch(row({ title: 'Termin ASMÖ' }), 'ASMOE')).toEqual({ in: 'title' })
    expect(taskMatch(row({ title: 'Kontakte', searched_text: 'ohne' }), 'Solvik')).toBeUndefined()
    expect(taskMatch(row({ title: 'Solvik' }), undefined)).toBeUndefined()
    expect(taskPreviewRecord(row({ searched_text: 'geheim' }), 'preview')).not.toHaveProperty('searched_text')
  })
})

describe('task preview projection', () => {
  it('returns the allow-listed fields and no body text at preview level', () => {
    const record = taskPreviewRecord(
      row({ description: 'x'.repeat(4_000), definition_of_done: 'y'.repeat(4_000) }),
      'preview'
    )

    expect(Object.keys(record).sort()).toEqual(
      [
        'assignee',
        'board_ref', 'board_name', 'initiative_ref', 'initiative_name',
        'company_ref', 'company_name', 'person_ref', 'person_name', 'project_name', 'hat_name',
        'due_date',
        'hat_ref',
        'next_action',
        'priority',
        'project_ref',
        'ref',
        'status',
        'title',
        'updated_at',
      ].sort()
    )
    // The fields this row does not carry are absent, not null: `follow_up_at`, `blocked_reason`
    // and `waiting_for_person_name` are all null on the fixture.
    expect(record).not.toHaveProperty('follow_up_at')
    expect(record).not.toHaveProperty('blocked_reason')
    expect(record).not.toHaveProperty('truncated_fields')
    // The two body fields are the mass problem. At preview level they are not truncated, they are
    // absent: a caller cannot accidentally read four thousand characters that were "only trimmed".
    expect(record).not.toHaveProperty('description')
    expect(record).not.toHaveProperty('definition_of_done')
  })

  it('emits stable refs rather than raw ids', () => {
    const record = taskPreviewRecord(row(), 'preview')

    expect(record.ref).toBe('task:11111111-1111-4111-8111-111111111111')
    expect(record.project_ref).toBe('project:22222222-2222-4222-8222-222222222222')
    expect(record.hat_ref).toBe('hat:33333333-3333-4333-8333-333333333333')
    expect(record.assignee).toEqual({
      ref: 'user_profile:55555555-5555-4555-8555-555555555555',
      display_name: 'Erika Muster',
    })
  })

  it('returns all six associations with their canonical refs and readable names at both levels', () => {
    const linked = row({ board_id: 'board-id', board_name: 'QA Board', initiative_id: 'initiative-id',
      initiative_name: 'QA Initiative', person_id: 'person-id', person_name: 'Alex Beispiel T1400' })
    for (const level of ['preview', 'detail'] as const) {
      expect(taskPreviewRecord(linked, level)).toMatchObject({
        board_ref: 'board:board-id', board_name: 'QA Board',
        project_ref: `project:${linked.project_id}`, project_name: 'QA Projekt',
        initiative_ref: 'initiative:initiative-id', initiative_name: 'QA Initiative',
        hat_ref: `hat:${linked.hat_id}`, hat_name: 'CEO "Muster & Partner e.U."',
        company_ref: `company:${linked.company_id}`, company_name: 'QA GmbH',
        person_ref: 'person:person-id', person_name: 'Alex Beispiel T1400',
      })
    }
  })

  it('states no board and no project/initiative/company/person explicitly without inventing refs', () => {
    expect(taskPreviewRecord(row({ board_id: null, project_id: null, initiative_id: null,
      company_id: null, person_id: null, hat_is_system: true, hat_name: 'Unassigned' }), 'detail'))
      .toMatchObject({ board_ref: null, board_name: 'Nicht zugewiesen',
        project_ref: null, project_name: null, initiative_ref: null, initiative_name: null,
        company_ref: null, company_name: null, person_ref: null, person_name: null,
        hat_name: 'kein Hut' })
  })

  it('uses only is_system for a stored system hat, keeping custom names and real refs intact', () => {
    const custom = row({ hat_name: 'Unassigned', hat_is_system: false })
    expect(taskPreviewRecord(custom, 'preview')).toMatchObject({ hat_ref: `hat:${custom.hat_id}`, hat_name: 'Unassigned' })
    expect(taskPreviewRecord(row({ hat_name: 'Any system label', hat_is_system: true }), 'preview').hat_name).toBe('kein Hut')
    expect(taskPreviewRecord(row({ hat_id: null }), 'preview')).toMatchObject({ hat_ref: null, hat_name: 'kein Hut' })
  })

  it('keeps a missing related name unknown instead of falsely claiming no assignment', () => {
    expect(taskPreviewRecord(row({ board_id: 'hidden-board', board_name: null, hat_name: null }), 'detail'))
      .toMatchObject({ board_ref: 'board:hidden-board', board_name: null, hat_name: null })
  })

  it('falls back to the agent when a task is assigned to one', () => {
    const record = taskPreviewRecord(
      row({
        assignee_user_profile_id: null,
        assigned_agent_id: '66666666-6666-4666-8666-666666666666',
        assignee_display_name: null,
      }),
      'preview'
    )

    expect(record.assignee).toEqual({
      ref: 'agent:66666666-6666-4666-8666-666666666666',
      display_name: null,
    })
  })

  it('names every field it cut, and names nothing it only trimmed', () => {
    const cut = taskPreviewRecord(
      row({
        title: 'T'.repeat(TASK_PREVIEW_TITLE_CHARS + 1),
        next_action: 'N'.repeat(TASK_PREVIEW_NEXT_ACTION_CHARS + 1),
        blocked_reason: 'B'.repeat(TASK_PREVIEW_BLOCKED_REASON_CHARS + 1),
      }),
      'preview'
    )
    const trimmedOnly = taskPreviewRecord(row({ title: '  Kurzer Titel  ' }), 'preview')

    expect(String(cut.title)).toHaveLength(TASK_PREVIEW_TITLE_CHARS)
    expect(String(cut.next_action)).toHaveLength(TASK_PREVIEW_NEXT_ACTION_CHARS)
    expect(String(cut.blocked_reason)).toHaveLength(TASK_PREVIEW_BLOCKED_REASON_CHARS)
    // 160, 200 and 120 with three dots at the end, so four characters of each are missing.
    expect(cut.truncated_fields).toEqual(['title (4 more characters)', 'next_action (4 more characters)', 'blocked_reason (4 more characters)'])

    expect(trimmedOnly.title).toBe('Kurzer Titel')
    expect(trimmedOnly).not.toHaveProperty('truncated_fields')
  })

  it('returns every text of one opened task whole', () => {
    const long = { title: 'T'.repeat(300), next_action: 'N'.repeat(900), blocked_reason: 'B'.repeat(900), description: 'x'.repeat(1_799), definition_of_done: 'y'.repeat(5_000) }
    const record = taskPreviewRecord(row(long), 'detail')

    expect(record).toMatchObject(long)
    expect(record).not.toHaveProperty('truncated_fields')
  })

  /**
   * The result-size budget, measured rather than asserted in prose.
   *
   * Motivation on the record: twin provider-400 failures from 75-KB calendar results. Two numbers,
   * because they answer different questions. The realistic one is what a page of this tenant's
   * tasks actually costs; the ceiling is what the caps ALLOW, which is the number that decides
   * whether the surface can be made to blow its transport budget.
   */
  function realisticPage(length: number): string {
    return JSON.stringify(
      Array.from({ length }, (_, index) =>
        taskPreviewRecord(
          row({
            id: `1111111${index % 10}-1111-4111-8111-111111111111`,
            title: 'Angebot für Muster & Partner finalisieren',
            next_action: 'Zahlen von Testperson einholen',
          }),
          'preview'
        )
      )
    )
  }

  it('keeps the default page of three named tasks under 3 KB', () => {
    // The operating point: `count` defaults to 3, so this is what a task read normally costs.
    // 7.10 adds six explicit ref/name pairs; the same fixture now measures 2,299 bytes.
    expect(Buffer.byteLength(realisticPage(3), 'utf8')).toBeLessThan(3 * 1024)
  })

  it('keeps twenty realistic named tasks under 16 KB', () => {
    /*
     * Measured, not aspirational. Design doc 40 states "20 tasks much less than 8 KB"; twenty rows
     * of the field list that same document fixes measure 9,661 bytes, because a task record carries
     * four uuid-bearing refs (its own, project, hat, assignee) at roughly 190 bytes before any text
     * at all. The 8 KB figure is reachable at 20 records only by dropping fields the design asks
     * for, so the number is reported rather than engineered away. It is far inside the 65,536-byte
     * 7.10's required names and explicit missing associations raise this fixture to 15,321 bytes;
     * dropping those fields to keep the old 12-KB measurement would defeat the requested read.
     * It remains inside the unchanged 32-KB check below and the 65,536-byte
     * `max_result_bytes` this tool declares, which is the bound that actually protects the provider
     * call the 75-KB calendar result broke.
     */
    expect(Buffer.byteLength(realisticPage(20), 'utf8')).toBeLessThan(16 * 1024)
  })

  it('bounds twenty worst-case tasks well inside the 65,536-byte result cap', () => {
    // Every text field at its cap, every optional ref present. Design doc 40 states "20 tasks much
    // less than 8 KB" as the target; that holds for realistic rows and NOT for the caps it fixes —
    // 160 + 200 + 120 characters of text per record is already 9,600 characters at twenty.
    const records = Array.from({ length: 20 }, (_, index) =>
      taskPreviewRecord(
        row({
          id: `1111111${index % 10}-1111-4111-8111-111111111111`,
          board_id: '77777777-7777-4777-8777-777777777777', board_name: 'QA Board',
          initiative_id: '88888888-8888-4888-8888-888888888888', initiative_name: 'QA Initiative',
          person_id: '99999999-9999-4999-8999-999999999999', person_name: 'Alex Beispiel T1400',
          title: 'T'.repeat(TASK_PREVIEW_TITLE_CHARS),
          next_action: 'N'.repeat(TASK_PREVIEW_NEXT_ACTION_CHARS),
          blocked_reason: 'B'.repeat(TASK_PREVIEW_BLOCKED_REASON_CHARS),
          waiting_for_person_name: 'Erika Muster',
          follow_up_at: new Date('2026-09-01T08:00:00.000Z'),
        }),
        'preview'
      )
    )

    const bytes = Buffer.byteLength(JSON.stringify(records), 'utf8')
    expect(bytes).toBeLessThan(32 * 1024)
  })
})

/**
 * A Kysely over a driver that records every statement and answers from a queue.
 *
 * The same harness the email, contact and chat gateway tests use, and for the same reason: the
 * assertion that matters here is about the SQL that was issued — a row-value predicate that has to
 * mirror an ORDER BY exactly — and a mock that only returns rows cannot see it.
 */
function recordingDb(responses: Array<{ rows: unknown[] }> = [], registry: Array<{object_ref:string;reason:string}> = []) {
  const queries: CompiledQuery[] = []
  const queue = [...responses]
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        // Optional sort clauses leave extra spaces when absent. Compare the resulting order, not its padding.
        queries.push({ ...query, sql: query.sql.replace(/ORDER BY +/gu, 'ORDER BY ') })
        if (query.sql.includes('set_config')) return { rows: [] }
        if (query.sql.includes('repo:object_ref.read_test_object_markers')) return { rows: registry }
        if (query.sql.includes('AS excluded, count(*) FILTER')) return { rows: [{ excluded: '7', proposals: query.sql.includes('in lower(t.title)') ? '5' : '0' }] }
        if (query.sql.includes('AS closed FROM public.object_ref') || query.sql.includes('AS count FROM task t')) return { rows: [] }
        if (query.sql.includes('FROM task_subtask WHERE')) return { rows: [{ subtasks: '9', comments: '15', result_bodies: '1' }] }
        return queue.shift() ?? { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used by task reads')
      },
    }) as never

  return {
    db: new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    }),
    queries,
  }
}

const TENANT = '00000000-0000-4000-8000-000000000001'
const USER = '10000000-0000-4000-8000-000000000001'

function dueScanInput(overrides: Partial<TaskWorkspaceReadInput> = {}): TaskWorkspaceReadInput {
  return {
    domain: 'task',
    tenantId: TENANT,
    userId: USER,
    answerContract: 'list',
    readMode: 'due_scan',
    count: 3,
    dueRange: { direction: 'upcoming' },
    ...overrides,
  }
}

/** Page rows, the undated disclosure count, then the bounded match count, in that order. */
function dueScanResponses(rows: unknown[]): Array<{ rows: unknown[] }> {
  return [{ rows }, { rows: [{ undated: 0 }] }, { rows: [{ matched: 42 }] }]
}

function fourDueRows(): TaskRow[] {
  return Array.from({ length: 4 }, (_, index) =>
    row({
      id: `1111111${index}-1111-4111-8111-111111111111`,
      due_date: new Date(`2026-08-2${index + 1}T16:00:00.000Z`),
    })
  )
}

describe('task.due_scan: the cursor it hands out is the cursor it takes back', () => {
  async function firstPage(
    overrides: Partial<TaskWorkspaceReadInput> = {}
  ): Promise<{ token: string; statements: string[] }> {
    const { db, queries } = recordingDb(dueScanResponses(fourDueRows()))
    const result = await new CanonicalTaskReadGateway(db).dueScan(dueScanInput(overrides))
    return {
      token: result.continuation.token!,
      statements: queries.map((query) => query.sql),
    }
  }

  it('sends the page read as a named-plan shape and keeps plan_cache_mode out of the transaction head', async () => {
    // The head owns the timeout only; plan reuse comes from the named statement.
    const { db, queries } = recordingDb(dueScanResponses([]))
    try {
      await new CanonicalTaskReadGateway(db).dueScan(dueScanInput())
      const settings = queries.find((query) => query.sql.includes('set_config'))!
      expect(settings.sql).toContain('statement_timeout')
      expect(settings.sql).not.toContain('plan_cache_mode')
      expect(queries.some((query) => query.sql.includes('named_plan:task_due_scan_v1'))).toBe(true)
    } finally {
      await db.destroy()
    }
  })

  it('emits an opaque token rather than a legible keyset object', async () => {
    // It used to be `JSON.stringify({due_date, id})`: legible, editable, and accepted by nothing.
    const { token } = await firstPage()

    expect(token).not.toContain('due_date')
    expect(token).not.toContain('{')
    // Authenticated: `v1.<body>.<mac>`. The body names the view and position, never the tenant or
    // the user, which are bound in the MAC instead.
    const [format, body, mac] = token.split('.')
    expect(format).toBe('v1')
    expect(mac).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const decoded = JSON.parse(Buffer.from(body!, 'base64url').toString('utf8'))
    expect(decoded).toMatchObject({
      a: 'task',
      s: 'task.due_scan',
      p: { at: '2026-08-23T16:00:00.000Z', id: '11111112-1111-4111-8111-111111111111' },
    })
    expect(JSON.stringify(decoded)).not.toContain(dueScanInput().tenantId)
    expect(JSON.stringify(decoded)).not.toContain(dueScanInput().userId)
  })

  it('adds a row-value predicate that mirrors the ascending ORDER BY exactly', async () => {
    // The predicate and the order clause have to agree or the page skips and repeats rows. Asserted
    // side by side, in the same statement, because that is the only place they can disagree.
    const { token } = await firstPage()
    const { db, queries } = recordingDb(dueScanResponses([row()]))

    await new CanonicalTaskReadGateway(db).dueScan(dueScanInput({ cursor: token }))

    const page = queries.map((query) => query.sql).find((sql) => sql.includes('ORDER BY')) ?? ''
    expect(page).toContain('(t.due_date, t.id) > (')
    expect(page).toContain('ORDER BY t.due_date ASC, t.id ASC')
    // Bare column on both sides. A cast or a coalesce would return the right rows and silently
    // stop matching `(tenant_id, due_date)`, which is this shape's whole index story.
    expect(page.toLowerCase()).not.toContain('coalesce(t.due_date')
  })

  it('flips the predicate with the ORDER BY when the scan runs backwards', async () => {
    const { token } = await firstPage({ dueRange: { direction: 'overdue' } })
    const { db, queries } = recordingDb(dueScanResponses([row()]))

    await new CanonicalTaskReadGateway(db).dueScan(
      dueScanInput({ dueRange: { direction: 'overdue' }, cursor: token })
    )

    const page = queries.map((query) => query.sql).find((sql) => sql.includes('ORDER BY')) ?? ''
    expect(page).toContain('(t.due_date, t.id) < (')
    expect(page).toContain('ORDER BY t.due_date DESC, t.id DESC')
  })

  it('refuses a token whose scan changed rather than paging a different question', async () => {
    // Direction is also the ORDER BY direction, so continuing an overdue scan from an upcoming
    // cursor would walk the other way from a position that means nothing there.
    const { token } = await firstPage()
    const { db, queries } = recordingDb(dueScanResponses([row()]))
    const gateway = new CanonicalTaskReadGateway(db)

    await expect(
      gateway.dueScan(dueScanInput({ dueRange: { direction: 'overdue' }, cursor: token }))
    ).rejects.toThrow(/issued for a different question/)
    await expect(
      gateway.dueScan(dueScanInput({ cursor: token, filters: { priority: ['urgent'] } }))
    ).rejects.toThrow(/issued for a different question/)
    // Refused before the transaction opened, so a rejected token never costs a query.
    expect(queries).toEqual([])
  })

  it('continues an unspoken status filter from one spelled out explicitly', async () => {
    // The bind is on the predicate, not on the spelling: omitting `status` and naming the four open
    // statuses select the same rows, so refusing that pair would be a bind on typing.
    const { token } = await firstPage()
    const { db } = recordingDb(dueScanResponses([row()]))

    await expect(
      new CanonicalTaskReadGateway(db).dueScan(
        dueScanInput({
          cursor: token,
          filters: { status: [...TASK_OPEN_STATUSES].reverse() },
        })
      )
    ).resolves.toBeDefined()
  })

  it('refuses a hand-written token instead of guessing what it meant', async () => {
    const { db } = recordingDb(dueScanResponses([row()]))

    await expect(
      new CanonicalTaskReadGateway(db).dueScan(dueScanInput({ cursor: 'not-a-real-token' }))
    ).rejects.toThrow(/not a continuation token this read issued/)
  })

  it('AR04-AC02 refuses a moved position, another actor and another tenant before any query', async () => {
    const { token } = await firstPage()
    const [format, body, mac] = token.split('.')
    const decoded = JSON.parse(Buffer.from(body!, 'base64url').toString('utf8'))
    decoded.p = { ...decoded.p, id: '11111119-1111-4111-8111-111111111111' }
    const moved = `${format}.${Buffer.from(JSON.stringify(decoded)).toString('base64url')}.${mac}`

    for (const input of [
      dueScanInput({ cursor: moved }),
      dueScanInput({ cursor: token, userId: '10000000-0000-4000-8000-000000000002' }),
      dueScanInput({ cursor: token, tenantId: '00000000-0000-4000-8000-000000000002' }),
    ]) {
      const { db, queries } = recordingDb(dueScanResponses([row()]))
      await expect(new CanonicalTaskReadGateway(db).dueScan(input)).rejects.toMatchObject({
        code: 'stale_cursor',
        reason: 'unverified',
        field: 'task_cursor',
      })
      expect(queries).toEqual([])
    }

    // The positive control: the untouched token, for the actor it was served to, resumes.
    const { db } = recordingDb(dueScanResponses([row()]))
    await expect(
      new CanonicalTaskReadGateway(db).dueScan(dueScanInput({ cursor: token }))
    ).resolves.toBeDefined()
  })

  it('names the field the token goes back into, and says the page is a continuation', async () => {
    const { db } = recordingDb(dueScanResponses(fourDueRows()))
    const first = await new CanonicalTaskReadGateway(db).dueScan(dueScanInput())

    expect(first.limitations.join(' ')).toContain('task_cursor')
    expect(first.limitations.join(' ')).not.toContain('This is a continued page')

    const { db: db2 } = recordingDb(dueScanResponses(fourDueRows()))
    const second = await new CanonicalTaskReadGateway(db2).dueScan(
      dueScanInput({ cursor: first.continuation.token! })
    )

    // The match count is computed over the same predicate the page ran, cursor included, so from
    // page two onward it counts what is LEFT. Stated, because unstated it reads as a total.
    expect(second.limitations.join(' ')).toContain('This is a continued page')
  })
})


describe('task association query scope', () => {
  it('binds bounded change paging to its window and applies fresh source NoAI admission', async () => {
    const changedRange = { from: '2026-08-27T00:00:00Z', to: '2026-08-28T00:00:00Z' }
    const { db, queries } = recordingDb([{ rows: [
      { ...row(), cursor_updated_at: '2026-08-27T09:12:00Z' },
      { ...row({ id: '11111111-1111-4111-8111-111111111112' }), cursor_updated_at: '2026-08-27T09:12:00Z' },
    ] }, { rows: [{ matched: 2 }] }])
    const input = dueScanInput({ readMode: 'recent_activity', count: 1, changedRange, sourceDisclosure: true })
    const result = await new CanonicalTaskReadGateway(db).recentActivity(input)
    expect(result.has_more).toBe(true)
    expect(result.continuation.token).toBeTruthy()
    const query = queries.find(query => query.sql.includes('ORDER BY t.updated_at DESC'))!
    expect(query.sql).toContain('source.no_ai_usage')
    expect(query.sql).toContain('source.deleted_at IS NOT NULL')
    expect(query.parameters).toContain(changedRange.from)
    expect(query.parameters).toContain(changedRange.to)
    const empty = recordingDb()
    await expect(new CanonicalTaskReadGateway(empty.db).recentActivity({ ...input,
      cursor: result.continuation.token!, changedRange: { ...changedRange, to: '2026-08-29T00:00:00Z' },
    })).rejects.toMatchObject({ code: 'stale_cursor' })
    expect(empty.queries).toHaveLength(0)
  })

  it('proves the full task source and shows it to its last sign', async () => {
    const input = dueScanInput({ readMode: 'detail', recordRef: `task:${row().id}`, sourceDisclosure: true })
    const first = recordingDb([{ rows: [row({ description: 'A'.repeat(500) + 'old' })] }])
    const second = recordingDb([{ rows: [row({ description: 'A'.repeat(500) + 'new' })] }])
    const a = (await new CanonicalTaskReadGateway(first.db).directLookup(input)).records[0]!
    const b = (await new CanonicalTaskReadGateway(second.db).directLookup(input)).records[0]!
    expect([a.description, b.description]).toEqual(['A'.repeat(500) + 'old', 'A'.repeat(500) + 'new'])
    expect(a.source_revision).not.toBe(b.source_revision)
    expect(first.queries.find(query => query.sql.includes('LIMIT 1'))!.sql).toContain('source.no_ai_usage')
  })
  it('joins every named association by id and the task tenant without changing the task predicate', async () => {
    const { db, queries } = recordingDb([{ rows: [row()] }])
    await new CanonicalTaskReadGateway(db).directLookup(dueScanInput({ readMode: 'detail',
      recordRef: `task:${row().id}` }))
    const q = queries.find(q => q.sql.includes('board.name AS board_name'))!
    expect(q).toBeDefined()
    for (const [table, alias, field] of [['task_board', 'board', 'board_id'], ['initiative', 'initiative', 'initiative_id'],
      ['project', 'project', 'project_id'], ['hats', 'hat', 'hat_id'], ['company', 'company', 'company_id'],
      ['contact', 'person', 'person_id']]) {
      expect(q.sql).toContain(`LEFT JOIN public.${table} ${alias} ON ${alias}.id = t.${field} AND ${alias}.tenant_id = t.tenant_id`)
    }
    expect(q.sql).toContain('person.deleted_at IS NULL')
    expect(q.sql).toContain('t.deleted_at IS NULL')
    expect(q.parameters).toContain(TENANT)
    expect(q.parameters).toContain(row().id)
  })
})

describe('urgent-first open enumeration', () => {
  it('returns every urgent task beyond the requested cap and a high selection on one page; continuation keeps whole-scope counts', async () => {
    const urgentRows = Array.from({ length: 101 }, (_, index) => row({
      id: `11111111-1111-4111-8111-${String(index + 1).padStart(12, '0')}`,
      priority: 'urgent', cursor_priority_rank: 0,
    }))
    const highRows = Array.from({ length: 3 }, (_, index) => row({
      id: `22222222-2222-4222-8222-${String(index + 1).padStart(12, '0')}`,
      priority: 'high', cursor_priority_rank: 1,
    }))
    const { db, queries } = recordingDb([
      { rows: [{ urgent: '101', high: '3', total: '110' }] },
      { rows: [...urgentRows, ...highRows.slice(0, 2)] },
      { rows: [{ urgent: '101', high: '3', total: '110' }] },
      { rows: highRows.slice(1) },
      { rows: [{ matched: 8 }] },
    ])
    const gateway = new CanonicalTaskReadGateway(db)
    const input: TaskWorkspaceReadInput = {
      domain: 'task', readMode: 'open_enumeration', answerContract: 'list', count: 1,
      tenantId: TENANT, userId: '10000000-0000-4000-8000-000000000001',
    }
    const first = await gateway.openEnumeration(input)
    expect(first).toMatchObject({ urgent_count: 101, high_count: 3, total_count: 110, has_more: true, predicate_exhausted: false })
    expect(first.records).toHaveLength(102)
    expect(first.records.filter(record => record.priority === 'urgent')).toHaveLength(101)
    expect(first.records.at(-1)?.ref).toBe(`task:${highRows[0]!.id}`)
    expect(first.continuation.token).toBeTruthy()
    const next = await gateway.openEnumeration({ ...input, cursor: first.continuation.token! })
    expect(next).toMatchObject({ urgent_count: 101, high_count: 3, total_count: 110 })
    expect(next.records[0]?.ref).toBe(`task:${highRows[1]!.id}`)
    const reads = queries.filter(query => query.sql.includes('ORDER BY t.priority_rank'))
    expect(reads).toHaveLength(2)
    expect(reads[0]!.parameters.at(-1)).toBe(103)
    expect(reads[1]!.parameters.at(-1)).toBe(2)
    expect(reads[0]!.sql).toContain('ORDER BY t.priority_rank ASC, t.due_date ASC NULLS LAST, t.updated_at DESC, t.id DESC')
    expect(reads[1]!.sql).toContain('t.priority_rank >')
    const counts = queries.filter(query => query.sql.includes("t.priority = 'urgent'"))
    expect(counts).toHaveLength(2)
    for (const query of counts) {
      expect(query.sql).toContain("count(*) FILTER (WHERE t.priority = 'high') AS high")
      expect(query.sql).toContain('count(*) AS total')
      expect(query.parameters).toContain(TENANT)
      expect(query.sql).toContain('t.deleted_at IS NULL')
      expect(query.sql).not.toContain('LIMIT')
      expect(query.sql).not.toContain('t.priority_rank >')
    }
  })
})


describe('explicit topic-filtered task inventory', () => {
  it('filters the whole population before counts and paging, including existing Board relationships', async () => {
    const { db, queries } = recordingDb([
      { rows: [{ urgent: '0', high: '2', total: '2' }] },
      { rows: [row({ title: 'ASMÖ-Unterlagen von Götz Meidorn sichten' }), row({ title: 'Mail Ablauf und Datenschutz klären' })] },
      { rows: [{ matched: 2 }] },
    ])
    const input: TaskWorkspaceReadInput = { domain: 'task', readMode: 'open_enumeration',
      answerContract: 'list', count: 25, tenantId: TENANT, userId: '10000000-0000-4000-8000-000000000001',
      filters: { query: 'ASMÖ' } }
    const result = await new CanonicalTaskReadGateway(db).openEnumeration(input)
    expect(result.total_count).toBe(2)
    expect(result.records.map(record => record.title)).toEqual(['ASMÖ-Unterlagen von Götz Meidorn sichten', 'Mail Ablauf und Datenschutz klären'])
    const population = queries.filter(query => query.sql.includes('t.status = ANY'))
    expect(population.length).toBeGreaterThanOrEqual(2)
    for (const query of population) {
      expect(query.sql).toContain('t.tenant_id =')
      expect(query.sql).toContain('t.deleted_at IS NULL')
      expect(query.sql).toContain('topic_board.tenant_id = t.tenant_id')
      expect(query.sql).toContain('public.unaccent(t.title) ILIKE')
      expect(query.sql).toContain('public.unaccent(t.description) ILIKE')
      expect(query.parameters).toContain('%ASMÖ%')
    }
  })
  it('uses the existing Mail orthographic alternatives for ASMOE without guessing another topic', async () => {
    const { db, queries } = recordingDb([{ rows: [{ urgent: '0', high: '0', total: '0' }] }, { rows: [] }, { rows: [{ matched: 0 }] }])
    await new CanonicalTaskReadGateway(db).openEnumeration({ domain: 'task', readMode: 'open_enumeration',
      answerContract: 'list', tenantId: TENANT, userId: '10000000-0000-4000-8000-000000000001', filters: { query: 'ASMOE' } })
    const parameters = queries.flatMap(query => query.parameters).map(value => typeof value === 'string' ? value.toLowerCase() : value)
    expect(parameters).toContain('%asmoe%')
    expect(parameters).toContain('%asmo%')
    expect(parameters).not.toContain('%Jörg%')
  })
  it('treats SQL wildcard spelling as literal data rather than a broader population', async () => {
    const { db, queries } = recordingDb([{ rows: [{ urgent: '0', high: '0', total: '0' }] }, { rows: [] }, { rows: [{ matched: 0 }] }])
    await new CanonicalTaskReadGateway(db).openEnumeration({ domain: 'task', readMode: 'open_enumeration',
      answerContract: 'list', tenantId: TENANT, userId: '10000000-0000-4000-8000-000000000001', filters: { query: '50%_done' } })
    expect(queries.some(query => query.parameters.includes('%50\\%\\_done%'))).toBe(true)
  })
})


describe('durable canonical task source paging', () => {
  it('continues pages two and three after expiry and a long pause with fresh scoped queries', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-09-01T00:00:00Z'))
      const changedRange = { from: '2026-08-27T00:00:00Z', to: '2026-08-28T00:00:00Z' }
      const input = dueScanInput({ readMode: 'recent_activity', count: 1, changedRange, sourceDisclosure: true })
      const rows = [1, 2, 3].map(index => ({ ...row({ id: `11111111-1111-4111-8111-11111111111${index}` }), cursor_updated_at: `2026-08-27T0${9-index}:00:00Z` }))
      const read = async (page: number, resume?: import('./ReadAdapter').ServerReadCheckpoint) => {
        const fixture = recordingDb([{ rows: rows.slice(page, page + 2) }, { rows: [{ matched: 3 - page }] }])
        const result = await new CanonicalTaskReadGateway(fixture.db).recentActivity(input, { kind: 'durable_source_page', resume })
        const query = fixture.queries.find(query => query.sql.includes('ORDER BY t.updated_at DESC'))!
        expect(query.sql).toContain('source.no_ai_usage')
        if (resume) expect(query.parameters).toContain(rows[page - 1]!.id)
        return result
      }
      const first = await read(0)
      expect(first.server_checkpoint).toBeTruthy()
      vi.setSystemTime(new Date('2026-09-01T01:01:00Z'))
      const expired = recordingDb()
      await expect(new CanonicalTaskReadGateway(expired.db).recentActivity({ ...input, cursor: first.continuation.token!, serverPage: { kind: 'durable_source_page', resume: first.server_checkpoint } } as TaskWorkspaceReadInput)).rejects.toMatchObject({ reason: 'expired' })
      expect(expired.queries).toHaveLength(0)
      const second = await read(1, first.server_checkpoint!)
      vi.setSystemTime(new Date('2026-09-03T01:01:00Z'))
      const third = await read(2, second.server_checkpoint!)
      expect([first.records[0]!.ref, second.records[0]!.ref, third.records[0]!.ref]).toEqual(rows.map(item => `task:${item.id}`))
      expect(third.has_more).toBe(false)
      expect(third.server_checkpoint).toBeNull()
      const foreign = recordingDb()
      await expect(new CanonicalTaskReadGateway(foreign.db).recentActivity({ ...input, changedRange: { ...changedRange, to: '2026-08-29T00:00:00Z' } }, { kind: 'durable_source_page', resume: first.server_checkpoint! })).rejects.toMatchObject({ reason: 'query_mismatch' })
      expect(foreign.queries).toHaveLength(0)
    } finally { vi.useRealTimers() }
  })
})


describe('task registry read projection', () => {
  it('marks an ordinary title by exact scoped identity without changing the returned population', async () => {
    const reason = 'pattern-era test candidate (5.64 S3, 09.11.)'
    const fixture = row()
    const ref = `task:${fixture.id}`
    const { db, queries } = recordingDb(dueScanResponses([fixture]), [{ object_ref: ref, reason }])
    const read = await new CanonicalTaskReadGateway(db).dueScan(dueScanInput())
    expect(read.records).toHaveLength(1)
    expect(read.records[0]).toMatchObject({ ref, title: fixture.title, is_test: true, test_marker_reason: reason })
    expect(read.returned_count).toBe(1)
    expect(read.source_refs).toEqual([ref])
    const registryQueries = queries.filter(query => query.sql.includes('repo:object_ref.read_test_object_markers'))
    expect(registryQueries).toHaveLength(1)
    expect(registryQueries[0].parameters).toContain(TENANT)
    expect(registryQueries[0].parameters).toContainEqual([ref])
    await db.destroy()
  })

  it('keeps direct lookup recoverable with the same registry reason', async () => {
    const fixture = row()
    const ref = `task:${fixture.id}`
    const { db } = recordingDb([{ rows: [fixture] }], [{object_ref:ref,reason:'reviewed fixture'}])
    const read = await new CanonicalTaskReadGateway(db).directLookup(dueScanInput({ readMode:'detail',recordRef:ref }))
    expect(read.records[0]).toMatchObject({ref,is_test:true,test_marker_reason:'reviewed fixture',
      omitted: { subtasks: 9, comments: 15, result_bodies: 1 } })
    expect(read.limitations.join(' ')).toContain('omitted.result_bodies')
    expect(read.predicate_exhausted).toBe(true)
    await db.destroy()
  })
})

it('says where a search matched: a word that begins with it, and only then inside a word', () => {
  const at = (query: string, over: object) => taskMatch(row({ title: 'Titel', ...over }) as TaskRow, query)
  expect(at('Nora', { title: 'Nur Honorar', searched_text: 'Rückruf an Nora Müller' })).toEqual({ in: 'description', passage: 'Rückruf an Nora Müller' })
  expect(at('Nora', { title: 'Nur Honorar' })).toEqual({ in: 'title', inside_word: true })
  expect(at('vertrag', { searched_text: 'Der Kaufvertrag fehlt' })).toEqual({ in: 'description', inside_word: true, passage: 'Der Kaufvertrag fehlt' })
})

it('puts tasks where a word begins with the query before the rest, and only when there is a query', async () => {
  const list = async (filters?: object) => {
    const { db, queries } = recordingDb([])
    await new CanonicalTaskReadGateway(db).openEnumeration({ ...dueScanInput(), readMode: 'open_enumeration', dueRange: undefined, filters }).catch(() => undefined)
    return queries.find(query => query.sql.includes('AS urgent'))!
  }
  const searched = await list({ query: 'C++' })
  // The signs of a pattern are escaped in SQL, behind unaccent.
  expect(searched.parameters).toContain('C++')
  expect(searched.sql).toContain("(^|[^[:alnum:]])")
  expect((await list()).sql).not.toContain('[:alnum:]')
})

it('applies the literal title and one-sided window before sorting the complete authorized task set', async () => {
  const { db, queries } = recordingDb(dueScanResponses(fourDueRows().map(item =>
    ({ ...item, created_at: '2026-02-01T10:00:00.123456Z' }))))
  try {
    const request = dueScanInput({ createdOrder: 'desc', filters: { title: '100%_literal' },
      dueRange: { direction: 'window', to: '2026-02-05T00:00:00Z', to_exclusive: true } })
    const reader = new CanonicalTaskReadGateway(db)
    const first = await reader.dueScan(request)
    expect(first.collapsed_test_count).toBe(2)
    expect(first.limitations.join(' ')).toContain('5 matching proposals')
    expect(first.limitations.join(' ')).toContain('task_filters.query instead of title')
    const cursor = first.continuation.token!
    expect(cursor).toBeTruthy()
    await expect(reader.dueScan({ ...request, filters: { title: 'Other' }, cursor })).rejects.toMatchObject({ code: 'stale_cursor' })
    await reader.dueScan({ ...request, cursor })
    const pages = queries.filter(q => q.sql.includes('named_plan:task_due_scan_v1'))
    expect(pages).toHaveLength(2)
    for (const page of pages) {
      expect(page.sql).toContain('source.no_ai_usage')
      expect(page.sql).toContain('t.deleted_at IS NULL')
      expect(page.sql).toContain('in lower(t.title)')
      expect(page.sql).toContain('review_state')
      expect(page.sql).toContain('public.test_object_marker')
      expect(page.parameters).toContain('100%_literal')
      expect(page.sql).toContain('t.due_date < ')
      expect(page.sql).toContain('ORDER BY t.created_at DESC NULLS LAST, t.id DESC')
    }
    expect(pages[1]!.parameters).toContain('2026-02-01T10:00:00.123456Z')
  } finally { await db.destroy() }
})

it('resolves the whole assignee name before deciding whether one person matched', async () => {
  const people = Array.from({ length: 65 }, (_, i) => ({
    first_name: 'Alex', last_name: i === 0 || i === 64 ? 'Example' : 'Other',
    id: '00000000-0000-4000-8000-' + String(i).padStart(12, '0'), nickname: null, contacts: {},
  }))
  const { db, queries } = recordingDb([{ rows: people }])
  try {
    const result = await new CanonicalTaskReadGateway(db).dueScan(dueScanInput({ assignee: { name: 'Alex Example' } }))
    expect(result.resolution).toMatchObject({ outcome: 'ambiguous', matched_person_count: 2 })
    expect(result.records).toEqual([])
    const candidates = queries.find(q => q.sql.includes('FROM public.contact p'))!
    expect(candidates.sql).toContain('connector_contact_link')
    expect(candidates.sql).toContain('p.deleted_at IS NULL')
    expect(candidates.sql).not.toMatch(/ORDER BY p.first_name, p.last_name, p.id\s+LIMIT/)
  } finally { await db.destroy() }
})

it('keeps test tasks and project proposals out of a title search before its totals and page', async () => {
  const { db, queries } = recordingDb([{ rows: [{ urgent: '0', high: '1', total: '1', inside: '0' }] }, { rows: [row()] }])
  try {
    const result = await new CanonicalTaskReadGateway(db).openEnumeration(dueScanInput({
      readMode: 'open_enumeration', dueRange: undefined, filters: { title: 'Muster' },
    }))
    expect(result).toMatchObject({ total_count: 1, high_count: 1, collapsed_test_count: 2 })
    expect(result.limitations.join(' ')).toContain('5 matching proposals')
    for (const part of ['AS excluded, count(*) FILTER', 'AS urgent', 'ORDER BY t.priority_rank']) {
      const query = queries.find(q => q.sql.includes(part))!
      expect(query.parameters).toContain('Muster')
      expect(query.sql).toContain('source.no_ai_usage')
      expect(query.sql).toContain('review_state')
      expect(query.sql).toContain('public.test_object_marker')
    }
  } finally { await db.destroy() }
})
