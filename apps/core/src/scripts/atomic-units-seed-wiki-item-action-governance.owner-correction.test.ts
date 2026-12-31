import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  OWN_RUN_FACT_WITHDRAWAL_REVISION,
  OWN_SOURCE_FACT_CORRECTION_REVISION,
  OWN_SOURCE_FACT_CORRECTION_REVERT_REVISION,
} from '../services/atomic-units/AtomicUnitOwnStatementWithdrawalPolicy'

vi.mock('../services/atomic-units/ChatNoteRetractionPolicy', () => ({ CHAT_NOTE_RETIREMENT_SCOPE: {
  label_key: 'sara.chat_note', object_family: 'chat_thread', decision_revision: 'sara-chat-note-retirement-v1',
} }))

const db = vi.hoisted(() => ({
  queries: [] as { text: string; values?: unknown[] }[],
  current: [] as Record<string, unknown>[],
  insertCount: 1,
  ended: false,
  connected: false,
}))
vi.mock('pg', () => ({ Client: class {
  async connect() { db.connected = true }
  async query(text: string, values?: unknown[]) {
    db.queries.push({ text, values })
    if (text.startsWith('SELECT DISTINCT ON')) return {
      rows: db.current.filter(row => row.object_family === values?.[2]), rowCount: db.current.length,
    }
    return { rows: [], rowCount: text.startsWith('INSERT INTO') ? db.insertCount : 0 }
  }
  async end() { db.ended = true }
} }))

const OWNER = '00000000-0000-4000-8000-000000000001'
const prior = {
  id: 'd2465118-47f8-4f7d-b4c9-3fba1fc2f8be', object_family: 'user', label_key: 'chat.source_fact',
  stage: 'default', enabled: true, decision_revision: OWN_RUN_FACT_WITHDRAWAL_REVISION,
  decided_by: 'operator', evidence_hash: 'a'.repeat(64), allowed_operations: ['governed_update'],
}
const args = ['--own-source-fact-corrections', '--tenant', OWNER]
const originalArgv = process.argv
const originalExitCode = process.exitCode
const originalDatabaseUrl = process.env.DATABASE_URL
const originalAdminUrl = process.env.SARA_AU7_SEED_ADMIN_DATABASE_URL

beforeEach(() => {
  vi.resetModules()
  db.queries = []; db.current = [prior]; db.insertCount = 1; db.ended = false; db.connected = false
  process.exitCode = 0
  vi.stubEnv('PLATFORM_ADMIN_DATABASE_URL', 'postgresql://127.0.0.1:1/unused')
  // No database connection is made: pg.Client is mocked above, including construction/connect.
  process.env.DATABASE_URL = 'postgresql://unused:unused@127.0.0.1:1/unused'
  process.env.SARA_AU7_SEED_ADMIN_DATABASE_URL = 'postgresql://unused:unused@127.0.0.1:1/unused'
})
afterEach(() => {
  process.argv = originalArgv; process.exitCode = originalExitCode
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL
  else process.env.DATABASE_URL = originalDatabaseUrl
  if (originalAdminUrl === undefined) delete process.env.SARA_AU7_SEED_ADMIN_DATABASE_URL
  else process.env.SARA_AU7_SEED_ADMIN_DATABASE_URL = originalAdminUrl
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})
async function invoke(cli = args) {
  process.argv = ['node', 'atomic-units-seed-wiki-item-action-governance.ts', ...cli]
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  await import('./atomic-units-seed-wiki-item-action-governance')
  await vi.waitFor(() => expect(db.ended || stderr.mock.calls.length > 0).toBe(true))
  const output = stdout.mock.calls.map(([text]) => String(text)).join('')
  const error = stderr.mock.calls.map(([text]) => String(text)).join('')
  return { report: output ? JSON.parse(output) : null, error }
}
const writes = () => db.queries.filter(query => query.text.startsWith('INSERT INTO'))

describe('closed owner source-fact correction AU7 operator', () => {
  it('targets the selected self-hosted workspace without changing operator authority', async () => {
    const tenantId = '81d0c5d3-fd55-4670-a4b7-6a6491dcac54'
    vi.stubEnv('SARA_DEPLOYMENT_MODE', 'foss')
    try {
      const { report, error } = await invoke(['--own-source-fact-corrections', '--tenant', tenantId])
      expect(error).toBe('')
      expect(report.results[0].proposed.evidence_json.tenant_id).toBe(tenantId)
      expect(writes()).toEqual([])
    } finally { vi.unstubAllEnvs() }
  })

  it('reports only the owner user/chat.source_fact cell in a read-only transaction with no append', async () => {
    db.current.push({ ...prior, object_family: 'contact' }, { ...prior, label_key: 'user.communication_preference' })
    const { report, error } = await invoke()
    expect(error).toBe('')
    expect(report).toMatchObject({ mode: 'report', provider_calls: 0, results: [{
      object_family: 'user', label_key: 'chat.source_fact', action: 'would_append',
      expected_current_decision_id: prior.id,
      proposed: { decision_revision: OWN_SOURCE_FACT_CORRECTION_REVISION, stage: 'default',
        allowed_operations: ['governed_update'], evidence_json: { tenant_id: OWNER,
          previous_decision_id: prior.id, server_policy: 'owner_source_fact_correction_and_withdrawal_only' } },
    }] })
    expect(report.results).toHaveLength(1)
    expect(report.results[0].proposed.evidence_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(db.queries[0].text).toBe('BEGIN READ ONLY')
    expect(db.queries.filter(query => query.text.startsWith('SELECT DISTINCT ON')).map(query => query.values?.[2])).toEqual(['user'])
    expect(writes()).toEqual([])
  })

  it('appends with the existing table lock, exact latest-ID CAS, scope axes and authorization evidence', async () => {
    db.current = [{ ...prior, stage: 'canary' }]
    const { report, error } = await invoke([...args, '--live', '--authorized-by', 'planner-note-and-owner-quote'])
    expect(error).toBe('')
    expect(report.results[0]).toMatchObject({ action: 'appended', proposed: { stage: 'canary',
      evidence_json: { authorized_by: 'planner-note-and-owner-quote' } } })
    expect(db.queries.some(query => query.text.includes('LOCK TABLE public.atomic_unit_au7_governance_decision IN SHARE ROW EXCLUSIVE MODE'))).toBe(true)
    expect(writes()).toHaveLength(1)
    expect(writes()[0].text).toContain('ORDER BY decision_sequence DESC LIMIT 1)=$14::uuid')
    expect(writes()[0].text).toContain('ON CONFLICT ON CONSTRAINT atomic_unit_au7_decision_scope_revision_unique DO NOTHING')
    expect(writes()[0].values).toEqual([OWNER, 'object-wiki', 'user', 'object_wiki.v1', 'chat.source_fact',
      'current-policy-visible-lineage', 'semantics.wiki.edit', '1.0.0', 'canary', true,
      OWN_SOURCE_FACT_CORRECTION_REVISION, expect.stringMatching(/^[a-f0-9]{64}$/), ['governed_update'], prior.id])
    expect(db.queries.at(-1)?.text).toBe('COMMIT')
  })

  it.each([
    ['disabled', { enabled: false }], ['shadow', { stage: 'shadow' }],
    ['unrelated revision', { decision_revision: 'operator-other-revision' }],
    ['missing evidence', { evidence_hash: null }], ['non-operator', { decided_by: 'system' }],
    ['missing operation', { allowed_operations: [] }],
  ])('preserves an existing %s decision without appending', async (_name, changed) => {
    db.current = [{ ...prior, ...changed }]
    const { report } = await invoke([...args, '--live', '--authorized-by', 'planner-note'])
    expect(report.results[0].action).toBe('preserve_existing')
    expect(writes()).toEqual([])
  })

  it('preserves a missing cell rather than creating wider authority', async () => {
    db.current = []
    const { report } = await invoke([...args, '--live', '--authorized-by', 'planner-note'])
    expect(report.results[0]).toMatchObject({ action: 'preserve_existing', current: null })
    expect(writes()).toEqual([])
  })

  it('recognizes a current enabled revision without another append', async () => {
    db.current = [{ ...prior, decision_revision: OWN_SOURCE_FACT_CORRECTION_REVISION }]
    const { report } = await invoke([...args, '--live', '--authorized-by', 'planner-note'])
    expect(report.results[0].action).toBe('already_current')
    expect(writes()).toEqual([])
  })

  it('reverts by appending a new withdrawal-only revision, never reactivating the old revision', async () => {
    db.current = [{ ...prior, decision_revision: OWN_SOURCE_FACT_CORRECTION_REVISION }]
    const { report } = await invoke([...args, '--revert', '--live', '--authorized-by', 'planner-revert-note'])
    expect(report.results[0]).toMatchObject({ action: 'appended', proposed: {
      decision_revision: OWN_SOURCE_FACT_CORRECTION_REVERT_REVISION,
      evidence_json: { server_policy: 'own_chat_and_run_fact_withdrawal_only' },
    } })
    expect(writes()[0].values?.[10]).not.toBe(OWN_RUN_FACT_WITHDRAWAL_REVISION)
  })

  it('rolls back a stale CAS or previously superseded unique revision', async () => {
    db.insertCount = 0
    const { error } = await invoke([...args, '--live', '--authorized-by', 'planner-note'])
    expect(error).toContain('decision changed or this revision was superseded')
    expect(db.queries.at(-1)?.text).toBe('ROLLBACK')
    expect(db.queries.some(query => query.text === 'COMMIT')).toBe(false)
  })

  it.each([
    [...args, '--user-memory'], [...args, '--own-run-facts'], [...args, '--label', 'chat.other'],
    [...args, '--object-family', 'contact'], [...args, '--tenant', OWNER],
    ['--own-source-fact-corrections', '--tenant', '81d0c5d3-fd55-4670-a4b7-6a6491dcac54'],
    [...args, '--live'], [...args, '--live', '--authorized-by', '--revert'],
  ].map(cli => [cli]))('rejects broader/duplicate flags, foreign tenants or missing live authority before connecting: %j', async cli => {
    const { error } = await invoke(cli)
    expect(error).not.toBe('')
    expect(db.connected).toBe(false)
    expect(writes()).toEqual([])
  })
})
