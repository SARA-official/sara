export type DevelopmentRelevanceRole = 'planner'
export type DevelopmentRelevanceStage = 'binding' | 'structure' | 'text' | 'baseline'

export type DevelopmentActionObject = { type: 'file' | 'card' | 'step' | 'subplan' | 'topic' | 'object'; key: string }

type DevelopmentCandidate = {
  ref: string
  label: string
  subjectType: string
  subjectKey: string
  subjectObjectId: string
  subjectRefId?: string
  qualifiers: unknown
  value: unknown
  score: number
  observedAt: string | null
}

type DevelopmentRelevance = {
  stage: DevelopmentRelevanceStage
  score: number
  authority: number
  subject: string
  observedAt: string
  ref: string
  ownerPin: boolean
  pinInScope: boolean
  bindingInScope: boolean
  namedStructure: boolean
  structureMatch?: string
}

const stageOrder: Record<DevelopmentRelevanceStage, number> = { binding: 0, structure: 1, text: 2, baseline: 3 }

export function compareDevelopmentRelevance(a: DevelopmentRelevance, b: DevelopmentRelevance): number {
  return stageOrder[a.stage] - stageOrder[b.stage]
    || (a.stage === 'binding' ? Number(b.bindingInScope) - Number(a.bindingInScope)
      || Number(Boolean(b.structureMatch)) - Number(Boolean(a.structureMatch))
      || b.score - a.score : 0)
    || (a.stage === 'structure' ? Number(b.namedStructure) - Number(a.namedStructure) : 0)
    || (a.stage === 'text' ? b.score - a.score : 0)
    || a.authority - b.authority
    || b.observedAt.localeCompare(a.observedAt)
    || a.subject.localeCompare(b.subject)
    || a.ref.localeCompare(b.ref)
}

export function developmentKnowledgeFields(value: unknown): Record<string, unknown> {
  return asFields(asFields(value).fields)
}

function asFields(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

const values = (value: unknown) => Array.isArray(value) ? value : [value]
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function developmentKnowledgeKind(label: string, fields: Record<string, unknown>) {
  if (label === 'dev.rule') return 'rule'
  if (label === 'dev.decision') return 'decision'
  if (label === 'dev.issue') return fields.kind === 'fix' ? 'fix' : 'issue'
  if (label !== 'dev.finding') return undefined
  if (fields.kind === 'attempt' && fields.outcome !== 'worked') return 'attempt'
  if (fields.kind === 'stoerung' || fields.kind === 'regression') return 'issue'
  return undefined
}

const samePath = (left: string, right: unknown) =>
  typeof right === 'string' && left.replace(/^\.\//u, '') === right.normalize('NFC').replace(/^\.\//u, '')
const sameIdentity = (left: string, right: unknown) =>
  typeof right === 'string' && left.toLowerCase() === right.normalize('NFC').toLowerCase()

// Rank R's technical vocabulary, plus explicitly typed identifiers. A bare count
// or a short connective must not acquire scope through a prefix match.
const technical = new Set('db sql api rls fts ann au ui cpu ai id io ux css js ts gpu vps git'.split(' '))
export function rankingTerm(token: string) {
  return !/^\p{N}+$/u.test(token) && (token.length >= 4 || /^\d+\.\d+$/u.test(token) || technical.has(token.toLowerCase())
    || /^(?:[sSfFpPvV]\d+[a-z]?|#\d+|[A-Z]{2,3})$/u.test(token))
}

export function developmentRoleMatches(fields: Record<string, unknown>, role: string) {
  if (fields.kind !== 'rolenote' || typeof fields.rule_key !== 'string') return true
  const audience = fields.rule_key.split('/')[0]
  return audience === 'alle' || audience === '*' || audience === role || audience === role.split(':')[0]
}

export function developmentMentions(message: string) {
  const action = message.normalize('NFC').replace(/(^|\s)\.\/(?=\S)/gu, '$1')
  const foldedAction = action.toLowerCase()
  return (identity: unknown, kind: 'subject' | 'card' | 'path' = 'subject') => {
    if (typeof identity !== 'string' || !identity) return false
    const literal = identity.normalize('NFC').replace(/^\.\//u, '')
    if (kind === 'subject' && !rankingTerm(literal)) return false
    const needle = kind === 'path' ? literal : literal.toLowerCase()
    const haystack = kind === 'path' ? action : foldedAction
    if (!haystack.includes(needle)) return false
    const before = kind === 'path' ? '[\\p{L}\\p{N}_/-]' : '[\\p{L}\\p{N}_-]'
    const after = kind === 'path' ? '[\\p{L}\\p{N}_/-]|\\.[\\p{L}\\p{N}]'
      : kind === 'card' ? '[\\p{L}\\p{N}_-]|\\.\\d' : '[\\p{L}\\p{N}_-]'
    return new RegExp(`(?<!${before})${escapeRegExp(needle)}(?!${after})`, 'u').test(haystack)
  }
}

export function developmentKnowledgeClassifier(message: string, role: string, objects: readonly DevelopmentActionObject[] = []) {
  const mentions = developmentMentions(message)
  return (candidate: DevelopmentCandidate): DevelopmentRelevance | undefined => {
    const { ref, label, subjectType, subjectKey, subjectObjectId, subjectRefId, qualifiers, value, score, observedAt } = candidate
    const fields = developmentKnowledgeFields(qualifiers)
    if (!developmentRoleMatches(fields, role)) return undefined
    const wording = asFields(value).value
    const owner = fields.author_kind === 'owner'
    const ruleKey = typeof fields.rule_key === 'string' ? fields.rule_key : ''
    const [audience, slug] = ruleKey.split('/')
    const heading = typeof wording === 'string' ? wording.split('\n', 1)[0] : undefined
    // The existing Ledger projection preserves the pin in its note header.
    const pin = slug && heading && new RegExp(`^note ${escapeRegExp(audience!)} ${escapeRegExp(slug)} von \\S+ pin:`, 'u').test(heading)
    const cards = [subjectType === 'dev_card' ? subjectKey : undefined, fields.card, ...values(fields.cards)]
    const topics = [subjectType === 'dev_topic' ? subjectKey : undefined, ...values(fields.topics)]
    // The ledger importer records file locations as dev_statement.v1 fields.paths.
    const paths = [subjectType === 'dev_file' ? subjectKey : undefined, ...values(fields.paths)]
    const identifiers = [subjectObjectId, subjectRefId, `${subjectType}:${subjectObjectId}`, `${subjectType}:${subjectKey}`,
      ref, ref.slice('atomic_unit:'.length), ruleKey]
    const matchesObject = (object: DevelopmentActionObject) => {
      const key = object.key.normalize('NFC')
      switch (object.type) {
        case 'file': return paths.some(path => samePath(key, path))
        case 'card': return cards.some(card => sameIdentity(key, card))
        case 'step': return false
        case 'topic': return topics.some(topic => sameIdentity(key, topic))
        case 'object': return [...identifiers, ...topics].some(id => sameIdentity(key, id))
        case 'subplan': {
          // Card subplans use the card subject. Named subplans can also have a topic subject.
          const card = key.match(/(?:^|\/)(\d+(?:\.\d+)+)(?:\.md)?$/u)?.[1]
          return (card !== undefined && cards.some(value => sameIdentity(card, value)))
            || topics.some(topic => sameIdentity(key, topic)) || paths.some(path => samePath(key, path))
        }
      }
    }
    const named = objects.find(object => (object.type === 'card' || object.type === 'file') && matchesObject(object))
    const exact = named ?? objects.find(matchesObject)
    const subject = `${subjectType === 'dev_card' ? 'Card' : subjectType === 'dev_file' ? 'File' : 'Topic'} ${subjectKey}`
    let structureMatch: string | undefined
    if (exact) structureMatch = exact.type === 'object' ? subject : `${exact.type}: ${exact.key}`
    else {
      const mentionedPath = paths.find(path => mentions(path, 'path'))
      const mentionedCard = cards.find(card => mentions(card, 'card'))
      const mentionedTopic = topics.find(topic => mentions(topic))
      if (mentionedPath) structureMatch = `file: ${mentionedPath}`
      else if (mentionedCard) structureMatch = `card: ${mentionedCard}`
      else if (mentions(ruleKey)) structureMatch = `rule: ${ruleKey}`
      else if (mentionedTopic) structureMatch = `topic: ${mentionedTopic}`
      else if (mentions(`${subjectType}:${subjectKey}`, subjectType === 'dev_card' ? 'card' : 'subject')
        || [subjectObjectId, subjectRefId, ref, ref.slice('atomic_unit:'.length)].some(id => mentions(id))) {
        structureMatch = subject
      }
    }
    const generalDecision = subjectKey === 'Allgemein' && fields.card === undefined
      && ![fields.cards, fields.paths, fields.topics].some(value => Array.isArray(value) && value.length)
    const ownerPin = owner && label === 'dev.rule' && fields.kind === 'rolenote' &&
      Boolean(pin)
    const binding = ownerPin || owner && label === 'dev.decision' && Boolean(structureMatch)
    // General owner decisions remain reachable without turning a word hit into an obligation.
    const inScope = Boolean(structureMatch)
    const stage = binding ? (inScope ? 'binding' : 'baseline') : structureMatch ? 'structure'
      : owner && label === 'dev.decision' && generalDecision ? 'baseline' : score > 0 ? 'text' : undefined
    return stage ? { stage, score, authority: owner ? 0 : fields.author === 'planner' ? 1 : 2,
      subject: `${subjectType}:${subjectKey}`, observedAt: observedAt ?? '', ref, ownerPin,
      pinInScope: ownerPin && Boolean(structureMatch),
      bindingInScope: binding && inScope,
      namedStructure: named !== undefined, structureMatch } : undefined
  }
}

type DevelopmentStep = { card?: string; step: string }
export type DevelopmentActionTarget = { type: 'dev_file' | 'dev_card' | 'dev_topic' | 'task' | 'contact'; key: string }
const stepKey = /^(?:(\d+(?:\.\d+)+)[\s/:#]+)?(S\d+[a-z]?)$/iu
const stepMention = /(?<![\p{L}\p{N}_])(?:(\d+(?:\.\d+)+)[\s/:#]+)?(S\d+[a-z]?)(?![\p{L}\p{N}_])/giu
const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
const nativeTarget = new RegExp(`^(task|contact):(${uuid})$`, 'iu')
const atomicRef = new RegExp(`^atomic_unit:(${uuid})$`, 'iu')

export function developmentExactAction(objects: readonly DevelopmentActionObject[]) {
  const fileKeys = new Set<string>()
  const targets: DevelopmentActionTarget[] = []
  const steps: DevelopmentStep[] = []
  const atomicUnitIds: string[] = []
  for (const { type, key } of objects) {
    if (type === 'file') fileKeys.add(key.normalize('NFC').replace(/^\.\//u, ''))
    else if (type === 'card') targets.push({ type: 'dev_card', key })
    else if (type === 'topic') targets.push({ type: 'dev_topic', key })
    else if (type === 'subplan') {
      const card = key.match(/(?:^|\/)(\d+(?:\.\d+)+)(?:\.md)?$/u)?.[1]
      targets.push(card ? { type: 'dev_card', key: card } : { type: 'dev_topic', key })
    } else if (type === 'step') {
      const match = key.match(stepKey)
      if (!match) continue
      const [, card, step] = match
      if (card) targets.push({ type: 'dev_card', key: card })
      steps.push({ card, step: step!.toUpperCase() })
    } else {
      const unit = key.match(atomicRef)?.[1]
      if (unit) atomicUnitIds.push(unit.toLowerCase())
      const native = key.match(nativeTarget)
      if (native) targets.push({ type: native[1]!.toLowerCase() as 'task' | 'contact', key: native[2]!.toLowerCase() })
    }
  }
  if (!fileKeys.size && !targets.some(target => target.type !== 'dev_topic') && !steps.length && !atomicUnitIds.length) return undefined
  const cards = [...new Set(targets.filter(target => target.type === 'dev_card').map(target => target.key))]
  return {
    files: { objectType: 'dev_file' as const, keys: [...fileKeys] },
    targets, steps: steps.map(step => ({ ...step, card: step.card ?? (cards.length === 1 ? cards[0] : undefined) })), atomicUnitIds,
  }
}

export function developmentStepMentions(wording: string, cards: readonly string[]): DevelopmentActionObject[] {
  return [...wording.matchAll(stepMention)].flatMap(([, card, step]) => {
    const parent = card ?? (cards.length === 1 ? cards[0] : undefined)
    return parent && cards.includes(parent) ? [{ type: 'step', key: `${parent} ${step}` }] : []
  })
}

const mechanicalRelay = /\b(?:TOOLHEALTH|HEALTH-[\w-]+|URTEIL-FEHLT|DISPATCH-WATCHDOG|PANE-STATE)\b/iu
const statusEcho = /\b(?:pushed and (?:(?:sent )?READY(?: sent)?|delivered|sent|confirmed)|(?:ready|pushed) at [0-9a-f]{7,}|READY (?:sent|delivered|gemeldet|geschickt))\b/iu
const statusNote = /^(?:ready|result|online|status)(?:-|$)/iu
export function developmentMechanical(fields: Record<string, unknown>, text: string) {
  const noteSlug = typeof fields.rule_key === 'string' ? fields.rule_key.split('/').at(-1) ?? '' : ''
  const noteHeading = text.match(/^note\s+\S+\s+(\S+)/iu)?.[1] ?? ''
  return mechanicalRelay.test(text) || statusEcho.test(text)
    || (fields.kind === 'rolenote' && (statusNote.test(noteSlug) || statusNote.test(noteHeading)))
    || fields.kind === 'stoerung' || fields.kind === 'regression'
    || (fields.author === 'regression-net' && fields.outcome === 'worked')
}

export function developmentLotseSelection(
  records: Array<Record<string, unknown>>, steps: readonly DevelopmentStep[], now: number,
) {
  const seen = new Set<string>()
  const ranked = records.map(record => {
    const ref = String(record.ref)
    const fields = developmentKnowledgeFields(record.qualifiers)
    // One note arrives as two units of the same ledger event; rule_key and event_id bind them.
    const ruleKey = typeof fields.rule_key === 'string' ? fields.rule_key : ''
    const eventId = typeof fields.event_id === 'string' ? fields.event_id : ''
    const identities = [ref, ...(ruleKey ? [`rule:${ruleKey}`] : []), ...(eventId ? [`event:${eventId}`] : [])]
      .map(key => JSON.stringify([key, fields.source_ref ?? record.valid_from ?? '', fields.part_number]))
    const wording = asFields(record.value).value
    const text = typeof wording === 'string' ? wording : ''
    const kind = record.development_kind
    const failedAttempt = kind === 'attempt' && fields.outcome !== 'worked'
    const targets = record.development_action_targets as DevelopmentActionTarget[]
    const cards = new Set(targets.filter(target => target.type === 'dev_card').map(target => target.key))
    const mentions = [...text.matchAll(stepMention)]
    const stepMentioned = steps.length > 0 && mentions.some(([, card, step]) =>
      steps.some(requested => requested.step === step!.toUpperCase() &&
        (!card || !requested.card || requested.card === card)))
    // Keep the existing rank for entries read through the continuation.
    const observed = typeof record.observed_at === 'string' ? Date.parse(record.observed_at) || 0 : 0
    const ageDays = (now - observed) / 86_400_000
    // File scopes arrive as exact, admitted subjects or about links, including expanded patterns.
    const matchesFile = targets.some(target => target.type === 'dev_file')
    const objectPoints = matchesFile ? 20 : cards.size ? 15 : 0
    const agePoints = ageDays < 1 ? 30 : ageDays < 3 ? 10 : ageDays < 7 ? 3 : 0
    const kindPoints = failedAttempt ? 20 : kind === 'issue' ? 15 : kind === 'decision' ? 10 : 0
    const score = objectPoints + agePoints + kindPoints + (stepMentioned ? 20 : 0)
    const mechanical = developmentMechanical(fields, text)
    // READY, RESULT and ONLINE relays also use dev.rule, but remain in the mechanical remainder.
    const confirmed = record.confirmation_state === 'user_confirmed' || fields.author_kind === 'owner'
    const rule = record.label_key === 'dev.rule'
    const binding = rule || kind === 'decision' && confirmed
    const conflictingStep = steps.length > 0 && mentions.length > 0 && !stepMentioned
    const required = !mechanical && targets.length > 0 && (rule && matchesFile ||
      !conflictingStep && (binding || kind === 'decision' || failedAttempt || kind === 'issue'))
    return { record, ref, score, observed, mechanical, required, binding, rule, stepMentioned, confirmed,
      identities, length: text.length }
  }).sort((a, b) => Number(b.required) - Number(a.required) || Number(a.mechanical) - Number(b.mechanical)
    || Number(b.binding) - Number(a.binding) || Number(b.rule) - Number(a.rule)
    || Number(b.stepMentioned) - Number(a.stepMentioned)
    || Number(b.confirmed) - Number(a.confirmed) || b.score - a.score
    || b.observed - a.observed || b.length - a.length || a.ref.localeCompare(b.ref))
    .filter(({ identities }) => {
      const duplicate = identities.some(identity => seen.has(identity))
      for (const identity of identities) seen.add(identity)
      return !duplicate
    })

  const mechanicalRefs = new Set(ranked.filter(entry => entry.mechanical).map(entry => entry.ref))
  const shown = ranked.filter(entry => entry.required).map(entry => entry.record)
  const rest = ranked.filter(entry => !entry.required).map(entry => entry.record)
  return { ordered: [...shown, ...rest], shown: shown.length, mechanicalRefs }
}
