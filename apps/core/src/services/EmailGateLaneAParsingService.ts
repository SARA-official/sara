import { franc } from 'franc'
import PostalMime, { type Email as ParsedEmail } from 'postal-mime'
import { authenticate, type AuthenticateResult } from 'mailauth'
import type { Selectable } from 'kysely'
import type { Database } from '../config/database'

// `@postalsys/email-text-tools` does not currently ship TS declarations.
// Keep it behind this SARA interface so the rest of Lane A stays typed.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const emailTextTools = require('@postalsys/email-text-tools') as {
  htmlToText: (html: string) => string
}

const MAILAUTH_TIMEOUT_MS = 1500
type EmailMessageRow = Selectable<Database['email_message']>

export interface LaneAParsedArtifacts {
  rawMime: Buffer | null
  parsedEmail: ParsedEmail | null
  extractionStatus: 'complete' | 'partial' | 'headers_only' | 'unavailable' | 'error'
  bodyNewOnly: string | null
  bodyExcerpt: string | null
  language: string | null
  languageAnalysis: Record<string, unknown>
  authSummary: Record<string, unknown>
  cleanup: {
    signatureRemoved: boolean
    quotedTextRemoved: boolean
  }
}

type RawGraphHints = {
  bodyContent: string | null
  bodyPreview: string | null
  contentLanguage: string | null
}

function normalizeText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function toBase64(value: string): string {
  return value
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(Math.ceil(value.length / 4) * 4, '=')
}

function looksLikeMime(text: string): boolean {
  return /(^|\r?\n)[A-Za-z0-9-]+:\s+.+/.test(text) && /\r?\n\r?\n/.test(text)
}

function extractStoredRawMimeBuffer(raw: unknown): Buffer | null {
  if (!raw) return null

  const candidates: string[] = []
  if (typeof raw === 'string') {
    candidates.push(raw)
  } else if (typeof raw === 'object') {
    const record = raw as Record<string, unknown>
    const keys = [
      'raw_mime',
      'rawMime',
      'rfc822',
      'mime',
      'source',
      'raw',
      'content',
      'content_base64',
      'raw_base64',
    ]
    for (const key of keys) {
      const value = record[key]
      if (typeof value === 'string' && value.trim().length > 0) candidates.push(value)
    }
  }

  for (const candidate of candidates) {
    const trimmed = candidate.trim()
    if (!trimmed) continue

    if (looksLikeMime(trimmed)) {
      return Buffer.from(trimmed, 'utf8')
    }

    try {
      const decoded = Buffer.from(toBase64(trimmed), 'base64')
      const asText = decoded.toString('utf8')
      if (decoded.length > 0 && looksLikeMime(asText)) {
        return decoded
      }
    } catch {
      // ignore malformed base64 candidates
    }
  }

  return null
}

function normalizeLanguageTag(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().toLowerCase()
  if (!trimmed) return null
  const base = trimmed.split(/[;,]/)[0]?.split('-')[0]?.trim() || ''
  return /^[a-z]{2,3}$/.test(base) ? base : null
}

function toEmailString(input: unknown): string | null {
  if (!input) return null
  if (typeof input === 'string') {
    const value = input.trim()
    return value.length > 0 ? value : null
  }
  if (typeof input === 'object') {
    const record = input as Record<string, unknown>
    const email = typeof record.email === 'string' ? record.email.trim() : ''
    const name = typeof record.name === 'string' ? record.name.trim() : ''
    if (name && email) return `"${name}" <${email}>`
    if (email) return email
    if (name) return name
  }
  return null
}

function toAddressList(input: unknown): string[] {
  if (!input) return []
  if (Array.isArray(input)) {
    return input
      .map((item) => toEmailString(item))
      .filter((value): value is string => Boolean(value))
  }
  const single = toEmailString(input)
  return single ? [single] : []
}

function buildSyntheticMime(message: EmailMessageRow): Buffer {
  const headers = [
    `From: ${toEmailString(message.from_addr) || 'unknown@example.com'}`,
    `To: ${toAddressList(message.to_addrs).join(', ') || 'undisclosed-recipients:;'}`,
    ...(toAddressList(message.cc_addrs).length > 0
      ? [`Cc: ${toAddressList(message.cc_addrs).join(', ')}`]
      : []),
    `Date: ${(message.received_at || new Date()).toUTCString()}`,
    `Subject: ${message.subject || '(no subject)'}`,
    'MIME-Version: 1.0',
    `Content-Type: ${message.body_html ? 'text/html' : 'text/plain'}; charset="utf-8"`,
  ]

  const body =
    normalizeText(message.body_html) ||
    normalizeText(message.body_text) ||
    normalizeText(message.snippet) ||
    ''
  return Buffer.from(`${headers.join('\r\n')}\r\n\r\n${body}\r\n`, 'utf8')
}

function stripTransportNoise(input: string): {
  text: string
  quotedTextRemoved: boolean
  signatureRemoved: boolean
} {
  const isQuotedLine = (lower: string) =>
    lower.startsWith('>') ||
    lower.startsWith('am ') ||
    lower.startsWith('on ') ||
    lower.includes('-----original message-----') ||
    lower.includes('-----ursprüngliche nachricht-----') ||
    lower.includes('-----weitergeleitete nachricht-----') ||
    lower.includes('from: ') ||
    lower.includes('von: ') ||
    lower.includes('subject: ') ||
    lower.includes('betreff: ') ||
    lower.includes('to: ') ||
    lower.includes('an: ') ||
    lower.includes('cc: ')

  const lines = input.split(/\r?\n/)
  const kept: string[] = []
  let quotedTextRemoved = false
  let signatureRemoved = false
  let stopAtSignature = false

  for (const line of lines) {
    const trimmed = line.trim()
    const lower = trimmed.toLowerCase()

    if (stopAtSignature) {
      if (isQuotedLine(lower)) quotedTextRemoved = true
      signatureRemoved = true
      continue
    }

    if (
      lower === '--' ||
      lower === '-- ' ||
      lower === '___' ||
      lower.startsWith('sent from my ') ||
      lower.startsWith('gesendet von meinem ') ||
      lower.startsWith('mit freundlichen grüßen') ||
      lower.startsWith('best regards') ||
      lower.startsWith('kind regards')
    ) {
      stopAtSignature = true
      signatureRemoved = true
      continue
    }

    if (isQuotedLine(lower)) {
      quotedTextRemoved = true
      continue
    }

    kept.push(line)
  }

  return {
    text: kept
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
    quotedTextRemoved,
    signatureRemoved,
  }
}

function mapFrancLanguage(code: string): string | null {
  const map: Record<string, string> = {
    eng: 'en',
    deu: 'de',
    fra: 'fr',
    spa: 'es',
    ita: 'it',
    nld: 'nl',
    por: 'pt',
    pol: 'pl',
    ces: 'cs',
    slk: 'sk',
    slv: 'sl',
    hun: 'hu',
    ron: 'ro',
    tur: 'tr',
    ukr: 'uk',
    rus: 'ru',
  }

  return map[code] || null
}

const LANGUAGE_TERMS: Record<string, string[]> = {
  en: [
    'the',
    'and',
    'you',
    'your',
    'this',
    'from',
    'email',
    'test',
    'testing',
    'hello',
    'hi',
    'dear',
    'meeting',
    'payment',
    'invoice',
    'renewal',
    'accepted',
    'declined',
  ],
  de: [
    'der',
    'die',
    'das',
    'und',
    'sie',
    'ihr',
    'deine',
    'deinem',
    'dein',
    'zahlung',
    'rechnung',
    'termin',
    'einladung',
    'angenommen',
    'abgelehnt',
    'jänner',
    'konto',
    'aktivitäten',
    'freund',
    'bestätigt',
  ],
  fr: ['bonjour', 'merci', 'votre', 'paiement', 'janvier', 'activité', 'invitation'],
  es: ['hola', 'gracias', 'pago', 'comprobante', 'solicitado', 'enviado', 'su'],
  pt: ['olá', 'pagamento', 'benefícios', 'gratuitos', 'empresa', 'funcionarios', 'para'],
  nl: ['hallo', 'betaling', 'vergadering', 'jouw', 'uw', 'afspraak', 'geaccepteerd'],
  sk: ['rezervácia', 'potvrdená', 'ďakujeme', 'vaša', 'potvrdenie'],
}

function detectLanguageHeuristic(input: string): {
  language: string | null
  source: string
  matched_terms: string[]
  scores?: Record<string, number>
} {
  const normalized = input.toLowerCase()
  const scores: Record<string, number> = {}
  const matchedByLanguage: Record<string, string[]> = {}

  for (const [language, terms] of Object.entries(LANGUAGE_TERMS)) {
    const matches = terms.filter((term) => normalized.includes(term))
    matchedByLanguage[language] = matches
    scores[language] = matches.length
  }

  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1])
  const [best, second] = ranked
  if (!best || best[1] === 0) {
    return { language: null, source: 'heuristic_none', matched_terms: [], scores }
  }

  const bestLanguage = best[0]
  const bestScore = best[1]
  const secondScore = second?.[1] ?? 0
  const matchedTerms = matchedByLanguage[bestLanguage] || []

  const isStrongMajority = bestScore >= 2 && bestScore >= secondScore + 1
  const isSingleHighConfidenceGermanOrEnglish =
    bestScore >= 1 && secondScore === 0 && (bestLanguage === 'de' || bestLanguage === 'en')

  if (isStrongMajority || isSingleHighConfidenceGermanOrEnglish) {
    return {
      language: bestLanguage,
      source: 'heuristic_terms',
      matched_terms: matchedTerms,
      scores,
    }
  }

  return { language: null, source: 'heuristic_ambiguous', matched_terms: matchedTerms, scores }
}

function extractGraphHints(raw: unknown, rawHeaders: unknown): RawGraphHints {
  const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const body =
    record.body && typeof record.body === 'object' ? (record.body as Record<string, unknown>) : {}
  const internetMessageHeaders = Array.isArray(record.internetMessageHeaders)
    ? record.internetMessageHeaders
    : Array.isArray(rawHeaders)
      ? rawHeaders
      : []

  let contentLanguage: string | null = null
  for (const entry of internetMessageHeaders) {
    if (!entry || typeof entry !== 'object') continue
    const header = entry as Record<string, unknown>
    const name = typeof header.name === 'string' ? header.name.toLowerCase() : ''
    const value = typeof header.value === 'string' ? header.value : ''
    if (name === 'content-language' || name === 'accept-language') {
      contentLanguage = normalizeLanguageTag(value)
      if (contentLanguage) break
    }
    if (!contentLanguage && name === 'x-forefront-antispam-report-untrusted') {
      const langMatch = value.match(/(?:^|;)LANG:([A-Za-z-]+)/)
      contentLanguage = normalizeLanguageTag(langMatch?.[1] || null)
    }
  }

  return {
    bodyContent: normalizeText(body.content),
    bodyPreview: normalizeText(record.bodyPreview),
    contentLanguage,
  }
}

function detectLanguageDetailed(
  input: string,
  fallback?: string | null,
  explicitHint?: string | null
): {
  language: string | null
  analysis: Record<string, unknown>
} {
  const normalized = input.replace(/\s+/g, ' ').trim()
  const fallbackLanguage = fallback || null
  const explicitLanguage = explicitHint || null
  const heuristic = detectLanguageHeuristic(` ${normalized} `)

  if (explicitLanguage) {
    return {
      language: explicitLanguage,
      analysis: {
        source: 'header_language_hint',
        probe_length: normalized.length,
        fallback_language: fallbackLanguage,
        explicit_language: explicitLanguage,
        matched_terms: heuristic.matched_terms,
        heuristic_scores: heuristic.scores || {},
      },
    }
  }

  if (normalized.length < 20) {
    return {
      language: heuristic.language || fallbackLanguage,
      analysis: {
        source: heuristic.language
          ? 'heuristic_short_probe'
          : fallbackLanguage
            ? 'stored_fallback_short_probe'
            : 'no_usable_text',
        probe_length: normalized.length,
        fallback_language: fallbackLanguage,
        matched_terms: heuristic.matched_terms,
        heuristic_scores: heuristic.scores || {},
        reason: normalized.length === 0 ? 'empty_probe' : 'probe_too_short',
      },
    }
  }

  const tokenCount = normalized.split(/\s+/).filter(Boolean).length
  if (heuristic.language && (heuristic.language === 'de' || heuristic.language === 'en')) {
    return {
      language: heuristic.language,
      analysis: {
        source: heuristic.source,
        probe_length: normalized.length,
        token_count: tokenCount,
        fallback_language: fallbackLanguage,
        matched_terms: heuristic.matched_terms,
        heuristic_scores: heuristic.scores || {},
      },
    }
  }

  const francCode = franc(normalized, { minLength: 40 })
  if (francCode && francCode !== 'und') {
    const mapped = mapFrancLanguage(francCode) || fallbackLanguage || null
    const shouldTrustFranc =
      Boolean(mapped) &&
      (tokenCount >= 12 || normalized.length >= 120 || !['de', 'en'].includes(mapped || ''))

    if (shouldTrustFranc) {
      return {
        language: mapped,
        analysis: {
          source: mapFrancLanguage(francCode)
            ? 'franc'
            : fallbackLanguage
              ? 'stored_fallback'
              : 'none',
          probe_length: normalized.length,
          token_count: tokenCount,
          fallback_language: fallbackLanguage,
          franc_code: francCode,
          matched_terms: heuristic.matched_terms,
          heuristic_scores: heuristic.scores || {},
        },
      }
    }
  }

  if (heuristic.language) {
    return {
      language: heuristic.language,
      analysis: {
        source: heuristic.source,
        probe_length: normalized.length,
        token_count: tokenCount,
        fallback_language: fallbackLanguage,
        franc_code: francCode,
        matched_terms: heuristic.matched_terms,
        heuristic_scores: heuristic.scores || {},
      },
    }
  }

  return {
    language: fallbackLanguage,
    analysis: {
      source: fallbackLanguage ? 'stored_fallback' : 'undetermined_after_probe',
      probe_length: normalized.length,
      token_count: tokenCount,
      fallback_language: fallbackLanguage,
      franc_code: francCode,
      matched_terms: heuristic.matched_terms,
      heuristic_scores: heuristic.scores || {},
    },
  }
}

// Only stored header fields are evidence; body text and synthetic MIME are never auth sources.
function authenticationResultsHeaders(rawHeaders: unknown): string[] {
  if (typeof rawHeaders === 'string') {
    return rawHeaders
      .split(/\r?\n\r?\n/)[0]
      .split(/\r?\n(?![ \t])/)
      .flatMap((line) => {
        const match = /^authentication-results:\s*([\s\S]*)$/i.exec(line)
        return match ? [match[1].replace(/\r?\n[ \t]+/g, ' ')] : []
      })
  }
  if (!Array.isArray(rawHeaders)) return []
  return rawHeaders.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return []
    const record = entry as Record<string, unknown>
    const name = Array.isArray(entry) ? entry[0] : record.name
    const value = Array.isArray(entry) ? entry[1] : record.value
    return typeof name === 'string' &&
      name.toLowerCase() === 'authentication-results' &&
      typeof value === 'string'
      ? [value.replace(/\r?\n[ \t]+/g, ' ')]
      : []
  })
}

function senderDomain(message: EmailMessageRow): string | null {
  const from = message.from_addr as { email?: string } | null
  const address = message.from_email_norm || from?.email
  return typeof address === 'string' ? address.split('@')[1]?.toLowerCase() || null : null
}

/** RFC fields split only outside comments/quoted values; mail text is never input here. */
function authenticationResultFields(header: string): string[] | null {
  const fields: string[] = []
  let field = '',
    depth = 0,
    quoted = false,
    escaped = false
  for (const character of header) {
    if (escaped) {
      if (!depth) field += character
      escaped = false
    } else if (character === '\\' && (quoted || depth > 0)) {
      if (!depth) field += character
      escaped = true
    } else if (depth > 0) {
      if (character === '(') depth++
      if (character === ')') depth--
    } else if (character === '"') {
      quoted = !quoted
      field += character
    } else if (!quoted && character === '(') {
      depth++
      field += ' '
    } else if (!quoted && character === ';') {
      fields.push(field.trim())
      field = ''
    } else {
      field += character
    }
  }
  if (quoted || depth || escaped) return null
  fields.push(field.trim())
  return fields
}

function summarizeAuthFromHeaders(message: EmailMessageRow): Record<string, unknown> {
  const fromDomain = senderDomain(message)
  const base = {
    source: 'unavailable',
    verdict: 'unavailable',
    from_domain: fromDomain,
    aligned: false,
    dmarc_aligned: false,
    spf_pass: false,
    dkim_pass: false,
    dmarc_pass: false,
    spf_result: 'unknown',
    dkim_result: 'unknown',
    dmarc_result: 'unknown',
    raw_headers_present: Boolean(message.raw_headers),
    raw_message_present: Boolean(message.raw),
    provider: message.source_provider,
  }
  // IMAP currently stores parsed, lossy header objects and has no trusted authserv identity.
  if (message.source_provider !== 'google' && message.source_provider !== 'microsoft') return base
  for (const header of authenticationResultsHeaders(message.raw_headers)) {
    // Provider headers are prepended. Once its topmost identity matches, no lower
    // header (even one with the same identity) may supply or upgrade the evidence.
    const authservId = /^\s*([a-z0-9.-]+)(?=[\s;(]|$)/i.exec(header)?.[1].toLowerCase()
    const trusted =
      message.source_provider === 'google'
        ? authservId === 'mx.google.com'
        : authservId === 'mx.microsoft.com' ||
          Boolean(authservId && /^[a-z0-9.-]+\.protection\.outlook\.com$/.test(authservId))
    if (!trusted) continue
    const parts = authenticationResultFields(header)
    const identity = parts
      ?.shift()
      ?.toLowerCase()
      .replace(/\s+\d+$/, '')
    if (!parts || identity !== authservId) {
      return { ...base, source: 'authentication_results', authserv_id: authservId }
    }
    const methods: Record<
      string,
      Array<{ result: string; from: string | null; domain: string | null }>
    > = {}
    for (const part of parts) {
      const method = /^(spf|dkim|dmarc)(?:\/\d+)?\s*=\s*([a-z]+)\b/i.exec(part)
      if (!method) continue
      const tokens = part.match(/(?:[^\s"]+|"(?:\\.|[^"\\])*")+/g) || []
      const property = (key: string) => {
        const token = tokens.find((token) => token.toLowerCase().startsWith(`${key}=`))
        return (
          token
            ?.slice(key.length + 1)
            .replace(/^"|"$/g, '')
            .toLowerCase() || null
        )
      }
      const key = method[1].toLowerCase()
      ;(methods[key] ||= []).push({
        result: method[2].toLowerCase(),
        from: property('header.from'),
        domain: property('header.d'),
      })
    }
    const spf = methods.spf?.[0]?.result || 'none'
    const dkim =
      methods.dkim?.find((entry) => entry.result === 'pass')?.result ||
      methods.dkim?.[0]?.result ||
      'none'
    const dmarc = methods.dmarc?.find((entry) => entry.from === fromDomain)
    const aligned = Boolean(fromDomain && dmarc?.result === 'pass')
    return {
      ...base,
      source: 'authentication_results',
      authserv_id: authservId,
      verdict: aligned ? 'verified' : dmarc?.result === 'fail' ? 'failed' : 'unavailable',
      aligned,
      dmarc_aligned: aligned,
      header_from: dmarc?.from || null,
      dkim_domains: (methods.dkim || []).map((entry) => ({
        domain: entry.domain,
        result: entry.result,
      })),
      spf_result: spf,
      dkim_result: dkim,
      dmarc_result: dmarc?.result || 'none',
      spf_pass: spf === 'pass',
      dkim_pass: dkim === 'pass',
      dmarc_pass: aligned,
    }
  }
  return base
}

async function authenticateWithTimeout(rawMime: Buffer): Promise<AuthenticateResult | null> {
  try {
    const result = await Promise.race([
      authenticate(rawMime, {
        trustReceived: true,
        disableArc: true,
        disableBimi: true,
      }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), MAILAUTH_TIMEOUT_MS)),
    ])
    return result
  } catch {
    return null
  }
}

function summarizeImapRspamdAuth(
  message: EmailMessageRow,
  fallback: Record<string, unknown>
): Record<string, unknown> {
  const symbols = message.rspamd_symbols
  if (!symbols || typeof symbols !== 'object' || Array.isArray(symbols)) return fallback
  const has = (name: string) => Object.prototype.hasOwnProperty.call(symbols, name)
  const dkimPass = has('R_DKIM_ALLOW')
  const dkimFail = has('R_DKIM_REJECT')
  const dmarcPass = has('DMARC_POLICY_ALLOW')
  const dmarcFail = has('DMARC_POLICY_REJECT') || has('DMARC_POLICY_QUARANTINE')
  const dkimChecked = dkimPass || dkimFail || has('R_DKIM_TEMPFAIL') ||
    has('R_DKIM_PERMFAIL') || has('R_DKIM_NA') || has('DKIM_TRACE')
  if (!dkimChecked && !dmarcPass && !dmarcFail) return fallback

  // This scan has the original MIME but no delivering IP. SPF is not evidence here.
  return {
    ...fallback,
    source: 'rspamd_dkim',
    verdict: dmarcPass ? 'verified' : dmarcFail ? 'failed' : 'unavailable',
    aligned: dmarcPass,
    dmarc_aligned: dmarcPass,
    dkim_pass: dkimPass,
    dmarc_pass: dmarcPass,
    dkim_result: dkimPass ? 'pass' : dkimFail ? 'fail' : 'none',
    dmarc_result: dmarcPass ? 'pass' : dmarcFail ? 'fail' : 'none',
  }
}

function summarizeMailauthResult(
  result: AuthenticateResult | null,
  fallback: Record<string, unknown>
): Record<string, unknown> {
  if (!result) {
    return {
      ...fallback,
      source: 'mailauth_timeout_or_error',
    }
  }

  const dkimResult = result.dkim?.results?.some((entry) => entry.status?.result === 'pass')
    ? 'pass'
    : result.dkim?.results?.[0]?.status?.result || 'none'
  const spfResult = result.spf ? result.spf.status.result : 'none'
  const dmarcResult = result.dmarc ? result.dmarc.status.result : 'none'

  // DMARC fail synthesized from missing SPF/DKIM is absence of evidence, not failure.
  const hasEvidence =
    dkimResult === 'pass' ||
    dkimResult === 'fail' ||
    spfResult === 'pass' ||
    spfResult === 'fail' ||
    spfResult === 'softfail'
  const fromDomains = result.dkim?.headerFrom || []
  const matchesFrom =
    fromDomains.length === 1 && fromDomains[0].toLowerCase() === fallback.from_domain
  const aligned = hasEvidence && matchesFrom && dmarcResult === 'pass'
  return {
    ...fallback,
    source: 'mailauth',
    verdict: aligned
      ? 'verified'
      : hasEvidence && matchesFrom && dmarcResult === 'fail'
        ? 'failed'
        : 'unavailable',
    aligned,
    dmarc_aligned: aligned,
    spf_result: spfResult,
    dkim_result: dkimResult,
    dmarc_result: hasEvidence && matchesFrom ? dmarcResult : 'none',
    spf_pass: spfResult === 'pass',
    dkim_pass: dkimResult === 'pass',
    dmarc_pass: aligned,
    received_chain_length: Array.isArray(result.receivedChain) ? result.receivedChain.length : 0,
  }
}

export class EmailGateLaneAParsingService {
  constructor(
    private readonly authProbe: (
      rawMime: Buffer
    ) => Promise<AuthenticateResult | null> = authenticateWithTimeout
  ) {}

  async extractArtifacts(message: EmailMessageRow): Promise<LaneAParsedArtifacts> {
    const graphHints = extractGraphHints(message.raw, message.raw_headers)
    const storedRawMime = extractStoredRawMimeBuffer(message.raw)
    const rawMime = storedRawMime || buildSyntheticMime(message)
    let parsedEmail: ParsedEmail | null = null
    let extractionStatus: LaneAParsedArtifacts['extractionStatus'] = 'unavailable'

    try {
      parsedEmail = await PostalMime.parse(rawMime)
    } catch {
      parsedEmail = null
      extractionStatus = message.body_clean_text
        ? 'partial'
        : message.raw_headers
          ? 'headers_only'
          : 'error'
    }

    const parsedHtml = normalizeText(parsedEmail?.html)
    const parsedText = normalizeText(parsedEmail?.text)
    const projectedText =
      parsedText ||
      (parsedHtml ? normalizeText(emailTextTools.htmlToText(parsedHtml)) : null) ||
      graphHints.bodyContent ||
      graphHints.bodyPreview ||
      normalizeText(message.body_clean_text) ||
      normalizeText(message.body_text) ||
      normalizeText(message.snippet)

    const cleaned = projectedText
      ? stripTransportNoise(projectedText)
      : {
          text: '',
          quotedTextRemoved: Boolean(message.quoted_text_removed),
          signatureRemoved: Boolean(message.signature_removed),
        }

    const bodyNewOnly =
      normalizeText(cleaned.text) ||
      normalizeText(message.body_clean_text) ||
      normalizeText(message.body_text)
    const bodyExcerpt = bodyNewOnly ? bodyNewOnly.slice(0, 600) : normalizeText(message.snippet)

    if (extractionStatus === 'unavailable') {
      extractionStatus = bodyNewOnly
        ? 'complete'
        : normalizeText(message.body_text)
          ? 'partial'
          : message.raw_headers
            ? 'headers_only'
            : 'unavailable'
    }

    const languageProbe = [
      normalizeText(parsedEmail?.subject),
      bodyNewOnly,
      normalizeText(message.subject),
      normalizeText(message.snippet),
    ]
      .filter(Boolean)
      .join(' ')
    const languageResult = detectLanguageDetailed(
      languageProbe,
      normalizeText(message.language),
      graphHints.contentLanguage
    )
    const language = languageResult.language

    const fallbackAuth = summarizeAuthFromHeaders(message)
    const authSummary =
      message.source_provider === 'imap'
        ? summarizeImapRspamdAuth(message, fallbackAuth)
        : fallbackAuth.source === 'authentication_results' || !storedRawMime
          ? fallbackAuth
          : summarizeMailauthResult(await this.authProbe(storedRawMime), fallbackAuth)

    return {
      rawMime,
      parsedEmail,
      extractionStatus,
      bodyNewOnly,
      bodyExcerpt,
      language,
      languageAnalysis: languageResult.analysis,
      authSummary,
      cleanup: {
        signatureRemoved: cleaned.signatureRemoved,
        quotedTextRemoved: cleaned.quotedTextRemoved,
      },
    }
  }
}

export const emailGateLaneAParsingService = new EmailGateLaneAParsingService()
