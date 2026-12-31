import { developmentKnowledgeFields, developmentMechanical, rankingTerm, type DevelopmentActionObject } from './developmentKnowledgeRelevance'

const questionWords = new Set('was wie warum wo wann welche welcher welches wer ob gibt how what why where when which who does is are can'.split(' '))
const stopWords = new Set(`und oder der die das den dem des ein eine einen einem einer eines im in am an auf aus bei bis für fuer mit von vom
zu zum zur ist sind war wird werden wurde nicht kein keine wie was wer wo wann warum ob dass da so auch noch nur schon
als aber denn doch sich es er sie wir ihr ich du man hat haben habe sein ihre ihren seine diese dieser dieses jetzt heute
the a an and or of to in on at for with by from is are was were be been not no as it this that these those what which who
how why when where do does did can could should would will has have had into over under about than then also only just
all any some per via vs`.split(/\s+/u))

export const developmentCardToken = /^\d{1,2}\.\d{1,3}$/u
const stepToken = /^[Ss]\d{1,3}[a-z]?$/u
const eventToken = /^evt_[0-9a-f]{32}$/u
export function developmentNamedObjects(question: string): DevelopmentActionObject[] {
  const objects: DevelopmentActionObject[] = []
  const tokens = classifyDevelopmentQuestion(question.replace(/\b\d+\.\d+\s*%/gu, ' ')).tokens
  for (const [index, token] of tokens.entries()) {
    if (developmentCardToken.test(token) && !/^(?:ms|s|kg|eur)$/iu.test(tokens[index + 1] ?? '')
      && !/^(?:version|release|v)$/iu.test(tokens[index - 1] ?? ''))
      objects.push({ type: 'card', key: token })
    else if (stepToken.test(token)) objects.push({ type: 'step', key: developmentCardToken.test(tokens[index - 1] ?? '') ? tokens[index - 1] + ' ' + token : token })
    else if (/^(?:\.\/)?(?:[\p{L}\d_.-]+\/)+[\p{L}\d_.-]+\.[a-z]+$/iu.test(token))
      objects.push({ type: 'file', key: token })
  }
  return objects
}

const identifierPatterns = [
  /^\p{Nd}{1,2}\.\p{Nd}{1,3}$/u, /^[Ss]\p{Nd}{1,3}[a-z]?$/u, /^#\p{Nd}+$/u, /^[FP]\p{Nd}{1,2}$/u,
  /^[0-9a-f]{7,40}$/u, /\//u, /^[\p{L}\p{N}_-]+\.(?:ts|tsx|js|mjs|cjs|py|sql|md|json|sh|yml|yaml|css|txt)$/u,
  /^[A-Z][A-Z0-9]*(?:[_-][A-Z0-9]+)+$/u, /^[a-z]+[A-Z][\p{L}\p{N}_]*$/u,
  /^[A-Za-z]+_[\p{L}\p{N}_]+$/u, /\p{Nd}.*[-.]|[-.].*\p{Nd}/u,
]
const isIdentifier = (token: string) => rankingTerm(token) && identifierPatterns.some(pattern => pattern.test(token))

export function classifyDevelopmentQuestion(question: string): { route: 'identifier' | 'sentence'; style: 'ID' | 'KW' | 'NL'; tokens: string[]; openTopic: boolean } {
  const tokens = (question.match(/[\p{L}\p{N}_#][\p{L}\p{N}_.\-/#:]*/gu) ?? [])
    .map(token => token.replace(/^[.\-,;:()"'?!]+|[.\-,;:()"'?!]+$/gu, '')).filter(Boolean)
  const content = tokens.filter(token => !stopWords.has(token.toLowerCase()) && !questionWords.has(token.toLowerCase()))
  const share = content.length ? content.filter(isIdentifier).length / content.length : 1
  const style = share >= 0.5 ? 'ID' : content.length === tokens.length && content.length < 6 && !question.includes('?') ? 'KW' : 'NL'
  const hasIdentifier = tokens.some(token => isIdentifier(token) || token.startsWith('lane:'))
  return { route: style === 'NL' && !hasIdentifier ? 'sentence' : 'identifier', style, tokens,
    openTopic: !hasIdentifier && content.length > 1 }
}

// Literal scope names only. The existing question ranker and Jev decide relevance.
export function namesDevelopmentScope(question: string) {
  // An explicitly excluded scope is not a request for its records.
  const positive = question.replace(/\b(?:kein(?:e|en|er|em|es)?|nicht|ohne|no|not|without)\s+(?:(?:die|meine|deine|the|your|my)\s+)?(?:dev|development|entwicklung|harness)\b/giu, '')
  const tokens = classifyDevelopmentQuestion(positive).tokens
  return /(?:\b(?:card|karte|teilplan|subplan)\s+\d+\.\d+|\b\d+\.\d+\s+S\d+\b|\b(?:apps|packages|database|scripts|docs)\/[\w./-]+\.\w+)/iu.test(positive)
    || tokens.some(token => token.toLowerCase().split(/[.:-]/u)
    .some(part => ['dev', 'development', 'entwicklung', 'harness'].includes(part)))
}

export function developmentSentenceWords(tokens: readonly string[]) {
  return tokens.filter(token => {
    const word = token.toLowerCase()
    return rankingTerm(token) && !stopWords.has(word) && !questionWords.has(word)
  }).join(' ')
}

/** Cosine floor of the meaning list behind `--similar` and the miss count. */
export const DEVELOPMENT_SIMILARITY_FLOOR = 0.45

export function fuseDevelopmentSentenceRanks(
  wordIds: readonly string[], semanticRanks: ReadonlyMap<string, number>,
) {
  const wordRanks = new Map(wordIds.map((id, index) => [id, index + 1]))
  const score = (rank: number | undefined) => rank === undefined ? 0 : 1 / (60 + rank)
  const fused = new Map(wordIds.map(id => [id, score(wordRanks.get(id))]))
  for (const [id, rank] of semanticRanks) fused.set(id, (fused.get(id) ?? 0) + score(rank))
  return [...fused].sort(([left, leftScore], [right, rightScore]) =>
    rightScore - leftScore || (wordRanks.get(left) ?? Infinity) - (wordRanks.get(right) ?? Infinity)
    || left.localeCompare(right)).map(([id]) => id)
}

export function developmentFileBasename(token: string) {
  return token.slice(token.lastIndexOf('/') + 1)
}

const laneOf = (ruleKey: unknown) => typeof ruleKey === 'string' ? /^lane:([^/]+)\//u.exec(ruleKey)?.[1] : undefined
const laneName = (token: string) => token.replace(/^lane:/u, '')

/** Identity can nominate an assertion for admission. It never grants access to the assertion. */
export function developmentIdentifierMatches(tokens: readonly string[]) {
  const events = [...new Set(tokens.filter(token => eventToken.test(token)))]
  const eventOrder = new Map(events.map((token, index) => [token, index]))
  const laneNames = new Set(tokens.map(laneName))
  const issueOrder = (label: unknown, fields: Record<string, unknown>) => {
    if (label !== 'dev.issue') return Infinity
    return Math.min(eventOrder.get(String(fields.issue_id)) ?? Infinity, eventOrder.get(String(fields.event_id)) ?? Infinity)
  }
  return {
    issueOrder,
    lane(fields: Record<string, unknown>) {
      const lane = laneOf(fields.rule_key)
      return lane && laneNames.has(lane) ? lane : undefined
    },
    eventOrder,
  }
}

/** Rank the object matches among already admitted current records. Word search supplies the remaining order. */
export function rankDevelopmentIdentifiers(
  tokens: readonly string[],
  matches: ReturnType<typeof developmentIdentifierMatches>,
  records: Array<Record<string, unknown>>,
  objectUnitIds: ReadonlySet<string>,
  resolvedTokens: ReadonlySet<string>,
  now: number,
) {
  const candidates = records.map(record => {
    const fields = developmentKnowledgeFields(record.qualifiers)
    const id = String(record.ref).slice('atomic_unit:'.length)
    return { id, record, fields, lane: matches.lane(fields), issueOrder: matches.issueOrder(record.label_key, fields) }
  })
  const lanes = new Set(candidates.flatMap(candidate => candidate.lane ?? []))
  const lane = tokens.map(laneName).find(name => lanes.has(name))
  const resolvedEvents = new Set<string>()
  for (const { fields, issueOrder } of candidates) {
    if (issueOrder === Infinity) continue
    for (const id of [String(fields.issue_id), String(fields.event_id)]) {
      if (matches.eventOrder.has(id)) resolvedEvents.add(id)
    }
  }
  const steps = tokens.filter(token => stepToken.test(token)).map(token => token.toUpperCase())
  const words = tokens.filter(token => !resolvedTokens.has(token) && !stepToken.test(token) && !resolvedEvents.has(token)
    && !lanes.has(laneName(token)) && !stopWords.has(token.toLowerCase()) && rankingTerm(token)).map(token => token.toLowerCase())
  const rankLane = lane !== undefined && words.length === 0 && !candidates.some(({ id }) => objectUnitIds.has(id))
  return candidates.flatMap(({ id, record, fields, lane: candidateLane, issueOrder }) => {
    if (issueOrder === Infinity && !objectUnitIds.has(id) && !(rankLane && candidateLane === lane)) return []
    const value = typeof record.value === 'object' && record.value && 'value' in record.value
      && typeof record.value.value === 'string' ? record.value.value : ''
    const lower = value.toLowerCase()
    const share = words.length ? words.filter(word => lower.includes(word)).length / words.length : 0
    const observedAt = String(record.observed_at ?? '')
    const age = (now - Date.parse(observedAt)) / 86_400_000
    const recency = age < 1 ? 3 : age < 3 ? 1 : age < 7 ? 0.3 : 0
    const kind = record.label_key === 'dev.finding' && fields.kind === 'attempt' && ['failed', 'partial'].includes(String(fields.outcome)) ? 2
      : record.label_key === 'dev.issue' && fields.kind === 'issue' ? 1.5 : record.label_key === 'dev.decision' ? 1 : 0
    const step = steps.some(token => new RegExp('\\b' + token + '\\b', 'iu').test(value)) ? 2 : 0
    const binding = record.label_key === 'dev.rule' || record.label_key === 'dev.decision' && fields.author_kind === 'owner'
    return [{ id, issueOrder, observedAt, binding, step, confirmed: record.confirmation_state === 'user_confirmed',
      mechanical: developmentMechanical(fields, value), score: 3 * share + recency + kind }]
  }).sort((a, b) => a.issueOrder - b.issueOrder || Number(a.mechanical) - Number(b.mechanical)
    || Number(b.binding) - Number(a.binding) || b.step - a.step || Number(b.confirmed) - Number(a.confirmed)
    || b.score - a.score
    || b.observedAt.localeCompare(a.observedAt) || a.id.localeCompare(b.id)).map(candidate => candidate.id)
}
