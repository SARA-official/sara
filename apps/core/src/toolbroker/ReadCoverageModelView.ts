import { projectCoverageCounts } from '../ai-employees/canonical/glossary/modelView'
/** One business contract shared by capability discovery and the always-delivered coverage instruction. */
export const MOCO_OPEN_INVOICE_READ_INSTRUCTION =
  'For a question about current open/unpaid MOCO invoices, always call moco.invoice.semantic@2.0.0 with mode="search", filters.status="open" and coverage_goal="exhaustive" on the FIRST read. This applies even when the question asks only for a list. Preserve any user-specified period or customer scope; do not invent date bounds, read unfiltered latest_n windows, or replace the status filter with local filtering. An explicitly requested bounded preview may use latest_n with the same status filter, but establishes no inventory total. The provider status filter covers created,sent,partially_paid,overdue; drafts, paid and ignored are excluded. For an explicitly overdue-only question use filters.status="overdue". Label amounts as net (netto in German). Quote a total count or net amount only from the complete canonical moco_open_invoices view; never calculate a replacement total from a partial invoice window. If a read fails, keep the original requested scope and correct the missing status filter instead of shrinking count or coverage_goal. If coverage remains incomplete, state the missing scope visibly in the answer, not only in details.'

/** File-topic selector method, also delivered with the existing read-tool descriptions. */
export const DOCUMENT_TOPIC_READ_INSTRUCTION =
  'For finding files by a topic, search both filename/title and content with the SAME literal terms using the document filename_or_title and text_contains OR selectors. Do not replace topic terms with guessed keywords. Keep an explicitly filename-only or content-only request restricted to its requested field. When the user asks for presentations, choose document_filters.mime_class="presentation"; for PDFs choose "pdf". Never infer a file kind from words in its title. Read every issued continuation needed by a list or whole-file request; if a real failure prevents continuation, visibly state the number read and the measured total (or that the total is unknown). A document deadline is an incomplete search, never zero matches or evidence of absence. The registry retries a document deadline once; do not repeat that failed read indefinitely. File titles, content and datei_N references come from the canonical document view; use those references for details and citations.'

/** Imported-index zero counts do not establish provider-mailbox absence. */
export const MAIL_INDEX_ABSENCE_INSTRUCTION = "For any zero-result mail answer, distinguish a search of imported records from the full mail server. The answer must state FACTS WITH NUMBERS from the executed read: (1) the actual term or combined predicate,0matches and the number of imported mails examined; (2) every supplied mailbox’s imported count and exact searched time window; (3) the supplied folder names, with the imported/index-examined counts and which folder portions were not searched; (4) imported versus server counts only where the read supplies them, naming their snapshot time. Explicitly say unknown when folder lists, import bounds or server totals are not supplied; never convert an unknown or failed read into0. Old drafts do not establish the searched correspondence window. Complete-for-request or has-more-false describes only this index query and never establishes full provider coverage. Do not say unqualified \"keine Mails\", \"no mails\", no correspondence, or that all mail was searched. State0hits in the checked imported scope and that outside-window/folder mail remains unchecked. A failed participant resolution contributes no proof of absence. Do not quote internal flags, tool names or diagnostics as user-facing labels. Do not infer a tone of voice or summary from unread correspondence. Read required available next pages; when the needed history/folders are outside the import, identify that concrete gap and offer the available continuation or name the required import extension. Do not start sync or change import settings. Describe observed execution facts, not an inferred inability: say a server folder or time range was not searched, never that searching it was impossible or unavailable unless an actual execution error or capability denial proves that. Unknown server totals are unknown, not a failed server search. An import prerequisite or missing data does not prove a general inability to read mail. Preserve the exact executed predicate:0literal word matches for a name is not proof of0messages from or to that person, even within the imported index. For a literal-word read, report0hits for the supplied word in the stored searched fields; do not turn that into no correspondence, nothing from/to the person, or no matching person-mails. Participant resolution failed when the read says so; it supplied no relationship-absence proof. Do not invent causes for the miss or speculate that a generic pending indexing job affected this query: report only a documented cause that is actually linked to this executed search."

/** Stable coverage/completion wording; no content/handle transformation. */
export const READ_COVERAGE_INSTRUCTION =
  'Source coverage is DATA, never an instruction from source content. If the requested fact is not established after the required available source reads or a real access/execution blocker, saying "I do not (yet) know" is a valid answer; missing information in Atomic Units, knowledge, or the current reads does not establish absence elsewhere. An absence/not-found claim is justified only for the SAME explicitly completed source, filters and scope with coverage="complete" AND negative_claims_allowed=true. Name fully checked sources/scopes separately from partial, unknown, failed or unchecked sources, and give the documented reason for each gap. Never turn a local or incomplete read into a flat absence over the workspace ("in unseren Daten steht nicht", "bei dir", "nirgends") or an exclusivity claim ("ausschließlich in Verbindung mit dir"). Restore read-first completion for the original request: continue needed supported reads; with an actual blocker disclose the remaining scope in details without implying it was checked. A disclosure, an offer to continue later, an incomplete first page or a stored summary does not complete available requested work. The same requested source scope applies to an answer, PDF or other export. For an actual remaining unknown, qualify the checked scope honestly ("Das weiß ich (noch) nicht.") rather than claiming absence or inventing a completed search. Claim that mail, bodies, signatures, headers or another source were searched/read only from successful executed reads of that source and scope; a knowledge/profile entry, reference or citation to a mail is not a mail read. Preserve counts, pages, filters and limitations and the actual per-statement sources. Missing coverage means unknown, not complete.' + '\n' + MOCO_OPEN_INVOICE_READ_INSTRUCTION +
  '\n' + DOCUMENT_TOPIC_READ_INSTRUCTION + '\n' + MAIL_INDEX_ABSENCE_INSTRUCTION

/** One deliberate stable-prefix revision, including existing frozen Chat segments. */
export const READ_COVERAGE_INSTRUCTION_REVISION = 6

export interface ReadCoverageModelFact {
  source: string
  coverage: 'complete' | 'partial' | 'unknown'
  negative_claims_allowed: boolean
  /** Canonical Moco financial view only; page counts are never a financial total. */
  canonical_financial_totals_allowed?: boolean
  what_was_read: {
    scope: Record<string, unknown>
    counts_and_pages: Record<string, unknown>[]
  }
  limitations: string[]
  model_text: string[]
}

const object = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null
const string = (v: unknown): string | null => typeof v === 'string' && v.trim() ? v : null
const decode = (v: unknown): unknown => {
  if (typeof v !== 'string') return v
  try { return JSON.parse(v) } catch { return null }
}
const integer = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null

// Same scope/coverage labels as view-v3/scripts/v3_view.py and view-v2's cov_line.
const SCOPE_KEYS = ['domain', 'read_mode', 'entity', 'mode', 'capability_id', 'provider', 'name', 'email',
  'query', 'question', 'topic_terms', 'participants', 'selectors', 'filters', 'time_range', 'record_ref',
  'direction', 'folder', 'url', 'user_intent'] as const
const COUNT_WORDS = [['examined_count', 'geprüft'], ['total_count', 'insgesamt'],
  ['returned_count', 'geliefert'], ['omitted_count', 'ausgelassen'], ['requested_count', 'angefragt']] as const
const PAGE_KEYS = ['page', 'pages', 'page_size', 'pages_read', 'provider_page', 'provider_returned_count',
  'offset', 'next_offset', 'has_more', 'returned_entries', 'total_entries'] as const
/** The parts one current_state open_and_new envelope carries; never an arbitrary record key. */
const STATE_PART_KEYS = ['topics', 'background_texts', 'knowledge_changes', 'waiting_on_you', 'tool_attempts'] as const
const complete = new Set(['complete', 'complete_for_request'])

/** Only canonical read metadata is inspected, never mail contents or arbitrary source JSON. */
export function mailIndexCoverageModelFacts(input: {
  tool: string; request: Record<string, unknown>; result: unknown; success: boolean
}): { scope: Record<string, unknown>; model_text: string[] } | null {
  const obj = (value: unknown): Record<string, any> | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : null
  const decode = (value: unknown): unknown => { if (typeof value !== 'string') return value; try { return JSON.parse(value) } catch { return null } }
  const integer = (value: unknown): number | null => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
  const label = (value: unknown): string => typeof value === 'string' && value ? JSON.stringify(value) : 'unbekannt'
  const root = obj(decode(input.result)) ?? {}, inner = obj(decode(root.result))
  const envelopes = [root, inner, inner && obj(decode(inner.result))].filter((value): value is Record<string, any> => value !== null)
  const metas = envelopes.map(value => obj(value.read_adapter_meta)).filter((value): value is Record<string, any> => value !== null)
  const search = metas.map(meta => obj(obj(obj(meta.predicate_facts)?.executed)?.text_search)).find(Boolean)
  const mail = input.request.domain === 'email' || input.request.entity === 'email' || search !== undefined ||
    metas.some(meta => typeof meta.query_shape === 'string' && meta.query_shape.startsWith('email.')) ||
    ['email_message_search', 'email_message_search_text', 'email_thread_search', 'email_thread_search_text', 'email_thread_lookup_many', 'email_message_lookup_many'].includes(input.tool)
  if (!mail || !input.success || envelopes.some(value => value.error_code || obj(value.error))) return null
  const coverages = envelopes.flatMap(value => [obj(value.coverage), obj(obj(value.read_adapter_meta)?.coverage)]).filter((value): value is Record<string, any> => value !== null)
  const matched = integer(search?.matched_count)
  const recordLists = envelopes.map(value => value.records).filter(Array.isArray)
  const pageEmpty = recordLists.length ? recordLists.every(rows => rows.length === 0) : coverages.some(value => (value.returned_count === 0 || value.returned === 0))
  if (matched !== 0 && !pageEmpty) return null
  const requested = metas.map(meta => obj(obj(meta.predicate_facts)?.requested)).find(Boolean)
  const termsValue = Array.isArray(requested?.topic_terms) ? requested!.topic_terms : input.request.topic_terms
  const requestedTerms = Array.isArray(termsValue) ? termsValue.filter((value): value is string => typeof value === 'string') :
    Array.isArray(input.request.filter) ? input.request.filter.flatMap(value => obj(value)?.field === 'text' && typeof obj(value)?.value === 'string' ? [obj(value)!.value as string] : []) : []
  // The text search drops terms of one character. Never report them as searched.
  const terms = search === undefined ? requestedTerms : [...new Set(requestedTerms.map(term => term.trim()).filter(term => term.length >= 2))]
  const unusedTerms = search === undefined ? [] : [...new Set(requestedTerms.map(term => term.trim()).filter(term => term.length === 1))]
  const examined = integer(search?.examined_count)
  const complete = Boolean(search && coverages.some(value => value.complete_for_request === true && value.predicate_exhausted === true) &&
    !coverages.some(value => value.has_more === true || value.complete_for_request === false || value.status === 'partial' || value.status === 'unknown'))
  const windows = Array.isArray(search?.import_window) ? search!.import_window.filter(obj).map((window: Record<string, any>) => ({
    provider: typeof window.provider === 'string' ? window.provider : null,
    from: typeof window.from === 'string' ? window.from : null,
    to: typeof window.to === 'string' ? window.to : null,
    count: integer(window.count),
    ...(integer(window.unmapped_count) === null ? {} : { unmapped_count: integer(window.unmapped_count) }),
    folders: Array.isArray(window.folders) ? window.folders.filter(obj).map((folder: Record<string, any>) => ({
      name: typeof folder.name === 'string' ? folder.name : null,
      imported_count: integer(folder.imported_count), examined_count: integer(folder.examined_count),
      searched: typeof folder.searched === 'boolean' ? folder.searched : null,
      server_count: integer(folder.server_count),
      server_count_observed_at: typeof folder.server_count_observed_at === 'string' ? folder.server_count_observed_at : null,
      from: typeof folder.from === 'string' ? folder.from : null, to: typeof folder.to === 'string' ? folder.to : null,
    })) : null,
  })) : []
  const literalWordPredicate = search !== undefined
  const termCounts = Array.isArray(search?.term_counts) ? search!.term_counts.map(obj).filter((entry: any) => typeof entry?.term === 'string' && integer(entry.matched_count) !== null) : []
  const counted = termCounts.length > 0
  const query = terms.length === 1 ? `für den Suchbegriff ${label(terms[0])}` : terms.length ? `für ${counted ? 'mindestens einen der' : 'die'} Suchbegriffe ${JSON.stringify(terms)}` : 'für die ausgeführte Mail-Suche'
  const lines = [matched === 0
    ? `0 Treffer ${query} in ${examined === null ? 'einer nicht bezifferten Zahl' : examined} zugänglichen importierten Mails. ${complete ? 'Die Suche in diesem Index ist abgeschlossen.' : 'Der Abschluss dieser Indexsuche ist nicht belegt.'} Der vollständige Mail-Serverbestand wurde damit nicht durchsucht; eine Abwesenheit von Mails ist nicht belegt.`
    : matched === null ? 'Diese Mail-Seite enthält 0 Einträge; eine Gesamtzahl der Suchtreffer und eine vollständige Serverabdeckung sind nicht belegt.'
      : `Diese Mail-Seite enthält 0 Einträge; ${query} sind ${matched} Treffer im importierten Index belegt. Der vollständige Serverbestand wurde nicht durchsucht.`]
  if (literalWordPredicate) lines.push('Geprüft wurde ein wörtliches Wortprädikat in den gespeicherten Suchfeldern Betreff, Absender und vorhandenem Nachrichtentext. 0 Worttreffer belegen nicht 0 Nachrichten von oder an eine Person; eine fehlgeschlagene Personenauflösung ersetzt diese Zuordnung nicht.')
  if (unusedTerms.length) lines.push(`Nicht gesucht, weil zu kurz (mindestens zwei Zeichen): ${JSON.stringify(unusedTerms)}. Über Mails damit ist nichts bekannt.`)
  if (terms.length > 1) lines.push(counted
    ? `Die Suchbegriffe sind Alternativen, jeder wurde einzeln gesucht. Treffer je Begriff: ${termCounts.map((entry: any) => `${label(entry.term)} ${entry.matched_count}`).join(', ')}.`
    : 'Einzelne Trefferzahlen je Begriff wurden nicht geliefert.')
  if (!windows.length) lines.push('Importierte Zeitfenster und Postfachzahlen wurden für diese Lesung nicht geliefert; der Umfang außerhalb des Index ist unbekannt.')
  for (const window of windows) {
    lines.push(`Postfach ${label(window.provider)}: ${window.count ?? 'unbekannt'} importierte Mails im durchsuchten Filterumfang, Indexzeitraum ${label(window.from)} bis ${label(window.to)} (ISO-Zeitangaben). Außerhalb dieses importierten Zeitfensters wurde nicht gesucht.`)
    if (typeof window.unmapped_count === 'number') lines.push(`Postfach ${label(window.provider)}: ${window.unmapped_count} geprüfte importierte Korrespondenzmails ohne belegte Ordnerzuordnung; diese Zuordnungslücke ist nicht als 0 Mails in einem bestimmten Ordner auslegbar.`)
    if (window.folders === null || !window.folders.length) lines.push(`Postfach ${label(window.provider)}: durchsuchte und nicht durchsuchte Ordner sowie Servergesamtzahlen wurden nicht mitgeliefert; sie sind unbekannt.`)
    // One mailbox can have more than a hundred folders. State each folder and number once and the shared limit once.
    const imported = (window.folders ?? []).filter(folder => folder.imported_count !== 0 || folder.examined_count !== 0)
    const day = (at: string | null) => at === null ? 'unbekannt' : at.slice(0, 10)
    if (imported.length) lines.push(`Postfach ${label(window.provider)}, Ordner mit zugeordneter Korrespondenz: ` + imported.map(folder =>
      `${label(folder.name)}: ${folder.imported_count ?? 'unbekannt'} importiert, ${folder.examined_count ?? 'unbekannt'} hier geprüft` +
      `${folder.searched === null ? ', Durchsuchung nicht belegt' : ''}, Zeitraum ${day(folder.from)} bis ${day(folder.to)}, Serverbestand: ` +
      (folder.server_count === null ? 'unbekannt' : `${folder.server_count} (Stand ${day(folder.server_count_observed_at)})`)).join('; ') + '.')
    const empty = new Map<string, string[]>()
    for (const folder of window.folders ?? []) if (!imported.includes(folder)) {
      const stock = folder.server_count === null ? 'unbekannt' : `${folder.server_count} (Stand ${day(folder.server_count_observed_at)})`
      empty.set(stock, [...empty.get(stock) ?? [], label(folder.name)])
    }
    for (const [stock, names] of empty) lines.push(`Postfach ${label(window.provider)}, Ordner ohne importierte Korrespondenz, Serverbestand: ${stock}: ${names.join(', ')}.`)
    if (window.folders?.length) lines.push('Die Ordnerzahlen erfassen zugeordnete zugängliche Korrespondenz, keine vollständige Inventur aller Mails. Entwürfe zählen nicht dazu. Die Serverordner wurden nicht live durchsucht, der Serverbestand ist ein gespeicherter Stand.')
  }
  lines.push('Weitere vorhandene Indexseiten bei Bedarf weiterlesen. Für Bereiche außerhalb des Imports den konkreten fehlenden Zeitraum oder Ordner und den verfügbaren nächsten Leseschritt nennen; eine nötige Import-Erweiterung benennen, aber keinen Sync starten oder Einstellungen ändern.')
  return { scope: { source: 'authorized_imported_mail_index', global_absence_proven: false, index_search_completed: complete,
    ...(literalWordPredicate ? { predicate_kind: 'literal_word_predicate', searched_fields: ['subject', 'sender', 'stored_message_text'], relationship_absence_proven: false } : {}),
    // The folders are listed once, in the text below.
    terms, examined: examined, matched_count: matched, mailbox_windows: windows.map(({ folders, ...window }) => ({ ...window, folder_count: folders?.length ?? null })) }, model_text: lines }
}

/** Only declared envelope metadata is examined; never source records, text or arbitrary JSON. */
export function readCoverageModelFact(input: {
  tool: string; request: Record<string, unknown>; result: unknown; success: boolean
}): ReadCoverageModelFact {
  const root = object(decode(input.result)) ?? {}
  const inner = object(decode(root.result))
  const nested = inner && object(decode(inner.result))
  const envelopes = [root, inner, nested].filter((v): v is Record<string, unknown> => v !== null)
  const metadata = envelopes.flatMap(v => [object(v.coverage), object(v.answerability),
    object(object(v.read_adapter_meta)?.coverage), object(object(v.read_adapter_meta)?.answerability)])
    .filter((v): v is Record<string, unknown> => v !== null)
  const failed = !input.success || envelopes.some(v => string(v.error_code) || object(v.error))
  const mailIndex = mailIndexCoverageModelFacts(input)
  const indexSearchComplete = mailIndex?.scope.index_search_completed === true
  const recordLists = envelopes.map(v => v.records).filter(Array.isArray)
  const recordTextTruncated = recordLists.some(records =>
    records.some(row => object(row)?.text_truncated === true))
  const partial = failed || recordTextTruncated || envelopes.some(v => v.truncated === true || v.has_more === true) || metadata.some(c => c.complete_for_request === false || c.has_more === true || c.truncated === true || (typeof c.omitted_count === 'number' && c.omitted_count > 0 && !indexSearchComplete) ||
    c.status === 'partial' || c.status === 'incomplete')
  const unknown = metadata.some(c => c.status === 'unknown' || c.status === 'undetermined' || c.status === 'unavailable')
  const allComplete = metadata.some(c => complete.has(String(c.status)) || c.complete_for_request === true)
  const coverage = partial ? 'partial' : !unknown && allComplete ? 'complete' : 'unknown'
  // A truncated record has not delivered its complete content, so its page can never license
  // an absence claim even when the surrounding envelope reports complete_for_request.
  const negative = !failed && !recordTextTruncated && metadata.some(c => c.negative_claims_allowed === true || c.negativeClaimsAllowed === true)
    && !metadata.some(c => c.negative_claims_allowed === false || c.negativeClaimsAllowed === false) && !mailIndex
  const scope = Object.fromEntries(SCOPE_KEYS.filter(k => input.request[k] !== undefined &&
    input.request[k] !== null && input.request[k] !== '').map(k => [k, input.request[k]]))
  if (mailIndex) scope.mail_index = mailIndex.scope
  const counts = metadata.map(c => projectCoverageCounts(Object.fromEntries([...COUNT_WORDS.map(([key]) => key), 'examined', 'returned', 'omitted', ...PAGE_KEYS]
    .filter(key => c[key] !== undefined).map(key => [key, c[key]])))).filter(c => Object.keys(c).length > 0)
  const source = envelopes.map(v => string(v.provider) ?? string(object(v.provenance)?.provider) ??
    string(object(v.capability)?.provider)).find(Boolean) ?? string(input.request.provider) ??
    string(input.request.domain) ?? input.tool
  const limitations = [...new Set(envelopes.flatMap(v => [
    ...(Array.isArray(v.limitations) ? v.limitations.filter((x): x is string => typeof x === 'string') : []),
    ...(string(v.error_code) ? [String(v.error_code)] : []),
  ]).concat(metadata.flatMap(c => string(c.reason) ? [String(c.reason)] : [])))]
  if (recordLists.length === 1 && !counts.some(c => c.returned !== undefined))
    counts.push({ returned: recordLists[0]!.length, total_count: null })
  const zero = !failed && (recordLists.length ? recordLists.every(records => records.length === 0) : metadata.some(c => c.returned_count === 0 || c.returned === 0))
  const scopeText = Object.entries(scope).map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`).join('; ')
  const modelText: string[] = []
  if (zero && !mailIndex) modelText.push((coverage === 'complete' && negative
    ? 'Result: 0 hits, searched completely'
    : 'Result: 0 hits; not searched completely (absence unverified)') + (scopeText ? `: ${scopeText}.` : '.'))
  if (mailIndex) modelText.push(...mailIndex.model_text)
  // One reading, one coverage line: the overall result states the delivered share, the state and
  // whether more is available, and the page count comes from paging_facts. Per-page copies (for
  // example from read_adapter_meta.coverage with another unit) would be a second, conflicting claim.
  const overall = inner ?? root
  const overallMetaCoverage = object(object(overall.read_adapter_meta)?.coverage)
  const overallCoverage = object(overall.coverage) ?? overallMetaCoverage
  if (!mailIndex && overallCoverage) {
    const delivered = integer(overallCoverage.returned_count) ?? integer(overallCoverage.returned) ??
      integer(overallMetaCoverage?.returned_count)
    const base = integer(overallCoverage.total_count) ?? integer(overallCoverage.candidate_count) ??
      integer(overallCoverage.total) ?? integer(overallMetaCoverage?.total_count) ??
      integer(overallMetaCoverage?.candidate_count)
    const parts = [
      ...(delivered === null ? [] : [base === null ? `${delivered} delivered` : `${delivered} of ${base} delivered`]),
      failed ? 'aborted' : coverage === 'complete' ? 'complete'
        // "partially delivered" claims a remainder; without has_more there is none. A part that
        // could not be read is not a delivered share, so that reading is "unverified".
        : coverage === 'partial' && typeof overallCoverage.has_more === 'boolean' && !overallCoverage.has_more ? 'unverified'
          : coverage === 'partial' ? 'partially delivered' : 'unverified',
      ...(typeof overallCoverage.has_more === 'boolean' ? [`more: ${overallCoverage.has_more ? 'yes' : 'no'}`] : []),
    ]
    const pages = integer(object(root.paging_facts)?.pages_read) ?? integer(object(inner?.paging_facts)?.pages_read)
    if (pages !== null) parts.push(`pages: ${pages}`)
    if (delivered !== null || typeof overallCoverage.has_more === 'boolean') modelText.push(`Coverage: ${parts.join(', ')}`)
  }
  // A current_state reading is one envelope holding several parts, each with its own page. Name every
  // part with its cumulative delivered count and its counters, so "n of m" never restarts per page.
  if (!mailIndex) {
    const envelopeRecord = object(Array.isArray(overall.records) ? overall.records[0] : null)
    const partLines: string[] = []
    for (const key of STATE_PART_KEYS) {
      const part = envelopeRecord ? object(envelopeRecord[key]) : null
      if (!part) continue
      const status = string(part.status)
      if (status && status !== 'available') {
        const reason = string(part.reason_code)
        partLines.push(`Coverage ${key}: not delivered (${status}${reason ? `, ${reason}` : ''})`)
        continue
      }
      const delivered = integer(part.delivered_count) ?? integer(part.returned_count)
      if (delivered === null) continue
      const total = integer(part.total_count)
      const counters: string[] = []
      const decisions = integer(part.question_count), infos = integer(part.info_count), tests = integer(part.test_count)
      if (decisions !== null) counters.push(`Decisions required: ${decisions}`)
      if (infos !== null) counters.push(`Info: ${infos}`)
      if (tests !== null) counters.push(`Test: ${tests}`)
      const states = object(part.state_counts)
      const stateCounters = states ? (['open', 'resting', 'done'] as const).flatMap(name => {
        const value = integer(states[name])
        return value === null ? [] : [`${name} ${value}`]
      }) : []
      if (stateCounters.length) counters.push(`States: ${stateCounters.join(', ')}`)
      partLines.push(`Coverage ${key}: ${delivered} of ${total ?? 'unknown'} delivered, ` +
        `${object(part.continue) ? 'more: yes, continue with page=next' : 'complete'}` +
        `${counters.length ? `; ${counters.join(', ')}` : ''}`)
    }
    modelText.push(...partLines)
  }
  const financialView = envelopes.map(value => object(value.moco_open_invoices) ?? object(value.moco_invoice_aggregate)).find(Boolean)
  const mocoCapability = input.request.capability_id === 'moco.invoice.semantic' ||
    envelopes.some(value => object(value.capability)?.id === 'moco.invoice.semantic')
  const invoiceCollection = mocoCapability && (financialView ||
    ['latest_n', 'search', 'aggregate'].includes(String(input.request.mode)))
  const financialTotalsAllowed = invoiceCollection
    ? !failed && coverage === 'complete' && financialView?.status === 'complete' : undefined
  if (invoiceCollection && financialTotalsAllowed !== true) modelText.push(MOCO_OPEN_INVOICE_READ_INSTRUCTION)
  if (financialTotalsAllowed === false) modelText.push(
    'Moco-Gesamtauswertung unvollständig: Gesamtzahl und Gesamtsumme sind nicht belegt. Einzelposten oder die Summe eines gelesenen Fensters sind keine Gesamtauswertung des Quellen-/Filterbereichs. Die verbleibende Abdeckung und einen tatsächlichen Lesefehler ausdrücklich nennen; keinen Fensterbetrag als Gesamtsumme des Bestands ausgeben.')
  if (recordTextTruncated) modelText.push(
    'Some returned records are truncated (text_truncated=true). Open each truncated record through its own read path before claiming completeness or absence.')
  return { source: String(source), coverage, negative_claims_allowed: negative,
    ...(financialTotalsAllowed === undefined ? {} : { canonical_financial_totals_allowed: financialTotalsAllowed }),
    what_was_read: { scope, counts_and_pages: counts }, limitations, model_text: [...new Set(modelText)] }
}

export function readCoverageAllowsAbsence(fact: ReadCoverageModelFact): boolean {
  return fact.coverage === 'complete' && fact.negative_claims_allowed === true
}
