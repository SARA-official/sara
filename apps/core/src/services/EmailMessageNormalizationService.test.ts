import { describe, expect, it } from 'vitest'
import outlook from './__fixtures__/mail-thread-177/outlook.json'
import { EmailMessageNormalizationService } from './EmailMessageNormalizationService'

describe('EmailMessageNormalizationService', () => {
  it('normalizes HTML first, preserves inline replies and honestly flags the omitted projection', () => {
    const result = new EmailMessageNormalizationService().normalize({
      providerMessageId: null,
      providerThreadId: null,
      subject: 'Synthetic',
      bodyHtml: outlook.input.bodyHtml,
      bodyText: 'stale fallback',
      fromAddr: outlook.input.from,
      originals: outlook.input.originals,
    })
    for (const text of outlook.expectedInlineReplies) expect(result.bodyCleanText).toContain(text)
    for (const text of outlook.expectedQuotedText) expect(result.bodyCleanText).not.toContain(text)
    expect(result.quotedTextRemoved).toBe(true)
    expect(result.signatureRemoved).toBe(true)
    expect(result.segmentation.segments.map((s) => s.source_text).join('')).toBe(
      outlook.input.bodyHtml
    )
  })

  it('does not change plain own text containing ordinary transport words or falsely report removed history', () => {
    const bodyText =
      'Am Montag geht es los.\nSubject: planning is the topic.\nPlease reply tomorrow.'
    const result = new EmailMessageNormalizationService().normalize({
      providerMessageId: null,
      providerThreadId: null,
      subject: null,
      bodyText,
    })
    expect(result.bodyCleanText).toBe(bodyText)
    expect(result.quotedTextRemoved).toBe(false)
    expect(result.signatureRemoved).toBe(false)
  })
  it('decodes HTML entities once after converting an HTML body to plain text', () => {
    const result = new EmailMessageNormalizationService().normalize({
      providerMessageId: null,
      providerThreadId: null,
      subject: 'Entity test',
      bodyHtml: '<p>Fish &amp;amp; chips &copy; &#x1F600;</p>',
    })

    expect(result.bodyCleanText).toBe('Fish &amp; chips © 😀')
  })
})
