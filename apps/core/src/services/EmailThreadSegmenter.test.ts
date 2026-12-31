import { describe, expect, it } from 'vitest'
import outlook from './__fixtures__/mail-thread-177/outlook.json'
import { emailHtmlToText, ownEmailText, segmentEmail } from './EmailThreadSegmenter'

const me = { email: 'alice@work.invalid', name: 'Alice Own' }
const them = { email: 'ben@reply.invalid', name: 'Ben Reply' }
const original = {
  id: 'own-original',
  author: me,
  sentAt: '2026-11-02T14:00:00Z',
  bodyText: 'Please check the first proposal.\nWe can discuss the second topic.\nRegards\nAlice',
}

describe('EmailThreadSegmenter', () => {
  it('finds eight synthetic Outlook inline replies by original diff with correct signatures and booking owner', () => {
    const result = segmentEmail(outlook.input)
    const replies = result.segments.filter((s) => s.kind === 'inline_reply')
    const replyText = replies.map((s) => s.text).join(' ')
    for (const text of outlook.expectedInlineReplies) expect(replyText).toContain(text)
    expect(
      replies.every(
        (s) => s.author.email === 'ben@reply.invalid' && s.attribution_method === 'diff'
      )
    ).toBe(true)
    for (const text of outlook.expectedQuotedText) {
      expect(
        result.segments
          .filter((s) => s.quoted && s.author.email === 'alice@work.invalid')
          .map((s) => s.text)
          .join('')
      ).toContain(text)
    }
    expect(
      result.segments.some(
        (s) => s.kind === 'quoted_signature' && s.author.email === 'alice@work.invalid'
      )
    ).toBe(true)
    expect(
      result.segments.some(
        (s) =>
          s.kind === 'signature' &&
          s.author.email === 'ben@reply.invalid' &&
          s.links.some((l) => l.kind === 'booking')
      )
    ).toBe(true)
    expect(result.segments.map((s) => s.source_text).join('')).toBe(outlook.input.bodyHtml)
  })
  it('uses stored original diff for additions without formatting and links the preceding paragraph', () => {
    const bodyText =
      'Here are my answers.\nFrom: Alice Own <alice@work.invalid>\nDate: Mon, 02 Nov 2026 14:00:00 GMT\nPlease check the first proposal. Yes, that works.\nWe can discuss the second topic.\nRegards\nAlice'
    const result = segmentEmail({ bodyText, from: them, originals: [original] })
    const reply = result.segments.find((s) => s.kind === 'inline_reply')
    expect(reply?.text.trim()).toBe('Yes, that works.')
    expect(reply?.author).toEqual(them)
    expect(reply?.attribution_method).toBe('diff')
    expect(reply?.reply_to_segment).toBeDefined()
    expect(
      result.segments
        .filter((s) => s.attribution_method === 'diff' && s.kind === 'quoted')
        .every((s) => s.author.email === me.email)
    ).toBe(true)
    expect(result.segments.map((s) => s.source_text).join('')).toBe(bodyText)
    expect(result.segments.map((s) => s.text).join('')).toBe(bodyText)
  })

  it('diffs a linked original even when the reply lost all quote markers', () => {
    const bodyText =
      'My answer follows.\nPlease check the first proposal. Yes, that works.\nWe can discuss the second topic.\nRegards\nAlice'
    const result = segmentEmail({ bodyText, from: them, originals: [original] })
    expect(
      result.segments
        .filter((s) => s.kind === 'inline_reply')
        .map((s) => s.text)
        .join('')
        .trim()
    ).toBe('Yes, that works.')
    expect(result.segments.some((s) => s.kind === 'quoted' && s.author.email === me.email)).toBe(
      true
    )
    expect(ownEmailText(result).text).not.toContain('Please check the first proposal.')
  })

  it('does not label the original quoted history as its outer author', () => {
    const prior = {
      ...original,
      bodyText:
        'Our actual new proposal is ready.\nFrom: Chris <chris@third.invalid>\nThe older distinctive quoted history remains from somebody else.',
    }
    const result = segmentEmail({
      bodyText:
        'From: Alice <alice@work.invalid>\nOur actual new proposal is ready.\nFrom: Chris <chris@third.invalid>\nThe older distinctive quoted history remains from somebody else.',
      from: them,
      originals: [prior],
    })
    expect(
      result.segments.find((s) => s.text.includes('The older distinctive'))?.author.email
    ).toBe('chris@third.invalid')
  })

  it('preserves an unbounded trailing difference as uncertain rather than guessing a new inline reply', () => {
    const result = segmentEmail({
      bodyText: 'From: Alice <alice@work.invalid>\n' + original.bodyText + '\nMy answer is yes.',
      from: them,
      originals: [original],
    })
    expect(result.segments.filter((s) => s.kind === 'inline_reply')).toHaveLength(0)
    const tail = result.segments.find((s) => s.text.includes('My answer'))
    // No structural evidence distinguishes bottom-posting from a copied historical footer.
    expect(tail?.confidence).toBe('low')
    expect(tail?.author.email).toBeNull()
    expect(result.segments.map((s) => s.source_text).join('')).toBe(
      'From: Alice <alice@work.invalid>\n' + original.bodyText + '\nMy answer is yes.'
    )
  })

  it('does not turn an explicitly quoted missing link line into a new sender assertion', () => {
    const bodyText =
      'From: Alice <alice@work.invalid>\n> Please check the first proposal.\n> https://reference.invalid/extra alice@work.invalid\n> We can discuss the second topic.\n> Regards\n> Alice'
    const result = segmentEmail({ bodyText, from: them, originals: [original] })
    expect(result.segments.filter((s) => s.kind === 'inline_reply')).toHaveLength(0)
    const link = result.segments.find((s) => s.text.includes('reference.invalid'))
    expect(link?.confidence).toBe('low')
    expect(link?.author.email).toBeNull()
    expect(result.segments.map((s) => s.source_text).join('')).toBe(bodyText)
  })

  it('keeps a numeric inline answer between directly authored body anchors', () => {
    const result = segmentEmail({
      bodyText:
        'From: Alice <alice@work.invalid>\nPlease check the first proposal. 42\nWe can discuss the second topic.\nRegards\nAlice',
      from: them,
      originals: [
        original,
        {
          ...original,
          id: 'other-number',
          bodyText: 'This unrelated historical number is 1420 and not a new answer.',
        },
      ],
    })
    expect(
      result.segments
        .filter((s) => s.kind === 'inline_reply')
        .map((s) => s.text)
        .join('')
        .trim()
    ).toBe('42')
  })

  it('uses exact original text to correct a misleading quote header author', () => {
    const bodyText = 'From: Chris <chris@third.invalid>\n' + original.bodyText
    const result = segmentEmail({ bodyText, from: them, originals: [original] })
    expect(
      result.segments.find((s) => s.text.includes('Please check the first proposal.'))?.author.email
    ).toBe(me.email)
    expect(
      result.segments.find((s) => s.text.includes('We can discuss the second topic.'))?.author.email
    ).toBe(me.email)
  })

  it('prefers direct stored own text over a later original historical copy beneath the wrong author', () => {
    const first = {
      ...original,
      id: 'direct-own',
      bodyText:
        'This distinctive original paragraph was authored by Alice for this particular project.',
    }
    const later = {
      ...original,
      id: 'later-original',
      bodyText:
        'A newer opening message contains more overall text.\nFrom: Chris <chris@third.invalid>\n' +
        first.bodyText +
        '\nAdditional historical text gives this copy a longer total match.',
    }
    const result = segmentEmail({
      bodyText: 'From: Alice <alice@work.invalid>\n' + later.bodyText,
      from: them,
      originals: [first, later],
    })
    const direct = result.segments.find((s) =>
      s.text.includes('This distinctive original paragraph')
    )
    expect(direct?.author.email).toBe(me.email)
    expect(direct?.original_message_id).toBe('direct-own')
    expect(direct?.kind).toBe('quoted')
  })

  it('marks changed original wording as an edit and never as a counterpart statement', () => {
    const bodyText =
      'From: Alice Own <alice@work.invalid>\nPlease check the DIFFERENT proposal.\nWe can discuss the second topic.\nRegards\nAlice'
    const result = segmentEmail({ bodyText, from: them, originals: [original] })
    expect(result.segments.filter((s) => s.kind === 'inline_reply')).toHaveLength(0)
    expect(result.segments.find((s) => s.text.includes('DIFFERENT'))?.edit).toBe('modified')
    // A changed prefix cannot be proven to be an insertion; preserve its quoted attribution.
    expect(result.segments.filter((s) => s.quoted).every((s) => s.author.email === me.email)).toBe(
      true
    )
  })

  it.each([
    [
      'gmail',
      '<div>My answer.</div><div class="gmail_quote">On Mon, 2 Nov 2026, Alice &lt;alice@work.invalid&gt; wrote:<br><blockquote><div>Original question?</div><div>Regards</div><div>Alice</div></blockquote></div>',
    ],
    [
      'apple',
      '<div>My answer.</div><div>Am 02.11.2026 schrieb Alice &lt;alice@work.invalid&gt;:</div><blockquote type="cite"><div>Original question?</div><div>Liebe Grüße</div><div>Alice</div></blockquote>',
    ],
    [
      'outlook',
      '<div>My answer.</div><div id="divRplyFwdMsg"><b>From:</b> Alice Own &lt;alice@work.invalid&gt;<br><b>Sent:</b> Mon, 02 Nov 2026 14:00:00 GMT</div><div>Original question?</div><div>Liebe Grüße</div><div>Alice</div>',
    ],
  ])(
    'retains %s quote, header, author, signature and every original source character',
    (_client, bodyHtml) => {
      const result = segmentEmail({ bodyHtml, from: them })
      expect(ownEmailText(result).text).toBe('My answer.')
      expect(result.segments.some((s) => s.kind === 'quoted' && s.author.email === me.email)).toBe(
        true
      )
      expect(
        result.segments.some((s) => s.kind === 'quoted_signature' && s.author.email === me.email)
      ).toBe(true)
      expect(result.segments.map((s) => s.source_text).join('')).toBe(bodyHtml)
      expect(result.segments.map((s) => s.text).join('')).toBe(emailHtmlToText(bodyHtml))
      expect(result.segments[0].source_start).toBe(0)
      expect(result.segments.at(-1)?.source_end).toBe(bodyHtml.length)
    }
  )

  it('does not attribute a quote template background to the new sender', () => {
    const result = segmentEmail({
      bodyHtml:
        '<div>From: Alice &lt;alice@work.invalid&gt;</div><blockquote style="background-color:#EAF0F6"><p>This is the unchanged older text.</p></blockquote>',
      from: them,
    })
    expect(result.segments.some((s) => s.kind === 'inline_reply')).toBe(false)
    expect(result.segments.find((s) => s.text.includes('unchanged older'))?.author.email).toBe(
      me.email
    )
  })

  it('recognizes the sender again after a closed Apple quote', () => {
    const result = segmentEmail({
      bodyHtml:
        '<div>Am 02.11.2026 schrieb Alice &lt;alice@work.invalid&gt;:</div><blockquote>Original text.</blockquote><div>My bottom-posted answer.</div>',
      from: them,
    })
    const tail = result.segments.find((s) => s.text.includes('My bottom-posted'))
    expect(tail?.kind).toBe('own_text')
    expect(tail?.author.email).toBe(them.email)
  })

  it('retains copied highlighted history under its original speaker rather than as an inline insertion', () => {
    const prior = {
      ...original,
      bodyHtml:
        '<div>Our actual new proposal is ready.</div><div>From: Chris &lt;chris@third.invalid&gt;</div><div><span style="background-color:yellow">This older highlighted paragraph belongs to Chris alone.</span></div>',
    }
    const result = segmentEmail({
      bodyHtml: '<div>From: Alice &lt;alice@work.invalid&gt;</div>' + prior.bodyHtml,
      from: them,
      originals: [prior],
    })
    const text = result.segments.filter((s) => s.text.includes('older highlighted'))
    expect(text).toHaveLength(1)
    expect(text[0].kind).toBe('unattributed_quote')
    expect(text[0].author.email).not.toBe(them.email)
    expect(text[0].attribution_method).toBe('diff')
  })

  it('preserves ambiguous quotes with low confidence without inventing an author', () => {
    const result = segmentEmail({
      bodyHtml: '<blockquote>Unidentified history</blockquote>',
      from: them,
    })
    expect(result.segments.some((s) => s.confidence === 'low' && s.author.email === null)).toBe(
      true
    )
    expect(result.segments.map((s) => s.source_text).join('')).toBe(
      '<blockquote>Unidentified history</blockquote>'
    )
  })

  it('does not use the quote recipient address as the unknown sender identity', () => {
    const result = segmentEmail({
      bodyText: 'From: Unknown Person\nTo: Alice <alice@work.invalid>\nUnattributed old text.',
      from: them,
    })
    expect(result.segments.every((s) => s.author.email !== me.email)).toBe(true)
  })

  it('keeps an inline anchor with the inline author, including an undisplayed booking URL', () => {
    const result = segmentEmail({
      bodyHtml:
        '<div>From: Alice &lt;alice@work.invalid&gt;</div><div>Original paragraph has sufficient words.<span style="background-color:yellow"><a href="https://booking.invalid/bookwithme/new">Pick a time</a></span> Second paragraph has sufficient words.</div>',
      from: them,
      originals: [
        {
          ...original,
          bodyText:
            'Original paragraph has sufficient words. Second paragraph has sufficient words.',
        },
      ],
    })
    const owners = result.segments.filter((s) => s.links.some((l) => l.kind === 'booking'))
    expect(owners).toHaveLength(1)
    expect(owners[0].kind).toBe('inline_reply')
    expect(owners[0].author.email).toBe(them.email)
  })

  it('retains complete From/To/date headers separately without using the recipient as author', () => {
    const text =
      'From: Ben <ben@reply.invalid>\nTo: Alice <alice@work.invalid>\nSent: Wed, 04 Nov 2026 08:00:00 GMT\nEarlier complete text.'
    const result = segmentEmail({ bodyText: text, from: them })
    const heads = result.segments.filter((s) => s.kind === 'quote_header')
    expect(heads.map((s) => s.text).join('')).toBe(text.slice(0, text.indexOf('Earlier')))
    expect(heads.every((s) => s.author.email === them.email)).toBe(true)
    expect(result.segments.map((s) => s.source_text).join('')).toBe(text)
  })

  it('does not treat a historical sentence inserted between body anchors as a new inline answer', () => {
    const phrase = 'This decision was already made yesterday.'
    const result = segmentEmail({
      from: them,
      bodyText:
        'From: Alice <alice@work.invalid>\nPlease check the first proposal.\n' +
        phrase +
        '\nWe can discuss the second topic.\nRegards\nAlice',
      originals: [original, { id: 'older-reply', author: them, bodyText: phrase }],
    })
    const matching = result.segments.filter((s) => s.text.includes(phrase))
    expect(matching).toHaveLength(1)
    expect(matching[0]).toMatchObject({
      kind: 'quoted',
      author: them,
      attribution_method: 'history',
      original_message_id: 'older-reply',
    })
    expect(result.segments.filter((s) => s.kind === 'inline_reply')).toHaveLength(0)
  })

  it('preserves unsupported highlights as uncertain, including leading and trailing differences', () => {
    const bodyHtml =
      '<div>From: Alice &lt;alice@work.invalid&gt;</div><blockquote><mark>New leading assertion?</mark><div>Known paragraph with several words.</div><mark>New trailing assertion?</mark></blockquote>'
    const result = segmentEmail({
      bodyHtml,
      from: them,
      originals: [{ ...original, bodyText: 'Known paragraph with several words.' }],
    })
    expect(result.segments.filter((s) => s.kind === 'inline_reply')).toHaveLength(0)
    expect(
      result.segments
        .filter((s) => /New (leading|trailing)/.test(s.text))
        .every(
          (s) =>
            s.kind === 'unattributed_quote' && s.confidence === 'low' && s.author.email === null
        )
    ).toBe(true)
    expect(result.segments.map((s) => s.source_text).join('')).toBe(bodyHtml)
  })

  it.each(['Danke dir und LG', 'Best,'])('recognizes the closing %s', (closing) => {
    const result = segmentEmail({ bodyText: 'My actual answer.\n' + closing + '\nBen', from: them })
    expect(ownEmailText(result).text).toBe('My actual answer.')
    expect(
      result.segments.some((s) => s.kind === 'signature' && s.author.email === them.email)
    ).toBe(true)
  })

  it('recognizes the German Apple attribution and a visible transport warning', () => {
    const bodyText =
      'EXTERNAL EMAIL: use caution.\nMy answer.\nAlice <alice@work.invalid> hat am 02.11.2026 geschrieben:\nOriginal question.'
    const result = segmentEmail({ bodyText, from: them })
    expect(result.segments.find((s) => s.kind === 'system_banner')?.author.email).toBeNull()
    expect(
      result.segments.some((s) => s.kind === 'quote_header' && s.author.email === me.email)
    ).toBe(true)
    expect(result.segments.find((s) => s.text.includes('Original question'))?.author.email).toBe(
      me.email
    )
  })

  it('keeps an Outlook first-contact banner out of inserted assertions and retains its text', () => {
    const banner = "You don't often get email from ben@reply.invalid. Learn why this is important."
    const bodyText =
      'From: Alice <alice@work.invalid>\nPlease check the first proposal.\n' +
      banner +
      '\nWe can discuss the second topic.\nRegards\nAlice'
    const result = segmentEmail({ bodyText, from: them, originals: [original] })
    expect(result.segments.filter((s) => s.kind === 'inline_reply' && s.text.trim())).toHaveLength(
      0
    )
    expect(result.segments.find((s) => s.text.includes(banner))).toMatchObject({
      kind: 'system_banner',
      author: { email: null },
    })
    expect(result.segments.map((s) => s.source_text).join('')).toBe(bodyText)
  })

  it('does not inherit an author or signature across independent sibling quote containers', () => {
    const bodyHtml =
      '<p>Regards</p><p>Ben</p><blockquote><div>From: Alice &lt;alice@work.invalid&gt;</div><p>Regards</p><p>Alice <a href="https://booking.invalid/bookwithme/alice">Book Alice</a></p></blockquote><blockquote><a href="https://booking.invalid/bookwithme/unknown">Unknown booking</a></blockquote>'
    const result = segmentEmail({ bodyHtml, from: them })
    const unknown = result.segments.find((s) => s.links.some((l) => l.url.endsWith('/unknown')))
    expect(unknown).toMatchObject({
      kind: 'unattributed_quote',
      author: { email: null, name: null },
      confidence: 'low',
    })
    expect(
      result.segments.find((s) => s.links.some((l) => l.url.endsWith('/alice')))
    ).toMatchObject({ kind: 'quoted_signature', author: { email: me.email, name: 'Alice' } })
    expect(result.segments.map((s) => s.source_text).join('')).toBe(bodyHtml)
  })

  it('accepts a new explicit attribution header before a later sibling blockquote', () => {
    const bodyHtml =
      '<div>From: Alice &lt;alice@work.invalid&gt;</div><blockquote>First history.</blockquote><div>From: Chris &lt;chris@third.invalid&gt;</div><blockquote>Second history.</blockquote>'
    const result = segmentEmail({ bodyHtml, from: them })
    expect(result.segments.find((s) => s.text.includes('Second history'))?.author.email).toBe(
      'chris@third.invalid'
    )
  })

  it.each(['02.11.2026 15:48', 'Mon Nov 02 2026 15:48:47'])(
    'retains local header date %s without guessing month order or timezone',
    (date) => {
      const result = segmentEmail({
        bodyText: 'From: Alice <alice@work.invalid>\nEmpfangen: ' + date + '\nOlder source text.',
        from: them,
      })
      expect(result.segments.find((s) => s.text.includes('Older source'))?.sent_at).toBe(date)
    }
  )

  it('does not treat prose containing transport words or an ordinary am/on prefix as history', () => {
    const bodyText =
      'Am Montag geht es los.\nOn our agenda: planning.\nThe subject: testing is useful.'
    expect(ownEmailText(segmentEmail({ bodyText, from: them }))).toMatchObject({
      text: bodyText,
      quotedTextRemoved: false,
      signatureRemoved: false,
    })
  })

  it('keeps html first and does not double-decode entities', () => {
    const result = segmentEmail({
      bodyHtml: '<div>Fish &amp;amp; chips</div><table><tr><td>next</td></tr></table>',
      bodyText: 'stale fallback',
      from: them,
    })
    expect(ownEmailText(result).text).toBe('Fish &amp; chips\nnext')
  })

  it('retains script, style, comments and empty markup in source ranges without rendering them', () => {
    const bodyHtml =
      '<html><head><style>.example{color:red}</style></head><body><!-- kept --><p>Hello</p><script>code()</script></body></html>'
    const result = segmentEmail({ bodyHtml, from: them })
    expect(result.segments.map((s) => s.source_text).join('')).toBe(bodyHtml)
    expect(ownEmailText(result).text).toBe('Hello')
  })

  it('keeps body text visible when the head closing tag is missing', () => {
    const bodyHtml = '<html><head><style>x{}</style><body><p>Hallo sk</p></body></html>'
    expect(emailHtmlToText(bodyHtml).trim()).toBe('Hallo sk')
    const result = segmentEmail({ bodyHtml, from: them })
    expect(ownEmailText(result).text).toBe('Hallo sk')
    expect(result.segments.map((segment) => segment.source_text).join('')).toBe(bodyHtml)
  })

  it('keeps a properly closed head and its title hidden', () => {
    const bodyHtml = '<html><head><title>Hidden title</title></head><body><p>Hallo sk</p></body></html>'
    expect(emailHtmlToText(bodyHtml).trim()).toBe('Hallo sk')
  })
})


describe('Linked image text', () => {
  it.each([
    '<a href="https://example.invalid"><img alt="Falsche Rechnung"></a>',
    "<a><span><img alt='Falsche Rechnung'></span></a>",
    '<a><img title="alt=wrong" alt="Falsche&#32;Rechnung"></a>',
  ])('retains decoded link-label alt text and exact source ranges: %s', (bodyHtml) => {
    expect(emailHtmlToText(bodyHtml).trim()).toBe('Falsche Rechnung')
    const segmented = segmentEmail({ bodyHtml, from: them })
    expect(segmented.version).toBe(3)
    expect(segmented.segments.map((segment) => segment.text).join('')).toContain('Falsche Rechnung')
    expect(segmented.segments.map((segment) => segment.source_text).join('')).toBe(bodyHtml)
  })

  it('excludes standalone image attributes, empty labels, hidden source blocks and link destinations', () => {
    const bodyHtml = '<img alt="Standalone">' +
      '<a href="https://example.invalid/Tracking"><img title=" alt=Fake" alt=" &nbsp; "></a>' +
      '<head><a><img alt="Head"></a></head><style><a><img alt="Style"></a></style>' +
      '<script><a><img alt="Script"></a></script><!-- <a><img alt="Comment"></a> -->' +
      '<a href="https://example.invalid/Destination">Visible</a>'
    expect(emailHtmlToText(bodyHtml).trim()).toBe('Visible')
  })
})
