import { presentationQuotes } from './presentationQuotes'

export interface AssistantOutputSanitizationInput {
  responseText: string
  hasExecutedToolResult: boolean
}

export interface AssistantOutputSanitizationResult {
  corrected: boolean
  responseText: string
  reason?: string
}

const TOOL_CALL_MARKUP_REGEX = /<tool_call>[\s\S]*?<\/tool_call>/i
const TOOL_CALL_MARKUP_GLOBAL_REGEX = /<tool_call>[\s\S]*?<\/tool_call>/gi
const PSEUDO_TOOL_TAG_REGEX = /<([a-z][a-z0-9]*_[a-z0-9_]+)\b[^>]*>[\s\S]*?<\/\1>/i
const PSEUDO_TOOL_TAG_GLOBAL_REGEX = /<([a-z][a-z0-9]*_[a-z0-9_]+)\b[^>]*>[\s\S]*?<\/\1>/gi
const PSEUDO_TOOL_JSON_BLOCK_REGEX =
  /```json[\s\S]*?"(query|filters|tool|function|memory)"[\s\S]*?```/i
const PSEUDO_TOOL_JSON_BLOCK_GLOBAL_REGEX =
  /```json[\s\S]*?"(query|filters|tool|function|memory)"[\s\S]*?```/gi
const PSEUDO_TOOL_JSON_INLINE_REGEX =
  /^\s*\{[\s\S]*"(query|filters|tool|function|memory)"[\s\S]*\}\s*$/i
// Provider control delimiters are presentation bytes, never business content or tool authority.
// Match only the reserved DSML namespace; keep the text between its tags verbatim.
const PROVIDER_TOOL_CONTROL_TAG = /<\/?[|｜]{1,2}DSML[|｜]{1,2}[^>]*>/giu

const TOOL_CALL_FALLBACK_MESSAGE =
  'Tool-call markup was blocked because no server-side tool result exists for this response.'

export function sanitizeAssistantOutput(
  input: AssistantOutputSanitizationInput
): AssistantOutputSanitizationResult {
  const text = input.responseText || ''
  if (!text.trim()) {
    return { corrected: false, responseText: text }
  }

  if (input.hasExecutedToolResult) {
    return { corrected: false, responseText: text }
  }

  const hasBlockedMarkup =
    TOOL_CALL_MARKUP_REGEX.test(text) ||
    PSEUDO_TOOL_TAG_REGEX.test(text) ||
    PSEUDO_TOOL_JSON_BLOCK_REGEX.test(text) ||
    PSEUDO_TOOL_JSON_INLINE_REGEX.test(text)
  if (!hasBlockedMarkup) {
    return { corrected: false, responseText: text }
  }

  const stripped = text
    .replace(TOOL_CALL_MARKUP_GLOBAL_REGEX, '')
    .replace(PSEUDO_TOOL_TAG_GLOBAL_REGEX, '')
    .replace(PSEUDO_TOOL_JSON_BLOCK_GLOBAL_REGEX, '')
    .replace(PSEUDO_TOOL_JSON_INLINE_REGEX, '')
    .trim()
  if (stripped.length > 0) {
    return {
      corrected: true,
      responseText: stripped,
      reason: 'blocked_unexecuted_tool_call_markup_removed',
    }
  }

  return {
    corrected: true,
    responseText: TOOL_CALL_FALLBACK_MESSAGE,
    reason: 'blocked_unexecuted_tool_call_markup',
  }
}

export interface AssistantPresentationSanitizationOptions {
  /** Human-readable source labels from the server's reference store, never model authority. */
  handleLabels?: Readonly<Record<string, string>>
  /** Existing source titles, keyed by value or, preferably, "company_id:<value>". */
  identifierLabels?: Readonly<Record<string, string>>
  language?: string
  /** The caller enables this only for a requested literal code answer, not model tool JSON. */
  preserveCodeBlocks?: boolean
  /** Current-run canonical write binding only; never inferred from answer text or caller arguments. */
  confirmedWrite?: import('./confirmedWriteDisplay').ConfirmedWriteDisplay
}

const PRESENTATION_FIELDS: Record<string, readonly [string, string]> = {
  'Pending-Action-Eintrag': ['Vermerk', 'record'],
  'Knowledge-Seite': ['Wissensübersicht', 'knowledge overview'],
  negative_claims_allowed: ['Nachweis für Abwesenheit', 'evidence of absence'],
  complete_for_request: ['Vollständigkeit für die Anfrage', 'completeness for this request'],
  attendee_source_empty: ['leere Teilnehmerquelle', 'empty attendee source'],
  missing_description_or_summary: ['fehlende Beschreibung oder Zusammenfassung', 'missing description or summary'],
  has_more: ['weitere Ergebnisseiten', 'more result pages'],
  done: ['abgeschlossen', 'completed'],
  blocked_reason: ['Grund der Einschränkung', 'reason for the restriction'],
  next_action: ['nächster Schritt', 'next step'],
  private_read_notes: ['Lesenotizen', 'reading notes'],
  web_browse: ['Web-Lesung', 'web read'],
  INVALID_CURSOR: ['ungültige Fortsetzung', 'invalid continuation'],
  invoice_number: ['Rechnungsnummer', 'invoice number'],
  order_number: ['Bestellnummer', 'order number'],
  offer_number: ['Angebotsnummer', 'offer number'],
  quote_number: ['Angebotsnummer', 'quote number'],
  ticket_number: ['Ticketnummer', 'ticket number'],
  contract_number: ['Vertragsnummer', 'contract number'],
  customer_number: ['Kundennummer', 'customer number'],
  project_number: ['Projektnummer', 'project number'],
  in_progress: ['in Arbeit', 'in progress'],
  // Knowledge lifecycle display shares the ordinary writer on native and direct-text replies.
  retracted: ['zurückgezogen', 'withdrawn'],
  invalidated: ['nicht mehr gültig', 'no longer valid'],
  superseded: ['ersetzt', 'replaced'],
  inactive: ['inaktiv', 'inactive'],
  unit_retract: ['Rücknahme eines Wissenseintrags', 'knowledge entry withdrawal'],
  'chat.source_fact': ['gespeicherte Aussage', 'stored statement'],
  tentative: ['vorläufig', 'tentative'],
  'Europe/Vienna': ['Wiener Zeit', 'Vienna time'],
  backlog: ['Rückstand', 'backlog'],
  todo: ['offen', 'to do'],
  review: ['in Prüfung', 'in review'],
  overdue: ['überfällig', 'overdue'],
  sent: ['versendet', 'sent'],
  created: ['erstellt', 'created'],
  partially_paid: ['teilbezahlt', 'partially paid'],
  draft: ['Entwurf', 'draft'],
  resource: ['Ressource', 'resource'],
  Resource: ['Ressource', 'Resource'],
  observation: ['Beobachtung', 'observation'],
  'deal list': ['Deal-Liste', 'deal list'],
  Observation: ['Beobachtung', 'observation'],
  'Ressourcen-Observation': ['Ressourcen-Beobachtung', 'resource observation'],
  'moco.invoice.semantic': ['Moco-Rechnungslesung', 'Moco invoice read'],
  'crm.deal.search': ['Deal-Suche', 'deal search'],
  connected_change_propose: ['Änderungsvorschlag', 'change proposal'],
  omitted_count: ['ausgelassene Einträge', 'omitted entries'],
  amount: ['Betrag', 'amount'],
  partial: ['teilweise', 'partial'],
  completed: ['abgeschlossen', 'completed'],
  failed: ['fehlgeschlagen', 'failed'],
  urgent: ['dringend', 'urgent'],
  cancelled: ['abgebrochen', 'cancelled'],
  paid: ['bezahlt', 'paid'],
  ignored: ['ignoriert', 'ignored'],
  'Controlled external-change proposals require explicit write access on a verified uConnector connection and a ready governed write runtime.': [
    'Vorschläge für externe Änderungen brauchen ausdrückliche Schreibrechte für eine geprüfte Verbindung und einen bereiten, freigegebenen Schreibablauf.',
    'Controlled external-change proposals require explicit write access on a verified uConnector connection and a ready governed write runtime.',
  ],
}

// The read payload and the final presenter share these display labels. Raw selector values
// stay untouched; only known structured status/priority fields receive additive labels.
const READ_DISPLAY_STATUSES = new Set(['tentative', 'todo', 'in_progress', 'review', 'backlog', 'done', 'cancelled',
  'created', 'sent', 'partially_paid', 'overdue', 'draft', 'paid', 'ignored'])
const READ_PRIORITY_LABELS: Readonly<Record<string, string>> = { urgent: PRESENTATION_FIELDS.urgent![0], high: 'hoch', medium: 'mittel', low: 'niedrig' }
export function assistantReadDisplayLabels(status: unknown, priority?: unknown): { de: Record<string, string> } | undefined {
  const labels: Record<string, string> = {}
  if (typeof status === 'string' && READ_DISPLAY_STATUSES.has(status)) labels.status = PRESENTATION_FIELDS[status]![0]
  if (typeof priority === 'string' && Object.hasOwn(READ_PRIORITY_LABELS, priority)) labels.priority = READ_PRIORITY_LABELS[priority]!
  return Object.keys(labels).length ? { de: labels } : undefined
}

const PRESENTATION_HANDLES: Record<string, readonly [string, string]> = {
  M: ['Mailquelle', 'email source'], T: ['Mailverlauf', 'email conversation'],
  D: ['Dokumentquelle', 'document source'], V: ['Dokumentfassung', 'document version'],
  A: ['Anhang', 'attachment'], P: ['Kontakt', 'contact'], C: ['Firma', 'company'],
  E: ['Kalendereintrag', 'calendar entry'], K: ['Aktivität', 'activity'],
  N: ['Notiz', 'note'], F: ['Rechnung', 'invoice'], J: ['Deal', 'deal'],
  O: ['Projekt', 'project'], U: ['Nutzer', 'user'],
}

const PRESENTATION_FIELD_PATTERN = new RegExp(
  `(?<![\\w/-])(?:${Object.keys(PRESENTATION_FIELDS).filter(value => /[_./-]/.test(value) && !/\s/.test(value)).sort((left, right) => right.length - left.length)
    .map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\w/-]|\\.[A-Za-z0-9])`, 'g'
)
const PRESENTATION_BOOLEAN_PATTERN =
  /\b(negative_claims_allowed|complete_for_request|attendee_source_empty|missing_description_or_summary|has_more|done)\s*[=:]\s*(true|false|yes|no|ja|nein)\b/gi
const PRESENTATION_HANDLE_PATTERN = /(?<![\w])(?:[a-z][a-z0-9_]*(?::[a-z][a-z0-9_]*)*:)?(#[A-Za-z]{1,2}\d+)\b/g

// These are technical field families, not arbitrary numbers occurring in source prose. In
// particular deal_id(s), *_number and identifier are business content and are not in this list.
const PRESENTATION_IDENTIFIER_FAMILIES: Record<string, readonly [string, string]> = {
  person: ['Kontakt', 'contact'], contact: ['Kontakt', 'contact'],
  organization: ['Firma', 'company'], organisation: ['Firma', 'company'],
  org: ['Firma', 'company'], company: ['Firma', 'company'], customer: ['Firma', 'company'],
  thirdparty: ['Firma', 'company'], user: ['Nutzer', 'user'],
  author: ['Autor', 'author'], creator: ['Autor', 'author'], owner: ['Verantwortlicher', 'owner'],
  creator_user: ['Autor', 'author'], assigned_user: ['zuständiger Nutzer', 'assigned user'],
  owner_user: ['verantwortlicher Nutzer', 'owner'], mentioned_user: ['erwähnter Nutzer', 'mentioned user'],
  connected_user: ['verbundener Nutzer', 'connected user'], connected_provider_user: ['verbundener Nutzer', 'connected user'],
  note: ['Notiz', 'note'], activity: ['Aktivität', 'activity'], project: ['Projekt', 'project'],
  category: ['Kategorie', 'category'], lead: ['Interessent', 'lead'], invoice: ['Rechnung', 'invoice'],
  external: ['Quelle', 'source'], asset: ['Dokument', 'document'], asset_version: ['Dokumentfassung', 'document version'],
  email_message: ['Mailquelle', 'email source'], email_thread: ['Mailverlauf', 'email conversation'],
  email_attachment: ['Anhang', 'attachment'], message: ['Nachricht', 'message'], thread: ['Gespräch', 'conversation'],
  session: ['Gespräch', 'conversation'], run: ['Ausführung', 'execution'], broker_run: ['Lesung', 'read'],
  tool_broker_session: ['Lesung', 'read'], request: ['Anfrage', 'request'], attempt: ['Versuch', 'attempt'],
  tenant: ['Arbeitsbereich', 'workspace'], agent: ['Assistent', 'assistant'],
}
const PRESENTATION_UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
const PRESENTATION_IDENTIFIER_VALUE = `(?:${PRESENTATION_UUID}|[0-9]+)`
// The draft has a broker alias. The writer sees its typed reference after binding.
// Present both identically. A bare UUID, a filename or part of a URL is not such a token.
const MAIL_SOURCE_KIND = '(email_(?:message|thread|attachment))'
const MAIL_SOURCE_REFERENCE = new RegExp(
  `(?<![\\p{L}\\p{N}_./@-])(?:broker_${MAIL_SOURCE_KIND}_[1-9][0-9]*|${MAIL_SOURCE_KIND}:${PRESENTATION_UUID})` +
  `(?![\\p{L}\\p{N}_/@-]|[.:][\\p{L}\\p{N}_-])`, 'giu'
)
const PRESENTATION_QUOTED_IDENTIFIER = `["'\x60]?${PRESENTATION_IDENTIFIER_VALUE}["'\x60]?`
const PRESENTATION_IDENTIFIER_PAIR_PATTERN = new RegExp(
  `(?<![\\w/-])["'\x60]?((?:${Object.keys(PRESENTATION_IDENTIFIER_FAMILIES).join('|')})_ids?)["'\x60]?` +
  `(?:\\s*[=:]\\s*|\\s+)(\\[\\s*${PRESENTATION_QUOTED_IDENTIFIER}(?:\\s*,\\s*${PRESENTATION_QUOTED_IDENTIFIER})*\\s*\\]|${PRESENTATION_QUOTED_IDENTIFIER})` +
  `(?![\\w-]|\\.[A-Za-z0-9])`, 'gi'
)

function presentationBoolean(field: string, yes: boolean, english: boolean): string {
  const phrases: Record<string, readonly [string, string, string, string]> = {
    negative_claims_allowed: ['Lesung belegt keine Abwesenheit', 'Lesung erlaubt Abwesenheitsaussagen', 'read does not establish absence', 'read permits absence claims'],
    complete_for_request: ['für die Anfrage unvollständig', 'für die Anfrage vollständig', 'incomplete for this request', 'complete for this request'],
    attendee_source_empty: ['Teilnehmerquelle nicht leer', 'Teilnehmerquelle leer', 'attendee source not empty', 'attendee source empty'],
    missing_description_or_summary: ['keine fehlende Beschreibung oder Zusammenfassung gemeldet', 'Beschreibung oder Zusammenfassung fehlt', 'no missing description or summary reported', 'description or summary missing'],
    has_more: ['keine weitere Ergebnisseite gemeldet', 'weitere Ergebnisseiten vorhanden', 'no further result page reported', 'more result pages available'],
    done: ['noch nicht abgeschlossen', 'abgeschlossen', 'not completed yet', 'completed'],
  }
  return phrases[field][(english ? 2 : 0) + Number(yes)]
}

/**
 * Translate only product presentation text. Original tool results, source text and the durable
 * ledger must remain unchanged. This is separate from the unexecuted-tool-markup check above:
 * a real read receipt does not make its internal handles suitable for the visible answer.
 */
export function sanitizeAssistantPresentationText(
  responseText: string,
  options: AssistantPresentationSanitizationOptions = {}
): AssistantOutputSanitizationResult {
  const english = !!options.language && !options.language.toLowerCase().startsWith('de')
  const protectedParts: string[] = []
  let marker = '\u0000presentation'
  while (responseText.includes(marker)) marker += '_'
  // Reserve literal URLs/email addresses and, only on explicit caller instruction, requested
  // fenced code. In particular a real RFC URL ending in #status.404 is not a SARA reference.
  const protect = (part: string) => {
    const literal = part.replace(new RegExp(`${marker}(\\d+)\\u0000`, 'g'),
      (_match, index: string) => protectedParts[Number(index)])
    return `${marker}${protectedParts.push(literal) - 1}\u0000`
  }
  const mailLabels = (part: string) => !/email_/i.test(part) ? part : part.replace(MAIL_SOURCE_REFERENCE,
    (_token, alias: string | undefined, typed: string) =>
      PRESENTATION_IDENTIFIER_FAMILIES[(alias ?? typed).toLowerCase()]![Number(english)])
  const visibleText = responseText.replace(PROVIDER_TOOL_CONTROL_TAG, '')
  let text = options.preserveCodeBlocks
    ? visibleText.replace(/```[^\n]*\n[\s\S]*?```|~~~[^\n]*\n[\s\S]*?~~~/g, protect)
    : visibleText
  text = text.replace(/\[([^\]\n]+)\](\([^\n)]*\))/g,
    (link, caption: string, destination: string) =>
      protect(/^(?:broker_)?email_/i.test(caption) ? `[${mailLabels(caption)}]${destination}` : link))
  text = text.replace(/\b(?:https?:\/\/|mailto:|www\.)[^\s<>"`]+|\b[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, protect)
  // Keep original quotations intact. A typed source may follow the quoted subject
  // on the same line, so render it before protecting the heading from localization.
  text = text.replace(presentationQuotes, protect)
  text = text.replace(/^\s*>[^\n]*/gm, protect)
  text = mailLabels(text)
  text = text.replace(/\b(?:betreff|subject|titel|title|dateiname|filename)\s*(?:\*\*)?\s*:\s*(?:\*\*)?[^\n]*/giu, protect)
  text = text.replace(/^#{1,6}\s+[^\n]+/gm, protect)
  text = text.replace(/(?<![\w])[^\s<>"'`]*[\w-]\.[A-Za-z0-9]{1,16}(?![\w])/g,
    value => Object.hasOwn(PRESENTATION_FIELDS, value) || (options.confirmedWrite && /^data\.change(?:-|$)/.test(value)) ? value : protect(value))
  text = text.replace(/`([^`\n]+)`/g, (whole, value: string) => {
    // An exact enum in code notation is a disclosure; a backticked subject/title is data.
    if (Object.hasOwn(PRESENTATION_FIELDS, value) || value === 'open') {
      return protect(`\`${value === 'open' ? (english ? 'open' : 'offen') : PRESENTATION_FIELDS[value][Number(english)]}\``)
    }
    return /^(?:#[A-Za-z]{1,2}\d+|[a-z_]+\s*[=:])/.test(value) ? whole : protect(whole)
  })
  if (options.confirmedWrite) {
    const bound = options.confirmedWrite.identifierLabels
    const keys = Object.keys(bound).sort((a, b) => b.length - a.length)
    if (keys.length) text = text.replace(new RegExp(`(?<![\\w/:-])(?:${keys.map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\w/:-])`, 'g'),
      value => protect(bound[value]!))
    text = text.replace(/(?<![\w./-])data\.change(?![\w/]|\.[\w/])/g, () => protect(options.confirmedWrite!.operationLabel))
    text = text.replace(/(?<![\w./:-])state_after(?![\w/:-]|\.[\w/])/g, () => protect(english ? 'state after' : 'Zustand danach'))
  }
  text = text
    .replace(PRESENTATION_IDENTIFIER_PAIR_PATTERN, (_match, field: string, rawValue: string) => {
      const key = field.toLowerCase()
      const family = key.replace(/_ids?$/, '')
      const values = rawValue.match(new RegExp(PRESENTATION_IDENTIFIER_VALUE, 'gi')) ?? []
      return values.map(value => {
        const label = options.identifierLabels?.[`${key}:${value}`] ?? options.identifierLabels?.[value]
        return label && label !== value ? protect(label) : PRESENTATION_IDENTIFIER_FAMILIES[family][Number(english)]
      }).join(', ')
    })
    .replace(PRESENTATION_HANDLE_PATTERN, (_match, handle: string) => {
      const label = options.handleLabels?.[handle]
      return label ? protect(label) : (PRESENTATION_HANDLES[handle.slice(1).replace(/\d+$/, '').toUpperCase()]?.[Number(english)] ?? (english ? 'source' : 'Quelle'))
    })
    .replace(PRESENTATION_BOOLEAN_PATTERN, (_match, field: string, value: string) =>
      presentationBoolean(field.toLowerCase(), /^(true|yes|ja)$/i.test(value), english))
    .replace(/\bvorläufig\s*\/\s*tentative\b/giu, english ? 'tentative' : 'vorläufig')
    .replace(/\b(status|priority|priorität)(\s*(?:[=:]\s*|\s+))([a-z_]+)\b/gi, (whole, label: string, separator: string, value: string) => {
      const key = value.toLowerCase()
      const translated = key === 'open' ? (english ? 'open' : 'offen') : PRESENTATION_FIELDS[key]?.[Number(english)]
      return translated ? `${label}${key === 'open' ? ': ' : separator}${translated}` : whole
    })
    .replace(/\bamount(?=\s*[=:])/g, english ? 'amount' : 'Betrag')
    .replace(PRESENTATION_FIELD_PATTERN, field => PRESENTATION_FIELDS[field][Number(english)])
    .replace(/(?<![\w/-])([a-z][a-z0-9_]*?)_ids?(?![\w/-]|\.[A-Za-z0-9])/g, (_match, family: string) => {
      const labels: Record<string, readonly [string, string]> = {
        deal: ['Dealnummer', 'deal number'], invoice: ['Rechnungskennung', 'invoice identifier'],
        company: ['Firmenkennung', 'company identifier'], person: ['Personenkennung', 'person identifier'],
        user: ['Nutzerkennung', 'user identifier'], customer: ['Kundenkennung', 'customer identifier'],
      }
      return labels[family]?.[Number(english)] ?? `${family.replace(/_/g, ' ')} (${english ? 'identifier' : 'Kennung'})`
    })
    .replace(/\bMain-Tooling\b/g, english ? 'main tools' : 'Werkzeuge')
    .replace(/\bvorläufig\s*\/\s*vorläufig\b/gu, 'vorläufig')
    .replace(new RegExp(`${marker}(\\d+)\\u0000`, 'g'), (_match, index: string) => protectedParts[Number(index)])
  return text === responseText
    ? { corrected: false, responseText }
    : { corrected: true, responseText: text, reason: 'internal_presentation_tokens_translated' }
}
