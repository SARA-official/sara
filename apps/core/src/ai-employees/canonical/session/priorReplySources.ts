import { knowledgeTime } from '../runtime/knowledgePresentation'
import type { PriorItem } from '../start/previousEvidenceMarkdown'
import type { CanonicalAgentWorkspaceSourceReference } from '../tools/executor/references'

type Prior = {
  items: readonly PriorItem[]
  sources: readonly CanonicalAgentWorkspaceSourceReference[]
}

function unique<T>(items: T[]) {
  return items.length === 1 ? items[0] : undefined
}

function quotedPassages(text: string, labels: Set<string>) {
  const phrases = new Set<string>()
  for (const match of text.matchAll(/„([^“"\n]+)[“"]|“([^”\n]+)”|"([^"\n]+)"|«([^»\n]+)»|»([^«\n]+)«/gu)) {
    const phrase = match.slice(1).find(Boolean)
    if (!phrase) continue
    labels.add(phrase)
    if (/[.!?]$/u.test(phrase)) phrases.add(phrase)
  }
  for (const line of text.matchAll(/^> (.+)$/gm)) {
    const body = line[1]!.trim()
    const unquoted = body.slice(1, -1)
    phrases.add(/^[„“"«»].+[“”"»«]$/u.test(body) && labels.has(unquoted) ? unquoted : body)
  }
  // An isolated word can appear in a single document without being a citation.
  return [...phrases].filter(phrase => phrase.split(/\s+/u).filter(word => /[\p{L}\p{N}]/u.test(word)).length > 1)
}

function hasPassage(value: string | null, phrase: string) {
  if (!value) return false
  // A suffix inside one word or a prefix of the next is not a verbatim passage.
  const word = /[\p{L}\p{M}\p{N}]/u
  for (let at = value.indexOf(phrase); at !== -1; at = value.indexOf(phrase, at + 1)) {
    if (word.test(phrase[0]!) && word.test(value[at - 1] ?? '')) continue
    if (word.test(phrase.at(-1)!) && word.test(value[at + phrase.length] ?? '')) continue
    return true
  }
  return false
}

// Keep time and count in the same statement. Bare clock times, approximate
// dates and unrelated numbers elsewhere in the answer carry no authority.
function measuredMail(text: string, mails: PriorItem[]) {
  const statements = text.replaceAll('**', '').split(/\n|[.!?]\s+/u)
  const counts = (s: string) => [...s.matchAll(/(?<![\d.,+-])(\d+) (?:offene[nr]? |pending )?Index[- ]Jobs?\b/giu)]
  const claims = statements.filter(s => counts(s).length)
  if (!claims.length) return
  const matching = mails.filter(item => {
    if (!item.asOf || !item.mail || !Number.isSafeInteger(item.mail.jobs)) return false
    const mail = item.mail
    const stamp = knowledgeTime(item.asOf)
    const local = stamp.replace(/^(\d{4})-(\d{2})-(\d{2}) (.+) Vienna$/, '$3.$2.$1 $4 Wien')
    if (stamp === 'Time unverified') return false
    let paired = false
    for (const claim of claims) {
      if (counts(claim).some(m => Number(m[1]) !== mail.jobs ||
        /\b(?:nicht|not|minus|keine|no)\s*$/iu.test(claim.slice(0, m.index)))) return false
      const times = [...claim.matchAll(/(?:\d{2}\.\d{2}\.\d{4}|\d{4}-\d{2}-\d{2}) \d{2}:\d{2}:\d{2} (?:Wien|Vienna)\b/g)]
      if (times.some(m => m[0] !== local && m[0] !== stamp)) return false
      if (times.length) paired = true
      for (const m of claim.matchAll(/(\d+) (inaktive|inactive|ohne bestätigte|without confirmed sync)/gi)) {
        const field = /^in/i.test(m[2]!) ? 'inactive' : 'unsynced'
        if (Number(m[1]) !== mail[field]) return false
      }
    }
    return paired
  })
  return { match: unique(matching) }
}

// Only direct answers use this path. Return issued titles, never IDs inferred
// from prose. The existing resolver and before-commit revalidation still apply.
export function priorReplySources(text: string, previous: Prior | null | undefined) {
  if (!previous?.items?.length || previous.items.length !== previous.sources.length) return
  const { items, sources } = previous
  const labels = new Set(text.split('\n').map(line => line.trim().replace(/^(?:[-*] |Quelle: |Source: )/u, '')))
  const passages = quotedPassages(text, labels)
  for (const span of text.matchAll(/`([^`\n]+)`/g)) labels.add(span[1]!)
  const mails = items.filter(item => item.mail)
  const measurement = measuredMail(text, mails)
  const selected = new Set<PriorItem>()
  for (const item of items) {
    if (labels.has(item.title) && (!item.mail || !measurement)) selected.add(item)
  }
  if (measurement?.match && !mails.some(item => item !== measurement.match && labels.has(item.title))) {
    selected.add(measurement.match)
  }
  for (const quote of passages) {
    if (items.some(entry => entry.title === quote)) continue
    const item = unique(items.filter(entry => hasPassage(entry.value, quote)))
    if (item && sources[items.indexOf(item)]?.entity_type === 'atomic_unit') selected.add(item)
  }
  const titles = [...selected].flatMap(item => {
    const source = sources[items.indexOf(item)]
    if (!source?.entity_id || source.tool !== 'workspace_read' || source.purpose !== 'result' ||
        !source.evidence_ids?.includes(source.entity_id) || !source.entity_id.startsWith(source.entity_type + ':')) return []
    if (!['atomic_unit', 'email_message', 'chat_thread'].includes(source.entity_type ?? '')) return []
    if (source.title !== item.title || !item.title || items.some(other => other !== item && other.title === item.title)) return []
    if (item.mail && (source.entity_type !== 'email_message' || !source.read_receipt || source.as_of !== item.asOf)) return []
    return [item.title]
  })
  return titles.length ? titles : undefined
}
