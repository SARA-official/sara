import { describe, expect, it } from 'vitest'
import { forwardSubject, renderForwardBody, type ForwardOriginal } from './messageForward'

const original: ForwardOriginal = {
  from_addr: { email: 'test-original@example.test', name: 'Jörg Größe' },
  to_addrs: [{ email: 'test-owner@example.test', name: 'Änne' }],
  subject: 'TEST 8.39 original € 😀', sent_at: new Date('2026-11-11T20:00:00.000Z'), received_at: null,
  body_html: '<p>TEST ORIGINAL ä € 😀</p>', body_text: 'TEST ORIGINAL ä € 😀',
}

describe('TEST 8.39 Core forward content', () => {
  it('adds the forward prefix once, including a repeatedly prefixed source subject', () => {
    expect(forwardSubject('TEST original')).toBe('Fwd: TEST original')
    expect(forwardSubject('FW: Fwd: fwd: TEST original')).toBe('Fwd: TEST original')
  })
  it('renders own text and original once with exactly the four forward header lines', () => {
    const rendered = renderForwardBody({ body_text: 'TEST OWN INTRO' }, original)
    expect(rendered.body_text.match(/TEST OWN INTRO/g)).toHaveLength(1)
    expect(rendered.body_text.match(/TEST ORIGINAL/g)).toHaveLength(1)
    expect(rendered.body_html.match(/<blockquote>/g)).toHaveLength(1)
    const headerLines = rendered.body_text.split('\n').filter(line => /^(From|Date|Subject|To):/.test(line))
    expect(headerLines).toEqual([
      'From: Jörg Größe <test-original@example.test>', 'Date: 2026-11-11T20:00:00.000Z',
      'Subject: TEST 8.39 original € 😀', 'To: Änne <test-owner@example.test>',
    ])
  })
  it('escapes header values and sanitizes both bodies without passing through unsafe markup', () => {
    const rendered = renderForwardBody({ body_html: '<p onclick="bad()">TEST OWN</p>' }, {
      ...original, subject: 'TEST <img src=x> & subject',
      from_addr: { email: 'test-original@example.test', name: '<b>Jörg</b>' },
      body_html: '<script>run()</script><p>TEST ORIGINAL <strong>safe</strong></p>',
    })
    expect(rendered.body_html).toContain('Subject: TEST &lt;img src=x&gt; &amp; subject')
    expect(rendered.body_html).toContain('&lt;b&gt;Jörg&lt;/b&gt;')
    expect(rendered.body_html).toContain('<strong>safe</strong>')
    expect(rendered.body_html).not.toMatch(/onclick=|<script|<img/)
  })
  it('preserves full Unicode plain text and paragraphs when the original has no HTML', () => {
    const rendered = renderForwardBody({ body_text: 'TEST Grüße € 😀\nEigene Zeile' }, {
      ...original, body_html: '', body_text: 'TEST ORIGINAL Äpfel & <literal>\nZeile\n\nZweiter Absatz',
    })
    expect(rendered.body_text).toContain('TEST Grüße € 😀\nEigene Zeile')
    expect(rendered.body_text).toContain('TEST ORIGINAL Äpfel & <literal>\nZeile\n\nZweiter Absatz')
    expect(rendered.body_html).toContain('&lt;literal&gt;')
  })
  it('retains an empty To header for a valid Bcc-only original without inventing recipients', () => {
    const rendered = renderForwardBody({}, { ...original, to_addrs: [] })
    expect(rendered.body_text).toContain('To:\n')
    expect(rendered.body_text).toContain('TEST ORIGINAL')
  })
  it('uses the received timestamp only when the sent timestamp is absent', () => {
    const rendered = renderForwardBody({}, { ...original, sent_at: null, received_at: '2026-11-11T21:00:00+01:00' })
    expect(rendered.body_text).toContain('Date: 2026-11-11T20:00:00.000Z')
  })
  it('refuses unavailable or malformed source envelope and date rather than inventing headers', () => {
    for (const invalid of [
      { from_addr: { email: 'invalid' } }, { to_addrs: 'not-an-address-list' },
      { sent_at: null, received_at: null }, { sent_at: 'not-a-date' },
      { sent_at: '2026-02-31T20:00:00Z' }, { sent_at: '2026-11-11T24:00:00Z' },
    ]) expect(() => renderForwardBody({}, { ...original, ...invalid })).toThrow()
  })
})
