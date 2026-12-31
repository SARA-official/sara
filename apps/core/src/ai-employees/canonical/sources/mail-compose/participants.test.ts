import { describe, expect, it, vi } from 'vitest'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
vi.mock('../../../../config/database', () => ({ getDatabase: () => ({}) }))
import { segmentEmail, type EmailThreadSegment } from '../../../../services/EmailThreadSegmenter'
import {
  composeAddressRole,
  cleanOwnComposeSignatureText,
  readerComposeSegments,
  composeWriterMessage,
  composeSpeakerSegments,
  composeSourceSegments,
  loadAdmittedMailSources,
  ownComposeHead,
  ownComposeSignature,
  ownedComposeLinks,
  type AdmittedMailSource,
  type MailComposeAddressRoles,
} from './participants'

const roles: MailComposeAddressRoles = new Map([
  ['alice@work.invalid', 'own'],
  ['test@work.invalid', 'test_sender'],
])
const me = { email: 'alice@work.invalid', name: 'Alice Example' }
const them = { email: 'ben@reply.invalid', name: 'Ben Example' }
const source = (values: Partial<AdmittedMailSource> = {}): AdmittedMailSource => ({
  id: '00000000-0000-4000-8000-000000000011',
  source_account_id: 'account-1',
  thread_id: 'thread-1',
  from_email_norm: me.email,
  from_name: me.name,
  direction: 'outbound',
  sent_at: '2026-11-02T10:00:00Z',
  body_html: null,
  body_text: 'This distinctive own paragraph provides enough actual words for an original match.',
  message_id_header: '<original@work.invalid>',
  in_reply_to: null,
  references: null,
  ...values,
})

describe('mail-compose participant heads', () => {
  it('uses exact canonical roles and never promotes a test sender, a same-domain address or unknown author', () => {
    expect(composeAddressRole(' ALICE@work.invalid ', roles)).toBe('me')
    expect(composeAddressRole('test@work.invalid', roles)).toBe('counterpart')
    expect(composeAddressRole('colleague@work.invalid', roles)).toBe('counterpart')
    expect(composeAddressRole(null, roles)).toBeNull()
    const head = ownComposeHead(
      'owner',
      {
        full_name: 'Alice Example',
        display_name: 'Alice',
        email: 'colleague@work.invalid',
        personal_website: 'https://alice.invalid',
        other_personal_links: ['javascript:bad', 'https://calendar.invalid/bookwithme/alice'],
      },
      roles,
      null
    )
    expect(head.addresses).toEqual([me.email])
    expect(head.email).toBeNull()
    expect(head.links).toHaveLength(2)
    expect(head.booking_links[0]).toMatchObject({ kind: 'booking', owner: { role: 'me' } })
  })

  it('keeps a quoted own link out of counterpart links and never uses a foreign signature as me', () => {
    const html =
      '<div>Hello Alice.</div><div>Best regards</div><div>Ben Example <a href="https://calendar.invalid/bookwithme/ben">Book a meeting</a></div>' +
      '<div id="replyfwdmessage">From: Alice Example &lt;alice@work.invalid&gt;</div><div>Best regards</div><div>Alice <a href="https://alice.invalid">Own site</a></div>'
    const segments = segmentEmail({ bodyHtml: html, from: them }).segments
    expect(ownedComposeLinks(segments, them.email, roles)).toEqual([
      expect.objectContaining({
        url: 'https://calendar.invalid/bookwithme/ben',
        kind: 'booking',
        owner: { role: 'counterpart', ...them },
      }),
    ])
    expect(ownComposeSignature(segments, roles)).toBeNull()
    const own = segmentEmail({
      bodyText: 'A message\nBest regards\nAlice Example',
      from: me,
    }).segments
    expect(ownComposeSignature(own, roles)).toBe('Best regards\nAlice Example')
    expect(
      ownComposeSignature(
        segmentEmail({
          bodyText: 'Best regards\nTest sender',
          from: { email: 'test@work.invalid', name: 'Test' },
        }).segments,
        roles
      )
    ).toBeNull()
  })

  it('never serializes raw HTML in the writer segment payload', () => {
    const segments = segmentEmail({
      bodyHtml: '<div>Hello.</div><div>Best regards</div><a href="https://alice.invalid">Alice</a>',
      from: me,
    }).segments
    const projected = composeSpeakerSegments(segments, roles)
    expect(projected[0].author.role).toBe('me')
    expect(JSON.stringify(projected)).not.toContain('source_text')
    expect(JSON.stringify(projected)).not.toContain('<div>')
  })

  it('removes mixed legacy blobs and flat links from writer records without losing attributed text', () => {
    const segments = segmentEmail({
      bodyHtml:
        '<div>Hello Alice.</div><div>Best regards</div><div>Ben</div><blockquote>From: Alice &lt;alice@work.invalid&gt;<br>Older own text.</blockquote>',
      from: them,
    }).segments
    const original = {
      ref: 'email_message:admitted',
      body_preview: 'Mixed text attributed to outer From',
      body_text: 'duplicate',
      source_links: [{ url: 'https://alice.invalid' }],
    }
    const value = composeWriterMessage(original, segments, roles)
    expect(value).not.toHaveProperty('body_preview')
    expect(value).not.toHaveProperty('body_text')
    expect(value).not.toHaveProperty('source_links')
    expect(value.segments?.map((segment) => segment.text).join('')).toBe(
      segments.map((segment) => segment.text).join('')
    )
    expect(original.body_preview).toBe('Mixed text attributed to outer From')
    const unknown = composeWriterMessage(original, [], roles)
    expect(unknown.segments?.[0]).toMatchObject({
      text: original.body_preview,
      author: { email: null, role: null },
      confidence: 'low',
    })
  })

  it('overrides a stale stored author role with the current exact address-role map', () => {
    const segments = segmentEmail({
      bodyText: 'https://calendar.invalid/bookwithme/ben',
      from: them,
    }).segments
    const stale = segments.map((segment) => ({
      ...segment,
      author: { ...segment.author, role: 'me' },
    }))
    expect(ownedComposeLinks(stale, them.email, roles)[0].owner.role).toBe('counterpart')
    const testSender = segments.map((segment) => ({
      ...segment,
      author: { email: 'test@work.invalid', name: 'Test', role: 'me' },
    }))
    expect(ownedComposeLinks(testSender, 'test@work.invalid', roles)[0].owner.role).toBe(
      'counterpart'
    )
  })

  it('prefers an explicit own signature template over the admitted latest own signature', () => {
    const segments = segmentEmail({
      bodyText: 'Best regards\nAlice Example\nhttps://calendar.invalid/bookwithme/alice',
      from: me,
    }).segments
    const fallback = {
      text: 'Best regards\nAlice Example',
      segments,
      message_ref: 'email_message:latest',
    }
    expect(
      ownComposeHead('owner', { full_name: 'Alice Example', email: me.email }, roles, fallback)
    ).toMatchObject({
      signature: fallback.text,
      signature_message_ref: fallback.message_ref,
      signature_source: 'latest_authorized_own_signature',
    })
    expect(
      ownComposeHead(
        'owner',
        {
          full_name: 'Alice Example',
          email: me.email,
          default_signature_template: 'Alice, confirmed template',
        },
        roles,
        fallback
      )
    ).toMatchObject({
      signature: 'Alice, confirmed template',
      signature_message_ref: null,
      signature_source: 'user_profile_template',
    })
  })

  it('uses only same-mailbox earlier own originals and chooses the newest duplicate RFC message', () => {
    const original = source()
    const latest = source({
      id: '00000000-0000-4000-8000-000000000012',
      sent_at: '2026-11-02T11:00:00Z',
    })
    const reply = source({
      id: '00000000-0000-4000-8000-000000000013',
      from_email_norm: them.email,
      from_name: them.name,
      direction: 'inbound',
      sent_at: '2026-11-03T10:00:00Z',
      in_reply_to: '<original@work.invalid>',
      body_text: `From: Alice <${me.email}>\n${original.body_text}`,
    })
    const matched = composeSourceSegments(reply, [reply, original, latest], roles)
    expect(matched.some((segment) => segment.original_message_id === latest.id)).toBe(true)
    expect(matched.some((segment) => segment.original_message_id === original.id)).toBe(false)
    const foreign = composeSourceSegments(
      reply,
      [reply, source({ source_account_id: 'other-mailbox' })],
      roles
    )
    expect(foreign.some((segment) => segment.attribution_method === 'diff')).toBe(false)
    const testSender = composeSourceSegments(
      reply,
      [reply, source({ from_email_norm: 'test@work.invalid' })],
      roles
    )
    expect(testSender.some((segment) => segment.attribution_method === 'diff')).toBe(false)
  })

  it('keeps an earlier direct own original alongside a linked historical copy for author corroboration', () => {
    const direct = source({
      id: '00000000-0000-4000-8000-000000000021',
      sent_at: '2026-11-01T10:00:00Z',
    })
    const later = source({
      id: '00000000-0000-4000-8000-000000000022',
      message_id_header: '<later@work.invalid>',
      body_text:
        'This later message has more historical context.\nFrom: Chris <chris@third.invalid>\n' +
        direct.body_text +
        '\nAdditional copied old text.',
    })
    const reply = source({
      id: '00000000-0000-4000-8000-000000000023',
      direction: 'inbound',
      from_email_norm: them.email,
      from_name: them.name,
      sent_at: '2026-11-03T10:00:00Z',
      in_reply_to: later.message_id_header,
      body_text: 'From: Alice <alice@work.invalid>\n' + later.body_text,
    })
    const segments = composeSourceSegments(reply, [reply, later, direct], roles)
    const own = segments.find((segment) => segment.text.includes('This distinctive own paragraph'))
    expect(own?.author.email).toBe(me.email)
    expect(own?.original_message_id).toBe(direct.id)
  })

  it('projects only admitted IDs under live tenant, owner, mailbox and AI exclusion boundaries', async () => {
    const queries: CompiledQuery[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () =>
      ({
        executeQuery: async (query: CompiledQuery) => {
          queries.push(query)
          return { rows: [] }
        },
        streamQuery: async function* () {},
      }) as never
    const db = new Kysely<any>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (instance) => new PostgresIntrospector(instance),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
    await loadAdmittedMailSources(
      { tenantId: 'tenant', userId: 'owner' },
      ['email_message:00000000-0000-4000-8000-000000000011', 'email_thread:not-a-message'],
      db
    )
    const query = queries[0]
    expect(query.sql).toContain('em.tenant_id = $1::uuid AND em.user_id = $2::uuid')
    expect(query.sql).toContain('readable_mailbox')
    expect(query.sql).toContain('readable_mailbox"."user_id"')
    expect(query.sql).not.toContain('mailbox_read_setting')
    expect(query.sql).toContain('mr.no_ai_usage = TRUE OR mr.deleted_at IS NOT NULL')
    expect(query.parameters).toContain('00000000-0000-4000-8000-000000000011')
    expect(query.parameters).not.toContain('not-a-message')
    queries.length = 0
    await loadAdmittedMailSources({ tenantId: 'tenant', userId: 'owner' }, [], db)
    expect(queries).toHaveLength(0)
    await db.destroy()
  })
})

it('distinguishes lean thread metadata from full detail segments and normalizes their provenance', () => {
  expect(readerComposeSegments([{index:0,kind:'own_text',author_ref:'author:alice@work.invalid',span:[0,5]}])).toBeNull()
  const full = readerComposeSegments([{index:0,kind:'quoted',text:'Hello',author:{email:'alice@work.invalid',name:'Alice'},
    start_char:0,end_char:5,source_start:10,source_end:20,via:'diff',confidence:'high',orig_message_id:'original-id',links:[]}])!
  expect(full[0]).toMatchObject({text:'Hello',quoted:true,attribution_method:'diff',original_message_id:'original-id',source_start:10,source_end:20})
})


function signatureSegment(
  text: string,
  author: { email: string | null; name: string | null } = me
): EmailThreadSegment {
  return {
    kind: 'signature',
    author,
    sent_at: null,
    text,
    source_text: text,
    source_start: 0,
    source_end: text.length,
    links: [],
    confidence: 'high',
    attribution_confidence: 'high',
    attribution_method: 'html',
    quoted: false,
  }
}
describe('inferred own signature identity and device footer regression', () => {
  it('does not treat a title word in a sentence as signature identity', () => {
    expect(cleanOwnComposeSignatureText('Ich mag das Angebot', { email: me.email, name: 'Mag. Alice Example' }, roles)).toBeNull()
  })
  it.each([
    'Sent from my mobile | Please excuse brevity, form and typos',
    'Sent from my iPhone',
    'Von meinem iPhone gesendet',
    'Envoyé de mon iPhone',
    'Gesendet von meinem Smartphone',
  ])('removes only the full classified footer line: %s', (footer) => {
    const judgment = new Set([footer])
    const text = `Best regards\n  ${footer}  \nAlex Example, Example GmbH`
    const segments = [signatureSegment(text)]
    const before = JSON.stringify(segments)
    expect(ownComposeSignature(segments, roles, {}, judgment)).toBe('Best regards\nAlex Example, Example GmbH')
    expect(cleanOwnComposeSignatureText(`Best regards\n${footer}`, me, roles, {}, judgment)).toBeNull()
    expect(JSON.stringify(segments)).toBe(before)
  })
  it('keeps all signature lines when the judgment is empty', () => {
    const text = 'Best regards\nAlice Example\nVon meinem iPhone gesendet'
    expect(ownComposeSignature([signatureSegment(text)], roles, {}, new Set())).toBe(text)
  })
  it('preserves a written line containing an inline match for a classified footer', () => {
    const footer = 'Von meinem iPhone gesendet'
    const signature = `Best regards\nAlice Example | ${footer}`
    expect(ownComposeSignature([signatureSegment(signature)], roles, {}, new Set([footer]))).toBe(signature)
  })
  it('handles separate signature segments without borrowing body identity to validate a footer', () => {
    const real = signatureSegment('Best regards\nAlice Example\n')
    const footer = signatureSegment('Sent from my mobile | Please excuse brevity, form and typos')
    const judgment = new Set([footer.text])
    expect(ownComposeSignature([real, footer], roles, {}, judgment)).toBe('Best regards\nAlice Example')
    const body = { ...signatureSegment('Thank you, Alice Example\n'), kind: 'own_text' as const }
    expect(ownComposeSignature([body, footer], roles, {}, judgment)).toBeNull()
  })
  it('requires visible identity, supports short own names and contact/company blocks, and preserves exact role checks', () => {
    expect(ownComposeSignature([signatureSegment('Best regards')], roles)).toBeNull()
    expect(ownComposeSignature([signatureSegment('Best regards\nAlice')], roles)).toBe(
      'Best regards\nAlice'
    )
    expect(
      ownComposeSignature(
        [signatureSegment('Best regards\nAlice', { email: me.email, name: null })],
        roles,
        { full_name: 'Alice Example' }
      )
    ).toBe('Best regards\nAlice')
    expect(
      cleanOwnComposeSignatureText('Example Studio GmbH', { email: me.email, name: null }, roles)
    ).toBe('Example Studio GmbH')
    expect(
      cleanOwnComposeSignatureText('Phone: +43 555 0123', { email: me.email, name: null }, roles)
    ).toBe('Phone: +43 555 0123')
    expect(
      cleanOwnComposeSignatureText('https://alice.invalid', { email: me.email, name: null }, roles)
    ).toBe('https://alice.invalid')
    expect(
      cleanOwnComposeSignatureText(
        'Best regards\nben@reply.invalid',
        { email: me.email, name: null },
        roles
      )
    ).toBeNull()
    expect(
      cleanOwnComposeSignatureText(
        'Best regards\nAlice',
        { email: 'test@work.invalid', name: 'Alice' },
        roles
      )
    ).toBeNull()
    expect(
      cleanOwnComposeSignatureText(
        'Best regards\nAlice',
        { email: 'colleague@work.invalid', name: 'Alice' },
        roles
      )
    ).toBeNull()
  })
})
