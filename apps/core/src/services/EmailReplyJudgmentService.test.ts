import { expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../tests/recording-kysely'
import { EmailReplyJudgmentService } from './EmailReplyJudgmentService'

vi.mock('../config/database', () => ({ getDatabase: vi.fn() }))

it.each([
  ['auto-replied', 'absence'],
  ['auto-generated', 'bulk'],
  ['no', null],
])('classifies Auto-Submitted %s using provider evidence', async (value, reason) => {
  const { db, queries } = createRecordingKysely(() => [])
  await new EmailReplyJudgmentService(db).recordObserved({ message: {
    id: '33333333-3333-4333-8333-333333333333', tenant_id: '11111111-1111-4111-8111-111111111111',
    user_id: '22222222-2222-4222-8222-222222222222', subject: null, body_clean_text: null,
    body_text: null, raw_headers: [{ name: 'Auto-Submitted', value }], flags: {}, raw: {},
    source_provider: 'gmail', direction: 'inbound', message_kind: 'received', provider_state: 'active',
  } })
  if (reason === null) expect(queries).toHaveLength(0)
  else {
    expect(queries).toHaveLength(1)
    expect(queries[0]!.parameters).toEqual(expect.arrayContaining(['resolved', reason, 'provider_header']))
    expect(queries[0]!.parameters).toContainEqual(expect.stringContaining(`"auto_submitted":"${value}"`))
  }
})
