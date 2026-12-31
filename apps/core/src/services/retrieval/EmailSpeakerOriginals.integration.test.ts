// Exercise the actual gateway predicate in PostgreSQL, including malformed JSON ids.
// Only the isolated integration database supplies the mailbox fixtures.
import { sql } from 'kysely'
import { expect, it } from 'vitest'
import {
  cleanupTenant, createEmailMessage, createIntegrationAccount, createTestDb,
  ensureTenant, id, scopedFixtureWrite,
} from '../../tests/heartbeat/test-fixtures'
import { speakerOriginalsAreCurrent } from './EmailSpeakerOriginals'

it('accepts only exact readable originals and rejects one invalid dependency in a set', async () => {
  const db = createTestDb()
  const tenantId = id()
  const userId = id()
  try {
    await ensureTenant(db, tenantId)
    await scopedFixtureWrite(db, tenantId, async trx => {
      const accountId = await createIntegrationAccount(trx, { tenantId, userId })
      const originalId = await createEmailMessage(trx, { tenantId, userId, accountId })
      const speakerId = await createEmailMessage(trx, { tenantId, userId, accountId })
      const { rows: [original] } = await sql<{ dependency: Record<string, unknown> }>`
        SELECT jsonb_build_object(
          'id', id, 'author_email', from_email_norm, 'author_name', from_name,
          'sent_at', date_trunc('milliseconds',sent_at),
          'html_hash', encode(sha256(convert_to(COALESCE(body_html,''),'UTF8')),'hex'),
          'text_hash', encode(sha256(convert_to(COALESCE(body_text,''),'UTF8')),'hex')
        ) AS dependency FROM public.email_message WHERE tenant_id=${tenantId} AND id=${originalId}
      `.execute(trx)
      const valid = original!.dependency
      const cases = [
        [], [valid], [valid, valid], [valid, { ...valid, id: 'not-a-uuid' }],
        [{ ...valid, id: null }], [{ ...valid, id: `{${originalId}}` }],
        [{ ...valid, id: originalId.replaceAll('-', '') }], [{ ...valid, id: id() }],
        [{ ...valid, text_hash: 'changed' }], [{ ...valid, author_name: 'Other author' }],
      ]
      const evaluate = async (actor: string) => {
        const { rows } = await sql<{ admitted: boolean }>`
          SELECT ${speakerOriginalsAreCurrent(sql.ref('sample.metadata'), actor)} AS admitted
          FROM public.email_message speaker_mail
          CROSS JOIN jsonb_array_elements(${JSON.stringify(cases.map(dependencies => ({
            speaker_original_dependencies: dependencies,
          })))}::jsonb) WITH ORDINALITY AS sample(metadata,position)
          WHERE speaker_mail.tenant_id=${tenantId} AND speaker_mail.id=${speakerId}
          ORDER BY sample.position
        `.execute(trx)
        return rows.map(row => row.admitted)
      }
      expect(await evaluate(userId)).toEqual(cases.map((_, i) => i < 3))
      expect(await evaluate(id())).toEqual(cases.map((_, i) => i === 0))
    })
  } finally {
    await cleanupTenant(db, tenantId)
    await db.destroy()
  }
})
