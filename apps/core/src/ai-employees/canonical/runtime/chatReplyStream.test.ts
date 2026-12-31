import { describe, expect, it, vi } from 'vitest'
import { ProviderVisiblePartialError, ProviderVisiblePartialRecoveryError, type ProviderStreamDelta } from '../../../ai-runtime/gateway/types'
import { ChatReplyStream, parseLeanReplyText } from './chatReplyStream'
import { stripLeadingLegacySaraReplyHeader, stripTrailingHistoricalMetadataLine } from './chatWireCuts'
import { sanitizeAssistantOutput, sanitizeAssistantPresentationText } from '../../../coreengine/presenter/sanitizeAssistantOutput'

function fixture(filterText: (text: string, legacyHeaderLength?: number) => string = text => text, leanText = false) {
  const published: Array<{ streamId: string; offset: number; content: string }> = []
  const beforeRelease = vi.fn(async () => undefined)
  const release = vi.fn(async delta => { published.push(delta); return true })
  const stream = new ChatReplyStream({ wrapperToolName: 'capability_use', streamIdPrefix: 'run',
    filterText, beforeRelease, release, leanText })
  return { stream, published, beforeRelease, release, text: () => published.map(delta => delta.content).join('') }
}
const start = (attemptId = 'attempt'): ProviderStreamDelta => ({ type: 'start', attemptId })
const tool = (args: string, name = 'chat_message_create', id = 'call'): ProviderStreamDelta =>
  ({ type: 'tool_call', index: 0, id, name, arguments: args })
const more = (args: string): ProviderStreamDelta => ({ type: 'tool_call', index: 0, arguments: args })
const complete = (args: Record<string, unknown>, name = 'chat_message_create', id = 'call') => [{ id, name, arguments: args }]
const prose = 'Guten Morgen 🙂 das ist die öffentliche Antwort mit unverändertem Inhalt und sichtbarem Anfang. '
const legacyHead = '[SARA REPLY · 2026-12-03 09:25:00 GMT+01:00 Europe/Vienna]'
const metadataLine = '[HISTORICAL MESSAGE METADATA · sent_at: 2026-12-03 09:25:00 GMT+01:00 Europe/Vienna]'

describe('copied legacy reply heading', () => {
  const writerContent = (text: string) =>
    stripTrailingHistoricalMetadataLine(stripLeadingLegacySaraReplyHeader(text))
  const filter = (text: string, length?: number) =>
    (length === undefined ? writerContent(text) : text.slice(length)).trimStart()

  it.each([
    ['LF', legacyHead + '\n' + prose, prose],
    ['minutes only', legacyHead.replace('09:25:00', '09:25') + '\n' + prose, prose],
    ['historical metadata with seconds', metadataLine + '\n' + prose, prose],
    ['colon historical metadata with minutes only', '[HISTORICAL MESSAGE METADATA: 2026-12-03 09:25 GMT+01:00 Europe/Vienna]\r\n' + prose, prose],
    ['colon historical metadata with sent_at', '[HISTORICAL MESSAGE METADATA: sent_at: 2026-12-03 09:25:00 GMT+01:00 Europe/Vienna]\n' + prose, prose],
    ['CRLF and a different zone label', '[SARA REPLY · 2026-12-03 03:25:00 GMT-05:00 Eastern Standard Time]\r\n' + prose, prose],
    ['only a head', legacyHead, ''],
    ['a second head', legacyHead + '\n' + legacyHead + '\n' + prose, legacyHead + '\n' + prose],
    ['a code block', '```text\n' + legacyHead + '\n```\n' + prose, '```text\n' + legacyHead + '\n```\n' + prose],
    ['an inline quotation', '`' + legacyHead + '` ' + prose, '`' + legacyHead + '` ' + prose],
    ['an inline suffix', legacyHead + ' is a literal example. ' + prose, legacyHead + ' is a literal example. ' + prose],
    ['a trailing metadata line', prose + '\n' + metadataLine, prose.trimEnd()],
    ['a trailing colon metadata line', prose + '\n' + '[HISTORICAL MESSAGE METADATA: sent_at: 2026-12-03 09:25:00 GMT+01:00 Europe/Vienna]', prose.trimEnd()],
    ['a quoted trailing metadata line', prose + '\n> ' + metadataLine, prose + '\n> ' + metadataLine],
    ['a backticked trailing metadata line', prose + '\n`' + metadataLine + '`', prose + '\n`' + metadataLine + '`'],
    ['a fenced trailing metadata line', prose + '\n```text\n' + metadataLine + '\n```', prose + '\n```text\n' + metadataLine + '\n```'],
    ['a metadata line inside the text', prose + '\n' + metadataLine + '\nWeiterer Text folgt hier.', prose + '\n' + metadataLine + '\nWeiterer Text folgt hier.'],
  ])('streams the same visible prefix as the writer for %s', async (_label, raw, expected) => {
    const { stream, text, published } = fixture(filter)
    await stream.consume(start())
    await stream.consume(tool('{"content":"'))
    for (const fragment of JSON.stringify(raw).slice(1)) {
      await stream.consume(more(fragment))
      expect(expected.startsWith(text())).toBe(true)
    }
    await stream.consume(more('}'))
    expect(writerContent(raw)).toBe(expected)
    expect(stream.visible).toBe(Boolean(expected))
    if (expected) {
      expect(published[0]).toMatchObject({ offset: 0 })
      expect(filter(stream.restoreLegacyHeaderForWriter(text()))).toBe(text())
      expect(() => stream.assertComplete(complete({ content: raw }))).not.toThrow()
    }
  })

  it('uses the same first visible text in Lean prose', async () => {
    const { stream, published, text } = fixture(filter, true)
    await stream.consume(start())
    await stream.consume({ type: 'content', text: 'KIND: answer\n' + legacyHead.slice(0, -1) })
    await stream.consume({ type: 'content', text: ']\r' })
    expect(published).toHaveLength(0)
    await stream.consume({ type: 'content', text: '\n' + prose })
    expect(published[0]).toMatchObject({ offset: 0 })
    expect(prose.startsWith(text())).toBe(true)
    expect(() => stream.assertAnswerComplete(legacyHead + '\r\n' + prose.trimEnd())).not.toThrow()
  })
})

describe('trailing historical metadata line', () => {
  it.each([
    ['the end form', prose + '\n' + metadataLine, prose.trimEnd()],
    ['the end form with a trailing newline', prose + '\n' + metadataLine + '\n', prose.trimEnd()],
    ['only the metadata line', metadataLine, ''],
    ['a quoted line', prose + '\n> ' + metadataLine, prose + '\n> ' + metadataLine],
    ['an indented quotation', prose + '\n  > ' + metadataLine, prose + '\n  > ' + metadataLine],
    ['an inline backtick line', prose + '\n`' + metadataLine + '`', prose + '\n`' + metadataLine + '`'],
    ['a code block', prose + '\n```text\n' + metadataLine + '\n```', prose + '\n```text\n' + metadataLine + '\n```'],
    ['a broken date form', prose + '\n[HISTORICAL MESSAGE METADATA · sent_at: gestern]', prose + '\n[HISTORICAL MESSAGE METADATA · sent_at: gestern]'],
    ['a line before the end', prose + '\n' + metadataLine + '\nWeiterer Text folgt hier.', prose + '\n' + metadataLine + '\nWeiterer Text folgt hier.'],
    ['an ordinary last line', prose, prose],
  ])('removes only the last line in %s', (_label, raw, expected) => {
    expect(stripTrailingHistoricalMetadataLine(raw)).toBe(expected)
  })

  it('holds a split metadata line until its form is decided and then drops it', async () => {
    const { stream, text } = fixture(text => stripTrailingHistoricalMetadataLine(
      stripLeadingLegacySaraReplyHeader(text)))
    await stream.consume(start())
    // Keep the content string open until the last metadata fragment closes it.
    await stream.consume(tool(JSON.stringify({ content: prose }).slice(0, -2)))
    const shown = text()
    await stream.consume(more(JSON.stringify('\n[HISTORICAL MESSAGE METADATA · sent_at: 2026-12-03 ').slice(1, -1)))
    expect(text()).toBe(shown)
    await stream.consume(more('09:25:00 GMT+01:00 Europe/Vienna]"}'))
    expect(text()).toBe(shown)
    expect(() => stream.assertComplete(complete({ content: prose + '\n' + metadataLine }))).not.toThrow()
  })
})

describe('literal Chat reply stream framing', () => {
  it('starts before the JSON string closes, publishes code-point offsets and leaves the held tail to the final writer', async () => {
    const { stream, published, beforeRelease, text } = fixture()
    await stream.consume(start())
    const first = '  Guten Morgen 🙂 das ist die öffentliche '
    expect(await stream.consume(tool('{"content":' + JSON.stringify(first).slice(0, -1)))).toBe(true)
    expect(text()).toBe('Guten Morgen 🙂 das ist')
    expect(stream.offset).toBe(Array.from(text()).length)
    expect(stream.streamId).toBe('run:attempt:call')
    expect(stream.currentToolId).toBe('call')
    const rest = 'Antwort mit unverändertem Inhalt und sichtbarem Anfang. '
    expect(await stream.consume(more(rest + '"}'))).toBe(true)
    expect(published[1]!.offset).toBe(Array.from(published[0]!.content).length)
    expect(beforeRelease).toHaveBeenCalledTimes(2)
    expect(text()).not.toBe((first + rest).trimStart())
    expect(() => stream.assertComplete(complete({ content: first + rest }))).not.toThrow()
  })

  it('decodes split escapes and surrogate pairs exactly without publishing any other field', async () => {
    const { stream, text } = fixture()
    const content = '🙂 Grüße "Lina" und ein Zeilenwechsel\nbleiben wortgetreu erhalten bis zum Ende. '
    const raw = JSON.stringify({ details: 'PRIVATE DETAILS', sources: [{ content: 'PRIVATE SOURCE' }],
      status_message: 'PRIVATE STATUS', content }).replace('🙂', '\\uD83D\\uDE42')
    await stream.consume(start())
    await stream.consume(tool('', 'chat_', 'ca'))
    await stream.consume({ type: 'tool_call', index: 0, id: 'll', name: 'message_create' })
    for (const character of raw) await stream.consume(more(character))
    expect(text()).toMatch(/^🙂 Grüße "Lina"/)
    expect(text()).not.toContain('PRIVATE')
    expect(content.startsWith(text())).toBe(true)
    expect(() => stream.assertComplete(complete({ details: 'PRIVATE DETAILS', sources: [{ content: 'PRIVATE SOURCE' }],
      status_message: 'PRIVATE STATUS', content }))).not.toThrow()
    expect(stream.offset).toBe(Array.from(text()).length)
  })

  it.each(['name_first', 'arguments_first'] as const)('reads only the existing wrapper target with metadata order %s', async order => {
    const { stream, text } = fixture()
    await stream.consume(start())
    const args = order === 'name_first'
      ? { tool_name: 'chat_message_create', content: 'PRIVATE ROOT', arguments: { content: prose, details: 'PRIVATE INNER' } }
      : { arguments: { content: prose, details: 'PRIVATE INNER' }, content: 'PRIVATE ROOT', tool_name: 'chat_message_create' }
    await stream.consume(tool(JSON.stringify(args), 'capability_use'))
    expect(prose.startsWith(text())).toBe(true)
    expect(text()).not.toBe('')
    expect(text()).not.toContain('PRIVATE')
    expect(() => stream.assertComplete(complete(args, 'capability_use'))).not.toThrow()
  })

  it('does not guess a wrapper target, read nested private fields or publish plain provider content', async () => {
    const { stream, text } = fixture()
    await stream.consume(start())
    await stream.consume({ type: 'content', text: prose })
    await stream.consume(tool(JSON.stringify({ tool_name: 'other_tool', content: prose,
      arguments: { content: prose }, details: { content: prose } }), 'capability_use'))
    expect(stream.visible).toBe(false)
    expect(text()).toBe('')
    await stream.consume(start('next-attempt'))
    await stream.consume(tool(JSON.stringify({ details: { content: prose }, source: { content: prose } })))
    expect(text()).toBe('')
  })

  it('resets only unpublished buffers on a new attempt and refuses an attempt switch after release', async () => {
    const { stream, text } = fixture()
    await stream.consume(start('first'))
    await stream.consume(tool('{"content":"PRIVATE UNFINISHED'))
    await stream.consume(start('second'))
    await stream.consume(tool(JSON.stringify({ content: prose })))
    expect(stream.streamId).toBe('run:second:call')
    expect(text()).not.toContain('PRIVATE')
    await expect(stream.consume(start('third'))).rejects.toBeInstanceOf(ProviderVisiblePartialError)
  })

  it.each(['duplicate_content', 'duplicate_wrapper_name', 'name_switch', 'id_switch', 'second_tool'] as const)(
    'stops a visible partial on %s instead of mixing or replacing answers', async mutation => {
      const { stream } = fixture()
      await stream.consume(start())
      const wrapper = mutation === 'duplicate_wrapper_name'
      const prefix = wrapper ? '{"tool_name":"chat_message_create","arguments":{"content":' : '{"content":'
      await stream.consume(tool(prefix + JSON.stringify(prose), wrapper ? 'capability_use' : 'chat_message_create'))
      expect(stream.visible).toBe(true)
      const delta = mutation === 'duplicate_content' ? more(',"content":"replacement"}')
        : mutation === 'duplicate_wrapper_name' ? more('},"tool_name":"other_tool"}')
        : mutation === 'name_switch' ? { type: 'tool_call' as const, index: 0, name: '_other' }
        : mutation === 'id_switch' ? { type: 'tool_call' as const, index: 0, id: '_other' }
        : { type: 'tool_call' as const, index: 1, id: 'other', name: 'chat_message_create', arguments: JSON.stringify({ content: prose }) }
      await expect(stream.consume(delta)).rejects.toBeInstanceOf(ProviderVisiblePartialError)
    }
  )

  it.each(['company_id', '00000000-0000-4000-8000-000000000001', '#J21', '<private>', 'alpha<beta', '```code```', 'Europe/Vienna', 'tentative'])(
    'continues the canonical presented stream after the closed token %s', async marker => {
      const { stream, text } = fixture(text => sanitizeAssistantPresentationText(text).responseText)
      await stream.consume(start())
      const publicText = 'Eine gut lesbare normale Einleitung vor '
      await stream.consume(tool(JSON.stringify({ content: publicText + marker + ' bleibt nur im endgültigen Schreiber erhalten. ' })))
      const finalText = sanitizeAssistantPresentationText(publicText + marker + ' bleibt nur im endgültigen Schreiber erhalten. ').responseText
      expect(finalText.startsWith(text())).toBe(true)
      expect(text()).toContain('bleibt nur')
      expect(() => stream.assertComplete(complete({ content: publicText + marker + ' bleibt nur im endgültigen Schreiber erhalten. ' }))).not.toThrow()
    }
  )

  it.each(['15102026_260923_152452.pdf', 'https://example.org/read_more/file_name.pdf?company_id=123'])(
    'streams a canonical-presenter literal with underscores without cutting its following text: %s', async literal => {
      const { stream, text } = fixture(text => sanitizeAssistantPresentationText(text).responseText)
      const content = `Eine normale Einleitung nennt "${literal}" und geht danach mit weiteren öffentlichen Worten vollständig weiter. `
      await stream.consume(start())
      // Split in the middle of the literal, just as the real provider delivers argument fragments.
      const raw = JSON.stringify({ content })
      const split = raw.indexOf('_') + 1
      await stream.consume(tool(raw.slice(0, split)))
      await stream.consume(more(raw.slice(split)))
      expect(text()).toContain(literal)
      expect(text()).toContain('und geht danach')
      expect(content.startsWith(text())).toBe(true)
      expect(() => stream.assertComplete(complete({ content }))).not.toThrow()
    }
  )

  it('presents a later private field and continues after an admitted filename', async () => {
    const { stream, text } = fixture(text => sanitizeAssistantPresentationText(text).responseText)
    const content = 'Die Datei 15102026_260923_152452.pdf ist lesbar und danach company_id=123 bleibt im endgültigen Schreiber. '
    await stream.consume(start())
    await stream.consume(tool(JSON.stringify({ content })))
    expect(text()).toContain('15102026_260923_152452.pdf')
    expect(text()).not.toContain('company_id')
    expect(text()).not.toContain('123')
    expect(text()).toContain('Firma bleibt im')
    expect(sanitizeAssistantPresentationText(content).responseText.startsWith(text())).toBe(true)
  })

  it('withholds multiple calls before publication without taking over the final writer', async () => {
    const { stream, text } = fixture()
    await stream.consume(start())
    await stream.consume(tool('{"content":"unfinished'))
    await stream.consume({ type: 'tool_call', index: 1, id: 'other', name: 'chat_message_create',
      arguments: JSON.stringify({ content: prose }) })
    expect(stream.visible).toBe(false)
    expect(text()).toBe('')
    expect(() => stream.assertComplete([], true)).not.toThrow()
  })

  it('never publishes possible Utility JSON and streams only the canonical filtered replacement', async () => {
    const json = fixture()
    await json.stream.consume(start())
    await json.stream.consume(tool(JSON.stringify({ content: '  {"kind":"advice","sentence":"private output"}' })))
    expect(json.text()).toBe('')
    const filtered = fixture(text => text.replace('technical', ''))
    await filtered.stream.consume(start())
    await filtered.stream.consume(tool(JSON.stringify({ content: 'technical leaks must never be streamed as a redacted replacement. ' })))
    expect(filtered.text()).not.toContain('technical')
    expect(filtered.text()).toContain('leaks must never')
    expect(() => filtered.stream.assertComplete(complete({ content: 'technical leaks must never be streamed as a redacted replacement. ' }))).not.toThrow()
  })

  it.each(['review', 'draft', 'in_progress', 'resource observation', 'company_id=123'])(
    'streams over 90 percent of a long answer through canonical replacements: %s', async status => {
      const filter = (text: string) => sanitizeAssistantPresentationText(text).responseText
      const { stream, text, published } = fixture(filter)
      const content = (`Ein ausführlicher öffentlicher Überblick nennt den Status ${status}. ` +
        'Danach folgen die nächsten offenen Schritte mit klaren Zuständigkeiten und konkreten Terminen. ').repeat(14)
      const raw = JSON.stringify({ content })
      await stream.consume(start())
      let lastRelease = 0, largestGap = 0
      for (let at = 0; at < raw.length; at += 24) {
        const before = published.length
        await stream.consume(at === 0 ? tool(raw.slice(at, at + 24)) : more(raw.slice(at, at + 24)))
        // At a provider cadence of one fragment per 50ms, framing never creates a >1s stall.
        if (published.length > before) {
          largestGap = Math.max(largestGap, at - lastRelease)
          lastRelease = at
        }
      }
      expect(text().length / filter(content).length).toBeGreaterThanOrEqual(0.9)
      expect(largestGap / 24 * 50).toBeLessThanOrEqual(1000)
      expect(filter(content).startsWith(text())).toBe(true)
      expect(() => stream.assertComplete(complete({ content }))).not.toThrow()
      expect(stream.offset).toBe(Array.from(text()).length)
    }
  )

  it.each([
    ['<tool_call>', '</tool_call>'],
    ['<workspace_read>', '</workspace_read>'],
    ['```json\n', '\n```'],
    ['company_ids=[', ']'],
    ['company_ids [', ']'],
  ])('withholds only the unfinished unit %s, then continues after its canonical presentation', async (open, close) => {
    const filter = (text: string) => sanitizeAssistantPresentationText(sanitizeAssistantOutput({
      responseText: text, hasExecutedToolResult: false,
    }).responseText).responseText
    const { stream, text } = fixture(filter)
    const lead = 'Eine gut lesbare Einleitung steht vor diesem Punkt. '
    const body = open.startsWith('company_ids') ? '123, 456, 789, 1011, 1213' : '{"query":"NEVER_PUBLIC private content with several words"}'
    const unfinished = lead + open + body
    const ending = close + ' Danach folgt wieder öffentlicher Text und weitere ausführliche Erläuterung bis zum Schluss. '
    await stream.consume(start())
    await stream.consume(tool('{"content":' + JSON.stringify(unfinished).slice(0, -1)))
    expect(text()).not.toContain('NEVER_PUBLIC')
    expect(text()).not.toContain('123')
    await stream.consume(more(JSON.stringify(ending).slice(1) + '}'))
    expect(text()).toContain('Danach folgt wieder')
    expect(text()).not.toContain('NEVER_PUBLIC')
    expect(text()).not.toContain('123')
    expect(filter(unfinished + ending).startsWith(text())).toBe(true)
    expect(() => stream.assertComplete(complete({ content: unfinished + ending }))).not.toThrow()
  })

  it('awaits real publication and fresh checks, and reports true only for actually released text', async () => {
    let unblock!: (released: boolean) => void
    const gate = new Promise<boolean>(resolve => { unblock = resolve })
    const checked = vi.fn(async () => undefined), release = vi.fn(async () => gate)
    const stream = new ChatReplyStream({ wrapperToolName: 'capability_use', filterText: text => text,
      beforeRelease: checked, release })
    await stream.consume(start())
    const pending = stream.consume(tool(JSON.stringify({ content: prose })))
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(checked).toHaveBeenCalledOnce(); expect(release).toHaveBeenCalledOnce()
    expect(stream.visible).toBe(false); expect(stream.offset).toBe(0)
    unblock(false)
    expect(await pending).toBe(false)
    expect(stream.visible).toBe(false)
    release.mockResolvedValueOnce(true)
    expect(await stream.consume(more(' '))).toBe(true)
    expect(stream.visible).toBe(true)
    expect(stream.offset).toBeGreaterThan(0)
  })

  it.each(['invalid_json', 'output_limit', 'different_final_content', 'refused_arguments', 'rewritten_prefix'] as const)(
    'requires a partial stop after visible output on %s', async failure => {
      let rewrite = false
      const { stream } = fixture(text => rewrite ? 'changed ' + text : text)
      await stream.consume(start())
      const raw = JSON.stringify({ content: prose })
      await stream.consume(tool(failure === 'invalid_json' ? raw.slice(0, -1) : raw))
      expect(stream.visible).toBe(true)
      if (failure === 'rewritten_prefix') rewrite = true
      const final = complete({ content: failure === 'different_final_content' ? 'replacement' : prose })
        .map(call => failure === 'refused_arguments' ? { ...call, validationError: { code: 'SCHEMA_VALIDATION_FAILED' } } : call)
      expect(() => stream.assertComplete(final, failure === 'output_limit')).toThrow(ProviderVisiblePartialError)
    }
  )
})


describe('Lean plaintext KIND through the canonical reply framer', () => {
  it.each(['', '   \n '])('rejects empty completed text: %j', raw => {
    expect(parseLeanReplyText(raw, true)).toBeNull()
  })

  it('parses only the first nonempty line as the explicit KIND marker', () => {
    const text = 'Grüße 👋\n\n- **Unverändert**\n\n| Wert | Zeichen |\n|---|---|\n| Grüße | 🙂 |'
    expect(parseLeanReplyText('\n  \nKIND: answer\n' + text)).toEqual({ kind: 'answer', text, explicitKind: true })
    expect(parseLeanReplyText('KIND: needs_data', true)).toEqual({ kind: 'needs_data' })
    expect(parseLeanReplyText('KIND: answer\n' + text, true)).toEqual({ kind: 'answer', text, explicitKind: true })
  })

  it('withholds marker-free text until completion, then accepts all of it as an answer', () => {
    const raw = 'Grüße 🙂\n\n**Markdown** und \"Zitate\" bleiben erhalten.'
    expect(parseLeanReplyText(raw)).toBeNull()
    expect(parseLeanReplyText(raw, true)).toEqual({ kind: 'answer', text: raw, explicitKind: false })
  })

  it.each(['K', 'KIND:', 'KIND: ans', 'KIND: answer'])('holds a split first-line marker: %j', raw => {
    expect(parseLeanReplyText(raw)).toBeNull()
  })

  it.each(['KIND: unknown\nprivate prose', 'KIND: needs_data\nprivate prose', 'KIND: answer\n   ', 'KIND: answer\n\uD83D'])('rejects unusable completed KIND output: %j', raw => {
    expect(parseLeanReplyText(raw, true)).toBeNull()
  })

  it('streams a split KIND header and Unicode/Markdown body without leaking the header', async () => {
    const { stream, text, published } = fixture(undefined, true)
    const answer = prose + '\n\n- **Unverändert**\n\n| Wert | Zeichen |\n|---|---|\n| Grüße | 👋 |'
    await stream.consume(start())
    for (const fragment of ['K', 'IND:', ' ans', 'wer']) {
      await stream.consume({ type: 'content', text: fragment })
      expect(text()).toBe('')
    }
    for (const character of '\n' + answer) {
      await stream.consume({ type: 'content', text: character })
      expect(answer.startsWith(text())).toBe(true)
      expect(text()).not.toContain('KIND:')
      expect(text()).not.toContain('�')
    }
    expect(stream.visible).toBe(true)
    expect(stream.offset).toBe(Array.from(text()).length)
    for (let index = 1; index < published.length; index++) {
      expect(published[index]!.offset).toBe(Array.from(published.slice(0, index).map(delta => delta.content).join('')).length)
    }
    expect(() => stream.assertAnswerComplete(answer)).not.toThrow()
  })

  it('holds a split Unicode surrogate until its pair arrives', async () => {
    const { stream, text } = fixture(undefined, true)
    await stream.consume(start())
    await stream.consume({ type: 'content', text: 'KIND: answer\n' + prose + '\uD83D' })
    expect(text()).not.toMatch(/[\uD800-\uDBFF]$/u)
    await stream.consume({ type: 'content', text: '\uDC4B Weitere öffentliche Wörter folgen hier. ' })
    expect((prose + '👋 Weitere öffentliche Wörter folgen hier. ').startsWith(text())).toBe(true)
    expect(text()).toContain('👋')
    expect(() => stream.assertAnswerComplete((prose + '👋 Weitere öffentliche Wörter folgen hier. ').trimEnd())).not.toThrow()
  })

  it('never streams needs_data or an answer whose KIND marker is missing', async () => {
    for (const raw of ['KIND: needs_data', prose]) {
      const { stream, text } = fixture(undefined, true)
      await stream.consume(start())
      for (const character of raw) await stream.consume({ type: 'content', text: character })
      expect(text()).toBe('')
      expect(stream.visible).toBe(false)
    }
  })

  it('resets unpublished plaintext on a fresh attempt and refuses another attempt after visibility', async () => {
    const { stream, text } = fixture(undefined, true)
    await stream.consume(start('first'))
    await stream.consume({ type: 'content', text: 'unmarked private prefix' })
    await stream.consume(start('second'))
    await stream.consume({ type: 'content', text: 'KIND: answer\n' + prose })
    expect(stream.visible).toBe(true)
    expect(text()).not.toContain('private')
    expect(prose.startsWith(text())).toBe(true)
    await expect(stream.consume(start('third'))).rejects.toBeInstanceOf(ProviderVisiblePartialError)
  })

  it('refuses a changed final answer after visibility', async () => {
    const { stream } = fixture(undefined, true)
    await stream.consume(start())
    await stream.consume({ type: 'content', text: 'KIND: answer\n' + prose })
    expect(() => stream.assertAnswerComplete('A replacement answer.')).toThrow(ProviderVisiblePartialError)
  })

  it('accepts the completed Lean answer when only its unreleased tail differs', async () => {
    const { stream, text } = fixture(undefined, true)
    await stream.consume(start())
    await stream.consume({ type: 'content', text: 'KIND: answer\n' + prose })
    const final = text() + ' The provider completed the remaining answer.'
    const log = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    try {
      expect(() => stream.assertAnswerComplete(final)).not.toThrow()
      expect(log).toHaveBeenCalledTimes(1)
      expect(log).toHaveBeenCalledWith('[Chat reply stream] reply_stream_refused', {
        branch: 'final_mismatch', released_chars: text().length, complete: true,
      })
    } finally { log.mockRestore() }
  })

  it('exposes neither an unexpected tool call nor text after a denied source release', async () => {
    const unexpected = fixture(undefined, true)
    await unexpected.stream.consume(start())
    await unexpected.stream.consume(tool(JSON.stringify({ content: prose })))
    expect(unexpected.text()).toBe('')
    const release = vi.fn(async () => true), denied = new Error('source denied')
    const stream = new ChatReplyStream({ wrapperToolName: 'capability_use', leanText: true,
      filterText: text => text, beforeRelease: async () => { throw denied }, release })
    await stream.consume(start())
    await expect(stream.consume({ type: 'content', text: 'KIND: answer\n' + prose })).rejects.toBe(denied)
    expect(release).not.toHaveBeenCalled()
  })
})


describe('visible parser refusal recovers completed replies through the canonical writer', () => {
  it.each([
    ['closed_before_trailer', '\n{"content":"OTHER ANSWER"}'],
    ['closed_with_trailer', '\n{"content":"OTHER ANSWER"}'],
    ['closed_before_trailer', '\nWait, output must be JSON. <end-of-thinking>{"content":"OTHER ANSWER"}'],
  ])(
    'retains the full native reply without appended private commentary: %s / %s', async (split, trailer) => {
      const { stream, text } = fixture(text => sanitizeAssistantPresentationText(sanitizeAssistantOutput({ responseText: text, hasExecutedToolResult: false }).responseText).responseText)
      await stream.consume(start())
      const raw = JSON.stringify({ content: prose })
      await stream.consume(tool(split === 'closed_before_trailer' ? raw : raw.slice(0, -2)))
      const released = text()
      expect(released.length).toBeGreaterThan(0)
      const log = vi.spyOn(console, 'info').mockImplementation(() => undefined)
      let failure: ProviderVisiblePartialRecoveryError
      try {
        failure = await stream.consume(more((split === 'closed_with_trailer' ? '"}' : '') +
          trailer)).catch(error => error)
        expect(log).toHaveBeenCalledTimes(1)
        expect(log).toHaveBeenCalledWith('[Chat reply stream] reply_stream_refused', {
          branch: 'json_invalid', released_chars: released.length, complete: true,
        })
      } finally { log.mockRestore() }
      expect(failure).toBeInstanceOf(ProviderVisiblePartialRecoveryError)
      expect(failure.complete).toBe(true)
      expect(failure.partialText).toBe(prose)
      expect(failure.partialText.startsWith(released)).toBe(true)
      expect(failure.partialText.length).toBeGreaterThan(released.length)
      expect(failure.partialText).not.toContain('Wait')
      expect(failure.partialText).not.toContain('OTHER ANSWER')
      expect(text()).toBe(released)
  })

  it.each(['closed', 'interleaved', 'unfinished'] as const)(
    'drains a multiplexed provider stream without dispatching or mixing a second call (%s)', async mode => {
      const { stream, text } = fixture()
      const raw = JSON.stringify({ content: prose })
      await stream.consumeProviderDelta(start())
      await stream.consumeProviderDelta(tool(mode === 'closed' ? raw : raw.slice(0, -2)))
      const released = text()
      expect(released.length).toBeGreaterThan(0)
      expect(released.length).toBeLessThan(prose.length)
      await expect(stream.consumeProviderDelta({ type: 'tool_call', index: 1, id: 'other',
        name: 'chat_message_create', arguments: '{"content":"' })).resolves.toBe(false)
      if (mode === 'interleaved') await stream.consumeProviderDelta(more('"}'))
      await expect(stream.consumeProviderDelta({ type: 'tool_call', index: 1,
        arguments: 'OTHER ANSWER"}' })).resolves.toBe(false)
      expect(text()).toBe(released)
      const batch = [...complete({ content: prose }), ...complete({ content: 'OTHER ANSWER' }, 'chat_message_create', 'other')]
      let failure: unknown
      try { stream.assertComplete(batch) } catch (error) { failure = error }
      expect(failure).toBeInstanceOf(ProviderVisiblePartialRecoveryError)
      expect(failure).toMatchObject({
        complete: mode !== 'unfinished', partialText: mode === 'unfinished' ? released : prose,
      })
    }
  )

  it('retains only the released prefix when a second call arrives after completed content', async () => {
    const { stream, text } = fixture()
    await stream.consume(start())
    await stream.consume(tool(JSON.stringify({ content: prose })))
    const released = text()
    const log = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    try {
      const failure = await stream.consume({ type: 'tool_call', index: 1, id: 'other', name: 'chat_message_create',
        arguments: JSON.stringify({ content: 'Another answer must never be executed.' }) }).catch(error => error)
      expect(failure).toBeInstanceOf(ProviderVisiblePartialRecoveryError)
      expect(failure.complete).toBe(false)
      expect(failure.partialText).toBe(released)
      expect(log).toHaveBeenCalledTimes(1)
      expect(log).toHaveBeenCalledWith('[Chat reply stream] reply_stream_refused', {
        branch: 'second_call', released_chars: released.length, complete: false,
      })
    } finally { log.mockRestore() }
    expect(text()).toBe(released)
  })

  it('retains only the released prefix when content never closed', async () => {
    const { stream, text } = fixture()
    await stream.consume(start())
    await stream.consume(tool(JSON.stringify({ content: prose }).slice(0, -2)))
    const failure = await stream.consume(more('\n')).catch(error => error)
    expect(failure).toBeInstanceOf(ProviderVisiblePartialRecoveryError)
    expect(failure.complete).toBe(false)
    expect(failure.partialText).toBe(text())
  })

  it('does not turn a source refusal after visible text into a persistable parser recovery', async () => {
    const { stream, text, beforeRelease } = fixture(undefined, true)
    await stream.consume(start())
    await stream.consume({ type: 'content', text: 'KIND: answer\n' + prose })
    expect(text().length).toBeGreaterThan(0)
    beforeRelease.mockRejectedValueOnce(new Error('SOURCE_REVOKED'))
    const failure = await stream.consume({ type: 'content', text: 'Weitere öffentliche Antwort mit weiterem sichtbarem Inhalt. ' }).catch(error => error)
    expect(failure).toBeInstanceOf(ProviderVisiblePartialError)
    expect(failure).not.toBeInstanceOf(ProviderVisiblePartialRecoveryError)
  })
})


describe('provider control tag stream boundary', () => {
  it('holds split DSML headers until the shared presenter can remove the completed tag', async () => {
    const filter = (text: string) => sanitizeAssistantPresentationText(text).responseText
    const { stream, text } = fixture(filter)
    const content = prose + '</｜｜DSML｜｜ parameter name="content" extra="transport only">' +
      'Danach bleiben **21 Treffer** und alle Quellen unverändert erhalten. '
    const payload = { content }
    await stream.consume(start())
    await stream.consume(tool(''))
    for (const character of JSON.stringify(payload)) {
      await stream.consume(more(character))
      expect(text()).not.toMatch(/[|｜]|DSML|transport only/u)
    }
    expect(filter(content).startsWith(text())).toBe(true)
    expect(text()).toContain('21 Treffer')
    expect(() => stream.assertComplete(complete(payload))).not.toThrow()
  })
})

describe('memory write in final batch', () => {
  const memoryContent = 'Sichtbarer Antworttext mit unveraendertem Inhalt und sichtbarem Anfang. '

  async function releasedStream() {
    const published: Array<{ streamId: string; offset: number; content: string }> = []
    const stream = new ChatReplyStream({
      wrapperToolName: [],
      streamIdPrefix: 'run',
      filterText: text => text,
      beforeRelease: async () => undefined,
      release: async delta => { published.push(delta); return true },
    })
    await stream.consume({ type: 'start', attemptId: 'memory-write-test' })
    await stream.consume({
      type: 'tool_call', index: 0, id: 'final', name: 'chat_message_create',
      arguments: JSON.stringify({ content: memoryContent }),
    })
    return { stream, published }
  }

  it('accepts the mixed final batch after the visible reply was released', async () => {
    const { stream } = await releasedStream()
    await stream.consumeProviderDelta({
      type: 'tool_call', index: 1, id: 'remember', name: 'knowledge_remember',
      arguments: JSON.stringify({ statement: 'Merk-Satz fuer den Batch.' }),
    })
    const replyCall = { id: 'final', name: 'chat_message_create', arguments: { content: memoryContent } }
    const rememberCall = { id: 'remember', name: 'knowledge_remember', arguments: { statement: 'Merk-Satz fuer den Batch.' } }
    expect(() => stream.assertComplete([replyCall, rememberCall], false)).not.toThrow()
  })

  it('keeps a failing knowledge_remember visible instead of refusing the whole batch', async () => {
    const { stream } = await releasedStream()
    await stream.consumeProviderDelta({
      type: 'tool_call', index: 1, id: 'remember', name: 'knowledge_remember',
      arguments: JSON.stringify({ statement: 'Merk-Satz fuer den Batch.' }),
    })
    const replyCall = { id: 'final', name: 'chat_message_create', arguments: { content: memoryContent } }
    const failingRemember = { id: 'remember', name: 'knowledge_remember',
      arguments: { statement: 'Merk-Satz fuer den Batch.' },
      validationError: { code: 'EXECUTION_ERROR', message: 'Synthetic memory write failure.' } }
    expect(() => stream.assertComplete([replyCall, failingRemember], false)).not.toThrow()
  })

  it('still refuses a non-memory second tool call after release', async () => {
    const { stream } = await releasedStream()
    await expect(stream.consumeProviderDelta({
      type: 'tool_call', index: 1, id: 'other', name: 'workspace_read',
      arguments: '{}',
    })).resolves.toBe(false)
  })
})
