import { expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../tests/recording-kysely'
import { proposalSourceAccess } from './ProposalAccess'
import { countRebuildThreads } from '../db/repositories/emailMessage'
import { ObjectIdentityResolverService } from './memory/ObjectIdentityResolverService'
import { SignatureStatusVerificationService } from './evidence/SignatureStatusVerificationService'

vi.mock('../db/repositories/agentSession', () => ({}))
vi.mock('./ProactivePolicy', () => ({}))
vi.mock('./EmailWorkspaceSearch', () => ({}))
vi.mock('./prepared-work/PreparedWorkAdmissionService', () => ({}))
vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))

const tenantId = '90000000-0000-4000-8000-000000000001'
const userId = '90000000-0000-4000-8000-000000000002'
const access = { use: 'reading' as const, tenantId, mailboxOwnerUserId: userId, hasActiveMailbox: true }
const version = '90000000-0000-4000-8000-000000000003'

it('counts only the caller’s own retained mailboxes for rebuild, excluding read grants', async () => {
  const { db, queries } = createRecordingKysely(() => [])
  const scope = { tenantId, userId, trx: db }
  await countRebuildThreads(scope)
  const q = queries[0]!
  expect(q.parameters).toContain(userId)
  expect(q.sql).toContain('integration_account')
  expect(q.sql).toContain('email_thread')
  expect(q.sql).toContain('mail_archive')
  expect(q.sql).not.toContain('mailbox_read_setting')
})

it.each(['calendar_event', 'email_message', 'chat_thread'])('checks %s on every identity tier before ranking', async objectType => {
  const { db, queries } = createRecordingKysely(() => [])
  const input = { tenantId, objectType, mailboxAccess: access, sourceProvider: 'provider', sourceExternalId: 'ref',
    structuredSignals: [{ key: 'name', value: 'Test' }], contextualCandidateRefs: [version] }
  await new ObjectIdentityResolverService(db).resolve(input)
  expect(queries).toHaveLength(3)
  for (const q of queries) {
    expect(q.parameters).toContain(userId)
    expect(q.sql).toContain(objectType === 'calendar_event' ? 'calendar_event' : objectType === 'email_message' ? 'integration_account' : 'owner_user_id')
    expect(q.sql).toContain('no_ai_usage')
    expect(q.sql).toContain('deleted_at')
  }
})

it('checks the readable, current file version before returning signature metadata', async () => {
  const { db, queries } = createRecordingKysely(() => [])
  const input = { tenantId, visualPageRefs: [1, 2].map(n => `visual_evidence_page:${version}:${n}`), mailboxAccess: access }
  const result = await new SignatureStatusVerificationService(db).verify(input)
  expect(result.status).toBe('unknown')
  expect(queries).toHaveLength(1)
  const q = queries[0]!
  expect(q.parameters).toContain(userId)
  for (const part of ['asset_versions', 'assets', 'no_ai_usage', 'deleted_at', 'chat_threads', 'integration_account'])
    expect(q.sql).toContain(part)
})

it('uses mailbox read grants for reading a proposal but never for changing it', async () => {
  const { db, queries } = createRecordingKysely(() => [])
  for (const write of [false, true]) {
    await db.selectFrom('ai_proposal').select('id').where(proposalSourceAccess(userId, { write })).execute()
  }
  expect(queries[0]!.sql).toContain('mailbox_read_setting')
  expect(queries[1]!.sql).not.toContain('mailbox_read_setting')
  for (const query of queries) {
    expect(query.parameters).toContain(userId)
    expect(query.sql).toContain('mail_archive')
    expect(query.sql).toContain('no_ai_usage')
  }
})
