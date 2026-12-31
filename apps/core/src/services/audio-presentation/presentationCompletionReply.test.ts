import { describe, expect, it } from 'vitest'
import { buildPresentationCompletionFacts, measuredPresentationFactsLine, removePresentationReplyInternalIds, verifyPresentationCompletionReply,
  checkPresentationCompletionCounts, type PresentationFactMentions } from './presentationCompletionReply'

const data = { job_id: 'job', status: 'done', actual_content_slide_count: 3, title_slide_count: 1,
  actual_slide_count: 4, requested_content_slide_count: 3, condensed_content: [], incomplete: [],
  warnings: [], outputs_requested: ['pdf', 'pptx'], artifact: { title: 'Deck' }, render: { state: 'ready' } }
const facts = buildPresentationCompletionFacts(data)
const body = 'Requested: 3; Content: 3; Cover: 1; Total: 4. PDF created; PPTX created.'
const mentions: PresentationFactMentions = { job_id: 'job', counts: {
  requested_content: { label: 'Requested', span: 'Requested: 3' }, content: { label: 'Content', span: 'Content: 3' },
  cover: { label: 'Cover', span: 'Cover: 1' }, total: { label: 'Total', span: 'Total: 4' } }, disclosures: [],
  outputs: [{ format: 'pdf', state: 'ready', state_word: 'created', span: 'PDF created' },
    { format: 'pptx', state: 'ready', state_word: 'created', span: 'PPTX created' }], claims: [] }
const copy = (): PresentationFactMentions => JSON.parse(JSON.stringify(mentions))

describe('mechanical model-authored presentation fact verification', () => {
  it.each([null, undefined, 0])('refuses a model-marked requested N claim when requested count is %s', requested => {
    const absent = buildPresentationCompletionFacts({ ...data, requested_content_slide_count: requested })
    expect(absent.counts.requested_content).toBeNull()
    expect(verifyPresentationCompletionReply(body, [absent], [mentions]).join(' ')).toContain('no requested content count')
    expect(checkPresentationCompletionCounts(body, [absent], [mentions]).issues).toContainEqual(
      expect.objectContaining({ kind: 'requested_content', expected: null, reason: 'absent_request' }))
    expect(measuredPresentationFactsLine([absent], body, [mentions])).toBe('')
    const annotation = copy(); delete annotation.counts.requested_content
    expect(verifyPresentationCompletionReply(body.replace('Requested: 3; ', ''), [absent], [annotation])).toEqual([])
  })

  it('refuses absent requests using a model-owned label even when the optional span is stale', () => {
    const absent = buildPresentationCompletionFacts({ ...data, requested_content_slide_count: null })
    const annotation = copy(); annotation.counts.requested_content = { label: '希望', span: 'stale' }
    expect(verifyPresentationCompletionReply(body.replace('Requested: 3', '希望:３'), [absent], [annotation]).join(' '))
      .toContain('no requested content count')
  })

  it('checks only exact run-issued IDs and protects original-source literal names', () => {
    const guarded = buildPresentationCompletionFacts({ ...data, id_label_provenance: {
      issued_ids: ['N9', 'D4', 'S12'], source_literal_ids: ['D4'] } })
    const text = body + ' Action (N9). Product D4: source name. Reference S12. N90 and X9 remain.'
    expect(guarded.id_labels.complete).toBe(true)
    expect(verifyPresentationCompletionReply(text, [guarded], [mentions]).join(' ')).toContain('Internal issued ID N9')
    const cleaned = removePresentationReplyInternalIds(text, [guarded])
    expect(cleaned).not.toContain('(N9)')
    expect(cleaned).not.toContain('S12')
    expect(cleaned).toContain('Product D4: source name')
    expect(cleaned).toContain('N90 and X9 remain')
  })

  it('marks legacy uncovered-only authority as incomplete and preserves recorded source literals', () => {
    const legacy = buildPresentationCompletionFacts({ ...data, uncovered_fact_ids: ['N9', 'D4'], warnings: [
      { code: 'SOURCE_LITERAL_ID_LABEL', message: 'Original cited source token: D4.' }] })
    expect(legacy.id_labels).toEqual({ issued_ids: ['N9', 'D4'], source_literal_ids: ['D4'], complete: false })
    expect(removePresentationReplyInternalIds('Action (N9); source D4; unrelated N1.', [legacy]))
      .toBe('Action ; source D4; unrelated N1.')
  })
  it('accepts exact model spans without composing an answer', () => {
    expect(verifyPresentationCompletionReply(body, [facts], [mentions])).toEqual([])
  })

  it.each([
    ['French', 'Demandé: 3; Contenu: 3; Couverture: 1; Total: 4. PDF créé; PPTX créé.',
      ['Demandé', 'Contenu', 'Couverture', 'Total'], ['3', '3', '1', '4'], 'créé'],
    ['Japanese', '希望:３; 内容:３; 表紙:１; 総数:４。 PDF生成済み; PPTX生成済み。',
      ['希望', '内容', '表紙', '総数'], ['３', '３', '１', '４'], '生成済み'],
    ['Arabic', 'المطلوب:٣; المحتوى:٣; الغلاف:١; الإجمالي:٤. PDF جاهز; PPTX جاهز.',
      ['المطلوب', 'المحتوى', 'الغلاف', 'الإجمالي'], ['٣', '٣', '١', '٤'], 'جاهز'],
  ])('verifies %s labels and Unicode decimal digits with no locale dictionary', (_name, text, labels, digits, stateWord) => {
    const kinds = ['requested_content', 'content', 'cover', 'total'] as const
    const annotation = copy()
    annotation.counts = Object.fromEntries(kinds.map((kind, index) => [kind,
      { label: labels[index], span: `${labels[index]}:${digits[index]}` }]))
    // The French prose uses a space after the colon; copy the literal model-written spans.
    if (_name === 'French') for (const kind of kinds) annotation.counts[kind]!.span = annotation.counts[kind]!.span.replace(':', ': ')
    annotation.outputs = ['pdf', 'pptx'].map(format => ({ format, state: 'ready', state_word: stateWord,
      span: _name === 'Japanese' ? `${format.toUpperCase()}${stateWord}` : `${format.toUpperCase()} ${stateWord}` }))
    expect(verifyPresentationCompletionReply(text, [facts], [annotation])).toEqual([])
  })

  it('accepts a digit before its count label and Markdown separators', () => {
    const text = '3 requested; 3 content; 1 cover; 4 total. PDF created; PPTX created.'
    const annotation = copy()
    for (const kind of ['requested_content', 'content', 'cover', 'total'] as const) {
      const label = kind === 'requested_content' ? 'requested' : kind
      annotation.counts[kind] = { label, span: `${facts.counts[kind]} ${label}` }
    }
    expect(verifyPresentationCompletionReply(text, [facts], [annotation])).toEqual([])
    const markdown = copy(); markdown.counts.content!.span = '**Content:** 3'
    expect(verifyPresentationCompletionReply(body.replace('Content: 3', '**Content:** 3'), [facts], [markdown])).toEqual([])
  })

  it('rejects numeric contradictions but never rejects correct text for absent annotations', () => {
    expect(verifyPresentationCompletionReply(body, [facts], undefined)).toEqual([])
    expect(checkPresentationCompletionCounts(body, [facts], { malformed: true }).unverified).toHaveLength(4)
    const missing = copy(); delete missing.counts.cover
    expect(verifyPresentationCompletionReply(body, [facts], [missing])).toEqual([])
    const wrong = copy(); wrong.counts.content!.span = 'Content: 999'
    expect(verifyPresentationCompletionReply(body.replace('Content: 3', 'Content: 999'), [facts], [wrong]).join(' ')).toContain('content=3')
    const omitted = copy(); omitted.counts.content!.span = 'Content: unknown'
    expect(verifyPresentationCompletionReply(body.replace('Content: 3', 'Content: unknown'), [facts], [omitted]).join(' ')).toContain('Content')
  })

  it('uses the marked numeric phrase without classifying other future or source occurrences', () => {
    expect(verifyPresentationCompletionReply(`${body} Content: 999.`, [facts], [mentions])).toEqual([])
    expect(verifyPresentationCompletionReply(`${body} Content: unavailable.`, [facts], [mentions])).toEqual([])
    expect(verifyPresentationCompletionReply(body.replace('Content: 3', 'Content: 3.5'), [facts], [mentions]).join(' ')).toContain('content=3')
  })

  it.each(['1.5', '1,5', '1/5', '1½', '١٫٥'])('does not accept fractional Cover:%s as integer one', value => {
    const annotation = copy(); annotation.counts.cover!.span = `Cover: ${value[0]}`
    expect(verifyPresentationCompletionReply(body.replace('Cover: 1', `Cover: ${value}`), [facts], [annotation]).join(' '))
      .toContain('cover=1')
    expect(verifyPresentationCompletionReply(body.replace('Cover: 1;', 'Cover: 1.;'), [facts], [mentions])).toEqual([])
  })

  it('compares requested and delivered counts independently, with distinct labels on deviation', () => {
    const deviated = buildPresentationCompletionFacts({ ...data, requested_content_slide_count: 5 })
    const annotation = copy(); annotation.counts.requested_content!.span = 'Requested: 5'
    expect(verifyPresentationCompletionReply(body.replace('Requested: 3', 'Requested: 5'), [deviated], [annotation])).toEqual([])
  })

  it('never invents legacy content/cover counts or subtracts a cover', () => {
    const legacy = buildPresentationCompletionFacts({ ...data, actual_content_slide_count: null, title_slide_count: null })
    const annotation = copy(); delete annotation.counts.content; delete annotation.counts.cover
    const text = 'Requested: 3; Total: 4. Final content and cover were not measured. PDF created; PPTX created.'
    expect(verifyPresentationCompletionReply(text, [legacy], [annotation])).toEqual([])
    expect(measuredPresentationFactsLine([legacy], 'Done.', undefined)).toBe('?+?=4')
  })

  it('retains all authoritative recorded rows without treating disclosure annotations as count contradictions', () => {
    const recorded = buildPresentationCompletionFacts({ ...data, requested_content_slide_count: null,
      condensed_content: ['Capacity detail'], incomplete: [{ code: 'PRESENTATION_FIELD_SHORTENED', message: 'Slide 2 body excerpt.' },
        { code: 'FACTS_NOT_IN_PRESENTATION', message: 'Six interviewees unverified.' }] })
    const annotation = copy(); delete annotation.counts.requested_content
    const text = body + ' Capacity was condensed. Slide 2 body was shortened. Six interviewees are unverified.'
    annotation.disclosures = [{ ref: 'condensed_content:0', span: 'Capacity was condensed.' },
      { ref: 'incomplete:0', span: 'Slide 2 body was shortened.' }, { ref: 'incomplete:1', span: 'Six interviewees are unverified.' }]
    expect(verifyPresentationCompletionReply(text, [recorded], [annotation])).toEqual([])
    annotation.disclosures.pop()
    expect(verifyPresentationCompletionReply(text, [recorded], [annotation])).toEqual([])
    annotation.disclosures[0]!.span = 'Text that is not in the model reply.'
    expect(verifyPresentationCompletionReply(text, [recorded], [annotation])).toEqual([])
    expect(recorded.disclosures).toHaveLength(3)
  })

  it('never mistakes a claim-kind annotation for an independently proven prose contradiction', () => {
    for (const kind of ['complete', 'nothing_condensed', 'nothing_shortened'] as const) {
      const annotation = copy(); annotation.claims = [{ kind, span: 'Everything was preserved.' }]
      expect(verifyPresentationCompletionReply(body + ' Everything was preserved.', [facts], [annotation])).toEqual([])
    }
    const annotation = copy(); annotation.claims = [{ kind: 'counts_unknown', span: 'Final counts are unknown.' }]
    expect(verifyPresentationCompletionReply(body + ' Final counts are unknown.', [facts], [annotation])).toEqual([])
  })

  it('retains measured format states without interpreting filename suffixes or annotation-only state defects', () => {
    const partial = buildPresentationCompletionFacts({ ...data, outputs_requested: ['pdf', 'pptx', 'png'], render: {
      state: 'partial', failed_formats: ['pptx', 'png'], output_states: [{ format: 'pdf', state: 'ready' },
        { format: 'pptx', state: 'failed' }, { format: 'png', state: 'pending' }] } })
    const annotation = copy(); annotation.outputs = [{ format: 'pdf', state: 'ready', state_word: 'created', span: 'PDF created' },
      { format: 'pptx', state: 'failed', state_word: 'failed', span: 'PPTX failed' },
      { format: 'png', state: 'pending', state_word: 'pending', span: 'PNG pending' }]
    const text = body.replace('PPTX created', 'PPTX failed') + ' PNG pending.'
    expect(verifyPresentationCompletionReply(text, [partial], [annotation])).toEqual([])
    annotation.outputs[1]!.state = 'ready'
    expect(verifyPresentationCompletionReply(text, [partial], [annotation])).toEqual([])
    expect(partial.outputs.map(output => output.state)).toEqual(['ready', 'failed', 'pending'])
    expect(verifyPresentationCompletionReply(body + ' Source source.pdf.', [facts], [mentions])).toEqual([])
  })

  it('ignores an opening-only single-job reply_span and malformed unrelated annotation fields', () => {
    const annotation = { ...copy(), reply_span: 'Done.', claims: 'malformed', outputs: null, disclosures: 42 }
    expect(verifyPresentationCompletionReply('Done. ' + body, [facts], [annotation])).toEqual([])
  })

  it('accepts a model-marked line despite a stale phrase and nonadjacent label', () => {
    const annotation = copy(); annotation.counts.cover = { label: 'Cover', span: 'stale annotation' }
    expect(verifyPresentationCompletionReply(body.replace('Cover: 1', 'Cover slide amount: 1'), [facts], [annotation])).toEqual([])
  })

  it('accepts Unicode count digits directly beside Japanese words without a dictionary', () => {
    const text = '希望３枚、内容３枚、表紙１枚、合計４枚。'
    const annotation = copy()
    annotation.counts = { requested_content: { label: '希望', span: '希望３枚' }, content: { label: '内容', span: '内容３枚' },
      cover: { label: '表紙', span: '表紙１枚' }, total: { label: '合計', span: '合計４枚' } }
    expect(verifyPresentationCompletionReply(text, [facts], [annotation])).toEqual([])
  })

  it('corrects an actual digit omission in a visible model-marked count phrase only', () => {
    const annotation = copy(); annotation.counts.cover!.span = 'Cover: unavailable'
    const text = body.replace('Cover: 1', 'Cover: unavailable')
    expect(measuredPresentationFactsLine([facts], text, [annotation])).toBe('Cover=1')
  })

  it('attaches only contradicted model-owned labels and never dumps recorded rows', () => {
    const annotation = copy(); annotation.counts.cover!.span = 'Cover: 99'
    const text = body.replace('Cover: 1', 'Cover: 99')
    expect(measuredPresentationFactsLine([facts], text, [annotation])).toBe('Cover=1')
    expect(measuredPresentationFactsLine([facts], body, { malformed: 'annotation' })).toBe('')
    expect(measuredPresentationFactsLine([facts], body, [mentions])).toBe('')
  })

  it('attaches the authorized symbol equation only for no-count-at-all replies', () => {
    const deviated = buildPresentationCompletionFacts({ ...data, requested_content_slide_count: 5 })
    expect(measuredPresentationFactsLine([deviated], 'Done.', undefined)).toBe('5→3+1=4')
    expect(measuredPresentationFactsLine([deviated], 'Source figure 99.', undefined)).toBe('')
  })

  it('bounds the plain correction line without inventing translated labels', () => {
    const annotation = copy()
    const label = 'The model-written cover label '.repeat(20)
    annotation.counts.cover = { label, span: label + ': 99' }
    const text = body.replace('Cover: 1', label + ': 99')
    const line = measuredPresentationFactsLine([facts], text, [annotation])
    expect(line.length).toBeLessThanOrEqual(160)
    expect(line).toMatch(/…=1$/u)
    expect(line).not.toMatch(/Measured|recorded|\{|code/u)
  })

  it('scopes identical count words to separate model-authored passages for multiple jobs', () => {
    const second = buildPresentationCompletionFacts({ ...data, job_id: 'second', actual_content_slide_count: 5, actual_slide_count: 6 })
    const secondBody = body.replace('Content: 3', 'Content: 5').replace('Total: 4', 'Total: 6')
    const firstMention = { ...copy(), reply_span: body }
    const secondMention = { ...copy(), job_id: 'second', reply_span: secondBody }
    secondMention.counts.content!.span = 'Content: 5'; secondMention.counts.total!.span = 'Total: 6'
    expect(verifyPresentationCompletionReply(body + '\n\n' + secondBody, [facts, second], [firstMention, secondMention])).toEqual([])
  })

  it('uses only symbols for no-count replies while preserving failed/no-artifact states internally', () => {
    const failed = buildPresentationCompletionFacts({ ...data, status: 'failed', artifact: null, render: null,
      actual_content_slide_count: null, title_slide_count: null, actual_slide_count: null, condensed_content: null,
      error: { message: 'No valid deck exists.' } })
    expect(failed.outputs.map(output => output.state)).toEqual(['not_created', 'not_created'])
    const line = measuredPresentationFactsLine([failed], 'Failed.', undefined)
    expect(line).toBe('?+?=?')
    expect(line.length).toBeLessThanOrEqual(160)
    expect(line).not.toContain('job')
  })

  it('keeps both render reason and error and preserves sole field/item data without internal IDs', () => {
    const recorded = buildPresentationCompletionFacts({ ...data, render: { state: 'unavailable',
      reason: 'The observation was unavailable.', error: { message: 'The renderer failed.' } },
      incomplete: [{ code: 'FACTS_NOT_IN_PRESENTATION', message: '', details: {
        items: [{ id: 'D1', text: 'Six interviewees' }], slide: 2, field: 'body' } }] })
    expect(recorded.disclosures.find(row => row.ref === 'render_limitation')!.data).toEqual({
      reason: 'The observation was unavailable.', error: { message: 'The renderer failed.' } })
    expect(JSON.stringify(recorded.disclosures)).toContain('Six interviewees')
    expect(measuredPresentationFactsLine([recorded], body, mentions)).toBe('')
  })
})
