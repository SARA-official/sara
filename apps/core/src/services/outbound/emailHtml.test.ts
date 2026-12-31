import { describe, expect, it } from 'vitest'
import { emailHtmlToText, normalizeOutgoingEmailBody, sanitizeEmailHtml, textToEmailHtml } from './emailHtml'

const fixtures = [
  ['script', '<p>TEST body<script>RUN_CODE</script></p>'],
  ['event handler', '<p onclick="RUN_CODE">TEST body</p>'],
  ['CSS URL', '<p style="background:url(javascript:RUN_CODE);text-align:center">TEST body</p>'],
  ['data image', '<p>TEST body<img src="data:image/svg+xml,RUN_CODE" onerror="RUN_CODE"></p>'],
  ['iframe', '<iframe srcdoc="RUN_CODE">RUN_CODE</iframe><p>TEST body</p>'],
  ['javascript link', '<a href="javascript:RUN_CODE">TEST body</a>'],
  ['encoded scheme', '<a href="jav&#x61;script:RUN_CODE">TEST body</a>'],
  ['foreign namespaces', '<svg><a xlink:href="javascript:RUN_CODE">RUN_CODE</a></svg><math><mtext>RUN_CODE</mtext></math><p>TEST body</p>'],
  ['malformed markup', '<p><b>TEST body</p></b><img/src=x onerror=RUN_CODE>'],
  ['Word HTML', '<!--[if mso]><xml>RUN_CODE</xml><![endif]--><div class="WordSection1"><p class="MsoNormal"><span lang="DE" style="font-family:Calibri">TEST body</span></p></div>'],
  ['nested lists', '<ol><li>TEST body<ul><li>inner</li></ul></li><li>second</li></ol>'],
  ['links and Unicode', '<h2>TEST body ä € 😀</h2><a target="_blank" href="https://example.test/?a=1&amp;b=2">Details</a><a href="mailto:owner+test839@example.test">Mail</a>'],
] as const

describe('TEST 8.39 outgoing mail HTML', () => {
  it.each(fixtures)('sanitizes %s and produces a plain alternative', (_name, input) => {
    const html = sanitizeEmailHtml(input), body = normalizeOutgoingEmailBody({ body_html: input, body_text: 'untrusted alternative' })
    expect(html).not.toContain('RUN_CODE')
    expect(body.body_html).toBe(html)
    expect(body.body_text).toContain('TEST body')
    expect(sanitizeEmailHtml(html)).toBe(html)
    for (const token of html.matchAll(/<\/?([a-z][a-z0-9]*)([^>]*)>/g)) {
      expect(['p', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'ul', 'ol', 'li', 'a', 'blockquote', 'h1', 'h2', 'h3', 'hr']).toContain(token[1])
      let remaining = token[2]!
      if (remaining.includes('href=')) {
        expect(token[1]).toBe('a')
        const href = / href="([^"]*)"/.exec(remaining)
        expect(href).not.toBeNull()
        expect(href![1]).toMatch(/^(https?:\/\/|mailto:)/i)
        remaining = remaining.replace(href![0], '')
      }
      remaining = remaining.replace(/ style="text-align: (left|center|right|justify)"/, '')
      expect(remaining).toBe('')
    }
  })
  it('rebuilds malformed, duplicate and entity-obfuscated attributes without executable markup', () => {
    expect(sanitizeEmailHtml('<a href="java&#x09;script:alert(1)" href="https://safe.test">TEST</a>')).toBe('<a>TEST</a>')
    expect(sanitizeEmailHtml('<a href="https://safe.test/?x=&quot; onmouseover=&quot;bad">TEST</a>')).toBe('<a>TEST</a>')
    expect(sanitizeEmailHtml('<p title="unterminated>TEST')).toBe('&lt;p title=&quot;unterminated&gt;TEST')
    expect(sanitizeEmailHtml('<p>TEST < 2 &unknown; &amp; &#x1f600;</p>')).toBe('<p>TEST &lt; 2 &amp;unknown; &amp; 😀</p>')
    expect(sanitizeEmailHtml("<script>const s = '<p title=\"';</script><p>TEST</p>")).toBe('<p>TEST</p>')
    expect(sanitizeEmailHtml('<svg/><p>TEST</p>')).toBe('<p>TEST</p>')
    expect(sanitizeEmailHtml('<p>TEST<script>"</p>";<!--sara-signature:start-->bad</script> safe</p>')).toBe('<p>TEST safe</p>')
  })
  it('retains list structure, link targets and Unicode in the plain alternative', () => {
    expect(emailHtmlToText('<ol><li>one<ul><li>inner</li></ul></li><li>two</li></ol>')).toBe('1. one\n  - inner\n2. two')
    expect(emailHtmlToText('<p>Grüße € 😀 <a href="https://example.test/?a=1&amp;b=2">Details</a></p>')).toBe('Grüße € 😀 Details (https://example.test/?a=1&b=2)')
  })
  it('escapes SARA text as text, preserving paragraphs and line breaks without a size cutoff', () => {
    const text = 'TEST <script>alert("x")</script> & Grüße € 😀\nZeile\n\nAbsatz'
    const html = textToEmailHtml(text)
    expect(html).toBe('<p>TEST &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; Grüße € 😀<br>Zeile</p><p>Absatz</p>')
    expect(emailHtmlToText(html)).toBe(text)
    expect(textToEmailHtml('TEST '.repeat(20000)).length).toBeGreaterThan(100000)
  })
  it('leaves old text-only content intact', () => {
    const text = { body_text: 'TEST <literal> & old text\n', body_html: null }
    expect(normalizeOutgoingEmailBody(text)).toEqual(text)
  })
  it.each([0, 8, 16] as const)('freezes %i px spacing on every paragraph, keeping alignment and the plain alternative', (spacing) => {
    const body = normalizeOutgoingEmailBody({ body_html: '<p style="text-align:center;margin:0 0 16px 0">A</p><p></p><p>B</p>', body_text: '' }, spacing)
    expect(body.body_html).toBe(`<p style="text-align: center; margin:0 0 ${spacing}px 0">A</p><p style="margin:0 0 ${spacing}px 0">&nbsp;</p><p style="margin:0 0 ${spacing}px 0">B</p>`)
    expect(body.body_text).toBe('A\n\nB')
    expect(normalizeOutgoingEmailBody(body)).toEqual(body)
  })
  it('permits only the three paragraph margins, rejecting other CSS and margins on other tags', () => {
    expect(sanitizeEmailHtml('<p style="margin:0 0 8px 0;background:url(bad);line-height:9">A</p>')).toBe('<p style="margin:0 0 8px 0">A</p>')
    expect(sanitizeEmailHtml('<p style="margin:0 0 32px 0">A</p><blockquote style="margin:0 0 8px 0">B</blockquote>')).toBe('<p>A</p><blockquote>B</blockquote>')
  })
  it('keeps two authored empty paragraphs in the outgoing HTML and plain alternative', () => {
    const body = normalizeOutgoingEmailBody({ body_html: '<p>A</p><p></p><p><br></p><p>B</p>', body_text: '' })
    expect(body.body_html).toBe('<p>A</p><p>&nbsp;</p><p>&nbsp;</p><p>B</p>')
    expect(body.body_text).toBe('A\n\n\nB')
    expect(textToEmailHtml('A\n\n\n\n\n\nB')).toBe(body.body_html)
    expect(normalizeOutgoingEmailBody(body)).toEqual(body)
  })
  it('counts whitespace-only and aligned empty paragraphs without changing ordinary paragraph spacing', () => {
    const body = normalizeOutgoingEmailBody({ body_html: '<p>A</p><p style="text-align:center">&nbsp;</p><p> </p><p>\u00a0</p><p>B</p>', body_text: '' })
    expect(body.body_html).toContain('<p style="text-align: center">&nbsp;</p>')
    expect(body.body_text).toBe('A\n\n\n\nB')
    expect(emailHtmlToText('<p>A</p><p></p><p>B</p>')).toBe('A\n\nB')
    expect(normalizeOutgoingEmailBody({ body_html: '<p>A</p><p>B</p>' })).toEqual({ body_html: '<p>A</p><p>B</p>', body_text: 'A\n\nB' })
  })
})


it('preserves a pasted TEST table with row/cell structure and a readable plain alternative', () => {
  const html = '<table><caption>TEST offer</caption><thead><tr><th scope="col">Item</th><th>Qty</th></tr></thead><tbody><tr><td><p>TEST part</p></td><td><strong>2</strong></td></tr></tbody></table>'
  const clean = sanitizeEmailHtml(html)
  expect(clean).toBe(html)
  expect(sanitizeEmailHtml(clean)).toBe(clean)
  expect(emailHtmlToText(clean)).toBe('TEST offer\nItem | Qty\nTEST part | 2')
})

it('rebuilds table spans while dropping executable, URL and unsupported styling attributes', () => {
  const clean = sanitizeEmailHtml('<table onclick="RUN_CODE"><tr><th colspan="2" scope="COL" background="javascript:RUN_CODE">TEST</th></tr><tr><td rowspan="2" style="background:url(RUN_CODE);text-align:right">A</td><td onmouseover="RUN_CODE"><script>RUN_CODE</script>B</td></tr></table>')
  expect(clean).not.toContain('RUN_CODE')
  expect(clean).toContain('<th colspan="2" scope="col">TEST</th>')
  expect(clean).toContain('<td rowspan="2" style="text-align: right">A</td>')
  expect(sanitizeEmailHtml(clean)).toBe(clean)
  expect(sanitizeEmailHtml('<table><tr><td colspan="javascript:bad" rowspan="-1">TEST</td></tr></table>')).toBe('<table><tr><td>TEST</td></tr></table>')
})

it('balances omitted cell/row closes without joining adjacent TEST cell text', () => {
  const clean = sanitizeEmailHtml('<table><tr><td>TEST one<td>two<tr><td>three<td>four</table>')
  expect(clean).toBe('<table><tr><td>TEST one</td><td>two</td></tr><tr><td>three</td><td>four</td></tr></table>')
  expect(emailHtmlToText(clean)).toBe('TEST one | two\nthree | four')
})
