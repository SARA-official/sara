import { expect, it } from 'vitest'
import { knowledgeView } from './knowledgePresentation'
import { searchContent, visibleTitle } from './searchContent'

it('describes a switch without handing the model a local command or changing the receipt', () => {
  const value = 'Budget 4 s, Fallback Ledger, Schalter zurück: touch /srv/sara/.coordination/wissen/AUS. Stand: /srv/sara/evidence/planer-suche-20261222/STAND.md'
  const timestamp = '2026-12-23T05:34:01+01:00'
  const page = {
    records: [{ title: 'Search', value, observed_at: timestamp, recorded_at: timestamp }],
    read_adapter_meta: { knowledge_view: { area: 'development', coverage: 'complete' } },
  }
  const view = knowledgeView(page)
  expect(view?.items[0]?.value).toBe('Budget 4 s, Fallback Ledger, Schalter zurück: [local off switch]. Stand: [local path]')
  expect(page.records[0]?.value).toBe(value)
})

it('keeps punctuation and section references around local paths and retains ordinary links', () => {
  const url = 'https://example.test/srv/sara/report.md?next=/srv/sara/other'
  const text = 'Text: /srv/sara/evidence/plan-review/README.md section 8. (Quelle: /srv/sara/.coordination/outbox/READY-1.110.md)\n' +
    'See `/srv/sara/.coordination/bin/vorwissen "terms"`, file:///srv/sara/tree/start.ts:12:8. ' + url
  expect(searchContent(text)).toBe('Text: [local path] section 8. (Quelle: [local path])\n' +
    'See `[local path] "terms"`, [local path]. ' + url)
})

it('distinguishes an example of a short reference from a live reference and paging handle', () => {
  expect(searchContent('shape broker_reference_N; broker_reference_12, broker_email_message_7, pg_' + 'a'.repeat(32)))
    .toBe('shape short reference; [reference], [reference], [reference]')
  expect(searchContent('8fa233ab 1234abcd5678 ' + 'c'.repeat(64))).toBe('[reference] [reference] [reference]')
})

it('keeps database terminology, phone numbers and numeric business references readable', () => {
  const text = 'pg_stat_statements pg_catalog pg_dump +4366412345678 · Invoice 12345678901234567890123456789012'
  expect(searchContent(text)).toBe(text)
})

it('keeps the name of the historical tool but never issues a new alias for its quoted call identifier', () => {
  const prior = '{"tool_use_id": "call_00_an_old_call","tool":"tool_broker_read"}'
  expect(searchContent(prior)).toBe('{[prior tool call],"tool":"tool_broker_read"}')
  expect(searchContent('tenant_id and the shared tenant')).toBe('reference and the shared tenant')
})

it('keeps a commit in a chat title and still hides every address and full hash', () => {
  const uuid = '00000000-0000-4000-8000-00000000000a'
  expect(visibleTitle('[TEST] Nora · split · ae1c9ad3fb')).toBe('[TEST] Nora · split · ae1c9ad3fb')
  expect(visibleTitle(uuid + ' chat_thread:' + uuid + ' broker_reference_12 ' + 'c'.repeat(64) + ' /srv/sara/x.md'))
    .toBe('[reference] [reference] [reference] [reference] [local path]')
  expect(searchContent('ae1c9ad3fb')).toBe('[reference]')
})

it('shows an address whole or names the link with its host, never half of it and never more than before', () => {
  const uuid = '72f988bf-86f1-41af-91ab-2d7cd011db47', key = '3f2a9c81d04be7a6'
  for (const link of ['https://meet.google.com/abc-defg-hij', 'https://us02web.zoom.us/j/84512345678?pwd=aB3dE5fG7hI9',
    'https://de.wikipedia.org/wiki/Wien_(Stadt)', 'https://example.test/list?page=2#top'])
    expect(searchContent('Join (' + link + '), then 9.')).toBe('Join (' + link + '), then 9.')
  for (const [host, rest] of [['teams.microsoft.com', '/l/meetup-join/19%3ax/0?context=%7b%22Tid%22%3a%22' + uuid + '%22%7d'],
    ['us02web.zoom.us', '/j/84512345678?pwd=' + key], ['github.com', '/org/repo/blob/' + 'a1'.repeat(20) + '/readme.md'],
    ['example.test', '/x?token=' + key], ['bucket.example.test', '/f.pdf?X-Amz-Signature=' + 'b2'.repeat(32)],
    ['example.test', '/list?thread_id=7']]) {
    const shown = searchContent('[Join](https://' + host + rest + ') at 9, or https://' + host + rest + '.')
    expect(shown).toBe(`[Join]([link to ${host}, open it in the original]) at 9, or [link to ${host}, open it in the original].`)
  }
  expect(searchContent('https://user:' + key + '@example.test/')).toBe('[link to example.test, open it in the original]')
  expect(searchContent('https://' + key + '.example.test/a')).toBe('[link, open it in the original]')
  // A host is named completely or not at all.
  for (const host of ['my_shop.example.test', 'müller.example.test', 'example.test:8443'])
    expect(searchContent('https://' + host + '/x?token=' + key)).toBe('[link to ' + host.replace(':8443', '') + ', open it in the original]')
  expect(searchContent('https://exa%6Dple.test/x?token=' + key)).toBe('[link, open it in the original]')
  // Text after an escaped line break is not part of the address.
  expect(searchContent('https://example.test/a\\n broker_email_message_7')).toBe('https://example.test/a\\n [reference]')
})
