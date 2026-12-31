import { beforeEach, expect, it, vi } from 'vitest'
import { previousEvidence } from './previousEvidence'
import { bindKnowledgeCitations, createCitationChoices } from '../session/knowledgeCitations'
import type { ChatSourceKey } from '../../../db/operations/chatSource'

const access = vi.hoisted(() => ({ reads: vi.fn(), mail: vi.fn(), threads: vi.fn() }))
vi.mock('./previousGone', () => ({ goneSources: async () => new Map(), goneSaid: () => undefined }))
vi.mock('./withheldReason', () => ({ withheldReason: async () => 'a source is no longer open to you' }))
vi.mock('../../../db/operations/chatReadReceipts', () => ({ readChatReadReceipts: access.reads, assertObservationPath: vi.fn() }))
vi.mock('../../../db/operations/developmentEvidence', () => ({ readDevelopmentEvidence: vi.fn() }))
vi.mock('../../../db/operations/knowledgeOriginals', () => ({ readSearchOriginals: vi.fn() }))
vi.mock('../../../db/repositories/atomicUnitContext', () => ({ readableChatMemoryThreads: access.threads, readableChatMemoryMessages: vi.fn() }))
vi.mock('../../../config/database-query-access', () => ({ executeReadOnlyDatabaseTransaction: vi.fn() }))
vi.mock('../../../services/atomic-units/AtomicUnitStoreDomain', () => ({ TENANT_WORKSPACE_KEY: 'workspace' }))
vi.mock('../../../services/read-adapters/developmentOwner', () => ({ isDevelopmentOwner: () => true }))
vi.mock('../../../services/retrieval/EmailRetrievalGatewayService', () => ({
  EmailRetrievalGatewayService: class { refusedSourceRefs = access.mail },
}))

const key = { tenantId: 'tenant', actorId: 'actor', threadId: 'thread', sessionId: 'session' } as ChatSourceKey
const ref = (n: number) => 'email_message:11111111-2222-3333-4444-' + String(n).padStart(12, '0')
const row = (n: number, citationNumber: number | null = null, numberCeiling: number | null = null) => ({
  ref: ref(n), title: 'Mail ' + n, excerpt: 'Text ' + n, excerptComplete: true, partial: true, cited: true,
  measured: null, citationNumber, numberCeiling })
const db = { isTransaction: true, selectFrom() { return this }, select() { return this }, where() { return this },
  execute: vi.fn() }
const read = () => previousEvidence(db as unknown as Parameters<typeof previousEvidence>[0], key, 'answer')

/** The printed list and the writer selection must name the same original per number. */
function expectAgreement(prior: Awaited<ReturnType<typeof read>>) {
  const printed = [...prior.markdown.matchAll(/^- \[(\d+)\] `(Mail \d+)`/gm)].map(m => [Number(m[1]), m[2]])
  const choices = createCitationChoices(prior)
  expect(printed).toHaveLength(prior.sources.length)
  for (const [number, title] of printed) {
    const source = prior.sources.find(entry => entry.title === title)!
    expect(bindKnowledgeCitations([number], prior.sources, choices.selections)).toEqual([{ ref: source.entity_id }])
  }
  return printed
}

beforeEach(() => {
  vi.resetAllMocks()
  db.execute.mockResolvedValue([])
  access.mail.mockResolvedValue([])
})

it('keeps stored numbers when the rows arrive in a different order', async () => {
  access.reads.mockResolvedValue([row(1, 28, 28), row(2, 3, 28), row(3, 22, 28)])
  const prior = await read()
  expect(expectAgreement(prior)).toEqual([[3, 'Mail 2'], [22, 'Mail 3'], [28, 'Mail 1']])
  expect(prior.markdown).toContain('from your last answer: [3], [22], [28].')
  await expect(prior.assertCurrent(db as never)).resolves.toBeUndefined()
})

it('leaves a revoked number as a hole and gives new results numbers above every stored one', async () => {
  access.reads.mockResolvedValue([row(1, 2, 40), row(2, 28, 40), row(3, null, 40)])
  access.mail.mockImplementation(async ({ messages }) => messages.filter((message: string) => message === ref(2)))
  const prior = await read()
  expect(expectAgreement(prior)).toEqual([[2, 'Mail 1'], [41, 'Mail 3']])
  const choices = createCitationChoices(prior)
  expect(bindKnowledgeCitations([1, 28, 40], prior.sources, choices.selections)).toEqual([{}, {}, {}])
  const fresh = { ...prior.sources[0]!, title: 'Mail 9', entity_id: ref(9), evidence_ids: [ref(9)] }
  const current = [...prior.sources, fresh]
  const cite = choices.headings(current)
  expect(cite('Mail 1', ref(1))).toBe('[2] ')
  expect(cite('Mail 9', ref(9))).toBe('[42] ')
  expect(bindKnowledgeCitations([42], current, choices.selections)).toEqual([{ ref: ref(9) }])
  await expect(prior.assertCurrent(db as never)).resolves.toBeUndefined()
})

it('maps neither side of an ambiguous number, also after one side disappears', async () => {
  access.reads.mockResolvedValue([row(1, 5, 7), row(2, 5, 7), row(3, 6, 7), row(3, 7, 7)])
  access.mail.mockImplementation(async ({ messages }) => messages.filter((message: string) => message === ref(2)))
  const prior = await read()
  expect(prior.items.map(item => [item.number, item.kept])).toEqual([[8, undefined], [9, undefined], [10, undefined]])
  expect(prior.markdown).toContain('Bracket numbers in earlier answers are historical without a source mapping.')
  expect(bindKnowledgeCitations([5, 6, 7], prior.sources, createCitationChoices(prior).selections)).toEqual([{}, {}, {}])
  await expect(prior.assertCurrent(db as never)).resolves.toBeUndefined()
})

it('marks old answers without stored numbers as unmapped', async () => {
  access.reads.mockResolvedValue([row(1), row(2)])
  const prior = await read()
  expect(expectAgreement(prior)).toEqual([[1, 'Mail 1'], [2, 'Mail 2']])
  expect(prior.items.some(item => item.kept)).toBe(false)
  expect(prior.markdown).toContain('Bracket numbers in earlier answers are historical without a source mapping.')
})

it('ignores unusable stored values instead of sizing the selection by them', async () => {
  access.reads.mockResolvedValue([row(1, 1e12, 1e12), row(2, -1), row(3, 1.5)])
  const prior = await read()
  expect(expectAgreement(prior).map(([number]) => number)).toEqual([1, 2, 3])
  expect(createCitationChoices(prior).selections).toHaveLength(3)
})

it('keeps the chat it stands in out of the numbers and sources, and still falls with a source closed since', async () => {
  const chat = '11111111-2222-3333-4444-000000000099', own = 'chat_thread:' + chat
  const threads = (found: object[]) => { const query = { select: () => query, where: () => query, execute: async () => found }; return query }
  access.threads.mockReturnValue(threads([{ id: chat, title: 'Own planning' }]))
  // The own chat had number 1 in an answer of earlier days, the mails 2 and 3.
  access.reads.mockResolvedValue([{ ...row(0, 1, 3), ref: own, title: 'Own planning' }, row(1, 2, 3), row(2, 3, 3), row(3, null, 3)])
  access.mail.mockImplementation(async ({ messages }) => messages.filter((message: string) => message === ref(2)))
  const prior = await previousEvidence(db as unknown as Parameters<typeof previousEvidence>[0],
    { ...key, threadId: chat }, 'answer')
  expect(prior.sources.map(source => source.entity_id)).toEqual([ref(1), ref(3)])
  expect(prior.items.map(item => item.number)).toEqual([2, 4])
  expect(prior.ownNumbers).toEqual([1])
  expect(prior.markdown).not.toContain('Own planning')
  expect(prior.omitted).toBe(1)
  expect(prior.withholdAnswer).toBe(true)
  await expect(prior.assertCurrent(db as never)).resolves.toBeUndefined()
  // The conversation is still part of what every later check compares.
  access.threads.mockReturnValue(threads([]))
  await expect(prior.assertCurrent(db as never)).rejects.toThrow('CHAT_PREVIOUS_EVIDENCE_CHANGED')
})
