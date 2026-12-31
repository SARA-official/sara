import { describe, expect, it } from 'vitest'
import { applyDraftSignature, draftSignatureHtml, draftTextWithoutSignature, retainDraftSignatureMarker, SIGNATURE_START, SIGNATURE_END } from './draftSignature'
import { normalizeOutgoingEmailBody } from '../emailHtml'

const google = '<p><strong>TEST Sig G</strong> <a href="https://example.test/">Site</a></p>'
const microsoft = '<p><em>TEST Sig M</em></p>'
const occurrences = (html: string) => html.split(SIGNATURE_START).length - 1

describe('TEST 8.39 Core signature insertion', () => {
  it.each([google, microsoft])('inserts once into a fresh body and remains stable on repeated save', signature => {
    const created = applyDraftSignature({ body_text: 'TEST body\nSecond line', body_html: null }, signature, true)
    expect(created.body_html).toContain('<p>TEST body<br>Second line</p>')
    expect(occurrences(created.body_html!)).toBe(1)
    expect(created.body_text).toContain(signature === google ? 'TEST Sig G Site (https://example.test/)' : 'TEST Sig M')
    expect(applyDraftSignature(created, signature)).toEqual(created)
    expect(normalizeOutgoingEmailBody(created)).toEqual(created)
  })
  it('swaps only the marked footer, preserving body and quoted content', () => {
    const original = applyDraftSignature({ body_text: null, body_html: '<p>TEST body</p><blockquote>TEST quote</blockquote>' }, google, true)
    const switched = applyDraftSignature(original, microsoft, true)
    expect(switched.body_html).toBe(`<p>TEST body</p><blockquote>TEST quote</blockquote>${SIGNATURE_START}${microsoft}${SIGNATURE_END}`)
    expect(switched.body_html).not.toContain('TEST Sig G')
    expect(occurrences(switched.body_html!)).toBe(1)
  })
  it('preserves signatures inside quoted messages when changing the sender account', () => {
    const quote = `<blockquote>TEST quote${SIGNATURE_START}<p>TEST original footer</p>${SIGNATURE_END}</blockquote>`
    const created = applyDraftSignature({ body_text: null, body_html: '<p>TEST reply</p>' + quote }, google, true)
    const switched = applyDraftSignature(created, microsoft, true)
    expect(switched.body_html).toContain(quote)
    expect(draftSignatureHtml(switched.body_html)).toBe(microsoft)
    expect(switched.body_html).not.toContain('TEST Sig G')
  })
  it('retains user edits inside a marked signature instead of reloading account defaults', () => {
    const edited = { body_text: null, body_html: `<p>TEST body</p>${SIGNATURE_START}<p>TEST edited footer</p>${SIGNATURE_END}` }
    expect(draftSignatureHtml(applyDraftSignature(edited, google).body_html)).toBe('<p>TEST edited footer</p>')
  })
  it('restores an unchanged footer marker after visible HTML serialization', () => {
    const previous = applyDraftSignature({ body_text: 'TEST body', body_html: null }, google, true)
    expect(retainDraftSignatureMarker('<p>TEST edited body</p>' + google, previous.body_html))
      .toBe(`<p>TEST edited body</p>${SIGNATURE_START}${google}${SIGNATURE_END}`)
  })
  it('does not duplicate the footer when a legacy text editor echoes the full saved body', () => {
    const before = applyDraftSignature({ body_text: 'TEST body', body_html: null }, google, true)
    const text = draftTextWithoutSignature(before.body_text!, before.body_html)
    expect(text).toBe('TEST body')
    const after = applyDraftSignature({ body_text: text, body_html: null }, google)
    expect(after).toEqual(before)
  })
  it('allows an empty account signature and keeps only the two exact internal comment markers', () => {
    expect(applyDraftSignature({ body_text: 'TEST body', body_html: null }, '', true).body_html).toBe('<p>TEST body</p>')
    expect(normalizeOutgoingEmailBody({ body_text: null, body_html: '<!--evil-->' + SIGNATURE_START + '<p>TEST footer</p>' + SIGNATURE_END }).body_html)
      .toBe(SIGNATURE_START + '<p>TEST footer</p>' + SIGNATURE_END)
  })
})
