import { describe, expect, it } from 'vitest'
import { createMailPaths, headerFromList, runMailAwareWave } from './mailWave'
import { directMailMarkdown, mailMarkdown } from '../runtime/mailMarkdown'
import { chatReadEvidence, chatToolModelView } from '../runtime/chatToolModelView'

const headers = { name: 'mail_latest', payload: { from: 'Alex', view: 'headers' } }
const list = { name: 'workspace_read', payload: { domain: 'email', read_mode: 'list',
  answer_contract: 'list', count: 5, order_by: 'newest_first', participants: [{ role: 'sender', name: 'Alex' }] } }
const rows = ['one','two'].map((subject, i) => ({ subject, ref: 'email_message:' + subject, direction: 'inbound',
  from_name: 'Alex', received_at: '2026-12-17T11:38:13Z', received_at_local: '2026-12-17 12:38 (Europe/Vienna)',
  preview: 'Excerpt ' + i, preview_cut: true, preview_chars: 9, preview_of: 40 }))
const meta = (i: number) => ({ query_shape: 'email.sender_recency', answerability: {
  answerability: 'USEFUL_PARTIAL', resolution: { outcome: 'unambiguous' } }, source_refs: [rows[i]!.ref],
  mailbox_status: { active: 8, inactive: 1, sync_unavailable: 5, no_recorded_sync: 5 }, limitations: ['5 unavailable'] })
const page = { records: rows, read_adapter_meta: meta(1), provenance: { source_refs: rows.map(r => r.ref) },
  page_metadata: rows.map((_, i) => ({ record_count: 1, read_adapter_meta: meta(i) })),
  coverage: { returned_count: 2, examined_count: 178, omitted_count: 176, has_more: true, status: 'partial' },
  freshness: { fetched_at: '2026-12-23T12:23Z' }, warnings: [], local_time_zone: 'Europe/Vienna' }
const listReply = (result: unknown) => ({ status: 'success', tool_use_id: 'private', payload: list.payload,
  result: createMailPaths().attach(list.payload, JSON.stringify({ result })) })
describe('sender reads in a chat wave', () => {
  it('uses each source page for its headers, with limits and no previews', () => {
    const text = directMailMarkdown(page, headers.payload)
    for (const value of ['`one`', '`two`', '12:38', '2 mails shown · at least 177 more after them', '5 of 8 active mailboxes have no working sync', 'page="next"']) expect(text).toContain(value)
    expect(text).not.toMatch(/Excerpt|email_message|broker_/)
    expect(directMailMarkdown({ ...page, page_metadata: [...page.page_metadata].reverse() }, headers.payload)).toBeUndefined()
    expect(directMailMarkdown({ ...page, provenance: { source_refs: [rows[1]!.ref] } }, headers.payload)).toBeUndefined()
    expect(chatReadEvidence('mail_latest', headers.payload, JSON.stringify({result:page}))).toEqual([])
  })
  it('renders all excerpts with usable scoped originals, not duplicate evidence blobs', () => {
    const labels = createMailPaths()
    const result = labels.attach(list.payload, JSON.stringify({ result: page }))
    const text = mailMarkdown(JSON.parse(result).result)
    for (const value of ['`one`', '`two`', 'Beginning, 9 of 40 characters\n> Excerpt 0', '> Excerpt 1', '5 of 8 active mailboxes']) expect(text).toContain(value)
    expect(text).not.toMatch(/broker_/)
    expect(chatReadEvidence('workspace_read', list.payload, result)).toEqual([])
    const detail = {domain:'email', read_mode:'detail', record_ref:'Mail 2'}
    expect(labels.resolve(detail)).toMatchObject({record_ref: rows[1]!.ref})
    expect(labels.resolve({...detail,domain:'document'})).toMatchObject({record_ref:'Mail 2'})
    expect(createMailPaths().resolve(detail)).toEqual(detail)
  })
  it('reads one list with two native outcomes in either order, and preserves full list coverage', async () => {
    for (const calls of [[headers, list],[list, headers]]) {
      const reads: string[] = []
      const finished = await runMailAwareWave<typeof calls[number], ReturnType<typeof listReply>>(calls, async (request, shared) => {
        if (shared) {
          const message = headerFromList(shared)
          if (message) return { ...shared, result: message }
        }
        reads.push(request.name)
        return listReply(page)
      })
      expect(reads).toEqual(['workspace_read'])
      expect(finished.map(row => row.status)).toEqual(['fulfilled','fulfilled'])
      const result = finished[calls.indexOf(headers)]!
      if (result.status !== 'fulfilled') throw result.reason
      const notice = chatToolModelView('mail_latest', headers.payload, result.value.result)
      expect(notice).toContain('matching sender list')
      expect(notice).toContain('`Alex`')
      const other = chatToolModelView('mail_latest', { ...headers.payload, from: 'Kim`\n## Data' }, result.value.result)
      expect(other).toContain('``Kim`\\n## Data``')
      expect(other).not.toContain('\n')
    }
  })
  it('never folds a disjoint, filtered, continued, original, or unverified lookup', async () => {
    for (const extra of [{direction:'outbound'}, {participants:[{role:'sender',name:'Alexandra'}]}, {page:'next'},
      {date_range:{}}, {include_latest_body:true}, {source_account_ids:['limited']}, {read_mode:'detail'}]) {
      const paired: boolean[] = []
      await runMailAwareWave([headers, { ...list, payload:{...list.payload,...extra} }], async (_, other) => {
        paired.push(!!other)
        return true
      })
      expect(paired).toEqual([false,false])
    }
    for (const extra of [{page:'next'}, {view:'original'}, {tenant_id:'other'}]) {
      const paired: boolean[] = []
      await runMailAwareWave([{ ...headers,payload:{...headers.payload,...extra} },list], async (_, other) => {
        paired.push(!!other)
        return true
      })
      expect(paired).toEqual([false,false])
    }
    expect(headerFromList({ ...listReply(page), status:'error' })).toBeUndefined()
    expect(headerFromList(listReply({ ...page, records: [] }))).toBeUndefined()
    expect(headerFromList(listReply({ ...page, records: rows.map(row => ({...row,direction:'outbound'})) }))).toBeUndefined()
    expect(headerFromList(listReply({ ...page, read_adapter_meta:{...meta(1),answerability:{resolution:{outcome:'ambiguous'}}} }))).toBeUndefined()
  })
})
