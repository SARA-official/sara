import { expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../../tests/recording-kysely'
import { listReaderGraphEdges, readReaderCommunicationCounts, resolveCommunicationReader } from './communicationRead'
import { readContactRelationships } from '../../services/read-adapters/ContactRelationshipReadGateway'

vi.mock('../../config/database', () => ({ getDatabase: () => ({}) }))
const tenantId = '00000000-0000-4000-8000-000000000001'
const contactId = '00000000-0000-4000-8000-000000000002'
const accountId = '00000000-0000-4000-8000-000000000003'
const owner = '00000000-0000-4000-8000-000000000004'
const colleague = '00000000-0000-4000-8000-000000000005'

it.each([owner, colleague])('derives graph rows, dates and counts from readable mail for %s', async userId => {
  const { db, queries } = createRecordingKysely(index => index === 0 ? [{ id: accountId }] : [])
  const reader = await resolveCommunicationReader(db, { tenantId, userId })
  await listReaderGraphEdges(db, reader, 12)
  await readReaderCommunicationCounts(db, reader)
  expect(queries).toHaveLength(3)
  for (const q of queries.slice(1)) {
    expect(q.parameters).toContain(userId)
    expect(q.sql).toContain('thread_participant')
    expect(q.sql).toContain('email_message')
    expect(q.sql).toContain('no_ai_usage')
    expect(q.sql).toContain('mailbox_read_setting')
    expect(q.sql).not.toContain('SELECT edge.*')
  }
})

it.each([owner, colleague])('contact knowledge derives interaction times under the actor %s', async userId => {
  const { db, queries } = createRecordingKysely(index =>
    index === 1 ? [{ id: contactId }] : index === 2 ? [{ id: accountId }] : [])
  await readContactRelationships(db, { tenantId, contactId, userId })
  const graph = queries.find(q => q.sql.includes('participant_graph_edge'))!
  expect(graph.parameters).toContain(userId)
  expect(graph.parameters).toContain(contactId)
  expect(graph.sql).toContain('thread_participant')
  expect(graph.sql).toContain('mailbox_read_setting')
  expect(graph.sql).toContain('email_message')
  expect(graph.sql).toContain('no_ai_usage')
})
