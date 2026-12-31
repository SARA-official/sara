import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import { isDevelopmentHistoryLabel, listAtomicLabelDefinitions } from '../../services/atomic-units/AtomicLabelRegistry'
import { TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStoreDomain'

const evidence = vi.hoisted(() => ({ read: vi.fn() }))
vi.mock('./developmentEvidence', () => ({ readDevelopmentEvidence: evidence.read }))
vi.mock('../../services/read-adapters/developmentOwner', () => ({ isDevelopmentOwner: () => true }))
import { readSearchOriginals } from './knowledgeOriginals'

const actor = { tenantId: 't', userId: 'u', workspace: TENANT_WORKSPACE_KEY, area: 'development' as const }
const row = { original: 'text', label: 'dev.finding', state: 'active', current: false, valid: true, disputed: false,
  observed: '2026-12-24', recorded: '2026-12-24', support: ['event'] }

it('admits dated development records without a head and nothing else without one', async () => {
  const cases = {
    finding: row, decision: { ...row, label: 'dev.decision' }, statement: { ...row, label: 'dev.owner_statement' },
    currentRule: { ...row, label: 'dev.rule', current: true },
    replacedRule: { ...row, label: 'dev.rule' }, replacedIssue: { ...row, label: 'dev.issue' },
    superseded: { ...row, state: 'superseded' }, expired: { ...row, valid: false }, empty: { ...row, original: ' ' },
  }
  // A withheld, hidden, deleted or revoked record never leaves the evidence read, so it has no row here.
  evidence.read.mockResolvedValue(new Map(Object.entries(cases).map(([id, value]) => [id, { id, ...value }])))
  const found = await readSearchOriginals({} as never, actor, [...Object.keys(cases), 'withheld'])
  expect([...found!.keys()]).toEqual(['finding', 'decision', 'statement', 'currentRule'])
})

it('prepares exactly the history labels of the registry', () => {
  const rules = readFileSync(resolve(__dirname, '../../../../../database/migrations/V20261230160003__knowledge_search_preparation.sql'), 'utf8')
  const prepared = [...rules.match(/h\.id IS NULL AND u\.label_key IN \(([^)]*)\)/)![1]!.matchAll(/'([^']+)'/g)].map(match => match[1])
  const registered = listAtomicLabelDefinitions().map(label => label.key).filter(isDevelopmentHistoryLabel)
  expect(prepared.sort()).toEqual([...new Set(registered)].sort())
})
