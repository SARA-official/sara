import { withoutLinks } from './text'

/**
 * The question/request patterns the waiting rules (decision D3) recognise, and the machine-mail
 * classifiers that keep a newsletter or an out-of-office note from ever becoming an obligation.
 *
 * The owner's mail is mostly German, so German is a first-class pattern set, not a translation of
 * the English one. Every pattern has a stable id: it is written into the assessment's evidence as
 * `pattern:<id>`, so a reader can see which words made SARA say that someone is waiting.
 *
 * No model, no network, no cost. Matching runs on the sender's own text only (see `text.ts`).
 */

export type PatternLanguage = 'de' | 'en'

export interface RequestPattern {
  readonly id: string
  readonly language: PatternLanguage
  readonly test: RegExp
}

/**
 * Courtesy phrases that contain a request word but ask for nothing. They are removed before the
 * request scan, so "Bitte beachten Sie den Anhang" does not read as "bitte" = a request.
 */
const COURTESY_NOISE: readonly RegExp[] = [
  /bitte\s+(beachte[nt]?|beachten\s+sie|entschuldig\w*|haben\s+sie\s+verst(ä|ae)ndnis|um\s+verst(ä|ae)ndnis|nicht\s+antworten|antworten\s+sie\s+nicht\s+auf)/gi,
  /bitte\s+bewahren\s+sie/gi,
  /bitte\s+l(ö|oe)schen\s+sie\s+diese/gi,
  /please\s+(note|find|see|disregard|ignore|do\s+not\s+reply|don't\s+reply|be\s+advised|refer\s+to)/gi,
  /please\s+(delete|destroy)\s+this/gi,
  /if\s+you\s+have\s+(any\s+)?questions[^.?!]*/gi,
  /bei\s+(r(ü|ue)ck)?fragen[^.?!]*/gi,
  /f(ü|ue)r\s+r(ü|ue)ckfragen[^.?!]*/gi,
  /sollten\s+sie\s+(noch\s+)?fragen\s+haben[^.?!]*/gi,
  /haben\s+sie\s+(noch\s+)?fragen\s*\?/gi,
  /any\s+questions\s*\?/gi,
]

/**
 * A message whose own text is nothing but thanks or acknowledgement. The plan is explicit that a
 * thank-you note is no evidence that anyone is waiting.
 */
const ACKNOWLEDGEMENT_WORD =
  '(?:(?:vielen|besten|herzlichen|tausend)\\s+)?dank(?:e|esch(?:ö|oe)n)?(?:\\s+(?:dir|ihnen|euch))?|merci|alles\\s+klar|passt(?:\\s+so)?|perfekt|super|prima|sehr\\s+gut|gut|ok(?:ay)?|verstanden|sehr\\s+gerne|gerne|freut\\s+mich|wunderbar|top|thanks(?:\\s+a\\s+lot)?|thank\\s+you(?:\\s+very\\s+much)?|many\\s+thanks|cheers|great|perfect|noted|understood|sounds\\s+good|will\\s+do|got\\s+it|appreciate\\s+it|acknowledged'

/**
 * The whole message is thanks or acknowledgement, possibly several such phrases in a row
 * ("Alles klar, passt so."). The plan is explicit that such a note is no evidence of an
 * obligation in either direction.
 */
const ACKNOWLEDGEMENT_ONLY = new RegExp(
  `^(?:${ACKNOWLEDGEMENT_WORD})(?:[\\s.,!;:-]+(?:${ACKNOWLEDGEMENT_WORD}))*[\\s.!,:;)-]*$`,
  'i'
)

/** Ordered: the first match names the evidence, so the order is part of the contract. */
export const REQUEST_PATTERNS: readonly RequestPattern[] = [
  // --- German: explicit asks -------------------------------------------------------------
  { id: 'de.koennten_sie', language: 'de', test: /k(ö|oe)nnte[nst]*\s+(sie|du|ihr|wir)\b/i },
  { id: 'de.kannst_du', language: 'de', test: /kann(st|en)?\s+(du|sie|ihr|wir)\b/i },
  { id: 'de.wuerden_sie', language: 'de', test: /w(ü|ue)rde[nst]*\s+(sie|du|ihr)\b/i },
  { id: 'de.haetten_sie', language: 'de', test: /h(ä|ae)tte[nst]*\s+(sie|du|ihr)\b/i },
  { id: 'de.waere_es_moeglich', language: 'de', test: /w(ä|ae)re\s+es\s+m(ö|oe)glich\b/i },
  { id: 'de.darf_ich_bitten', language: 'de', test: /darf\s+ich\s+(dich|sie|euch)\s+bitten\b/i },
  { id: 'de.ich_bitte_um', language: 'de', test: /ich\s+bitte\s+(dich|sie|euch\s+)?um\b/i },
  { id: 'de.rueckmeldung', language: 'de', test: /r(ü|ue)ckmeldung\b/i },
  {
    id: 'de.bescheid',
    language: 'de',
    test: /\b(gib|geben\s+sie|gebt|sag|sagen\s+sie|sagst\s+du)\b[^.?!]{0,24}\bbescheid\b/i,
  },
  { id: 'de.bescheid_geben', language: 'de', test: /\bbescheid\s+(geben|sagen)\b/i },
  { id: 'de.lass_mich_wissen', language: 'de', test: /\blass(en\s+sie)?\s+(mich|uns)\s+wissen\b/i },
  { id: 'de.melde_dich', language: 'de', test: /\bmelde[ns]?\s+(dich|sie\s+sich|euch)\b/i },
  {
    id: 'de.schick_mir',
    language: 'de',
    test: /\b(schick|schicke|schicken\s+sie|send|sende|senden\s+sie|(ü|ue)bermittle|(ü|ue)bermitteln\s+sie)\s+(mir|uns)\b/i,
  },
  { id: 'de.teil_mir_mit', language: 'de', test: /\bteile?[nt]?\s+(sie\s+)?(mir|uns)\s+mit\b/i },
  { id: 'de.brauche', language: 'de', test: /\b(ich|wir)\s+(brauche[n]?|ben(ö|oe)tige[n]?)\b/i },
  { id: 'de.bis_wann', language: 'de', test: /\bbis\s+wann\b/i },
  {
    id: 'de.wann_passt',
    language: 'de',
    test: /\bwann\s+(passt|h(ä|ae)tt|k(ö|oe)nn|w(ü|ue)rd|geht)\w*\b/i,
  },
  { id: 'de.was_haeltst_du', language: 'de', test: /\bwas\s+h(ä|ae)l(t|st)\w*\s+(du|sie|ihr)\b/i },
  {
    id: 'de.bestaetigen',
    language: 'de',
    test: /\b(best(ä|ae)tige|best(ä|ae)tigen\s+sie|best(ä|ae)tigst\s+du|zur\s+best(ä|ae)tigung|freigabe|freigeben|zusage)\b/i,
  },
  { id: 'de.warte_auf', language: 'de', test: /\b(ich|wir)\s+warte[n]?\s+(noch\s+)?auf\b/i },
  {
    id: 'de.offene_frage',
    language: 'de',
    test: /\b(offene[nrs]?\s+(frage|punkt)|r(ü|ue)ckfrage)\b/i,
  },
  {
    id: 'de.antworte',
    language: 'de',
    test: /\b(antworte|antworten\s+sie|antwort\s+bis|um\s+antwort)\b/i,
  },
  {
    id: 'de.hast_du',
    language: 'de',
    test: /\b(hast\s+du|haben\s+sie|habt\s+ihr)\b[^.?!]{0,80}\?/i,
  },
  // The bare courtesy word is the weakest German signal, so it only matches when no more
  // specific ask did; the evidence then names the phrase that actually decided.
  { id: 'de.bitte', language: 'de', test: /\bbitte\b/i },
  // --- English: explicit asks ------------------------------------------------------------
  { id: 'en.could_you', language: 'en', test: /\bcould\s+you\b/i },
  { id: 'en.can_you', language: 'en', test: /\bcan\s+you\b/i },
  { id: 'en.would_you', language: 'en', test: /\bwould\s+you\b/i },
  { id: 'en.will_you', language: 'en', test: /\bwill\s+you\b/i },
  { id: 'en.are_you_able', language: 'en', test: /\bare\s+you\s+able\s+to\b/i },
  { id: 'en.please', language: 'en', test: /\bplease\b|\bkindly\b/i },
  { id: 'en.let_me_know', language: 'en', test: /\blet\s+(me|us)\s+know\b/i },
  { id: 'en.get_back_to_me', language: 'en', test: /\bget\s+back\s+to\s+(me|us)\b/i },
  { id: 'en.send_me', language: 'en', test: /\b(send|share|forward)\s+(me|us|it\s+to\s+me)\b/i },
  { id: 'en.any_update', language: 'en', test: /\bany\s+(update|news|progress)\b/i },
  { id: 'en.need', language: 'en', test: /\b(i|we)\s+(need|require)\b/i },
  {
    id: 'en.waiting_for',
    language: 'en',
    test: /\b(i|we)('m|'re|\s+am|\s+are)?\s*(still\s+)?waiting\s+(for|on)\b/i,
  },
  { id: 'en.by_when', language: 'en', test: /\bby\s+when\b|\bwhat('s|\s+is)\s+the\s+deadline\b/i },
  { id: 'en.when_can_you', language: 'en', test: /\bwhen\s+(can|could|will|would)\s+you\b/i },
  {
    id: 'en.confirm',
    language: 'en',
    test: /\b(confirm|confirmation|approve|approval|sign\s*-?\s*off)\b/i,
  },
  {
    id: 'en.what_do_you_think',
    language: 'en',
    test: /\bwhat\s+do\s+you\s+think\b|\byour\s+thoughts\b/i,
  },
  { id: 'en.follow_up', language: 'en', test: /\b(following|follow)\s+up\s+on\b/i },
  { id: 'en.do_you_have', language: 'en', test: /\bdo\s+you\s+have\b[^.?!]{0,80}\?/i },
]

/** A `?` that ends a real sentence, not one inside a link or an emoticon. */
const QUESTION_MARK = /[\p{L}\p{N}»"')\]]\s*\?/u

export interface RequestDetection {
  readonly hit: boolean
  /** Stable id of the first matching pattern, or `question_mark`; `null` when nothing matched. */
  readonly pattern: string | null
  readonly language: PatternLanguage | null
  /** The message says only "thanks" — explicitly not a request (plan 20-backend/07). */
  readonly acknowledgement: boolean
}

const NO_REQUEST: RequestDetection = {
  hit: false,
  pattern: null,
  language: null,
  acknowledgement: false,
}

/**
 * Does this message ask the recipient for something?
 *
 * `body` is the sender's own text with quotes and signature already removed; `subject` is the
 * subject with its reply prefixes removed. Subject-only evidence is accepted, because German
 * business mail routinely carries the whole request in the subject ("Freigabe bis Freitag?").
 */
export function detectRequest(body: string, subject: string): RequestDetection {
  // Links and addresses carry `?` and request words that say nothing; stripping them here too
  // makes the function safe to call on any text, not only on an already cleaned body.
  const own = withoutLinks(body).trim()
  if (own && ACKNOWLEDGEMENT_ONLY.test(own.replace(/\s+/g, ' ').trim()))
    return { ...NO_REQUEST, acknowledgement: true }
  const haystacks: Array<[string, string]> = [
    ['body', own],
    ['subject', withoutLinks(subject).trim()],
  ]
  for (const [, raw] of haystacks) {
    if (!raw) continue
    let text = raw
    for (const noise of COURTESY_NOISE) text = text.replace(noise, ' ')
    for (const pattern of REQUEST_PATTERNS) {
      if (pattern.test.test(text))
        return {
          hit: true,
          pattern: pattern.id,
          language: pattern.language,
          acknowledgement: false,
        }
    }
    if (QUESTION_MARK.test(text))
      return { hit: true, pattern: 'question_mark', language: null, acknowledgement: false }
  }
  return NO_REQUEST
}

export type AutomatedKind = 'bulk' | 'auto_reply' | 'unclassified'

export interface AutomatedMessage {
  readonly subject: string | null
  readonly body: string
  readonly fromAddress: string | null
  /** Lower-cased header names to their value; only the headers below are read. */
  readonly headers: Readonly<Record<string, string>>
  /** What the ingest pipeline flagged (`email_message.is_auto_generated`). */
  readonly isAutoGenerated: boolean
}

const BULK_LOCALPARTS =
  /^(no[-._]?reply|do[-._]?not[-._]?reply|dont[-._]?reply|kein[-._]?reply|nicht[-._]?antworten|newsletter|news|mailer[-._]?daemon|postmaster|bounce[-._]?\w*|mailing|automated?|automatisch\w*|system|robot|bot)$/i

const AUTO_REPLY_SUBJECT =
  /^(automatische?\s+(antwort|weiterleitung|benachrichtigung)|abwesenheit\w*|abwesend\b|out\s+of\s+(the\s+)?office|automatic\s+reply|auto\s*-?\s*reply|autoreply|undeliverable|unzustellbar|delivery\s+status\s+notification|read\s+receipt|lesebest(ä|ae)tigung)/i

const AUTO_REPLY_BODY =
  /(abwesenheitsnotiz|bin\s+(derzeit|aktuell|bis)\s+\w{0,20}\s*(nicht\s+)?(im\s+b(ü|ue)ro|erreichbar|au(ß|ss)er\s+haus)|befinde\s+mich\s+(im\s+urlaub|au(ß|ss)er\s+haus)|i\s+am\s+(currently\s+)?out\s+of\s+(the\s+)?office|i'?m\s+(currently\s+)?away|on\s+(annual\s+)?leave\s+until)/i

/**
 * Machine mail, and which kind. `null` means "a person wrote this".
 *
 * `bulk` never creates an obligation in either direction. `auto_reply` is not an answer either —
 * the rules skip it and keep looking at the human messages around it. `unclassified` is the
 * honest middle: the ingest flagged the message as generated but none of the markers above
 * explains why, so the rules refuse to state a direction for that conversation.
 */
export function classifyAutomated(message: AutomatedMessage): AutomatedKind | null {
  const header = (name: string) => (message.headers[name] ?? '').toLowerCase()
  const subject = (message.subject ?? '').trim()
  const precedence = header('precedence')
  if (
    header('list-unsubscribe') ||
    header('list-id') ||
    header('list-post') ||
    precedence === 'bulk' ||
    precedence === 'list' ||
    precedence === 'junk' ||
    /newsletter|abmelden|unsubscribe/i.test(subject)
  )
    return 'bulk'
  const localpart = (message.fromAddress ?? '').split('@')[0] ?? ''
  if (localpart && BULK_LOCALPARTS.test(localpart)) return 'bulk'
  if (
    header('auto-submitted').startsWith('auto-') ||
    header('x-autoreply') ||
    header('x-autorespond') ||
    header('x-auto-response-suppress') ||
    precedence === 'auto_reply' ||
    AUTO_REPLY_SUBJECT.test(subject) ||
    AUTO_REPLY_BODY.test(message.body)
  )
    return 'auto_reply'
  return message.isAutoGenerated ? 'unclassified' : null
}
