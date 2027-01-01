// Initialize the canonical executor owner before its circular Store dependency.
import './WorkPlannerService'
import { describe, expect, it } from 'vitest'
import { createRecordingKysely } from '../tests/recording-kysely'
import { EmailMessageSemanticSourceAdapterError } from '../services/semantic-memory/sources/EmailMessageSemanticSourceAdapter'

import {
  boundedEvidenceResearchText,
  EvidenceResearchStore,
  evidenceResearchScopeRevision,
  registerResolvableReportEmailRefs,
  evidenceResearchReadableStatus,
  evidenceResearchProgressLabel,
  sanitizeEvidenceResearchCandidateMetadata,
  sanitizeEvidenceResearchFindingMetadata,
} from './EvidenceResearchStore'

describe('research run deadline coverage', () => {
  it('retains an all-zero subject stop as partial even when the coordinator is completed', async () => {
    const limitation = '0 Mail-Treffer für 7 Suchbegriffe. Dokumente und Anhänge wurden nicht geprüft.'
    const nodes = [{ node_key: 'source_partition', node_type: 'source_partition', status: 'completed',
      input_json: {}, checkpoint_json: {}, output_json: {
        stop_reason: 'subject_terms_zero', scope_limitations: [limitation], child_node_count: 0 } }]
    const db: any = { selectFrom: (table: string) => {
      const query: any = { select: () => query, where: () => query,
        executeTakeFirst: async () => table === 'evidence_research_run'
          ? { workplanner_run_id: 'planner-1', user_id: 'unit-user', input_json: {} }
          : { coverage_json: {} }, execute: async () => nodes }
      return query
    } }
    const coverage = await new EvidenceResearchStore(db).deriveCoverage({
      tenantId: 'tenant-1', runId: 'research-1', coverageGoal: 'exhaustive' })
    expect(coverage).toMatchObject({ status: 'partial', uncovered: { count: 1 },
      skipped_sources: [{ reason: limitation }], limitations: [limitation], empty_scope_confirmed: false })
  })

  it('retains deadline gaps for a completed active node and a reduction-only expiry receipt', async () => {
    const limitation = 'Evidence expansion stopped after the 180-minute delivery deadline for the background_exhaustive budget. Remaining leads were not examined.'
    let nodes: any[] = [{ node_key: 'candidate_discovery', node_type: 'candidate_discovery',
      status: 'completed', input_json: {}, output_json: {}, checkpoint_json: {} }]
    const db: any = { selectFrom: (table: string) => {
      const query: any = { select: () => query, where: () => query,
        executeTakeFirst: async () => table === 'evidence_research_run'
          ? { workplanner_run_id: 'planner-1', user_id: 'unit-user', input_json: {} }
          : { coverage_json: {} }, execute: async () => nodes }
      return query
    } }
    const store = new EvidenceResearchStore(db)
    const input = { tenantId: 'tenant-1', runId: 'research-1', coverageGoal: 'exhaustive' as const }
    expect((await store.deriveCoverage(input)).status).toBe('complete')
    nodes[0].output_json = { budget_exhausted: true, scope_limitations: [limitation] }
    const expired = await store.deriveCoverage(input)
    expect(expired).toMatchObject({ status: 'partial', completed: { count: 0 },
      uncovered: { count: 1 }, skipped_sources: [{ reason: limitation }], limitations: [limitation] })
    nodes[0].output_json = {}
    nodes.push({ node_key: 'dossier_reduction', node_type: 'dossier_reduction', status: 'completed',
      input_json: {}, output_json: { budget_exhausted: true, scope_limitations: [limitation] } })
    expect(await store.deriveCoverage(input)).toMatchObject({ status: 'partial', limitations: [limitation] })
  })

  it('seals queued optional frontier nodes while protecting required and active work', async () => {
    const wheres: unknown[][] = []
    const query: any = { updateTable: () => query, set: () => query,
      where: (...args: unknown[]) => { wheres.push(args); return query },
      returning: () => query, execute: async () => [{ id: 'sealed-frontier' }] }
    const store = new EvidenceResearchStore({} as any)
    ;(store as any).withActiveLease = async (_tenant: string, _fence: unknown, operation: any) => operation(query)
    expect(await store.sealExpansionForRecallBudget({ tenantId: 'tenant-1', fence: {} as any,
      reason: 'deadline reached', exhaustedReason: 'delivery_deadline' })).toEqual({ sealed_node_count: 1 })
    expect(wheres).toContainEqual(['tenant_id', '=', 'tenant-1'])
    expect(wheres).toContainEqual(['required', '=', false])
    expect(wheres).toContainEqual(['status', 'in', ['queued', 'retry_scheduled', 'waiting_for_background']])
    const types = wheres.find(([column]) => column === 'node_type')?.[2] as string[]
    expect(types).toContain('source_partition')
    expect(types).toContain('evidence_evaluation')
    expect(types).not.toContain('dossier_reduction')
    expect(types).not.toContain('answer_synthesis')
    expect(types).not.toContain('final_pack')
    expect(types).not.toContain('chat_delivery')
  })
})

describe('evidence research source review status', () => {
  const bucket = (reviewed: number, pending = 0, unavailable = 0) => ({
    discovered: reviewed + pending + unavailable, reviewed, pending, unavailable,
  })
  const review = (reviewed: number, totalKnown = false) => ({
    threads: bucket(reviewed, 1), mails: bucket(reviewed * 2, 2), attachments: bucket(1, 0, 1),
    total_scope_known: totalKnown,
    reviewed_thread_ids: ['private-thread-id'],
  })

  it('shows the current running read ledger and discloses unknown totals without exposing IDs', () => {
    const status = evidenceResearchReadableStatus({
      status: 'running',
      result_json: { source_review: review(1) },
      interim_result_json: { source_review: review(4) },
    })
    expect(status.source_review?.threads).toEqual(bucket(4, 1))
    expect(status.source_review?.mails).toEqual(bucket(8, 2))
    expect(status.source_review?.attachments).toEqual(bucket(1, 0, 1))
    expect(status.source_review_summary).toContain('Gesamtumfang ist noch nicht bekannt')
    expect(status.source_review_summary).toContain('noch nicht vollständig geprüft')
    expect(status.next_step).toContain('läuft noch')
    expect(JSON.stringify(status)).not.toContain('private-thread-id')
  })

  it('uses the final ledger after completion and never treats unknown source counts as zero', () => {
    const status = evidenceResearchReadableStatus({
      status: 'completed',
      result_json: { source_review: { threads: bucket(5), total_scope_known: false } },
      interim_result_json: { source_review: review(2) },
      coverage_json: { status: 'complete', source_labels_available: true, source_projection_available: true,
        pending: { count: 0 }, blocked: { count: 0 }, uncovered: { count: 0 } },
    })
    expect(status.source_review?.threads).toEqual(bucket(5))
    expect(status.source_review?.mails.reviewed).toBeNull()
    expect(status.source_review_summary).toContain('Mails: unbekannt geprüft')
    expect(status.source_coverage_complete).toBe(false)
    expect(status.status_label).toBe('abgeschlossen, mit Lücken')
    expect(status.next_step).toContain('beendet')
  })
})

describe('evidence research progress label', () => {
  const coverage = (completed: number, pending: number, blocked: number) => ({
    completed: { count: completed },
    pending: { count: pending },
    blocked: { count: blocked },
  })

  it('reports where the run is and what it has, not just that it is running', () => {
    // A 27-minute run once showed "Evidence research is continuing" for its
    // whole life, which is indistinguishable from a hung one. Everything below
    // was already computed and thrown away.
    expect(
      evidenceResearchProgressLabel({
        coverageStatus: 'in_progress',
        counts: { candidates: 1_240, findings: 318, source_counts: { document: 12 } },
        coverage: coverage(2, 4, 0),
      })
    ).toBe('Searching 2 of 6 sources · 1,240 candidates · 318 findings · 12 documents')
  })

  it('always surfaces blocked sources', () => {
    // The one fact a user cannot act on unless we show it.
    expect(
      evidenceResearchProgressLabel({
        coverageStatus: 'partial',
        counts: { candidates: 800, findings: 0, source_counts: {} },
        coverage: coverage(1, 0, 3),
      })
    ).toBe('Searching 1 of 4 sources · 800 candidates · 3 blocked')
  })

  it('says so plainly before any source has been searched', () => {
    expect(
      evidenceResearchProgressLabel({
        coverageStatus: 'not_started',
        counts: { candidates: 0, findings: 0, source_counts: {} },
        coverage: coverage(0, 0, 0),
      })
    ).toBe('Planning evidence research')
  })

  it('stays inside the width the card renders', () => {
    const label = evidenceResearchProgressLabel({
      coverageStatus: 'in_progress',
      counts: {
        candidates: 71_495,
        findings: 22_473,
        source_counts: { document: 9_999_999 },
      },
      coverage: coverage(64, 64, 64),
    })
    expect(label.length).toBeLessThanOrEqual(160)
  })
})

describe('EvidenceResearchStore metadata projection', () => {
  it('normalizes database-forbidden control characters in persisted evidence text', () => {
    expect(
      boundedEvidenceResearchText('Winfred\u0000 Bieger\nORMAVO\u001b\u007f\u0085 evidence', 4_000)
    ).toBe('Winfred Bieger ORMAVO evidence')
  })

  it('keeps only the scalar and reference allowlist for each candidate source', () => {
    expect(
      sanitizeEvidenceResearchCandidateMetadata('email_message', {
        message_id: 'message-1',
        subject: 'Indexed subject',
        participants: ['a@example.test'],
        body: 'forbidden body',
        text: 'forbidden text',
        content: 'forbidden content',
        provider_payload: { secret: true },
        raw_body: 'forbidden raw body',
      })
    ).toEqual({
      message_id: 'message-1',
      subject: 'Indexed subject',
      participants: ['a@example.test'],
    })
  })

  it('drops provider payload and textual content from document and finding metadata', () => {
    expect(
      sanitizeEvidenceResearchCandidateMetadata('document_segment', {
        segment_id: 'segment-1',
        asset_version_id: 'version-1',
        segment_index: 3,
        evidence_refs: ['asset_version:version-1'],
        text_exact: 'forbidden',
        text_search: 'forbidden',
        provider_payload: 'forbidden',
      })
    ).toEqual({
      segment_id: 'segment-1',
      asset_version_id: 'version-1',
      segment_index: 3,
      evidence_refs: ['asset_version:version-1'],
    })
    expect(
      sanitizeEvidenceResearchFindingMetadata({
        page_number: 2,
        summary_text: 'forbidden duplicate body',
        content: 'forbidden',
        provider_payload: 'forbidden',
      })
    ).toEqual({ page_number: 2 })
  })

  it('accepts the exact active lease in coordinator and specialized-pool states', async () => {
    const wheres: unknown[][] = []
    const lockedTables: string[] = []
    let selectedTable = ''
    const query: any = {
      selectFrom: (table: string) => {
        selectedTable = table
        return query
      },
      select: () => query,
      where: (...args: unknown[]) => {
        wheres.push(args)
        return query
      },
      forUpdate: () => {
        lockedTables.push(selectedTable)
        return query
      },
      forNoKeyUpdate: () => {
        lockedTables.push(selectedTable)
        return query
      },
      executeTakeFirst: async () =>
        selectedTable === 'workplanner_run'
          ? { id: 'planner-run-1', status: 'running' }
          : selectedTable === 'workplanner_node'
            ? { id: 'node-1' }
            : {
                id: 'research-run-1',
                workplanner_run_id: 'planner-run-1',
                input_json: {},
                counts_scope_revision: 0, candidate_source_counts: {}, finding_count: 0,
              },
    }
    const db: any = {
      transaction: () => ({
        execute: (operation: (transaction: unknown) => unknown) => operation(query),
      }),
    }
    const store = new EvidenceResearchStore(db)

    await expect(
      store.upsertCandidates({
        tenantId: 'tenant-1',
        runId: 'research-run-1',
        fence: {
          workPlannerRunId: 'planner-run-1',
          nodeId: 'node-1',
          leaseOwner: 'worker-1',
          leaseGeneration: 7,
        },
        candidates: [],
      })
    ).resolves.toEqual([])

    expect(wheres).toContainEqual(['status', 'in', ['running', 'dispatched']])
    expect(wheres).toContainEqual(['lease_owner', '=', 'worker-1'])
    expect(wheres).toContainEqual(['lease_generation', '=', 7])
    const leaseExpiryClause = wheres.find(([column]) => column === 'lease_until')
    expect(leaseExpiryClause?.[1]).toBe('>')
    const leaseExpiryFence = leaseExpiryClause?.[2] as
      | { toOperationNode: () => { sqlFragments: string[] } }
      | undefined
    expect(leaseExpiryFence?.toOperationNode().sqlFragments.join('')).toBe('clock_timestamp()')
    expect(lockedTables).toEqual(['workplanner_run', 'workplanner_node', 'evidence_research_run'])
  })

  it.each([
    ['expired', new Date('2026-10-04T00:00:00.000Z')],
    ['null', null],
  ] as const)('rejects a %s node lease at the database-time fence', async (_label, leaseUntil) => {
    const dbNow = new Date('2026-10-04T01:00:00.000Z')
    const wheres: unknown[][] = []
    let selectedTable = ''
    let updateCalls = 0
    const query: any = {
      selectFrom: (table: string) => {
        selectedTable = table
        return query
      },
      select: () => query,
      where: (...args: unknown[]) => {
        wheres.push(args)
        return query
      },
      forUpdate: () => query,
      forNoKeyUpdate: () => query,
      executeTakeFirst: async () => {
        if (selectedTable === 'workplanner_run') {
          return { id: 'planner-run-1', status: 'running' }
        }
        const expiryFence = wheres.find(([column]) => column === 'lease_until')?.[2] as
          | { toOperationNode: () => { sqlFragments: string[] } }
          | undefined
        expect(expiryFence?.toOperationNode().sqlFragments.join('')).toBe('clock_timestamp()')
        return leaseUntil && leaseUntil > dbNow
          ? { id: 'node-1', lease_until: leaseUntil }
          : undefined
      },
      updateTable: () => {
        updateCalls += 1
        return query
      },
      set: () => query,
      execute: async () => [],
    }
    const db: any = {
      transaction: () => ({
        execute: (operation: (transaction: unknown) => unknown) => operation(query),
      }),
    }
    const store = new EvidenceResearchStore(db)

    await expect(
      store.upsertCandidates({
        tenantId: 'tenant-1',
        runId: 'research-run-1',
        fence: {
          workPlannerRunId: 'planner-run-1',
          nodeId: 'node-1',
          leaseOwner: 'worker-1',
          leaseGeneration: 7,
        },
        candidates: [],
      })
    ).rejects.toThrow('EVIDENCE_RESEARCH_NODE_LEASE_LOST')
    expect(updateCalls).toBe(0)
  })

  it('rejects a valid node lease whose Evidence Research scope revision was superseded', async () => {
    let selectedTable = ''
    let insertCalls = 0
    const query: any = {
      selectFrom: (table: string) => {
        selectedTable = table
        return query
      },
      select: () => query,
      where: () => query,
      forUpdate: () => query,
      forNoKeyUpdate: () => query,
      executeTakeFirst: async () =>
        selectedTable === 'workplanner_run'
          ? { id: 'planner-run-1', status: 'running' }
          : selectedTable === 'workplanner_node'
            ? { id: 'node-1' }
            : {
                id: 'research-run-1',
                workplanner_run_id: 'planner-run-1',
                input_json: { _scope_revision: 1 },
              },
      insertInto: () => {
        insertCalls += 1
        return query
      },
      values: () => query,
      onConflict: () => query,
      returningAll: () => query,
      executeTakeFirstOrThrow: async () => ({ id: 'candidate-1' }),
    }
    const db: any = {
      transaction: () => ({
        execute: (operation: (transaction: unknown) => unknown) => operation(query),
      }),
    }
    const store = new EvidenceResearchStore(db)

    await expect(
      store.upsertCandidates({
        tenantId: 'tenant-1',
        runId: 'research-run-1',
        fence: {
          researchRunId: 'research-run-1',
          workPlannerRunId: 'planner-run-1',
          nodeId: 'node-1',
          leaseOwner: 'worker-1',
          leaseGeneration: 7,
          scopeRevision: 2,
        },
        candidates: [
          {
            candidate_key: 'message:1',
            source_kind: 'email_message',
            source_ref: 'email_message:1',
          },
        ],
      })
    ).rejects.toThrow('EVIDENCE_RESEARCH_NODE_LEASE_LOST')
    expect(insertCalls).toBe(0)
  })

  it.each([false, true])('persists a null interim cursor and reuses supplied step counts=%s', async (suppliedCounts) => {
    const updates: Array<Record<string, unknown>> = []
    const lockedTables: string[] = []
    let selectedTable = ''
    const transactionQuery: any = {
      selectFrom: (table: string) => {
        selectedTable = table
        return transactionQuery
      },
      select: () => transactionQuery,
      where: () => transactionQuery,
      forUpdate: () => {
        lockedTables.push(selectedTable)
        return transactionQuery
      },
      forNoKeyUpdate: () => {
        lockedTables.push(selectedTable)
        return transactionQuery
      },
      executeTakeFirst: async () =>
        selectedTable === 'workplanner_run'
          ? { id: 'planner-run-1', status: 'running' }
          : selectedTable === 'workplanner_node'
            ? { id: 'node-1' }
            : {
                id: 'research-run-1',
                workplanner_run_id: 'planner-run-1',
                input_json: {},
                counts_scope_revision: 0, candidate_source_counts: {}, finding_count: 0,
              },
      updateTable: () => transactionQuery,
      set: (values: Record<string, unknown>) => {
        updates.push(values)
        return transactionQuery
      },
      execute: async () => [],
    }
    const findingsQuery: any = {
      selectFrom: () => findingsQuery,
      select: () => findingsQuery,
      where: () => findingsQuery,
      orderBy: () => findingsQuery,
      limit: () => findingsQuery,
      executeTakeFirst: async () => ({ messages_checked: 0, messages_with_indexed_participants: 0,
        messages_without_indexed_participants: 0, result_findings: 0 }),
      execute: async () => [],
    }
    const db: any = {
      transaction: () => ({
        execute: (operation: (transaction: unknown) => unknown) => operation(transactionQuery),
      }),
      selectFrom: () => findingsQuery,
    }
    const store = new EvidenceResearchStore(db)
    let countReads = 0
    const stepCounts = { candidates: 0, findings: 0, source_counts: {} }
    store.counts = async () => { countReads += 1; return stepCounts }
    store.deriveCoverage = async () => ({
      requested_goal: 'exhaustive',
      status: 'in_progress',
      completed: { count: 0, scopes: [] },
      pending: { count: 1, scopes: ['node:candidate_discovery'] },
      blocked: { count: 0, scopes: [] },
      uncovered: { count: 1, scopes: ['node:candidate_discovery'] },
      next_cursors: [],
    })

    const measuredStages: string[] = []
    await store.persistInterim({
      measureStage: async (stage, operation) => { measuredStages.push(stage); return operation() },
      ...(suppliedCounts ? { counts: stepCounts } : {}),
      tenantId: 'tenant-1',
      runId: 'research-run-1',
      fence: {
        workPlannerRunId: 'planner-run-1',
        nodeId: 'node-1',
        leaseOwner: 'worker-1',
        leaseGeneration: 7,
      },
      coverageGoal: 'exhaustive',
      nextCursor: null,
    })

    expect(measuredStages).toEqual(['interim_counts_findings_coverage', 'interim_fenced_update'])
    expect(updates.at(-1)?.next_cursor_json).toBeNull()
    expect(countReads).toBe(suppliedCounts ? 0 : 1)
    expect(lockedTables).toEqual(['workplanner_run', 'workplanner_node', 'evidence_research_run'])
  })

  it.each([
    ['canonical complete coverage stays complete', false, 'complete', 'complete', 'completed'],
    ['canonical partial coverage stays partial', false, 'partial', 'partial', 'completed'],
    ['canonical blocked coverage stays blocked', false, 'blocked', 'blocked', 'completed'],
    [
      'partial input cannot upgrade canonical complete coverage',
      true,
      'complete',
      'partial',
      'completed_with_warnings',
    ],
    [
      'missing legacy coverage status follows the partial input flag',
      true,
      undefined,
      'partial',
      'completed_with_warnings',
    ],
    [
      'missing legacy coverage status retains the prior complete fallback',
      false,
      undefined,
      'complete',
      'completed',
    ],
    [
      'unknown legacy coverage status retains the prior complete fallback',
      false,
      'unknown',
      'complete',
      'completed',
    ],
  ] as const)(
    '%s through finalization and canonical projection',
    async (_label, partial, packCoverageStatus, expectedCoverageStatus, expectedFinalStatus) => {
      const row: Record<string, unknown> = {}
      const updates: Array<Record<string, unknown>> = []
      const whereClauses: unknown[][] = []
      let selectedTable = ''
      let pendingUpdate: Record<string, unknown> = {}
      const query: any = {
        selectFrom: (table: string) => {
          selectedTable = table
          return query
        },
        select: () => query,
        where: (...clause: unknown[]) => {
          whereClauses.push(clause)
          return query
        },
        forUpdate: () => query,
        forNoKeyUpdate: () => query,
        executeTakeFirst: async () =>
          selectedTable === 'workplanner_run'
            ? { id: 'planner-run-1', status: 'running' }
            : selectedTable === 'workplanner_node'
              ? { id: 'node-1' }
              : {
                  id: 'research-run-1',
                  workplanner_run_id: 'planner-run-1',
                  input_json: {},
                counts_scope_revision: 0, candidate_source_counts: {}, finding_count: 0,
                },
        updateTable: (table: string) => {
          selectedTable = table
          return query
        },
        set: (values: Record<string, unknown>) => {
          pendingUpdate = values
          return query
        },
        execute: async () => {
          updates.push(pendingUpdate)
          for (const [key, value] of Object.entries(pendingUpdate)) {
            if (value !== undefined) row[key] = value
          }
          return []
        },
      }
      const db: any = {
        transaction: () => ({
          execute: (operation: (transaction: unknown) => unknown) => operation(query),
        }),
        updateTable: (table: string) => query.updateTable(table),
      }
      const store = new EvidenceResearchStore(db)
      const coverage = Object.freeze({
        ...(packCoverageStatus === undefined ? {} : { status: packCoverageStatus }),
      })
      const finalPack = Object.freeze({
        schema: 'sara.evidence-research.final-pack.v2',
        answer: 'Reviewed answer',
        evidence_refs: Object.freeze([]),
        pack_hash: 'sha256:immutable-final-pack',
        coverage,
      })

      await store.finalizeProjection({
        tenantId: 'tenant-1',
        runId: 'research-run-1',
        fence: {
          researchRunId: 'research-run-1',
          workPlannerRunId: 'planner-run-1',
          nodeId: 'node-1',
          leaseOwner: 'worker-1',
          leaseGeneration: 7,
        },
        finalPack,
        partial,
      })

      expect(updates[0]?.coverage_status).toBe(expectedCoverageStatus)
      expect(updates[0]?.status).toBe(expectedFinalStatus)
      expect(finalPack).toEqual({
        schema: 'sara.evidence-research.final-pack.v2',
        answer: 'Reviewed answer',
        evidence_refs: [],
        pack_hash: 'sha256:immutable-final-pack',
        coverage: packCoverageStatus === undefined ? {} : { status: packCoverageStatus },
      })
      expect(whereClauses).toContainEqual(['lease_owner', '=', 'worker-1'])
      expect(whereClauses).toContainEqual(['lease_generation', '=', 7])
      expect(whereClauses).toContainEqual(['status', 'not in', ['cancelled']])

      await store.projectWorkPlannerRun({
        tenantId: 'tenant-1',
        runId: 'research-run-1',
        plannerStatus: 'completed',
        coverage: {},
        preserveCanonicalFinal: true,
      })

      expect(row.coverage_status).toBe(expectedCoverageStatus)
      expect(updates[1]?.coverage_status).toBeUndefined()
    }
  )
})

describe('EvidenceResearchStore WorkPlanner lifecycle projection', () => {
  it('retains first terminal timestamps across repeated projections and clears them on resume', async () => {
    const updates: Array<Record<string, unknown>> = []
    let pendingUpdate: Record<string, unknown> = {}
    const query: any = {
      updateTable: () => query,
      set: (values: Record<string, unknown>) => {
        pendingUpdate = values
        return query
      },
      where: () => query,
      execute: async () => {
        updates.push(pendingUpdate)
        return []
      },
    }
    const store = new EvidenceResearchStore({ updateTable: () => query } as any)
    const project = async (plannerStatus: 'running' | 'completed' | 'cancelled') => {
      await store.projectWorkPlannerRun({
        tenantId: 'tenant-1',
        runId: 'research-run-1',
        plannerStatus,
        coverage: {},
        preserveCanonicalFinal: true,
      })
      return updates.at(-1)!
    }
    const sqlTemplate = (value: unknown) =>
      (value as { toOperationNode?: () => { sqlFragments?: string[] } } | undefined)
        ?.toOperationNode?.()
        ?.sqlFragments?.join('?')

    const started = await project('running')
    expect(sqlTemplate(started.started_at)).toBe('coalesce(started_at, ?)')
    expect(started.completed_at).toBeNull()
    expect(started.cancelled_at).toBeNull()

    const completed = await project('completed')
    expect(sqlTemplate(completed.started_at)).toBe('coalesce(started_at, ?)')
    expect(sqlTemplate(completed.completed_at)).toBe('coalesce(completed_at, ?)')
    expect(completed.cancelled_at).toBeNull()
    expect(sqlTemplate((await project('completed')).completed_at)).toBe('coalesce(completed_at, ?)')

    const resumed = await project('running')
    expect(resumed.completed_at).toBeNull()
    expect(resumed.cancelled_at).toBeNull()
    expect(sqlTemplate((await project('completed')).completed_at)).toBe('coalesce(completed_at, ?)')

    const cancelled = await project('cancelled')
    expect(sqlTemplate(cancelled.cancelled_at)).toBe('coalesce(cancelled_at, ?)')
    expect(sqlTemplate((await project('cancelled')).cancelled_at)).toBe('coalesce(cancelled_at, ?)')
    const resumedFromCancellation = await project('running')
    expect(resumedFromCancellation.completed_at).toBeNull()
    expect(resumedFromCancellation.cancelled_at).toBeNull()
    expect(sqlTemplate((await project('cancelled')).cancelled_at)).toBe('coalesce(cancelled_at, ?)')
  })
})


it.each(['failed', 'cancel_requested', 'cancelled'])('prevents a late interim from reviving a %s planner', async (status) => {
  const writes: unknown[] = []
  const query: any = { selectFrom: () => query, select: () => query, where: () => query,
    forUpdate: () => query,
    forNoKeyUpdate: () => query, executeTakeFirst: async () => ({ id: 'planner', status }),
    orderBy: () => query, limit: () => query, execute: async () => [],
    updateTable: () => { writes.push('update'); return query } }
  const db: any = { selectFrom: () => query, transaction: () => ({ execute: (fn: any) => fn(query) }) }
  const store = new EvidenceResearchStore(db)
  store.counts = async () => ({ candidates: 0, findings: 0, source_counts: {} })
  store.deriveCoverage = async () => ({ status: 'in_progress', requested_goal: 'exhaustive',
    completed: { count: 0, scopes: [] }, pending: { count: 1, scopes: [] },
    blocked: { count: 0, scopes: [] }, uncovered: { count: 0, scopes: [] }, next_cursors: [] } as any)
  await expect(store.persistInterim({ tenantId: 'tenant', runId: 'research', coverageGoal: 'exhaustive',
    fence: { workPlannerRunId: 'planner', nodeId: 'node', leaseOwner: 'worker', leaseGeneration: 1 } }))
    .rejects.toThrow('EVIDENCE_RESEARCH_NODE_LEASE_LOST')
  expect(writes).toEqual([])
})

it('exposes the actual worker liveness snapshot through the existing readable status contract', () => {
  const liveness = [{ node_key: 'source_partition', status: 'running', timeout_policy: 'inactivity',
    stall_window_ms: 300_000, last_activity_at: '2026-10-21T14:00:00.000Z', current_stage: 'checkpoint' }]
  expect(evidenceResearchReadableStatus({ status: 'running', workplanner_liveness: liveness }).workplanner_liveness)
    .toEqual(liveness)
})


describe('EvidenceResearchStore persisted revision counters', () => {
  function counterStore(run: Record<string, unknown> | undefined) {
    const tables: string[] = []
    const wheres: Array<{ table: string; args: unknown[] }> = []
    const db: any = {
      selectFrom: (table: string) => {
        tables.push(table)
        const query: any = {
          select: () => query,
          where: (...args: unknown[]) => { wheres.push({ table, args }); return query },
          groupBy: () => query,
          executeTakeFirst: async () => table === 'evidence_research_run' ? run : { count: 4 },
          execute: async () => [{ source_kind: 'email_message', count: 1 }],
        }
        return query
      },
    }
    return { store: new EvidenceResearchStore(db), tables, wheres }
  }

  it('returns current-scope totals from one run read without rescanning candidates or findings', async () => {
    const { store, tables } = counterStore({
      input_json: { _scope_revision: 3 }, counts_scope_revision: '3',
      candidate_source_counts: { email_message: 7, document_segment: 2 }, finding_count: '5',
    })
    await expect(store.counts('tenant-1', 'run-1')).resolves.toEqual({
      candidates: 9, findings: 5, source_counts: { email_message: 7, document_segment: 2 },
    })
    expect(tables).toEqual(['evidence_research_run'])
  })

  it('reads the exact amended scope until its first material write initializes counters', async () => {
    const { store, tables, wheres } = counterStore({
      input_json: { _scope_revision: 2 }, counts_scope_revision: '1',
      candidate_source_counts: { email_message: 99 }, finding_count: '88',
    })
    await expect(store.counts('tenant-1', 'run-1')).resolves.toEqual({
      candidates: 1, findings: 4, source_counts: { email_message: 1 },
    })
    expect(tables).toEqual(['evidence_research_run', 'evidence_research_candidate', 'evidence_research_finding'])
    for (const table of tables) {
      expect(wheres).toContainEqual({ table, args: ['tenant_id', '=', 'tenant-1'] })
    }
    // Both exact fallback scans use the typed revision column, not the old scope's totals.
    for (const table of tables.slice(1)) {
      const predicate = wheres.find(entry => entry.table === table && typeof entry.args[0] === 'object')?.args[0] as any
      const raw = predicate.toOperationNode()
      expect(JSON.stringify(raw)).toContain('scope_revision')
      expect(JSON.stringify(raw)).toContain('metadata_json')
      expect(raw.sqlFragments.join('')).toContain('IS NULL AND CASE')
      expect(raw.parameters.at(-1).value).toBe(2)
    }
  })

  it.each([
    ['unknown revision', null, {}, '0'],
    ['unknown source counts', '0', null, '0'],
    ['unknown finding count', '0', {}, null],
  ])('never treats %s as valid zero totals', async (_label, countsRevision, sources, findings) => {
    const { store, tables } = counterStore({ input_json: {}, counts_scope_revision: countsRevision,
      candidate_source_counts: sources, finding_count: findings })
    await expect(store.counts('tenant-1', 'run-1')).resolves.toEqual({
      candidates: 1, findings: 4, source_counts: { email_message: 1 },
    })
    expect(tables).toEqual(['evidence_research_run', 'evidence_research_candidate', 'evidence_research_finding'])
  })

  it('initializes unknown totals under the existing run lock before invoking its material callback', async () => {
    const events: string[] = []
    const initialized: Array<Record<string, unknown>> = []
    const transaction: any = {
      selectFrom: (table: string) => {
        const query: any = {
          select: () => query, where: () => query, groupBy: () => query,
          forUpdate: () => { events.push(`lock:${table}`); return query },
          forNoKeyUpdate: () => { events.push(`lock:${table}`); return query },
          executeTakeFirst: async () => table === 'workplanner_run' ? { id: 'planner-1', status: 'running' }
            : table === 'workplanner_node' ? { id: 'node-1' }
            : table === 'evidence_research_run' ? { id: 'run-1', workplanner_run_id: 'planner-1', input_json: {},
                counts_scope_revision: null, candidate_source_counts: null, finding_count: null }
            : { count: 3 },
          execute: async () => [{ source_kind: 'email_message', count: 2 }],
        }
        return query
      },
      updateTable: () => {
        const update: any = { set: (values: Record<string, unknown>) => { initialized.push(values); return update },
          where: () => update, execute: async () => { events.push('initialize'); return [] } }
        return update
      },
    }
    const db: any = { transaction: () => ({ execute: (callback: any) => callback(transaction) }) }
    const store = new EvidenceResearchStore(db)
    await (store as any).withActiveLease('tenant-1', { workPlannerRunId: 'planner-1', nodeId: 'node-1',
      leaseOwner: 'worker-1', leaseGeneration: 1 }, async () => { events.push('material callback') }, 'run-1')
    expect(events).toEqual(['lock:workplanner_run', 'lock:workplanner_node', 'lock:evidence_research_run',
      'initialize', 'material callback'])
    expect(initialized[0]).toMatchObject({ counts_scope_revision: 0, finding_count: 3 })
    expect(JSON.stringify((initialized[0].candidate_source_counts as any).toOperationNode()))
      .toContain('email_message')
  })

  it('does not return cached totals for invalid or missing run scope', async () => {
    await expect(counterStore(undefined).store.counts('tenant-1', 'missing')).rejects.toThrow('EVIDENCE_RESEARCH_RUN_NOT_FOUND')
    await expect(counterStore({ input_json: { _scope_revision: null }, counts_scope_revision: '0', candidate_source_counts: {}, finding_count: '0' }).store.counts('tenant-1', 'run-1'))
      .rejects.toThrow('EVIDENCE_RESEARCH_SCOPE_REVISION_INVALID')
  })
})


describe('research report source gaps', () => {
  it.each([new Error('EMAIL_SOURCE_UNAVAILABLE'),
    new EmailMessageSemanticSourceAdapterError('EMAIL_MESSAGE_DISCOVERY_CANDIDATE_INVALID')
  ])('isolates a source-local native mail defect without dropping available sources: %s', async failure => {
    const calls: string[][] = []
    const result = await registerResolvableReportEmailRefs(['mail:ok', 'mail:missing', 'mail:also-ok'], async refs => {
      calls.push(refs)
      if (refs.includes('mail:missing')) throw failure
    })
    expect(result).toEqual(['mail:missing'])
    expect(calls).toEqual([['mail:ok', 'mail:missing', 'mail:also-ok'], ['mail:ok'], ['mail:missing'], ['mail:also-ok']])
  })
  it('preserves the single batch for healthy sources and propagates authorization and DB failures', async () => {
    let calls = 0
    expect(await registerResolvableReportEmailRefs(['mail:ok'], async () => { calls++ })).toEqual([])
    expect(calls).toBe(1)
    for (const error of [new Error('MAILBOX_SCOPE_DENIED'), new Error('database unavailable'),
      new Error('EMAIL_SOURCE_POLICY_MISMATCH'), new Error('NODE_LEASE_LOST'),
      new EmailMessageSemanticSourceAdapterError('EMAIL_MESSAGE_DISCOVERY_INPUT_INVALID'),
      new EmailMessageSemanticSourceAdapterError('EMAIL_MESSAGE_DISCOVERY_REPOSITORY_CONTRACT_INVALID')]) {
      await expect(registerResolvableReportEmailRefs(['mail:ok'], async () => { throw error })).rejects.toBe(error)
    }
  })
})


describe('reviewed research report publication', () => {
  const report = { schema: 'sara.evidence-research.final-pack.v2', report_kind: 'closing', report_revision: 2,
    report_scope_revision: 0, answer: 'Geprüfter Bericht.', evidence_refs: [] }
  const fence = { workPlannerRunId: 'planner', nodeId: 'node', leaseOwner: 'worker', leaseGeneration: 1, scopeRevision: 0 }
  function publisher(interim: Record<string, unknown>, projection: Record<string, unknown> = {}) {
    const writes: unknown[] = []
    const query: any = { select: () => query, where: () => query,
      executeTakeFirstOrThrow: async () => ({ interim_result_json: interim, ...projection }) }
    const update: any = { set: (value: unknown) => { writes.push(value); return update }, where: () => update, execute: async () => [] }
    const transaction = { selectFrom: () => query, updateTable: () => update }
    const service = new EvidenceResearchStore({} as any)
    ;(service as any).withActiveLease = async (_tenant: string, passedFence: unknown, write: any, expectedRun: string) => {
      expect(passedFence).toEqual(fence); expect(expectedRun).toBe('research'); return write(transaction)
    }
    return { service, writes }
  }
  it('never overwrites an unacknowledged snapshot, then publishes after the exact receipt', async () => {
    const previous = { ...report, report_kind: 'interim', report_revision: 1 }
    const pending = publisher({ chat_report: previous })
    expect(await pending.service.persistReviewedChatReport({ tenantId: 'tenant', runId: 'research', fence, report })).toBe(false)
    expect(pending.writes).toEqual([])
    const delivered = publisher({ chat_report: previous, chat_report_delivery: { report_kind: 'interim', report_revision: 1 } })
    expect(await delivered.service.persistReviewedChatReport({ tenantId: 'tenant', runId: 'research', fence, report })).toBe(true)
    expect(delivered.writes).toHaveLength(1)
    expect(delivered.writes[0]).toMatchObject({ report_markdown: report.answer })
  })
  it('keeps the complete current-scope report document instead of replacing it with a summary', async () => {
    const full = publisher({}, { report_markdown: 'Vollständiger chronologischer Bericht.',
      report_note_id: 'note-1', report_pdf_asset_id: 'pdf-1', sources_json: [],
      result_json: { report_manifest: { scope_revision: 0 } } })
    expect(await full.service.persistReviewedChatReport({ tenantId: 'tenant', runId: 'research', fence, report })).toBe(true)
    expect(full.writes[0]).toMatchObject({ report_markdown: 'Vollständiger chronologischer Bericht.' })
  })
  it('keeps a recovered snapshot immutable and rejects a mismatched source revision before a write', async () => {
    const current = publisher({ chat_report: report })
    expect(await current.service.persistReviewedChatReport({ tenantId: 'tenant', runId: 'research', fence, report: { ...report, answer: 'Späterer Text' } })).toBe(true)
    expect(current.writes).toEqual([])
    await expect(current.service.persistReviewedChatReport({ tenantId: 'tenant', runId: 'research', fence, report: { ...report, report_scope_revision: 1 } })).rejects.toThrow('CHAT_REPORT_INVALID')
  })
})


describe('research participant audit projection', () => {
  it('shares the canonical revision decoder with readonly audit enrichment', () => {
    expect(evidenceResearchScopeRevision({})).toBe(0)
    expect(evidenceResearchScopeRevision({ _scope_revision: 0 })).toBe(0)
    expect(evidenceResearchScopeRevision({ _scope_revision: 2 })).toBe(2)
    for (const revision of [null, -1, '2', 0.5]) {
      expect(() => evidenceResearchScopeRevision({ _scope_revision: revision }))
        .toThrow('EVIDENCE_RESEARCH_SCOPE_REVISION_INVALID')
    }
  })

  it('keeps all audit counts while excluding audit rows from the bounded finding preview', async () => {
    const findings = Array.from({ length: 64 }, (_, index) => ({
      finding_key: `finding-${index}`, finding_kind: index < 17 ? 'fact' : 'limitation',
      claim_status: 'supported', summary_text: `Befund ${index}`, source_refs_json: [],
    }))
    const { db, queries } = createRecordingKysely(index => index === 0 ? findings : [{
      messages_checked: 545, messages_with_indexed_participants: 542,
      messages_without_indexed_participants: 3, result_findings: 78,
    }])
    const store = new EvidenceResearchStore(db)
    store.deriveCoverage = async () => ({ requested_goal: 'exhaustive', status: 'partial',
      completed: { count: 27, scopes: [] }, pending: { count: 1, scopes: [] },
      blocked: { count: 2, scopes: [] }, uncovered: { count: 3, scopes: [] }, next_cursors: [] })
    // Lease behavior has its own cases above; this case inspects the real SELECT statements.
    ;(store as any).withActiveLease = async () => undefined
    try {
      const interim = await store.persistInterim({ tenantId: 'tenant-audit', runId: 'run-audit',
        fence: { workPlannerRunId: 'planner-audit', nodeId: 'node-audit', leaseOwner: 'worker-audit',
          leaseGeneration: 1, scopeRevision: 2 }, coverageGoal: 'exhaustive',
        counts: { candidates: 1163, findings: 623, source_counts: { email_message: 545 } } })
      expect(interim.coverage_audit).toEqual({ scope_revision: 2, messages_checked: 545,
        messages_with_indexed_participants: 542, messages_without_indexed_participants: 3 })
      expect(interim.finding_count_omitted).toBe(14)
      expect(interim.counts).toMatchObject({ findings: 623 })
      expect(interim.findings).toHaveLength(64)
      expect(interim.limitations).toEqual([expect.stringContaining('27 von 30 erfassten Suchbereichen')])
      expect(JSON.stringify(interim.limitations)).not.toContain('33 erfassten')
      expect(queries).toHaveLength(2)
      for (const query of queries) {
        expect(query.parameters).toContain('tenant-audit')
        expect(query.parameters).toContain('run-audit')
        expect(query.parameters).toContain(2)
        expect(query.sql).toContain('"scope_revision"')
      }
      expect(queries[0].sql).toContain('"finding_kind" !=')
      expect(queries[0].parameters).toContain('coverage')
      expect(queries[0].sql).toContain('limit')
      expect(queries[1].sql).toContain("FILTER (WHERE finding_kind = 'coverage')")
      expect(queries[1].sql).not.toContain('limit')
    } finally { await db.destroy() }
  })
})
