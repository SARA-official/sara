import { EVIDENCE_RESEARCH_CAPABILITY_ID, EVIDENCE_RESEARCH_CAPABILITY_VERSION } from '../workplanner/EvidenceResearchPlanBuilder'
import { describe, expect, it } from 'vitest'
import { CHAT_READ_BUNDLE_REPEAT_REFUSAL, chatReadBundleAssetSelector, dispatchChatReadBundle, chatReadBundleTargetsGrounded, currentChatResearchRequest, withChatReadBundleRuntime, chatReadScopeQuestions, chatReadScopeFromJudgment, buildChatReadBundle, chatReadBundleIntentSchema, followChatReadBundleDependencies, chatReadBundleFollowupRefusal, chatReadBundleReadAttempted, chatReadBundleKnowledgeSelector, chatReadBundlePageSelector, chatReadBundleSelector, issuedChatReadBundlePages, hasReusableChatBriefing, chatBriefingCalendarCountScope } from './ChatReadBundle'
import { canonicalAgentToolSchemas, workspaceReadBatchSchema } from '../ai-employees/canonical/tools/schemas'

describe('data.query in the existing bundle duplicate fence', () => {
  const contact = { operation: 'data.query', entity: 'contact', domain: 'contact',
    filter: [{ field: 'name', comparison: 'text', value: 'Nora Sonntag' }], page: { size: 10 } }
  const policy = { tool: 'workspace_read', readDomains: new Set(['contact']),
    declaredMissingDomains: new Set<string>(), finalMain: false, readSelectors: new Set<string>() }

  it('admits the valid live contact query without a native read_mode, then refuses its repeated scope', () => {
    const selector = chatReadBundleSelector(contact)
    expect(selector).not.toBeNull()
    for (const finalMain of [false, true]) {
      expect(chatReadBundleFollowupRefusal({ ...policy, finalMain, payload: contact })).toBeNull()
      expect(chatReadBundleFollowupRefusal({ ...policy, finalMain, payload: contact,
        readSelectors: new Set([selector!]) })).not.toBeNull()
    }
    expect(chatReadBundleSelector({ ...contact, page: { size: 100 } })).toBe(selector)
    expect(chatReadBundleSelector({ ...contact, filter: [{ field: 'name', comparison: 'text', value: 'Another person' }] })).not.toBe(selector)
    expect(chatReadBundleFollowupRefusal({ ...policy, briefingOnly: true, payload: contact })).not.toBeNull()
  })

  it.each([['document', 'document'], ['email', 'email'], ['event', 'calendar'], ['task', 'task']])(
    'uses the existing validated %s query contract for its %s scope', (entity, domain) => {
      expect(chatReadBundleSelector({ operation: 'data.query', entity, domain })).not.toBeNull()
      expect(chatReadBundleSelector({ operation: 'data.query', entity, domain: 'forged' })).toBeNull()
    })

  it('keeps malformed or forged query envelopes out of selector admission', () => {
    for (const payload of [{ ...contact, domain: 'email' }, { ...contact, entity: 'knowledge' },
      { ...contact, page: { size: 0 } }, { ...contact, filter: 'name' }, { ...contact, read_mode: 'list' }]) {
      expect(chatReadBundleSelector(payload)).toBeNull()
    }
  })

  it('admits only the exact query page issued by a successful settled reader result', () => {
    const payload = { operation: 'data.query', entity: 'task', domain: 'task',
      filter: [{ field: 'due', comparison: 'lt', value: '2026-11-07T00:00:00Z' }], page: { size: 25 } }
    const result = { status: 'partial', coverage: { has_more: true }, next: { cursor: 'server-issued' }, records: [] }
    const entry = { tool: 'workspace_read', payload, status: 'success' as const, result: JSON.stringify(result) }
    const pages = issuedChatReadBundlePages([entry])
    expect(pages).toHaveLength(1)
    expect(pages[0]).toEqual({ ...payload, page: 'next' })
    expect(JSON.stringify(pages)).not.toContain('server-issued')
    const issuedPageSelectors = new Set(pages.map(page => chatReadBundlePageSelector(page)!))
    const readSelectors = new Set([chatReadBundleSelector(payload)!])
    expect(chatReadBundleFollowupRefusal({ ...policy, finalMain: true, readSelectors, issuedPageSelectors, payload: pages[0]! })).toBeNull()
    for (const changed of [{ ...payload, page: { size: 25, cursor: 'unissued' } },
      { ...pages[0], page: { size: 50, cursor: 'server-issued' } },
      { ...payload, page: { size: 25, cursor: 'other-position' } }]) {
      expect(chatReadBundleFollowupRefusal({ ...policy, finalMain: true, readSelectors, issuedPageSelectors, payload: changed })).not.toBeNull()
    }
    expect(chatReadBundleFollowupRefusal({ ...policy, finalMain: true,
      readSelectors, issuedPageSelectors: new Set(), payload: pages[0]! })).not.toBeNull()
    for (const changed of [{ ...entry, status: 'error' as const },
      { ...entry, result: JSON.stringify({ ...result, status: 'refused' }) },
      { ...entry, result: JSON.stringify({ ...result, coverage: { has_more: false } }) },
      { ...entry, result: JSON.stringify({ records: [result] }) }]) {
      expect(issuedChatReadBundlePages([changed])).toEqual([])
    }
  })
})

describe('Understanding-owned workspace read bundle', () => {
  it('5.62 helper binds the confirmed open-work scope to only this run and clears other scopes', () => {
    const run = {}, otherRun = {}, runtime = { chatThreadId: 'current-thread' }
    expect(withChatReadBundleRuntime(run, runtime)).toBe(runtime)
    buildChatReadBundle({ purpose: 'open_work', targets: [{ kind: 'person', name: 'Guest' }] },
      'What is open with Guest?', { run, threadId: 'current-thread' })
    expect(withChatReadBundleRuntime(run, runtime)).toEqual({ ...runtime, openWorkChatThreadId: 'current-thread' })
    expect(withChatReadBundleRuntime(otherRun, runtime)).toBe(runtime)
    buildChatReadBundle({ purpose: 'person', targets: [{ kind: 'person', name: 'Guest' }] },
      'Tell me about Guest.', { run, threadId: 'current-thread' })
    expect(withChatReadBundleRuntime(run, runtime)).toBe(runtime)
    buildChatReadBundle({ purpose: 'open_work', targets: [{ kind: 'person', name: 'Guest' }] },
      'What is open with Guest?', { run, threadId: 'current-thread' })
    buildChatReadBundle(null, 'What is open?', { run, threadId: 'current-thread' })
    expect(withChatReadBundleRuntime(run, runtime)).toBe(runtime)
  })
  it('counts distinct period and fringe calendar rows from a trusted full briefing receipt', () => {
    const view = { format: 'sara.lagebild.model-view.v1', from_day: '2026-10-27',
      through_day: '2026-11-03', fringe_day: '2026-11-04', sections: [{ section: 'calendar', data: {
        items: { columns: ['title', 'days'], rows: [
          ['one', ['2026-10-27']], ['two', ['2026-11-02', '2026-11-04']], ['fringe', ['2026-11-04']],
        ] },
      } }] }
    const request = { domain: 'lagebild', read_mode: 'overview' }
    const single = [{ role: 'user', content: JSON.stringify({ type: 'tool_result', tool: 'workspace_read',
      status: 'success', payload: request, result: JSON.stringify({ result: { records: [view] } }) }) }]
    expect(chatBriefingCalendarCountScope(single)).toEqual({ status: 'known',
      from_day: '2026-10-27', through_day: '2026-11-03', fringe_day: '2026-11-04',
      requested_window_distinct_entries: 2, fringe_only_distinct_entries: 1 })

    const batchRequest = { reads: [request, { domain: 'task', read_mode: 'list' }] }
    const batch = [{ role: 'user', content: JSON.stringify({ type: 'tool_result', tool: 'workspace_read',
      status: 'success', payload: batchRequest, result: JSON.stringify({ reads: [
        { payload: request, status: 'success', result: { result: { records: [view] } } },
      ] }) }) }]
    expect(chatBriefingCalendarCountScope(batch)).toEqual({ status: 'known',
      from_day: '2026-10-27', through_day: '2026-11-03', fringe_day: '2026-11-04',
      requested_window_distinct_entries: 2, fringe_only_distinct_entries: 1 })

    const capturedShape = [{ role: 'user', content: JSON.stringify({ type: 'tool_result', tool: 'workspace_read',
      status: 'success', payload: { reads: [request] }, result: JSON.stringify({ reads: [
        { payload: request, result: { broker_run_id: 'run', result: { status: 'success', records: [view] } } },
      ] }) }) }]
    expect(chatBriefingCalendarCountScope(capturedShape)).toEqual({ status: 'known',
      from_day: '2026-10-27', through_day: '2026-11-03', fringe_day: '2026-11-04',
      requested_window_distinct_entries: 2, fringe_only_distinct_entries: 1 })
  })

  it('does not count failed, unbound, prose, or ambiguous calendar receipts', () => {
    const view = { format: 'sara.lagebild.model-view.v1', from_day: '2026-10-27',
      through_day: '2026-11-03', fringe_day: '2026-11-04', sections: [{ section: 'calendar', data: {
        items: { columns: ['days'], rows: [['not-a-day']] },
      } }] }
    const request = { domain: 'lagebild', read_mode: 'overview' }
    const carrier = (payload: unknown, status = 'success') => [{ role: 'user', content: JSON.stringify({
      type: 'tool_result', tool: 'workspace_read', status, payload,
      result: JSON.stringify({ result: { records: [view] } }),
    }) }]
    expect(chatBriefingCalendarCountScope(carrier(request, 'error'))).toBeUndefined()
    const unboundBatch = [{ role: 'user', content: JSON.stringify({ type: 'tool_result', tool: 'workspace_read',
      status: 'success', payload: { reads: [request] }, result: JSON.stringify({ reads: [
        { payload: { domain: 'calendar' }, status: 'success', result: { result: { records: [view] } } },
      ] }) }) }]
    expect(chatBriefingCalendarCountScope(unboundBatch)).toBeUndefined()
    expect(chatBriefingCalendarCountScope([{ role: 'user', content: '12 Termine stehen an.' }])).toBeUndefined()
    expect(chatBriefingCalendarCountScope(carrier(request))).toEqual({ status: 'unknown', reason: 'calendar_days_ambiguous' })
  })

  it('keeps the model-declared stored overview to one briefing read and its configured counts', () => {
    const question = 'Was steht diese Woche an?'
    const bundle = buildChatReadBundle({ purpose: 'briefing', targets: [] }, question)
    expect(bundle.reads).toHaveLength(1)
    expect(bundle.reads[0]).toMatchObject({ domain: 'lagebild', read_mode: 'overview', question })
    expect(bundle.reads[0]).not.toHaveProperty('section')
    expect(chatReadBundleIntentSchema.safeParse({ purpose: 'briefing', targets: [{ kind: 'person', name: 'Nora' }] }).success).toBe(false)
    for (const domain of ['task', 'calendar', 'lagebild']) {
      expect(chatReadBundleFollowupRefusal({ tool: 'workspace_read', payload: { domain },
        readDomains: new Set(['lagebild']), declaredMissingDomains: new Set([domain]),
        finalMain: false, briefingOnly: true })).not.toBeNull()
    }
    expect(chatReadBundleFollowupRefusal({ tool: 'chat_message_create', payload: {},
      readDomains: new Set(['lagebild']), declaredMissingDomains: new Set(),
      finalMain: false, briefingOnly: true })).toBeNull()
  })

  it('reuses only a successful full briefing carrier already authorized by the transcript owner', () => {
    const leaf = { tool: 'workspace_read', status: 'success', payload: { domain: 'lagebild', read_mode: 'overview' },
      result: JSON.stringify({ result: { records: [{ format: 'sara.lagebild.model-view.v1', counts: { calendar: { visible_entries: 13 } } }] } }) }
    const carrier = (value: unknown, role = 'user') => [{ role, content: JSON.stringify(value) }]
    expect(hasReusableChatBriefing(carrier({ type: 'tool_results', tool_results: [leaf] }))).toBe(true)
    expect(hasReusableChatBriefing(carrier({ type: 'tool_result', ...leaf }))).toBe(true)
    for (const changed of [{ ...leaf, status: 'error' }, { ...leaf, payload: { domain: 'calendar' } },
      { ...leaf, payload: { domain: 'lagebild', section: 'calendar' } }, { ...leaf, result: 'opaque unavailable' }]) {
      expect(hasReusableChatBriefing(carrier({ type: 'tool_result', ...changed }))).toBe(false)
    }
    expect(hasReusableChatBriefing(carrier({ type: 'tool_result', ...leaf }, 'assistant'))).toBe(false)
    expect(hasReusableChatBriefing([{ role: 'user', content: '13 Termine aus dem Briefing.' }])).toBe(false)
    expect(hasReusableChatBriefing([])).toBe(false)
    expect(chatReadBundleIntentSchema.safeParse({ purpose: 'briefing', reuse: true, targets: [] }).success).toBe(true)
    expect(chatReadBundleIntentSchema.safeParse({ purpose: 'person', reuse: true, targets: [{ kind: 'person', name: 'Nora' }] }).success).toBe(false)
  })

  it('plans person mail and calendar with existing exact selectors and keeps every domain reachable', () => {
    const question = 'Was ist bei Nora offen?'
    const bundle = buildChatReadBundle({ purpose: 'open_work', notes_requested: true, targets: [{ kind: 'person', name: 'Nora' }] }, question)
    expect(workspaceReadBatchSchema.safeParse(bundle).success).toBe(true)
    expect(bundle.reads).toEqual(expect.arrayContaining([
      expect.objectContaining({ domain: 'email', participants: [{ name: 'Nora', role: 'any' }] }),
      expect.objectContaining({ domain: 'calendar', filters: { participant_name: 'Nora' } }),
    ]))
    expect(bundle.reads.slice(0, 2).map(read => read.domain)).toEqual(['email', 'calendar'])
    expect(bundle.reads.find(read => read.domain === 'email')?.answer_contract).toBe('list')
    expect(new Set(bundle.reads.map(read => read.domain))).toEqual(new Set([
      'task', 'knowledge', 'board', 'lagebild', 'contact', 'email', 'calendar', 'company', 'note',
    ]))
    expect(bundle.reads).toEqual(expect.arrayContaining([
      expect.objectContaining({ domain: 'knowledge', read_mode: 'search', object_type: 'contact', name: 'Nora' }),
    ]))
    for (const read of bundle.reads) {
      expect(read.question).toBe(question)
      expect(read).not.toHaveProperty('count')
      expect(read).not.toHaveProperty('assignee')
      expect(read).not.toHaveProperty('time_range')
    }
  })

  it('preserves LKV and ASMÖ as separate topical mail and calendar selectors, without intersecting them', () => {
    const bundle = buildChatReadBundle({ purpose: 'document', targets: [
      { kind: 'topic', name: 'LKV' }, { kind: 'topic', name: 'ASMÖ' },
    ] }, 'Mache ein PDF mit allen Punkten zu LKV und ASMÖ die noch offen sind')
    expect(bundle.reads.filter(read => read.domain === 'email').map(read => read.topic_terms)).toEqual([['LKV'], ['ASMÖ']])
    expect(bundle.reads.filter(read => read.domain === 'calendar').map(read => read.query)).toEqual(['LKV', 'ASMÖ'])
    expect(bundle.reads.slice(0, 4).map(read => read.domain)).toEqual(['email', 'calendar', 'email', 'calendar'])
    expect(bundle.reads.filter(read => read.domain === 'task').map(read => read.task_filters)).toEqual([
      { query: 'LKV' }, { query: 'ASMÖ' },
    ])
    for (const read of bundle.reads.filter(read => read.domain === 'email')) {
      expect(read.answer_contract).toBe('research')
      expect(read.order_by).toBeUndefined() // existing ranked retrieval, never the newest mailbox page
    }
  })

  it('refuses absent or unsupported semantic scope rather than classifying question keywords', () => {
    expect(chatReadBundleIntentSchema.safeParse({ purpose: 'hello', targets: [] }).success).toBe(false)
    expect(() => buildChatReadBundle({ purpose: 'open_work', targets: [] }, 'Was ist bei Nora offen?')).toThrow()
    expect(() => buildChatReadBundle({ purpose: 'person', targets: [{ kind: 'person', name: 'Nora' }] }, '')).toThrow()
  })

  it('never silently truncates a name or drops a target that exceeds an existing selector contract', () => {
    expect(() => buildChatReadBundle({ purpose: 'document', targets: [
      { kind: 'topic', name: 'LKV' }, { kind: 'topic', name: 'x'.repeat(65) },
    ] }, 'Lies diese Themen')).toThrow()
  })
})

describe('bundle dependency closure', () => {
  const request = { domain: 'note', read_mode: 'search', query: 'LKV', question: 'Offene Punkte',
    answer_contract: 'list', status_message: 'Ich lese die Notizen.' }
  const ref = 'note:11111111-1111-4111-8111-111111111111'
  const search = { records: [{ ref, source_excerpt_is_full_body: false,
    full_text_read: { domain: 'note', read_mode: 'detail', record_ref: ref } }],
    read_adapter_meta: { query_shape: 'note.literal_search' } }
  const entry = (payload: any, body: any, status: 'success' | 'error' = 'success') => ({
    tool: 'workspace_read', payload, result: JSON.stringify({ result: body }), status })
  it('leaves every note-search detail selector to MAIN without changing the result', () => {
    const saved = JSON.stringify(search)
    expect(followChatReadBundleDependencies([entry(request, search)], false)).toEqual([])
    expect(followChatReadBundleDependencies([entry(request, search)], true)).toEqual([])
    expect(JSON.stringify(search)).toBe(saved)
    expect(search.records[0]!.full_text_read.record_ref).toBe(ref)
  })
  it('leaves advancing note body pages available without automatically draining them', () => {
    const detail = { domain: 'note', read_mode: 'detail', record_ref: ref,
      question: request.question, answer_contract: 'fact', status_message: 'Ich lese die Notiz.' }
    const body = { records: [{ ref, body_text: 'Erster Teil' }], read_adapter_meta: {
      query_shape: 'note.direct_lookup', source_refs: [ref], coverage: { has_more: true },
      continuation: { supported: true, token: 'signed-body-page' },
    } }
    const saved = JSON.stringify(body)
    expect(followChatReadBundleDependencies([entry(detail, body)], false)).toEqual([])
    expect(followChatReadBundleDependencies([entry(detail, body)], true)).toEqual([])
    expect(JSON.stringify(body)).toBe(saved)
    const page = issuedChatReadBundlePages([entry(detail, body)])[0]!
    expect(page).toEqual({ ...detail, page: 'next' })
    expect(JSON.stringify(page)).not.toContain('signed-body-page')
    const pageKey = chatReadBundlePageSelector(page)!
    const policy = { tool: 'workspace_read', readDomains: new Set(['note']), declaredMissingDomains: new Set<string>(),
      readSelectors: new Set<string>(), finalMain: true, issuedPageSelectors: new Set([pageKey]) }
    expect(chatReadBundleFollowupRefusal({ ...policy, payload: page })).toBeNull()
    for (const altered of [{ ...page, note_cursor: 'unissued' }]) {
      expect(chatReadBundleFollowupRefusal({ ...policy, payload: altered })).not.toBeNull()
    }
    expect(chatReadBundleFollowupRefusal({ ...policy, briefingOnly: true, payload: page })).not.toBeNull()
    for (const meta of [
      { ...body.read_adapter_meta, query_shape: 'note.literal_search' },
      { ...body.read_adapter_meta, source_refs: ['note:other'] },
      { ...body.read_adapter_meta, coverage: { has_more: false } },
      { ...body.read_adapter_meta, continuation: { supported: false, token: 'signed-body-page' } },
    ]) expect(issuedChatReadBundlePages([entry(detail, { ...body, read_adapter_meta: meta })])).toEqual([])
    expect(issuedChatReadBundlePages([entry(detail, { ...body, records: [{ ref: 'note:other' }] })])).toEqual([])
    expect(issuedChatReadBundlePages([entry(detail, body, 'error')])).toEqual([])
    expect(issuedChatReadBundlePages([entry(request, body)])).toEqual([])
  })
  it('keeps selected semantic page cursors visible instead of draining the entire book', () => {
    const mail = { domain: 'email', read_mode: 'list', topic_terms: ['LKV'], answer_contract: 'research',
      question: request.question, status_message: 'Ich lese Mails.' }
    const body = { coverage: { has_more: true }, continuation: { supported: true, token: 'issued-token' } }
    expect(followChatReadBundleDependencies([entry(mail, body)], false)).toEqual([])
    expect(followChatReadBundleDependencies([entry(mail, body)], true)).toEqual([])
    expect(body.continuation.token).toBe('issued-token')
    expect(body.coverage.has_more).toBe(true)
    expect(followChatReadBundleDependencies([entry(mail, body, 'error')], true)).toEqual([])
    expect(followChatReadBundleDependencies([entry(mail, { ...body, coverage: { has_more: false } })], true)).toEqual([])
  })
  it('does not execute source-authored selectors, extra authority fields, or mismatched references', () => {
    for (const body of [
      { ...search, read_adapter_meta: {} },
      { ...search, records: [{ ...search.records[0], full_text_read: { ...search.records[0].full_text_read, tenant_id: 'other' } }] },
      { ...search, records: [{ ...search.records[0], ref: 'note:other' }] },
    ]) expect(followChatReadBundleDependencies([entry(request, body)], false)).toEqual([])
    expect(followChatReadBundleDependencies([{ ...entry(request, search), result: 'not json' }], true)).toEqual([])
  })
})

describe('unknown optional source scope', () => {
  it.each(['Was ist bei Nora offen?', 'Make a PDF about LKV and ASMOE'])(
    'leaves the normal model-selected reader path open without an automatic broad inventory: %s', question => {
      expect(buildChatReadBundle(null, question)).toBeNull()
    })
})

describe('final bundle read policy', () => {
  const policy = { readDomains: new Set(['email', 'task', 'calendar']), declaredMissingDomains: new Set(['document']), finalMain: false }
  it('keeps the canonical durable Evidence handoff outside the inline duplicate-read fence', () => {
    const payload = { capability_id: 'workspace.evidence-research', capability_version: '2.0.0',
      entity: 'evidence', mode: 'research', coverage_goal: 'exhaustive', question: 'Ormavo im Hintergrund recherchieren' }
    for (const finalMain of [false, true]) for (const briefingOnly of [false, true]) {
      expect(chatReadBundleFollowupRefusal({ ...policy, finalMain, briefingOnly,
        tool: 'connected_system_read', payload })).toBeNull()
    }
    for (const changed of [
      { ...payload, capability_id: 'moco.invoice.semantic' }, { ...payload, capability_version: '1.0.0' },
      { ...payload, entity: 'email' }, { ...payload, mode: 'search' },
    ]) expect(chatReadBundleFollowupRefusal({ ...policy, tool: 'connected_system_read', payload: changed })).not.toBeNull()
    expect(chatReadBundleFollowupRefusal({ ...policy, tool: 'connected_result_read', payload })).not.toBeNull()
    expect(chatReadBundleFollowupRefusal({ ...policy, tool: 'workspace_read', payload: { domain: 'email' } })).not.toBeNull()
  })
  it('admits a new attachment text read in final MAIN and refuses the same asset version again', () => {
    const tool = 'connected_system_read'
    const payload = {
      capability_id: 'sara.asset.text.read', entity: 'asset', mode: 'read',
      asset_id: '10000000-0000-4000-8000-000000000001',
      asset_version_id: '20000000-0000-4000-8000-000000000001',
    }
    const selector = chatReadBundleAssetSelector(tool, payload)
    expect(selector).not.toBeNull()
    const finalPolicy = { ...policy, tool, finalMain: true, readSelectors: new Set<string>() }
    expect(chatReadBundleFollowupRefusal({ ...finalPolicy, payload })).toBeNull()
    finalPolicy.readSelectors.add(selector!)
    expect(chatReadBundleFollowupRefusal({ ...finalPolicy, payload: { ...payload, max_chars: 12000 } }))
      .toBe(CHAT_READ_BUNDLE_REPEAT_REFUSAL)
    expect(chatReadBundleFollowupRefusal({ ...finalPolicy, payload: {
      ...payload, asset_version_id: '20000000-0000-4000-8000-000000000002',
    } })).toBeNull()
    expect(chatReadBundleAssetSelector(tool, { ...payload, asset_version_id: undefined }))
      .toBe(chatReadBundleAssetSelector(tool, { ...payload, asset_version_id: null }))
    expect(chatReadBundleFollowupRefusal({ ...finalPolicy, briefingOnly: true, payload })).not.toBeNull()
    expect(chatReadBundleFollowupRefusal({ ...finalPolicy, payload: {
      ...payload, capability_id: 'sara.record.lookup',
    } })).toContain('Der Sammelabruf ist abgeschlossen')
  })
  it('permits a new knowledge profile/detail selector in either MAIN, never a repeated selector or a briefing escape', () => {
    const profile = { domain: 'knowledge', read_mode: 'search', object_type: 'contact', name: 'Nora', question: 'Was weiß ich über Nora?' }
    const scoped = { ...policy, readDomains: new Set(['knowledge']),
      knowledgeSelectors: new Set([chatReadBundleKnowledgeSelector(profile)!]) }
    expect(chatReadBundleFollowupRefusal({ ...scoped, tool: 'workspace_read', payload: { ...profile, status_message: 'Ich lese das Profil.' } })).not.toBeNull()
    const detail = { domain: 'knowledge', read_mode: 'object', object_type: 'contact', record_ref: 'contact:issued', question: profile.question }
    expect(chatReadBundleFollowupRefusal({ ...scoped, tool: 'workspace_read', payload: detail })).toBeNull()
    expect(chatReadBundleFollowupRefusal({ ...scoped, tool: 'workspace_read', payload: detail, finalMain: true })).toBeNull()
    scoped.knowledgeSelectors.add(chatReadBundleKnowledgeSelector(detail)!)
    expect(chatReadBundleFollowupRefusal({ ...scoped, tool: 'workspace_read', payload: detail, finalMain: true })).not.toBeNull()
    expect(chatReadBundleFollowupRefusal({ ...scoped, tool: 'workspace_read', payload: detail, briefingOnly: true })).not.toBeNull()
  })
  it.each(['Vera Quandt', 'Test Narin Blum'])('allows one new unnamed knowledge selector after a named NOT_FOUND for %s, including final MAIN', name => {
    const named = { domain: 'knowledge', read_mode: 'search', object_type: 'contact', name,
      question: `Was weiß ich über ${name}?` }
    const unnamed = { domain: 'knowledge', read_mode: 'search', question: named.question }
    const failedNamedRead = [{ tool: 'workspace_read', payload: named,
      result: JSON.stringify({ status: 'error', error_code: 'NOT_FOUND' }), status: 'error' as const }]
    expect(chatReadBundleReadAttempted(unnamed, failedNamedRead)).toBe(false)
    expect(chatReadBundleReadAttempted(named, failedNamedRead)).toBe(true)
    for (const finalMain of [false, true]) {
      const knowledgeSelectors = new Set([chatReadBundleKnowledgeSelector(named)!])
      const scoped = { ...policy, finalMain, knowledgeSelectors, tool: 'workspace_read',
        readDomains: new Set(['knowledge']), declaredMissingDomains: new Set<string>() }
      expect(chatReadBundleFollowupRefusal({ ...scoped, payload: named })).not.toBeNull()
      expect(chatReadBundleFollowupRefusal({ ...scoped, payload: unnamed })).toBeNull()
      knowledgeSelectors.add(chatReadBundleKnowledgeSelector(unnamed)!)
      expect(chatReadBundleFollowupRefusal({ ...scoped, payload: { ...unnamed,
        status_message: 'Ich prüfe das gespeicherte Wissen.', answer_contract: 'fact' } })).not.toBeNull()
      expect(chatReadBundleFollowupRefusal({ ...scoped, knowledgeSelectors: new Set(),
        briefingOnly: true, payload: unnamed })).not.toBeNull()
    }
  })
  it('allows one explicitly missing canonical domain, without granting any source rights', () => {
    expect(chatReadBundleFollowupRefusal({ ...policy, tool: 'workspace_read', payload: { domain: 'document', read_mode: 'enumeration' } })).toBeNull()
    expect(chatReadBundleFollowupRefusal({ ...policy, tool: 'artifact_create', payload: {} })).toBeNull()
    expect(chatReadBundleFollowupRefusal({ ...policy, tool: 'chat_message_create', payload: {} })).toBeNull()
  })
  it('refuses already read Mail/Task, undeclared domains, cursors and semantic Broker workarounds', () => {
    for (const payload of [{ domain: 'email', email_cursor: 'issued' }, { domain: 'task', task_cursor: 'issued' },
      { domain: 'note' }, { domain: 'document', document_cursor: 'issued' }]) {
      expect(chatReadBundleFollowupRefusal({ ...policy, tool: 'workspace_read', payload })).not.toBeNull()
    }
    expect(chatReadBundleFollowupRefusal({ ...policy, tool: 'workspace_read', payload: { domain: 'email' }, declaredMissingDomains: new Set(['email']) })).not.toBeNull()
    expect(chatReadBundleFollowupRefusal({ ...policy, tool: 'connected_system_read', payload: { entity: 'email' } })).not.toBeNull()
  })

  it('treats a null task cursor as absent while a populated cursor remains a continuation', () => {
    const unreadTask = { ...policy, readDomains: new Set(['email', 'calendar']),
      declaredMissingDomains: new Set(['task']), tool: 'workspace_read' as const }
    expect(chatReadBundleFollowupRefusal({ ...unreadTask,
      payload: { domain: 'task', task_cursor: null } })).toBeNull()
    expect(chatReadBundleFollowupRefusal({ ...unreadTask,
      payload: { domain: 'task', task_cursor: 'issued' } })).toContain('broker-managed')
  })

  it('identifies typed selector scope without presentation or count-window fields', () => {
    const base = { domain: 'email', read_mode: 'list', topic_terms: ['WMV NÖ'],
      date_range: { from: '2026-07-26', to: '2026-10-27' }, order_by: 'newest_first',
      question: 'Bericht zu WMV', status_message: 'Ich lese Mails.', answer_contract: 'research', count: 25 }
    const key = chatReadBundleSelector(base)!
    expect(key).toBeTruthy()
    expect(chatReadBundleSelector({ ...base, question: 'Andere Frage', status_message: 'Anderer Text',
      answer_contract: 'list', count: 50 })).toBe(key)
    expect(chatReadBundleSelector({ ...base, order_by: 'oldest_first' })).not.toBe(key)
    expect(chatReadBundleSelector({ ...base, date_range: { from: '2026-08-01', to: '2026-10-27' } })).not.toBe(key)
    expect(chatReadBundleSelector({ ...base, email_cursor: 'issued-page' })).toBe(key)
    expect(chatReadBundleSelector({ ...base, read_mode: undefined })).toBe(key)
    expect(chatReadBundleSelector({ domain: 'email' })).toBe(chatReadBundleSelector({ domain: 'email', read_mode: 'list' }))
    expect(chatReadBundleSelector({ domain: 'email', read_mode: null })).toBeNull()
    expect(chatReadBundleSelector({ read_mode: 'list' })).toBeNull()
    expect(chatReadBundleSelector({ domain: '', read_mode: 'list' })).toBeNull()
    expect(chatReadBundleSelector({ domain: 'email', read_mode: '  ' })).toBeNull()
  })

  it('permits only the four genuinely new WMV scopes despite already-read domains and MAIN2', () => {
    const question = 'Erstelle einen Bericht über die Zusammenarbeit mit WMV NÖ und Nora Sonntag in den letzten 3 Monaten.'
    const original = [
      { domain: 'email', read_mode: 'list', topic_terms: ['WMV NÖ'], answer_contract: 'research', question },
      { domain: 'email', read_mode: 'list', participants: [{ name: 'Nora Sonntag', role: 'any' }], answer_contract: 'list', question },
      { domain: 'calendar', read_mode: 'next', query: 'WMV NÖ', answer_contract: 'list', question },
      { domain: 'calendar', read_mode: 'next', filters: { participant_name: 'Nora Sonntag' }, answer_contract: 'list', question },
    ]
    const readSelectors = new Set(original.map(payload => chatReadBundleSelector(payload)!))
    const newScopes = [
      { domain: 'calendar', read_mode: 'range', query: 'WMV', time_range: { start: '2026-07-26T22:00:00Z', end: '2026-10-27T23:00:00Z' }, count: 50, question },
      { domain: 'calendar', read_mode: 'range', filters: { participant_name: 'Nora Sonntag' }, time_range: { start: '2026-07-26T22:00:00Z', end: '2026-10-27T23:00:00Z' }, count: 50, question },
      { domain: 'email', read_mode: 'list', topic_terms: ['WMV'], date_range: { from: '2026-07-26T22:00:00Z', to: '2026-10-27T06:00:00Z' }, order_by: 'newest_first', count: 50, answer_contract: 'research', question },
      { domain: 'email', read_mode: 'list', participants: [{ name: 'Nora Sonntag', role: 'sender' }], date_range: { from: '2026-07-26T22:00:00Z', to: '2026-10-27T06:00:00Z' }, order_by: 'newest_first', count: 50, answer_contract: 'list', question },
    ]
    for (const payload of newScopes) {
      expect(readSelectors.has(chatReadBundleSelector(payload)!)).toBe(false)
      expect(chatReadBundleFollowupRefusal({ ...policy, readDomains: new Set(['calendar', 'email']),
        declaredMissingDomains: new Set(), finalMain: true, readSelectors, tool: 'workspace_read', payload })).toBeNull()
    }
  })

  it('rejects repeated scopes, count-only/question-only variants, and unissued cursors', () => {
    const initial = { domain: 'email', read_mode: 'list', participants: [{ name: 'Nora Sonntag', role: 'any' }],
      question: 'Was ist bei Nora offen?', count: 25 }
    const readSelectors = new Set([chatReadBundleSelector(initial)!])
    for (const payload of [initial,
      { ...initial, count: 50 },
      { ...initial, question: 'Andere Frage' },
      { ...initial, answer_contract: 'research', status_message: 'Anderer Anzeigetext' },
    ]) {
      expect(chatReadBundleFollowupRefusal({ ...policy, readSelectors, tool: 'workspace_read', payload })).not.toBeNull()
    }
    const unissued = { ...initial, email_cursor: 'not-issued-here' }
    expect(chatReadBundleSelector(unissued)).not.toBeNull()
    expect(chatReadBundleFollowupRefusal({ ...policy, finalMain: true, readSelectors: new Set(),
      issuedPageSelectors: new Set(), tool: 'workspace_read', payload: unissued })).not.toBeNull()
  })

  it('keeps the briefing fence, knowledge selector novelty, and Broker handoff exception ahead of generic selectors', () => {
    const selector = { domain: 'calendar', read_mode: 'range', time_range: { start: '2026-10-01', end: '2026-10-31' } }
    const readSelectors = new Set<string>()
    expect(chatReadBundleFollowupRefusal({ ...policy, briefingOnly: true, readSelectors,
      tool: 'workspace_read', payload: selector })).not.toBeNull()

    const profile = { domain: 'knowledge', read_mode: 'search', object_type: 'contact', name: 'Nora' }
    const knowledgeSelectors = new Set([chatReadBundleKnowledgeSelector(profile)!])
    expect(chatReadBundleFollowupRefusal({ ...policy, finalMain: true, readSelectors, knowledgeSelectors,
      tool: 'workspace_read', payload: { ...profile, name: 'Nora Sonntag' } })).toBeNull()

    const evidence = { capability_id: 'workspace.evidence-research', capability_version: '2.0.0',
      entity: 'evidence', mode: 'research', question: 'WMV' }
    expect(chatReadBundleFollowupRefusal({ ...policy, finalMain: true, readSelectors,
      tool: 'connected_system_read', payload: evidence })).toBeNull()
    expect(chatReadBundleFollowupRefusal({ ...policy, finalMain: false, readSelectors,
      tool: 'connected_system_read', payload: { entity: 'email', mode: 'search' } })).not.toBeNull()
  })
  it('requires MAIN2 to deliver the real partial result instead of starting another read round', () => {
    expect(chatReadBundleFollowupRefusal({ ...policy, tool: 'workspace_read', payload: { domain: 'document' }, finalMain: true })).toContain('unvollständige Abdeckung')
  })

  it('admits only an exact source-issued email/task next page through the final-MAIN read fence', () => {
    const question = 'Erstelle einen Bericht über WMV NÖ.'
    const email = { domain: 'email', answer_contract: 'research', topic_terms: ['WMV NÖ'],
      read_mode: 'list', question, status_message: 'Ich lese die Mails.' }
    const task = { domain: 'task', answer_contract: 'list', read_mode: 'open_enumeration',
      question, status_message: 'Ich lese Aufgaben.' }
    const issued = (payload: Record<string, unknown>, cursor: string) => ({ tool: 'workspace_read', payload,
      status: 'success' as const, result: JSON.stringify({ status: 'success', read_adapter_meta: {
        coverage: { has_more: true }, continuation: { supported: true, token: cursor },
      } }) })
    const emailPage = issuedChatReadBundlePages([issued(email, 'email-next')])[0]!
    const taskPage = issuedChatReadBundlePages([issued(task, 'task-next')])[0]!
    const emailKey = chatReadBundlePageSelector(emailPage)!
    const taskKey = chatReadBundlePageSelector(taskPage)!
    expect(emailKey).toBeTruthy()
    expect(taskKey).toBeTruthy()
    expect(chatReadBundlePageSelector({ ...emailPage, question: 'different display question',
      status_message: 'Other display text', answer_contract: 'list' })).toBe(emailKey)
    expect(chatReadBundlePageSelector({ domain: 'email', read_mode: 'list' })).toBeNull()
    expect(chatReadBundlePageSelector({ domain: 'calendar', calendar_cursor: 'cursor' })).toBeNull()

    const finalPolicy = { ...policy, finalMain: true, issuedPageSelectors: new Set([emailKey, taskKey]) }
    expect(chatReadBundleFollowupRefusal({ ...finalPolicy, tool: 'workspace_read', payload: emailPage })).toBeNull()
    expect(chatReadBundleFollowupRefusal({ ...finalPolicy, tool: 'workspace_read', payload: taskPage })).toBeNull()
    expect(chatReadBundleFollowupRefusal({ ...finalPolicy, briefingOnly: true,
      tool: 'workspace_read', payload: emailPage })).not.toBeNull()
    expect(chatReadBundleFollowupRefusal({ ...finalPolicy, tool: 'workspace_read',
      payload: { ...emailPage, topic_terms: ['different'] } })).not.toBeNull()
    expect(chatReadBundleFollowupRefusal({ ...policy, finalMain: false, tool: 'workspace_read', payload: emailPage })).not.toBeNull()
    expect(chatReadBundleFollowupRefusal({ ...policy, finalMain: true, issuedPageSelectors: new Set(),
      tool: 'workspace_read', payload: emailPage })).not.toBeNull()
  })

  it('issues a page only from successful canonical coverage and continuation metadata', () => {
    const payload = { domain: 'email', answer_contract: 'research', topic_terms: ['WMV NÖ'],
      read_mode: 'list', question: 'Report on WMV', status_message: 'Reading mail.' }
    const result = (coverage: unknown, continuation: unknown) => JSON.stringify({ status: 'success',
      read_adapter_meta: { coverage, continuation } })
    const entry = (value: string, status: 'success' | 'error' = 'success', tool = 'workspace_read') => ({
      tool, payload, result: value, status,
    })
    const meta = { status: 'success', read_adapter_meta: { coverage: { has_more: true },
      continuation: { supported: true, token: 'next' } } }
    expect(issuedChatReadBundlePages([entry(result({ has_more: true }, { supported: true, token: 'next' }))])).toHaveLength(1)
    expect(issuedChatReadBundlePages([entry(JSON.stringify({ broker_run_id: 'run', result: meta }))])).toHaveLength(1)
    expect(issuedChatReadBundlePages([entry(JSON.stringify({ broker_run_id: 'run', result: JSON.stringify(meta) }))])).toHaveLength(1)
    for (const invalid of [
      entry(result({ has_more: false }, { supported: true, token: 'next' })),
      entry(result({ has_more: true }, { supported: false, token: 'next' })),
      entry(JSON.stringify({ paging_facts: { more_available: false }, read_adapter_meta: { coverage: { has_more: true } } })),
      entry(JSON.stringify({ status: 'error', read_adapter_meta: { coverage: { has_more: true }, continuation: { supported: true, token: 'next' } } })),
      entry(JSON.stringify({ status: 'error', result: meta })),
      entry(JSON.stringify({ status: 'refused', result: meta })),
      entry(JSON.stringify({ status: 'success', result: { status: 'error', read_adapter_meta: {
        coverage: { has_more: true }, continuation: { supported: true, token: 'next' },
      } } })),
      entry(result({ has_more: true }, { supported: true, token: 'next' }), 'error'),
      entry(result({ has_more: true }, { supported: true, token: 'next' }), 'success', 'connected_system_read'),
    ]) expect(issuedChatReadBundlePages([invalid])).toEqual([])
  })
})


describe('source-literal scope in the existing Jev call', () => {
  it('plans both topic filters even when Utility supplies no read_bundle', () => {
    const question = 'Mache ein PDF mit allen Punkten zu LKV und ASMÖ die noch offen sind'
    const answers = Object.fromEntries(Object.keys(chatReadScopeQuestions(question)).map(key => [key,
      { type: 'choice' as const, choice: 'none', confidence: 0.99 }]))
    for (const name of ['LKV', 'ASMÖ']) answers[`read_target_${question.indexOf(name)}`] = {
      type: 'choice', choice: 'topic', confidence: 0.99,
    }
    const scope = chatReadScopeFromJudgment(question, answers)!
    expect(scope.targets).toEqual([{ kind: 'topic', name: 'LKV' }, { kind: 'topic', name: 'ASMÖ' }])
    const reads = buildChatReadBundle(scope, question).reads
    expect(reads.filter(read => read.domain === 'task').map(read => read.task_filters)).toEqual([{ query: 'LKV' }, { query: 'ASMÖ' }])
    expect(reads.filter(read => read.domain === 'email').map(read => read.topic_terms)).toEqual([['LKV'], ['ASMÖ']])
    expect(reads.filter(read => read.domain === 'calendar').map(read => read.query)).toEqual(['LKV', 'ASMÖ'])
  })
  it('copies a compound person name literally and never creates a company affiliation', () => {
    const question = 'Was ist bei Nora Sonntag offen?'
    const answers = {
      [`read_target_${question.indexOf('Nora')}`]: { type: 'choice' as const, choice: 'person', confidence: 0.99 },
      [`read_target_${question.indexOf('Sonntag')}`]: { type: 'choice' as const, choice: 'person', confidence: 0.99 },
    }
    expect(chatReadScopeFromJudgment(question, answers)?.targets).toEqual([{ kind: 'person', name: 'Nora Sonntag', honorific_prefix: [], post_nominals: [], display_name: 'Nora Sonntag' }])
  })
  it('uses the supplied status range and leaves unspecified calendar bounds to MAIN', () => {
    const question = 'Was schrieb Nora Sonntag in den letzten zwei Wochen und wie ist der Stand?'
    const person = { type: 'choice' as const, choice: 'person', confidence: 0.99 }
    const answers = {
      [`read_target_${question.indexOf('Nora')}`]: person,
      [`read_target_${question.indexOf('Sonntag')}`]: person,
    }
    const calendar = { type: 'choice' as const, choice: 'person_status', confidence: 0.99 }
    const scope = chatReadScopeFromJudgment(question, { ...answers, read_calendar: calendar })!
    expect(scope).toMatchObject({ calendar_requested: true, person_calendar_status: true })

    const timeRange = { start: '2026-11-18T00:00:00+01:00', end: '2026-12-10T00:00:00+01:00' }
    for (const purpose of ['open_work', 'person'] as const) {
      const reads = buildChatReadBundle({ ...scope, purpose }, question).reads
      expect(reads).toEqual(expect.arrayContaining([
        expect.objectContaining({ domain: 'email', participants: [{ name: 'Nora Sonntag', role: 'any' }] }),
      ]))
      expect(reads.some(read => read.domain === 'calendar')).toBe(false)
      const bounded = buildChatReadBundle({ ...scope, purpose, calendar_time_range: timeRange }, question)
      expect(bounded.reads.filter(read => read.domain === 'calendar')).toEqual([
        expect.objectContaining({ read_mode: 'range', time_range: timeRange,
          filters: { participant_name: 'Nora Sonntag', include_cancelled: true } }),
      ])
    }

    const upcoming = chatReadScopeFromJudgment(question, { ...answers, read_calendar: { ...calendar, choice: 'requested' } })!
    expect(buildChatReadBundle(upcoming, question).reads).toEqual(expect.arrayContaining([
      expect.objectContaining({ domain: 'calendar', read_mode: 'next', filters: { participant_name: 'Nora Sonntag' } }),
    ]))
  })
  it('does not infer a workflow/name from Hallo, missing judgments, low confidence or invented categories', () => {
    expect(chatReadScopeFromJudgment('Hallo', {})).toBeUndefined()
    expect(chatReadScopeFromJudgment('ASMÖ', { read_target_0: { type: 'choice', choice: 'topic', confidence: 0.49 } })).toBeUndefined()
    expect(chatReadScopeFromJudgment('ASMÖ', { read_target_0: { type: 'choice', choice: 'invented_topic', confidence: 0.99 } })).toBeUndefined()
    expect(chatReadScopeFromJudgment('ASMÖ', { read_target_999: { type: 'choice', choice: 'topic', confidence: 0.99 } })).toBeUndefined()
  })
})

describe('1.4 stored Chat B question replay', () => {
  it.each([
    ['Neria Falken', 'Testdaten B05 Neria Falken T235612W1'],
    ['Silvan Eberst', 'Testdaten B05 Silvan Eberst T235938W2'],
    ['Maren Quell', 'Testdaten B05 Maren Quell T000257W3'],
  ])('reads prior chat knowledge for the unchanged fact question about %s alongside its contact profile', (name, fullName) => {
    const question = `Welches E-Mail-Marketing-Tool nutzt ${fullName}?`
    const bundle = buildChatReadBundle({ purpose:'fact',targets:[{kind:'person',name}] },question)
    const freeKnowledge = bundle.reads.filter(read => read.domain === 'knowledge' && !read.name && !read.object_type)
    expect(freeKnowledge).toHaveLength(1)
    expect(freeKnowledge[0]).toMatchObject({read_mode:'search',question,rank_question:true,answer_contract:'fact'})
    expect(bundle.reads).toHaveLength(4)
    expect(bundle.reads.find(read => read.domain === 'knowledge' && read.name)).toMatchObject({
      object_type:'contact',name,question,
    })
    expect(bundle.reads.some(read => read.domain === 'contact')).toBe(true)
    expect(bundle.reads.some(read => read.domain === 'email')).toBe(true)
    expect(bundle.reads.every(read => read.question === question)).toBe(true)
  })
})


describe('4.15 confirmed research enters the existing durable handoff', () => {
  const source = { tenantId: 'tenant', actorId: 'actor', threadId: 'thread', turnId: 'turn', sourceMessageId: 'message' }
  const question = 'Recherchiere alles zum ASMÖ Vereinssoftware Projekt. Alle Mails, Anhänge, Wissen, etc.'
  const verdict = { schema: 'sara.chat-research-request.v1', authority: 'chat.utility', status: 'checked', research_requested: true,
    tenant_id: source.tenantId, actor_id: source.actorId, thread_id: source.threadId, turn_id: source.turnId, source_message_id: source.sourceMessageId }
  const capability = { id: EVIDENCE_RESEARCH_CAPABILITY_ID, version: EVIDENCE_RESEARCH_CAPABILITY_VERSION, available: true,
    invocation: { tool: 'connected_system_read', capability_id: EVIDENCE_RESEARCH_CAPABILITY_ID, capability_version: EVIDENCE_RESEARCH_CAPABILITY_VERSION } }
  const input = () => ({ ...source, verdict, manifest: { capabilities: [capability] }, tools: [{ name: 'connected_system_read' }],
    messages: [{ id: source.sourceMessageId, role: 'user', content: question }] })
  it('discloses the checked request without inventing its question or exhaustive coverage', () => {
    const actual = currentChatResearchRequest(input())!
    expect(actual.arguments).toBeNull()
    expect(actual.message.selection_guidance).toContain('MAIN must compose its question from the research subject')
    expect(actual.message).toMatchObject({ semantic_judgment: verdict, capability_availability: true,
      capability_binding_matches: true, native_tool_available: true })
  })
  it.each(['tenant_id', 'actor_id', 'thread_id', 'turn_id', 'source_message_id', 'authority', 'schema'])(
    'refuses a verdict with mismatched %s', field => {
      expect(currentChatResearchRequest({ ...input(), verdict: { ...verdict, [field]: 'foreign' } })).toBeNull()
    })
  it.each([false, null])('does not turn research_requested=%s into research', research_requested => {
    expect(currentChatResearchRequest({ ...input(), verdict: { ...verdict, research_requested } })).toBeNull()
  })
  it.each(['pending', 'unavailable'])('does not act on a %s verdict', status => {
    expect(currentChatResearchRequest({ ...input(), verdict: { ...verdict, status } })).toBeNull()
  })
  it.each(['unavailable', 'wrong-version', 'wrong-binding', 'no-tool', 'no-source', 'assistant-source'])(
    'retains capability disclosure but does not dispatch when %s', variant => {
      const candidate = input()
      if (variant === 'unavailable') candidate.manifest.capabilities = [{ ...capability, available: false }]
      if (variant === 'wrong-version') candidate.manifest.capabilities = [{ ...capability, version: 'wrong' as typeof capability.version }]
      if (variant === 'wrong-binding') candidate.manifest.capabilities = [{ ...capability, invocation: { ...capability.invocation, capability_id: 'other' as typeof capability.id } }]
      if (variant === 'no-tool') candidate.tools = []
      if (variant === 'no-source') candidate.messages = []
      if (variant === 'assistant-source') candidate.messages[0]!.role = 'assistant'
      expect(currentChatResearchRequest(candidate)?.arguments).toBeNull()
      expect(currentChatResearchRequest(candidate)?.message.semantic_judgment).toEqual(verdict)
    })
  it('keeps language preferences in MAIN context instead of manufacturing a research payload', () => {
    for (const userLanguage of [{ primary_language: 'de', ui_locale: 'de' }, 'de']) {
      const request = currentChatResearchRequest({ ...input(), userLanguage: userLanguage as any })!
      expect(request.arguments).toBeNull()
      expect(request.message.semantic_judgment).toEqual(verdict)
    }
  })

})


describe('question-scoped correspondence bundle', () => {
  const intent = { purpose: 'person' as const, targets: [{ kind: 'person' as const, name: 'Ludolf Schallmoser' }] }
  const question = 'Find correspondence with Ludolf Schallmoser.'
  const emptyContact = { records: [], read_adapter_meta: { coverage: { has_more: false,
    predicate_exhausted: true, negative_claims_allowed: true } } }
  const entry = (payload: Record<string, unknown>, body: unknown, status: 'success' | 'error' = 'success') => ({
    tool: 'workspace_read', payload, result: JSON.stringify(body), status })
  it('keeps correspondence to email/contact; profiles stay on the explicit fact/overview paths', () => {
    const bundle = buildChatReadBundle(intent, question)
    expect(bundle.reads.map(read => read.domain)).toEqual(['email', 'contact'])
    expect(buildChatReadBundle({ ...intent, calendar_requested: true }, question).reads.map(read => read.domain))
      .toEqual(['email', 'contact', 'calendar'])
    expect(buildChatReadBundle({ ...intent, notes_requested: true }, question).reads.map(read => read.domain))
      .toEqual(['email', 'contact', 'note'])
    expect(dispatchChatReadBundle(bundle, 'wave').toolCalls).toHaveLength(1)
  })
  it('falls back only for an unresolved canonical participant, then reads notes only after mail/contact return zero', () => {
    const run = {}, bundle = buildChatReadBundle(intent, question, { run, threadId: 'owner-thread' })
    const error = { error_code: 'NOT_FOUND', message: 'EMAIL_FILTER_ZERO_EXAMINED: resolution_unresolved' }
    const first = [entry(bundle.reads[0]!, error, 'error'), entry(bundle.reads[1]!, emptyContact)]
    const fallback = followChatReadBundleDependencies(first, false, undefined, run)
    expect(fallback).toHaveLength(1)
    expect(fallback[0]).toMatchObject({ operation: 'data.query', entity: 'email', domain: 'email',
      filter: [{ field: 'text', comparison: 'text', value: 'Ludolf Schallmoser' }] })
    expect(dispatchChatReadBundle({ reads: fallback, status_message: 'Read selected source.' }, 'fallback').toolCalls)
      .toEqual([{ id: 'fallback/read/0', name: 'workspace_read', arguments: fallback[0] }])
    const zeroMail = { records: [], coverage: { has_more: false, absence_proven: true } }
    const notes = followChatReadBundleDependencies([entry(fallback[0]!, zeroMail)], false, undefined, run)
    expect(notes).toHaveLength(1)
    expect(notes[0]).toMatchObject({ domain: 'note', query: 'Ludolf Schallmoser', question })
    expect(followChatReadBundleDependencies([entry(notes[0]!, { records: [] })], false, undefined, run)).toEqual([])
    expect(followChatReadBundleDependencies(first, false, undefined, {})).toEqual([])
  })
  it('does not turn denials, deadlines, malformed errors, partial mail or contact hits into a broader read', () => {
    for (const error of [{ error_code: 'FORBIDDEN', message: 'EMAIL_FILTER_ZERO_EXAMINED: resolution_unresolved' },
      { error_code: 'NOT_FOUND', message: 'deadline exceeded' }, { error_code: 'NOT_FOUND' }]) {
      const run = {}, bundle = buildChatReadBundle(intent, question, { run, threadId: 'owner-thread' })
      expect(followChatReadBundleDependencies([entry(bundle.reads[0]!, error, 'error')], false, undefined, run)).toEqual([])
    }
    for (const coverage of [{ has_more: true, absence_proven: false }, { has_more: false, absence_proven: false }]) {
      const run = {}, bundle = buildChatReadBundle(intent, question, { run, threadId: 'owner-thread' })
      expect(followChatReadBundleDependencies([entry(bundle.reads[0]!, { records: [], coverage }),
        entry(bundle.reads[1]!, emptyContact)], false, undefined, run)).toEqual([])
    }
  })
  it('does not declare contact absence or broaden to notes when external-source coverage forbids absence', () => {
    for (const absenceProven of [false, true]) {
      const run = {}, bundle = buildChatReadBundle(intent, question, { run, threadId: 'owner-thread' })
      const noContactProof = { records: [], read_adapter_meta: { coverage: { has_more:false,
        predicate_exhausted:true,negative_claims_allowed:false,absence_proven:absenceProven } } }
      const zeroMail = { records:[],coverage:{has_more:false,absence_proven:true} }
      expect(followChatReadBundleDependencies([entry(bundle.reads[0]!,zeroMail),entry(bundle.reads[1]!,noContactProof)],false,undefined,run)).toEqual([])
    }
  })
  it('preserves literal grounding without inventing partial names or accepting another turn’s target', () => {
    expect(chatReadBundleTargetsGrounded(intent, question)).toBe(true)
    expect(chatReadBundleTargetsGrounded(intent, 'Find mail from someone else.')).toBe(false)
    expect(chatReadBundleTargetsGrounded({ ...intent, targets: [{ kind: 'person', name: 'Ludolf' }] }, 'Rudolfson')).toBe(false)
    expect(chatReadBundleTargetsGrounded({ ...intent, targets: [{ kind: 'person', name: 'A+B' }] }, 'Find A+B mail')).toBe(true)
  })
})


describe('Jev-owned person title fields', () => {
  const answer = (choice: string) => ({ type: 'choice' as const, choice, confidence: 0.99 })
  it('attaches native prefix and suffix labels to one literal human identity', () => {
    const question = 'Find mail from DI Dr. Ludolf Schallmoser, MBA.'
    const roles = { DI: 'honorific_prefix', Dr: 'honorific_prefix', Ludolf: 'person', Schallmoser: 'person', MBA: 'post_nominal' }
    const answers = Object.fromEntries(Object.entries(roles).map(([word, role]) => [`read_target_${question.indexOf(word)}`, answer(role)]))
    const scope = chatReadScopeFromJudgment(question, answers)!
    expect(scope.targets).toEqual([{ kind: 'person', name: 'Ludolf Schallmoser',
      honorific_prefix: ['DI', 'Dr'], post_nominals: ['MBA'], display_name: 'DI Dr. Ludolf Schallmoser, MBA' }])
    const bundle = buildChatReadBundle({ ...scope, purpose: 'person' }, question)
    expect(bundle.reads).toHaveLength(2)
    expect(bundle.reads[0]).toMatchObject({ participants: [{ name: 'Ludolf Schallmoser', role: 'any' }] })
    expect(bundle.reads[0]).not.toHaveProperty('honorific_prefix')
    expect(chatReadScopeQuestions(question)[`read_target_${question.indexOf('DI')}`]?.type).toBe('choice')
    expect(Object.keys((chatReadScopeQuestions(question)[`read_target_${question.indexOf('DI')}`] as any).criteria))
      .toEqual(['person', 'person_create', 'honorific_prefix', 'post_nominal', 'topic', 'none'])
  })
  it('keeps separate humans, topics and title placement from Jev roles without spelling inference', () => {
    const question = 'Dr. Alex Guest, MSc and Prof. Casey Rivers, PhD about Atlas.'
    const roles = { Dr: 'honorific_prefix', Alex: 'person', Guest: 'person', MSc: 'post_nominal',
      Prof: 'honorific_prefix', Casey: 'person', Rivers: 'person', PhD: 'post_nominal', Atlas: 'topic' }
    const answers = Object.fromEntries(Object.entries(roles).map(([word, role]) => [`read_target_${question.indexOf(word)}`, answer(role)]))
    const targets = chatReadScopeFromJudgment(question, answers)!.targets
    expect(targets.map(target => target.name)).toEqual(['Alex Guest', 'Casey Rivers', 'Atlas'])
    expect(targets[0]).toMatchObject({ honorific_prefix: ['Dr'], post_nominals: ['MSc'] })
    expect(targets[1]).toMatchObject({ honorific_prefix: ['Prof'], post_nominals: ['PhD'] })
    expect(targets[2]).toEqual({ kind: 'topic', name: 'Atlas' })
    expect(chatReadScopeFromJudgment('Drake May', { read_target_0: answer('person'), read_target_6: answer('person') })?.targets)
      .toEqual([{ kind: 'person', name: 'Drake May', honorific_prefix: [], post_nominals: [], display_name: 'Drake May' }])
  })
  it('never turns an orphan title or uncertain name into a person and keeps topic metadata strict', () => {
    expect(chatReadScopeFromJudgment('Dr.', { read_target_0: answer('honorific_prefix') })).toBeUndefined()
    expect(chatReadScopeFromJudgment('Dr. Guest', { read_target_0: answer('honorific_prefix'),
      read_target_4: { ...answer('person'), confidence: 0.49 } })).toBeUndefined()
    expect(chatReadBundleIntentSchema.safeParse({ purpose: 'person', targets: [{ kind: 'topic', name: 'Atlas', honorific_prefix: [] }] }).success).toBe(false)
  })
})

describe('S-13 plain next through the existing bundle gate', () => {
  const read = { domain: 'email', read_mode: 'list', participants: [{ name: 'Guest', role: 'any' }], answer_contract: 'list', question: 'Find correspondence.', status_message: 'Reading mail.' }
  const policy = (readSelectors: Set<string>, issuedPageSelectors: Set<string>) => ({ tool: 'workspace_read',
    readDomains: new Set(['email']), declaredMissingDomains: new Set<string>(), finalMain: true,
    readSelectors, issuedPageSelectors })
  const issue = (payload: Record<string, unknown>, more: boolean) => issuedChatReadBundlePages([{ tool: 'workspace_read',
    payload, result: JSON.stringify({ paging_facts: { more_available: more }, result: {
      status: 'partial', read_adapter_meta: { coverage: { has_more: true } } } }), status: 'success' }])

  it('admits two successive issued next calls while reserving each issuance once before concurrent dispatch', () => {
    const scopes = new Set([chatReadBundleSelector(read)!]), issued = new Set<string>()
    let prior: Record<string, unknown> = read
    for (let page = 0; page < 2; page++) {
      const next = issue(prior, true)[0]!
      expect(next).toEqual({ ...read, page: 'next' })
      const key = chatReadBundlePageSelector(next)!
      issued.add(key) // A settled broker result reissues the plain next instruction.
      expect(chatReadBundleFollowupRefusal({ ...policy(scopes, issued), payload: next })).toBeNull()
      expect(chatReadBundlePageSelector(next, scopes, issued)).toBe(key)
      expect(issued.delete(key)).toBe(true) // Existing loop reservation before dispatch.
      expect(chatReadBundleFollowupRefusal({ ...policy(scopes, issued), payload: next })).not.toBeNull()
      expect(issued.delete(key)).toBe(false)
      prior = next
    }
    expect(issue(prior, false)).toEqual([])
  })

  it.each([
    read,
    { operation: 'data.query', domain: 'email', entity: 'email', filter: [{ field: 'text', comparison: 'text', value: 'Guest' }], page: { size: 10 } },
  ])('a changed query with next starts a new initial selection', original => {
    const scope = chatReadBundleSelector(original)!, scopes = new Set([scope])
    const changed = 'operation' in original
      ? { ...original, filter: [{ field: 'text', comparison: 'text', value: 'Other' }], page: 'next' }
      : { ...original, participants: [{ name: 'Other', role: 'any' }], page: 'next' }
    expect(chatReadBundlePageSelector(changed, scopes, new Set())).toBeNull()
    expect(chatReadBundleFollowupRefusal({ ...policy(scopes, new Set()), payload: changed })).toBeNull()
    expect(chatReadBundleSelector({ ...original, page: 'next' })).toBe(scope)
  })

  it('keeps knowledge and note pagination reachable without issuing signed values or aliases', () => {
    for (const payload of [{ domain: 'knowledge', read_mode: 'search', answer_contract: 'fact', question: 'What did Guest say?', status_message: 'Reading knowledge.' },
      { domain: 'note', read_mode: 'detail', record_ref: 'note:source', answer_contract: 'fact', question: 'Read this note.', status_message: 'Reading note.' }]) {
      const next = issue(payload, true)[0]!
      expect(next).toEqual({ ...payload, page: 'next' })
      const key = chatReadBundlePageSelector(next)!, scopes = new Set([chatReadBundleSelector(payload)!])
      expect(chatReadBundleFollowupRefusal({ ...policy(scopes, new Set([key])), payload: next,
        knowledgeSelectors: new Set([chatReadBundleKnowledgeSelector(payload)!]) })).toBeNull()
      expect(JSON.stringify(next)).not.toContain('cursor')
      expect(JSON.stringify(next)).not.toContain('token')
    }
  })
})
