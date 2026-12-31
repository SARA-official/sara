import { describe, expect, it, vi } from 'vitest'
vi.mock('../retrieval/EmailRetrievalGatewayService', () => ({ EmailRetrievalGatewayService: class {} }))
vi.mock('../retrieval/ChatReadGatewayService', () => ({ ChatReadGatewayService: class {} }))
import { readCurrentChatSourceTitles } from './ChatSourceTitleReadService'
const id = '00000000-0000-4000-8000-000000000123', mail = `email_message:${id}`, chat = `chat_message:${id}`
const base = { db: {} as any, tenantId: 'tenant', userId: 'owner', timeZone: 'Europe/Vienna' }
it('freshly reauthorizes every retained mail/chat ref, including refs with an old readable title', async () => {
  const readers = { mail: { readSourceTitleMetadata: vi.fn(async () => [{ ref: mail, subject: 'Aktuell', sender: { name: 'Ada' }, timestamp: '2026-10-24T07:00:00Z' }, { ref: 'email_message:unbound', subject: 'Unbound' }]) },
    chat: { readSourceTitleMetadata: vi.fn(async () => [{ ref: chat, thread_title: 'Notarvertrag', role: 'assistant', created_at: '2026-10-23T07:00:00Z' }]) } }
  const rows = await readCurrentChatSourceTitles({ ...base, sources: [{ ref: mail, kind: 'email_message', title: 'Alter Betreff' }, { ref: chat, kind: 'chat_message', title: 'Chat-Nachricht' }] }, readers)
  expect(rows).toEqual([{ ref: mail, kind: 'email_message', title: 'Aktuell (Ada, 24.10.2026)', availability: 'available' },
    { ref: chat, kind: 'chat_message', title: 'Notarvertrag (SARA, 23.10.2026)', availability: 'available' }])
  expect(readers.mail.readSourceTitleMetadata).toHaveBeenCalledWith({ tenantId: 'tenant', userId: 'owner', recordRefs: [mail] })
  expect(readers.chat.readSourceTitleMetadata).toHaveBeenCalledWith({ tenantId: 'tenant', userId: 'owner', recordRefs: [chat] })
})
it('marks a ref unavailable only after a completed current read returns no authorized record', async () => {
  const reader = { readSourceTitleMetadata: vi.fn(async () => []) }
  const rows = await readCurrentChatSourceTitles({ ...base, sources: [{ ref: mail, kind: 'email_message', title: 'Old private title' }] }, { mail: reader, chat: reader })
  expect(reader.readSourceTitleMetadata).toHaveBeenCalledTimes(1)
  expect(rows).toEqual([{ ref: mail, kind: 'email_message', title: 'Mail', availability: 'unavailable' }])
})
it('propagates a failed read instead of falsely declaring absence or access denial', async () => {
  const reader = { readSourceTitleMetadata: vi.fn(async () => { throw Error('Read failed') }) }
  await expect(readCurrentChatSourceTitles({ ...base, sources: [{ ref: mail, kind: 'email_message', title: 'Mail' }] }, { mail: reader, chat: reader })).rejects.toThrow('Read failed')
})
it('does not make a source lookup for other kinds or malformed legacy refs', async () => {
  const reader = { readSourceTitleMetadata: vi.fn(async () => []) }
  const rows = await readCurrentChatSourceTitles({ ...base, sources: [{ ref: 'asset:any', kind: 'asset', title: 'File.pdf' }, { ref: 'email_message:invalid', kind: 'email_message', title: 'Mail' }] }, { mail: reader, chat: reader })
  expect(reader.readSourceTitleMetadata).not.toHaveBeenCalled()
  expect(rows).toEqual([{ ref: 'email_message:invalid', kind: 'email_message', title: 'Mail', availability: 'unavailable' }])
})


it('distinguishes a currently readable object with no stored title metadata from denied access', async () => {
  const reader = { readSourceTitleMetadata: vi.fn(async () => [{ ref: mail }]) }
  expect(await readCurrentChatSourceTitles({ ...base, sources: [{ ref: mail, kind: 'email_message', title: 'Mail' }] }, { mail: reader, chat: reader }))
    .toEqual([{ ref: mail, kind: 'email_message', title: 'Mail', availability: 'untitled' }])
})
