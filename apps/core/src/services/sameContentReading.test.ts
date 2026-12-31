// A photo is read by a model. Its text counts for a copy of the photo as long as the same model would read it now.
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { expect, it, vi } from 'vitest'

const now = vi.hoisted(() => ({ model: 'eye-1', provider: 'p' }))
vi.mock('../ai-runtime/workloads', () => ({ persistentAIWorkloadResolver: { resolve: async () => ({ metadata: { model: now.model, provider_name: now.provider } }) } }))
import { buildChatModelSelection } from '../ai-runtime/capabilities'
import { readingOfSameContent } from './sameContentReading'

const photo = { version: 'first', mime: 'image/png', filename: 'a.png', ownMime: 'image/png', ownFilename: 'b.png', owner: 'o', text: 'Tür 7', normalizedText: 'Tür 7', source: 'ocr', confidence: 1,
  pageCount: 1, quality: 'usable', segments: [], metadata: { coverage_status: 'complete', dual_reading: true, reading_version: 1, image_model: { model: 'eye-1', provider: 'p' }, chat_read_completed: { read_id: 'x' } } }
/** Answers the search for a finished reading from `found`, one after the other, and the search for a running one from `running`. */
function database(found: object[][], running: boolean[] = []) {
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async ({ sql }: { sql: string }) => ({ rows: sql.includes("'running'") ? running.shift() ? [{}] : [] : found.length > 1 ? found.shift()! : found[0]! }),
    async *streamQuery() { /* not used */ } }) as never
  return new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver, createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
}
const reading = { tenantId: 't', assetVersionId: 'second', kind: 'ocr' as const }

it('takes the text of a photo from the model that would read it now, and says where it is from', async () => {
  now.model = 'eye-1'
  const taken = await readingOfSameContent(database([[photo]]), reading)
  expect(taken).toMatchObject({ text: 'Tür 7', source: 'ocr', pageCount: 1, status: 'completed', metadata: { dual_reading: true, taken_over_from: { asset_version_id: 'first' } } })
  expect(taken!.metadata).not.toHaveProperty('chat_read_completed')
  now.model = 'eye-2'
  expect(await readingOfSameContent(database([[photo]]), reading)).toBeNull()
})

it('does not take a photo that no model has looked at, or a file of another format', async () => {
  now.model = 'eye-1'
  expect(await readingOfSameContent(database([[{ ...photo, metadata: { coverage_status: 'complete' } }]]), reading)).toBeNull()
  expect(await readingOfSameContent(database([[{ ...photo, ownMime: 'application/pdf', ownFilename: 'b.pdf' }]]), reading)).toBeNull()
})

it('knows the model of a reading that was stored as a selection of a credential', async () => {
  now.model = 'eye-1'
  const model = buildChatModelSelection({ credentialId: '00000000-0000-4000-8000-000000000001', provider: 'qwen', protocol: 'openai_chat_completions', nativeModel: 'eye-1' }).selectionModel
  const stored = { ...photo, metadata: { ...photo.metadata, image_model: { model, provider: 'p' } } }
  expect(await readingOfSameContent(database([[stored]]), reading)).toMatchObject({ text: 'Tür 7' })
})

it('knows a model under its older name and under the one the provider serves', async () => {
  now.provider = 'anthropic'
  const stored = (model: string) => database([[{ ...photo, metadata: { ...photo.metadata, image_model: { model, provider: 'anthropic' } } }]])
  const selected = buildChatModelSelection({ credentialId: '00000000-0000-4000-8000-000000000001', provider: 'anthropic', protocol: 'anthropic_messages', nativeModel: 'claude-haiku-4-5' }).selectionModel
  now.model = 'claude-haiku-4-5-20251001'
  expect(await readingOfSameContent(stored(selected), reading)).toMatchObject({ text: 'Tür 7' })
  expect(await readingOfSameContent(stored('claude-haiku-4-5'), reading)).toMatchObject({ text: 'Tür 7' })
  now.model = 'claude-haiku-4-5'
  expect(await readingOfSameContent(stored('claude-haiku-4-5'), reading)).toMatchObject({ text: 'Tür 7' })
  now.provider = 'p'
})

it('lets a job wait for the reading that runs already', async () => {
  now.model = 'eye-1'
  expect(await readingOfSameContent(database([[], [], [photo]], [true, true]), { ...reading, jobId: 'job' })).toMatchObject({ text: 'Tür 7' })
})

it('never makes a chat that opens a file wait: it takes only what is finished', async () => {
  now.model = 'eye-1'
  expect(await readingOfSameContent(database([[], [], [photo]], [true, true]), reading)).toBeNull()
})
